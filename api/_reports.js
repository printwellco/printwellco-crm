// Print Well Co. CRM — Reports / Excel export with admin approval.
//
// Underscore file = NOT a Vercel function (Hobby caps deployments at 12
// functions and the CRM already uses all 12). Public route /api/reports is a
// vercel.json rewrite to /api/audit?reports=1, dispatched in api/audit.js.
//
// Rules (server-enforced; hiding a button in the UI is not a rule):
//  - Admin: download any report type directly, any date range, via POST
//    (fetch/blob) or GET ?download=1&type=..&preset=.. (native browser
//    download — blob downloads are unreliable on mobile Safari, which made
//    the admin Download button look dead on phones). Admin also
//    approves/rejects agent export requests (reason shown).
//  - Agent: ONLY their own leads (agent = session.name, client agent/type/
//    range params on download are ignored or rejected), and ONLY after an
//    admin approves their request (reason required). Approval is scoped to
//    the exact requested date range, expires 24h after approval, and is
//    one-time: the download claim is atomic (table mode) / first-claim-wins
//    (audit fallback), so a second download of the same request is denied.
//  - Preview viewer sessions can never export. Unauthenticated = 401.
//  - Every request / approve / reject / download / denied attempt is
//    audit-logged (ids, counts, range, reason only — never phone numbers).
//
// Approval storage: crm_export_requests (sql/005_reports_export.sql) when it
// exists. If the table is missing (SQL 005 not run yet) the feature still
// works live: requests/decisions/claims are stored as strict (verified)
// crm_audit_log events and folded back into request state, so no migration
// is required to go live. Running SQL 005 later is still recommended (atomic
// claims + indexed queries); requests created via the fallback remain
// visible/approvable after the table appears (both sources are merged).
// If BOTH the table and the audit log are unavailable, agent requests fail
// with a clear "run sql/005" message; admin direct downloads still work.
//
// Excel: real .xlsx generated server-side with a minimal pure-JS OOXML
// writer (zip "store" method, no compression library, no new dependency).
// String cells are inlineStr (never formulas) and additionally
// formula-injection-escaped (=,+,-,@,|,%-prefixed text gets a leading
// apostrophe), XML-escaped, control-character stripped, length-capped.
import crypto from 'node:crypto';
import { sb, readSession, dbConfig, rateLimited, tooMany, audit } from './_lib.js';

export const REPORT_TYPES = ['leads', 'orders', 'campaigns', 'followups',
  'agents', 'chats', 'messages', 'users'];
const MAX_ROWS = 5000;
const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = 19800000; // Asia/Kolkata UTC+05:30, no DST

// ---------------------------------------------------------------- ranges
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function isRealDate(s) {
  if (!DATE_RE.test(String(s || ''))) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function addMonthsClamped(dateStr, months) {
  const y = Number(dateStr.slice(0, 4)), m = Number(dateStr.slice(5, 7)) - 1,
    day = Number(dateStr.slice(8, 10));
  const total = y * 12 + m + months;
  const ny = Math.floor(total / 12), nm = total - ny * 12;
  const lastDay = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return ny + '-' + String(nm + 1).padStart(2, '0') + '-' +
    String(Math.min(day, lastDay)).padStart(2, '0');
}
export function istToday(nowMs = Date.now()) {
  return new Date(nowMs + IST_OFFSET_MS).toISOString().slice(0, 10);
}
// Resolve a preset/custom range to inclusive IST calendar dates.
// Returns {preset, from, to, lowerISO, upperISO, label} or {error}.
// lowerISO/upperISO are UTC instants for IST-midnight boundaries; they work
// for timestamptz, date and ISO-text columns alike (gte lower, lt upper).
export function resolveRange(input, nowMs = Date.now()) {
  const raw = String((input && (input.preset || input.range)) || '30d').toLowerCase();
  const alias = { '1': 'today', today: 'today', '7': '7d', '7d': '7d', week: '7d',
    '30': '30d', '30d': '30d', month: '30d', '6m': '6m', '182': '6m',
    '1y': '1y', '365': '1y', year: '1y', custom: 'custom', all: 'all' };
  const preset = alias[raw];
  if (!preset) return { error: 'Unknown date range. Use today, 7d, 30d, 6m, 1y, custom or all.' };
  const today = istToday(nowMs);
  let from = null, to = null, label = 'All time';
  if (preset === 'today') { from = to = today; label = 'Today'; }
  else if (preset === '7d') { from = addDays(today, -6); to = today; label = 'Last 7 days'; }
  else if (preset === '30d') { from = addDays(today, -29); to = today; label = 'Last 30 days'; }
  else if (preset === '6m') { from = addDays(addMonthsClamped(today, -6), 1); to = today; label = 'Last 6 months'; }
  else if (preset === '1y') { from = addDays(addMonthsClamped(today, -12), 1); to = today; label = 'Last 1 year'; }
  else if (preset === 'custom') {
    from = String((input && input.from) || ''); to = String((input && input.to) || '');
    if (!isRealDate(from) || !isRealDate(to)) {
      return { error: 'Custom range needs valid From and To dates (YYYY-MM-DD).' };
    }
    if (from > to) return { error: 'Custom range From date must be on or before To date.' };
    if ((Date.parse(to) - Date.parse(from)) / 86400000 > 3662) {
      return { error: 'Custom range is too large (maximum 10 years).' };
    }
    label = 'Custom ' + from + ' to ' + to;
  }
  const lowerISO = from ? new Date(from + 'T00:00:00+05:30').toISOString() : null;
  const upperISO = to ? new Date(addDays(to, 1) + 'T00:00:00+05:30').toISOString() : null;
  return { preset, from, to, lowerISO, upperISO, label };
}

// ---------------------------------------------------------------- xlsx
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
// Minimal zip writer, store method (no compression). Enough for OOXML.
function zipStore(files) {
  const chunks = [], central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5) |
    (Math.floor(now.getSeconds() / 2) & 31);
  const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 127) << 9) |
    (((now.getMonth() + 1) & 15) << 5) | (now.getDate() & 31);
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(0, 8); // store
    local.writeUInt16LE(dosTime, 10); local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(0, 10); cen.writeUInt16LE(dosTime, 12);
    cen.writeUInt16LE(dosDate, 14); cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += local.length + name.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
}
const xmlEsc = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
// Neutralise spreadsheet formula injection + XML-illegal control chars.
// A leading apostrophe forces text in Excel/Sheets for =,+,-,@,|,% payloads.
export function sanitizeCellText(v) {
  let s = String(v == null ? '' : v)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  if (/^[\s]*[=+\-@|%]/.test(s)) s = "'" + s;
  return s.slice(0, 32000);
}
function colName(i) {
  let s = '', n = i + 1;
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}
function sheetXml(sheet) {
  const headers = sheet.headers || [];
  const rows = sheet.rows || [];
  const widths = headers.map((h, i) => {
    let w = String(h).length;
    for (let r = 0; r < Math.min(rows.length, 200); r++) {
      w = Math.max(w, String(rows[r][i] == null ? '' : rows[r][i]).length);
    }
    return Math.max(12, Math.min(44, w + 2));
  });
  const cols = widths.map((w, i) =>
    `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
  const cell = (v, r, c, header) => {
    const ref = colName(c) + r;
    if (typeof v === 'number' && Number.isFinite(v) && !header) {
      return `<c r="${ref}"><v>${v}</v></c>`;
    }
    const text = sanitizeCellText(v);
    if (!text && !header) return `<c r="${ref}"/>`;
    return `<c r="${ref}" t="inlineStr"${header ? ' s="1"' : ''}>` +
      `<is><t xml:space="preserve">${xmlEsc(text)}</t></is></c>`;
  };
  const headRow = '<row r="1">' + headers.map((h, c) => cell(h, 1, c, true)).join('') + '</row>';
  const bodyRows = rows.map((row, ri) =>
    `<row r="${ri + 2}">` + headers.map((_, c) => cell(row[c], ri + 2, c, false)).join('') + '</row>'
  ).join('');
  const lastRef = colName(Math.max(0, headers.length - 1)) + (rows.length + 1);
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
    `<cols>${cols}</cols><sheetData>${headRow}${bodyRows}</sheetData>` +
    (headers.length ? `<autoFilter ref="A1:${lastRef}"/>` : '') +
    '</worksheet>';
}
export function buildXlsx(sheets) {
  const clean = sheets.map((s, i) => ({
    ...s,
    name: (String(s.name || 'Sheet' + (i + 1)).replace(/[\[\]:*?/\\]/g, ' ').slice(0, 31) || 'Sheet'),
  }));
  const contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    clean.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') +
    '</Types>';
  const rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';
  const workbook = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
    clean.map((s, i) => `<sheet name="${xmlEsc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
    '</sheets></workbook>';
  const workbookRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    clean.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
    `<Relationship Id="rId${clean.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    '</Relationships>';
  const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font>' +
    '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>' +
    '<fills count="3"><fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FF5B21B6"/></patternFill></fill></fills>' +
    '<borders count="1"><border/></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>';
  return zipStore([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rels },
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRels },
    { name: 'xl/styles.xml', data: styles },
    ...clean.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s) })),
  ]);
}

// ---------------------------------------------------------------- data
function channelPhone(p) {
  const s = String(p || '').trim();
  if (s.startsWith('fb:')) return 'Facebook customer';
  if (s.startsWith('ig:')) return 'Instagram customer';
  return s;
}
function istDateTime(v) {
  const ms = Date.parse(String(v || ''));
  if (!Number.isFinite(ms)) return String(v || '');
  return new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata',
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' IST';
}
const num = (v) => { const n = Number(v); return v == null || v === '' || !Number.isFinite(n) ? '' : n; };
function itemsText(raw) {
  try {
    const arr = JSON.parse(raw || '[]');
    if (Array.isArray(arr)) {
      return arr.map(x => [x.title, x.variant ? '(' + x.variant + ')' : '',
        'x' + (x.qty || 1)].filter(Boolean).join(' ')).join('; ');
    }
  } catch { /* fall through to raw */ }
  return String(raw || '');
}

const DEFS = {
  leads: { table: 'crm_leads', dateField: 'lead_date', dateOnly: true, title: 'Leads',
    coreCols: 'id,lead_date,name,phone,source,status,agent,value',
    cols: 'id,lead_date,name,phone,email,source,platform,campaign,form,requirement,status,agent,value,address,notes',
    headers: ['Lead ID', 'Lead Date', 'Name', 'Phone', 'Email', 'Source', 'Platform',
      'Campaign', 'Form', 'Requirement', 'Status', 'Agent', 'Value (INR)', 'Address', 'Notes'],
    row: (l) => [l.id, String(l.lead_date || '').slice(0, 10), l.name, channelPhone(l.phone),
      l.email, l.source, l.platform, l.campaign, l.form, l.requirement,
      l.status || 'New', l.agent || 'Unassigned', num(l.value), l.address, l.notes] },
  orders: { table: 'crm_orders', dateField: 'order_date', dateOnly: true, title: 'Orders',
    coreCols: 'id,order_no,order_date,customer,total,payment,fulfilment',
    cols: 'id,order_no,order_date,customer,phone,email,items,total,payment,fulfilment,address',
    headers: ['Order No', 'Order Date', 'Customer', 'Phone', 'Email', 'Items',
      'Total (INR)', 'Payment', 'Fulfilment', 'Address'],
    row: (o) => [o.order_no, String(o.order_date || '').slice(0, 10), o.customer,
      channelPhone(o.phone), o.email, itemsText(o.items), num(o.total),
      o.payment, o.fulfilment, o.address] },
  campaigns: { table: 'crm_campaigns', dateField: 'start_date', dateOnly: true, title: 'Campaigns',
    coreCols: 'id,name,start_date,status,spent',
    cols: 'id,name,start_date,status,views,reach,clicks,result,spent,budget',
    headers: ['Campaign', 'Start Date', 'Status', 'Views', 'Reach', 'Clicks',
      'Results', 'Spent (INR)', 'Budget (INR)', 'Cost per Result (INR)'],
    row: (c) => { const res = parseFloat(c.result) || 0, spent = Number(c.spent) || 0;
      return [c.name, String(c.start_date || '').slice(0, 10), c.status, num(c.views),
        num(c.reach), (Number(c.clicks)||0)>0?num(c.clicks):'', c.result, num(c.spent), num(c.budget),
        res ? Math.round(spent / res * 100) / 100 : '']; } },
  followups: { table: 'crm_followups', dateField: 'time', title: 'Follow-ups',
    cols: 'id,name,phone,agent,time,note,done,created_at',
    coreCols: 'id,name,agent,time,note,done',
    headers: ['Follow-up ID', 'Customer', 'Phone', 'Agent', 'Follow-up Time',
      'Note', 'Status', 'Created At'],
    row: (f) => [f.id, f.name, channelPhone(f.phone), f.agent, istDateTime(f.time),
      String(f.note || '').replace(/\s*\[(reminded|escalated):[^\]]*\]/g, ''),
      f.done ? 'Done' : 'Pending', f.created_at ? istDateTime(f.created_at) : ''] },
  chats: { table: 'crm_chats', dateField: 'updated_at', dateFieldOptional: true,
    title: 'Chats Summary',
    cols: 'id,name,phone,agent,status,last_message,updated_at',
    coreCols: 'id,name,phone,agent,status,last_message',
    headers: ['Chat ID', 'Customer', 'Phone / Channel', 'Agent', 'Status',
      'Last Message', 'Last Activity'],
    row: (c) => [c.id, c.name, channelPhone(c.phone), c.agent || 'Unassigned',
      c.status || 'Open', c.last_message, c.updated_at ? istDateTime(c.updated_at) : ''] },
  messages: { table: 'crm_messages', dateField: 'created_at', dateFieldOptional: true, title: 'Messages',
    cols: 'id,phone,sender,agent,direction,body,text,created_at',
    coreCols: 'id,phone,sender,agent,body,text',
    headers: ['Message ID', 'Phone / Channel', 'Sender', 'Agent', 'Direction',
      'Message', 'Time'],
    row: (m) => [m.id, channelPhone(m.phone), m.sender === 'priya' ? 'kiara' : m.sender, m.agent, m.direction, // legacy bot sender value (pre-Kiara rename) displays as kiara
      m.body || m.text, m.created_at ? istDateTime(m.created_at) : ''] },
  users: { table: 'crm_users', dateField: null, title: 'Team Users',
    // Safe fields only: password material / auth ids are never selected.
    cols: 'id,name,email,phone,role', coreCols: 'id,name,email,role',
    headers: ['User ID', 'Name', 'Email', 'Phone', 'Role'],
    row: (u) => [u.id, u.name, u.email, u.phone, u.role] },
};

// Page past the PostgREST ~1000-row cap; fetch cap+1 to flag truncation.
async function fetchPaged(table, cols, filters, cap = MAX_ROWS) {
  const rows = [];
  for (let offset = 0; offset <= cap; offset += 1000) {
    const limit = Math.min(1000, cap + 1 - offset);
    const path = table + '?select=' + cols +
      (filters.length ? '&' + filters.join('&') : '') +
      '&order=id.asc&limit=' + limit + '&offset=' + offset;
    const r = await sb(path);
    if (!r.ok || !Array.isArray(r.body)) return { error: r };
    rows.push(...r.body);
    if (r.body.length < limit) break;
  }
  return { rows: rows.slice(0, cap), truncated: rows.length > cap };
}
function dateFilters(def, range) {
  if (!def.dateField || !range.from) return [];
  // Date/text columns (lead_date, order_date, start_date): compare plain
  // IST calendar dates. A timestamp bound against a date/text column can
  // error or mis-boundary in PostgREST and silently fail the download.
  if (def.dateOnly) {
    return [def.dateField + '=gte.' + encodeURIComponent(range.from),
      def.dateField + '=lte.' + encodeURIComponent(range.to)];
  }
  return [def.dateField + '=gte.' + encodeURIComponent(range.lowerISO),
    def.dateField + '=lt.' + encodeURIComponent(range.upperISO)];
}
async function fetchReportRows(type, range, agentScopeName) {
  const def = DEFS[type];
  const filters = dateFilters(def, range);
  if (agentScopeName) filters.push('agent=eq.' + encodeURIComponent(agentScopeName));
  let out = await fetchPaged(def.table, def.cols, filters);
  if (out.error && def.coreCols) {
    // Optional columns (sql/004) may not exist yet: retry with core columns,
    // and for chats also without the optional updated_at date filter.
    const coreFilters = def.dateFieldOptional
      ? filters.filter(f => !f.startsWith(def.dateField + '='))
      : filters;
    out = await fetchPaged(def.table, def.coreCols, coreFilters);
    if (!out.error && def.dateFieldOptional && range.from) {
      // Core columns carry no timestamp, so the date filter cannot be
      // applied in this degraded mode — disclose it in Report Info
      // instead of silently labelling all-time rows as the chosen range.
      out.degradedNote = 'Date filter could not be applied (timestamp column missing, run sql/004); all rows are included.';
      out.rows = out.rows.filter(row => {
        const d = String(row.updated_at || row.created_at || '').slice(0, 10);
        return !d || (d >= range.from && d <= range.to);
      });
    }
  }
  return out;
}

async function buildAgentsSheet(range) {
  const leadsDef = { table: 'crm_leads', dateField: 'lead_date', dateOnly: true };
  const fuDef = { table: 'crm_followups', dateField: 'time' };
  const chatDef = { table: 'crm_chats', dateField: 'updated_at' };
  const [leads, fus, chats, users] = await Promise.all([
    fetchPaged('crm_leads', 'id,agent,status,value', dateFilters(leadsDef, range))
      .then(async (r) => r.error
        ? fetchPaged('crm_leads', 'id,agent,status', dateFilters(leadsDef, range)) : r),
    fetchPaged('crm_followups', 'id,agent,time,done', dateFilters(fuDef, range))
      .then(async (r) => r.error
        ? fetchPaged('crm_followups', 'id,agent,time', dateFilters(fuDef, range)) : r),
    fetchPaged('crm_chats', 'id,agent', dateFilters(chatDef, range))
      .then(async (r) => {
        if (!r.error) return r;
        // updated_at may not exist yet (sql/004): fetch with it if possible
        // and date-filter in code, else count all chats (degraded, noted).
        const withTs = await fetchPaged('crm_chats', 'id,agent,updated_at', []);
        if (withTs.error) {
          const all = await fetchPaged('crm_chats', 'id,agent', []);
          if (!all.error && range.from) all.degradedNote =
            'Chats count is all-time (updated_at column missing, run sql/004).';
          return all;
        }
        if (range.from) withTs.rows = withTs.rows.filter(c => {
          const d = String(c.updated_at || '').slice(0, 10);
          return !d || (d >= range.from && d <= range.to);
        });
        return withTs;
      }),
    fetchPaged('crm_users', 'id,name,role', []),
  ]);
  for (const part of [leads, fus, chats, users]) if (part.error) return part;
  const map = new Map();
  // Removed agents must not keep appearing: any assignment name that is not
  // a current user is bucketed as Unassigned in this report.
  const activeNames = new Set(users.rows.map(u => String(u.name || '').trim()));
  const get = (name) => {
    const trimmed = String(name || '').trim();
    const key = trimmed && activeNames.has(trimmed) ? trimmed : 'Unassigned';
    if (!map.has(key)) map.set(key, { agent: key, leads: 0, converted: 0, lost: 0,
      value: 0, fuDone: 0, fuPending: 0, fuOverdue: 0, chats: 0 });
    return map.get(key);
  };
  for (const u of users.rows) if (u.role === 'Agent') get(u.name);
  for (const l of leads.rows) {
    const a = get(l.agent); a.leads++;
    if (l.status === 'Order Confirmed' || l.status === 'Delivered') a.converted++;
    if (l.status === 'Lost') a.lost++;
    a.value += Number(l.value) || 0;
  }
  const now = Date.now();
  for (const f of fus.rows) {
    const a = get(f.agent);
    if (f.done) a.fuDone++;
    else { a.fuPending++; if (Date.parse(f.time || '') < now) a.fuOverdue++; }
  }
  for (const c of chats.rows) get(c.agent).chats++;
  const rows = [...map.values()]
    .sort((a, b) => (a.agent === 'Unassigned') - (b.agent === 'Unassigned') || b.leads - a.leads)
    .map(a => [a.agent, a.leads, a.converted,
      a.leads ? Math.round(a.converted * 1000 / a.leads) / 10 : 0, a.lost, a.value,
      a.fuDone, a.fuPending, a.fuOverdue, a.chats]);
  return { rows, degradedNote: chats.degradedNote || null,
    truncated: leads.truncated || fus.truncated || chats.truncated,
    headers: ['Agent', 'Leads', 'Converted', 'Conversion %', 'Lost',
      'Lead Value (INR)', 'Follow-ups Done', 'Follow-ups Pending',
      'Follow-ups Overdue', 'Chats'] };
}

async function generateReport(type, range, session, agentScopeName) {
  let headers, rows, truncated, degradedNote = null;
  if (type === 'agents') {
    const out = await buildAgentsSheet(range);
    if (out.error) return out;
    ({ headers, rows, truncated } = out);
    degradedNote = out.degradedNote || null;
  } else {
    const def = DEFS[type];
    const out = await fetchReportRows(type, range, agentScopeName);
    if (out.error) return out;
    headers = def.headers; truncated = out.truncated;
    degradedNote = out.degradedNote || null;
    rows = out.rows.map(def.row);
  }
  const title = type === 'agents' ? 'Agent Performance' : DEFS[type].title;
  const scope = agentScopeName ? 'Own leads only (' + agentScopeName + ')'
    : 'Admin (full CRM)';
  const info = [
    ['Report', title],
    ['Date range', range.label + (range.from ? ' (' + range.from + ' to ' + range.to + ', IST)' : '')],
    ['Scope', scope],
    ['Generated by', session.name + ' (' + session.role + ')'],
    ['Generated at', istDateTime(new Date().toISOString())],
    ['Rows', rows.length],
    ['Truncated at ' + MAX_ROWS + ' rows', truncated ? 'Yes — narrow the date range for the rest' : 'No'],
  ];
  if (type === 'users') info.push(['Note', 'Team users list is not date-filtered.']);
  if (degradedNote) info.push(['Note', degradedNote]);
  const buffer = buildXlsx([
    { name: title, headers, rows },
    { name: 'Report Info', headers: ['Item', 'Detail'], rows: info },
  ]);
  const fileRange = range.from ? range.from + '_to_' + range.to : 'all-time';
  return { buffer, rows: rows.length, truncated,
    filename: 'printwellco-' + type + '-' + fileRange + '.xlsx' };
}

// ------------------------------------------------------- approval storage
function isMissingExportTable(r) {
  if (!r || r.ok) return false;
  const code = r.body && r.body.code;
  const msg = String((r.body && (r.body.message || r.body.hint)) || '');
  return r.status === 404 || code === 'PGRST205' || code === '42P01' ||
    (/crm_export_requests/.test(msg) &&
      /(does not exist|schema cache|not found)/i.test(msg));
}
function effectiveStatus(req) {
  // Fail closed: an approval with a missing/invalid expiry is expired,
  // never eternal (approve always sets expires_at = approval + 24h).
  if (req.status === 'approved' &&
      !(Date.parse(req.expiresAt || '') > Date.now())) return 'expired';
  return req.status;
}
function publicRequest(req) {
  return { ...req, status: effectiveStatus(req) };
}
function fromTableRow(row) {
  return { id: String(row.id), agentUid: row.agent_uid != null ? String(row.agent_uid) : null,
    agentEmail: row.agent_email, agentName: row.agent_name,
    reportType: row.report_type || 'leads', preset: row.range_preset,
    from: row.range_from ? String(row.range_from).slice(0, 10) : null,
    to: row.range_to ? String(row.range_to).slice(0, 10) : null,
    reason: row.reason, status: row.status, createdAt: row.created_at,
    decidedBy: row.decided_by_email || null, decidedAt: row.decided_at || null,
    decisionNote: row.decision_note || null, expiresAt: row.expires_at || null,
    downloadedAt: row.downloaded_at || null, storage: 'table' };
}
// Strict audit insert used as fallback storage: success must be verified,
// unlike the best-effort audit() helper.
async function insertAuditStrict(req, session, action, recordId, detail) {
  const r = await sb('crm_audit_log', { method: 'POST',
    body: JSON.stringify({ actor_email: session.email, actor_role: session.role,
      action, table_name: 'crm_export_requests',
      record_id: recordId != null ? String(recordId) : null,
      detail, ip: null }) });
  return r.ok && Array.isArray(r.body) && r.body[0] ? r.body[0] : null;
}
const EXPORT_ACTIONS = ['export_requested', 'export_approved',
  'export_rejected', 'export_downloaded'];
async function foldAuditRequests() {
  const events = [];
  for (let offset = 0; offset < 5000; offset += 1000) {
    const r = await sb('crm_audit_log?select=id,actor_email,actor_role,action,record_id,detail,created_at' +
      '&action=in.(' + EXPORT_ACTIONS.join(',') + ')&order=id.asc&limit=1000&offset=' + offset);
    if (!r.ok || !Array.isArray(r.body)) return { error: r };
    events.push(...r.body);
    if (r.body.length < 1000) break;
  }
  const map = new Map();
  for (const ev of events) {
    const d = ev.detail || {};
    const id = String(d.request_id || ev.record_id || '');
    if (!id) continue;
    // Actor verification (defence in depth): a folded event only counts
    // when the recorded actor could legitimately create it — requests and
    // download claims by the agent themselves, decisions by an admin.
    if (ev.action === 'export_requested' && !map.has(id) &&
        ev.actor_role === 'Agent' && d.agent_email &&
        ev.actor_email === d.agent_email) {
      map.set(id, { id, agentUid: d.agent_uid != null ? String(d.agent_uid) : null,
        agentEmail: d.agent_email || ev.actor_email, agentName: d.agent_name,
        reportType: d.report_type || 'leads', preset: d.preset,
        from: d.from || null, to: d.to || null, reason: d.reason,
        status: 'pending', createdAt: ev.created_at, decidedBy: null,
        decidedAt: null, decisionNote: null, expiresAt: null,
        downloadedAt: null, storage: 'audit-fallback' });
    } else if (map.has(id)) {
      const req = map.get(id);
      // First decision / first download claim wins; later events are ignored
      // so concurrent approve-vs-reject or double-download cannot flip state.
      if (ev.action === 'export_approved' && ev.actor_role === 'Admin' && req.status === 'pending') {
        req.status = 'approved'; req.decidedBy = ev.actor_email;
        req.decidedAt = ev.created_at; req.expiresAt = d.expires_at || null;
        req.decisionNote = d.decision_note || null;
      } else if (ev.action === 'export_rejected' && ev.actor_role === 'Admin' && req.status === 'pending') {
        req.status = 'rejected'; req.decidedBy = ev.actor_email;
        req.decidedAt = ev.created_at; req.decisionNote = d.decision_note || null;
      } else if (ev.action === 'export_downloaded' && ev.actor_role === 'Agent' && req.status === 'approved') {
        req.status = 'downloaded'; req.downloadedAt = ev.created_at;
      }
    }
  }
  return { requests: [...map.values()] };
}
// Merged view: table rows win on id; fallback-only requests stay visible
// after SQL 005 is run. Returns {requests, storage} or {error, status}.
async function listRequests(session) {
  const tableR = await sb('crm_export_requests?select=*&order=created_at.desc&limit=200');
  let storage = 'table', merged = new Map();
  if (tableR.ok && Array.isArray(tableR.body)) {
    for (const row of tableR.body) merged.set(String(row.id), fromTableRow(row));
    // Pending requests must never fall off the admin list as history grows.
    const pendR = await sb('crm_export_requests?select=*&status=eq.pending&order=created_at.desc&limit=200');
    if (pendR.ok && Array.isArray(pendR.body)) {
      for (const row of pendR.body) merged.set(String(row.id), fromTableRow(row));
    }
  } else if (isMissingExportTable(tableR)) {
    storage = 'audit-fallback';
  } else {
    return { error: 'Export requests could not be loaded. Try again.', status: 502 };
  }
  const folded = await foldAuditRequests();
  if (folded.error) {
    if (storage === 'audit-fallback') {
      return { error: 'Export approval storage is not set up yet. Ask the admin to run sql/005_reports_export.sql in Supabase, then try again.',
        status: 503, setupRequired: true };
    }
    // Table mode: audit fold is only for pre-SQL-005 requests; ignore failure.
  } else {
    for (const req of folded.requests) if (!merged.has(req.id)) merged.set(req.id, req);
  }
  // Pending first, then approved, then history — the 100-row slice below
  // must never hide a request still waiting for a decision or a download.
  const rank = (r) => r.status === 'pending' ? 0
    : effectiveStatus(r) === 'approved' ? 1 : 2;
  let requests = [...merged.values()]
    .sort((a, b) => rank(a) - rank(b) ||
      String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  if (session.role !== 'Admin') {
    requests = requests.filter(r =>
      (r.agentUid && r.agentUid === String(session.uid)) ||
      (r.agentEmail && r.agentEmail === session.email));
  }
  return { requests: requests.slice(0, 100).map(publicRequest), storage };
}

async function denied(req, session, res, status, message, detail) {
  await audit(req, session, 'export_denied', 'crm_export_requests',
    (detail && detail.request_id) || null, detail || {});
  return res.status(status).json({ error: message });
}
function cleanText(v, max) {
  return String(v == null ? '' : v)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
}
function sendXlsx(res, gen) {
  res.setHeader('Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="' + gen.filename + '"');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Report-Rows', String(gen.rows));
  res.setHeader('X-Report-Truncated', gen.truncated ? '1' : '0');
  return res.status(200).send(gen.buffer);
}

// ---------------------------------------------------------------- handler
export default async function reportsHandler(req, res) {
  if (!dbConfig()) return res.status(503).json({ error: 'Server is not configured. Contact the admin.' });
  if (rateLimited(req, 'reports', 120, 60 * 1000)) return tooMany(res);
  const session = readSession(req);
  if (!session) {
    return denied(req, null, res, 401, 'Not signed in.', { attempted: 'reports' });
  }
  if (session.preview) {
    return denied(req, session, res, 403,
      'Preview login cannot export reports.', { attempted: 'reports' });
  }
  const isAdmin = session.role === 'Admin';
  let body = req.body || {};
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }

  try {
    // Native browser download (mobile-safe): GET /api/reports?download=1&
    // type=leads&preset=30d&from=..&to=.. (admin) or &requestId=.. (agent,
    // one-time claim still enforced below). Same rules as POST download.
    if (req.method === 'GET' && req.query && req.query.download) {
      body = { action: 'download',
        reportType: req.query.type || req.query.reportType || 'leads',
        preset: req.query.preset || '30d',
        from: req.query.from || '', to: req.query.to || '',
        requestId: req.query.requestId || req.query.id || '' };
    } else if (req.method === 'GET') {
      const out = await listRequests(session);
      if (out.error) return res.status(out.status).json({ error: out.error, setupRequired: !!out.setupRequired });
      return res.status(200).json({ role: session.role, name: session.name,
        types: isAdmin ? REPORT_TYPES : ['leads', 'campaigns'],
        storage: out.storage, approvalValidHours: APPROVAL_TTL_MS / 3600000,
        requests: out.requests });
    }
    if (req.method !== 'POST' && !(req.method === 'GET' && body.action === 'download')) {
      return res.status(405).json({ error: 'Method not allowed.' });
    }
    const action = String(body.action || '');

    // ---- agent: request approval to export own leads
    if (action === 'request') {
      if (isAdmin) return res.status(400).json({ error: 'Admin can download reports directly; no approval request is needed.' });
      const reqType = String(body.reportType || 'leads');
      if (!['leads', 'campaigns'].includes(reqType)) {
        return denied(req, session, res, 403,
          'Agents can only request an export of their own leads or Meta campaigns, after admin approval.',
          { attempted: 'request', report_type: reqType.slice(0, 32) });
      }
      if (rateLimited(req, 'reports-request:' + session.uid, 20, 60 * 60 * 1000)) return tooMany(res);
      const reason = cleanText(body.reason, 500);
      if (reason.length < 5) {
        return res.status(400).json({ error: 'Please write the reason for this export (at least 5 characters). The admin sees this reason.' });
      }
      const range = resolveRange(body);
      if (range.error) return res.status(400).json({ error: range.error });
      const existing = await listRequests(session);
      if (existing.error) return res.status(existing.status).json({ error: existing.error, setupRequired: !!existing.setupRequired });
      const pending = existing.requests.filter(r => r.status === 'pending').length;
      if (pending >= 3) {
        return res.status(409).json({ error: 'You already have 3 export requests waiting for admin approval. Please wait for a decision.' });
      }
      const detail = { report_type: reqType, preset: range.preset,
        from: range.from, to: range.to, reason,
        agent_uid: String(session.uid), agent_email: session.email,
        agent_name: session.name };
      const insert = await sb('crm_export_requests', { method: 'POST',
        body: JSON.stringify({ agent_uid: String(session.uid),
          agent_email: session.email, agent_name: session.name,
          report_type: reqType, range_preset: range.preset,
          range_from: range.from, range_to: range.to, reason, status: 'pending' }) });
      if (insert.ok && Array.isArray(insert.body) && insert.body[0]) {
        const created = fromTableRow(insert.body[0]);
        await audit(req, session, 'export_requested', 'crm_export_requests',
          created.id, { ...detail, request_id: created.id });
        return res.status(201).json({ request: publicRequest(created), storage: 'table' });
      }
      if (!isMissingExportTable(insert)) {
        return res.status(502).json({ error: 'Export request could not be saved. Try again.' });
      }
      // Fallback: the audit event IS the request record (verified insert).
      const id = crypto.randomUUID();
      const saved = await insertAuditStrict(req, session, 'export_requested', id,
        { ...detail, request_id: id });
      if (!saved) {
        return res.status(503).json({ setupRequired: true,
          error: 'Export approval storage is not set up yet. Ask the admin to run sql/005_reports_export.sql in Supabase, then try again.' });
      }
      return res.status(201).json({ storage: 'audit-fallback', request: publicRequest({
        id, agentUid: String(session.uid), agentEmail: session.email,
        agentName: session.name, reportType: reqType, preset: range.preset,
        from: range.from, to: range.to, reason, status: 'pending',
        createdAt: saved.created_at || new Date().toISOString(),
        decidedBy: null, decidedAt: null, decisionNote: null,
        expiresAt: null, downloadedAt: null, storage: 'audit-fallback' }) });
    }

    // ---- admin: approve / reject
    if (action === 'approve' || action === 'reject') {
      const id = String(body.id || body.requestId || '');
      if (!isAdmin) {
        return denied(req, session, res, 403, 'Only the admin can approve or reject export requests.',
          { attempted: action, request_id: id.slice(0, 64) || null });
      }
      if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) return res.status(400).json({ error: 'Valid request id is required.' });
      const note = cleanText(body.note, 500) || null;
      const out = await listRequests(session);
      if (out.error) return res.status(out.status).json({ error: out.error });
      const target = out.requests.find(r => r.id === id);
      if (!target) {
        return denied(req, session, res, 404, 'Export request not found.',
          { attempted: action, request_id: id });
      }
      if (target.status !== 'pending') {
        return denied(req, session, res, 409,
          'This request is already ' + target.status + ' and cannot be changed.',
          { attempted: action, request_id: id, status: target.status });
      }
      const nowIso = new Date().toISOString();
      const expiresAt = action === 'approve'
        ? new Date(Date.now() + APPROVAL_TTL_MS).toISOString() : null;
      const detail = { request_id: id, report_type: target.reportType || 'leads',
        preset: target.preset, from: target.from, to: target.to,
        reason: target.reason, decision_note: note, expires_at: expiresAt };
      if (target.storage === 'table') {
        const patch = await sb('crm_export_requests?id=eq.' + encodeURIComponent(id) +
          '&status=eq.pending', { method: 'PATCH', body: JSON.stringify({
            status: action === 'approve' ? 'approved' : 'rejected',
            decided_by_email: session.email, decided_at: nowIso,
            decision_note: note, expires_at: expiresAt, updated_at: nowIso }) });
        if (!patch.ok) return res.status(502).json({ error: 'Decision could not be saved. Try again.' });
        if (!Array.isArray(patch.body) || !patch.body.length) {
          return denied(req, session, res, 409,
            'This request was already decided. Refresh the list.',
            { attempted: action, request_id: id });
        }
        await audit(req, session, action === 'approve' ? 'export_approved' : 'export_rejected',
          'crm_export_requests', id, detail);
        return res.status(200).json({ request: publicRequest(fromTableRow(patch.body[0])) });
      }
      const saved = await insertAuditStrict(req, session,
        action === 'approve' ? 'export_approved' : 'export_rejected', id, detail);
      if (!saved) return res.status(503).json({ error: 'Decision could not be saved. Ask the admin to run sql/005_reports_export.sql, then try again.' });
      return res.status(200).json({ request: publicRequest({ ...target,
        status: action === 'approve' ? 'approved' : 'rejected',
        decidedBy: session.email, decidedAt: saved.created_at || nowIso,
        decisionNote: note, expiresAt }) });
    }

    // ---- download (admin direct; agent only with approved request)
    if (action === 'download') {
      if (rateLimited(req, 'reports-download:' + session.uid, 60, 10 * 60 * 1000)) return tooMany(res);
      const type = String(body.reportType || body.type || 'leads');
      if (!isAdmin) {
        const requestId = String(body.requestId || body.id || '');
        if (!['leads', 'campaigns'].includes(type)) {
          return denied(req, session, res, 403,
            'Agents can only download their own leads or an approved Meta campaigns report.',
            { attempted: 'download', report_type: type.slice(0, 32),
              request_id: requestId.slice(0, 64) || null });
        }
        if (!requestId) {
          return denied(req, session, res, 403,
            'Admin approval is required before downloading. Send an export request with a reason first.',
            { attempted: 'download', report_type: type });
        }
        const out = await listRequests(session); // own requests only
        if (out.error) return res.status(out.status).json({ error: out.error });
        const target = out.requests.find(r => r.id === requestId);
        if (!target) {
          return denied(req, session, res, 403,
            'This export request was not found for your account.',
            { attempted: 'download', request_id: requestId.slice(0, 64) });
        }
        if (target.status !== 'approved') {
          const msg = target.status === 'pending'
            ? 'Your export request is still waiting for admin approval.'
            : target.status === 'rejected'
              ? 'Your export request was rejected by the admin. Send a new request with a reason.'
              : target.status === 'expired'
                ? 'This approval has expired (valid 24 hours). Send a new export request.'
                : 'This approved export has already been downloaded. Send a new request for another download.';
          return denied(req, session, res, 403, msg,
            { attempted: 'download', request_id: target.id, status: target.status });
        }
        if ((target.reportType || 'leads') !== type) {
          return denied(req, session, res, 403,
            'This approval is for a different report. Send a new request for this report.',
            { attempted: 'download', request_id: target.id, report_type: type });
        }
        // Scope is frozen at approval: stored range + own name from session.
        // Client-supplied agent/range params are never used here; type must
        // match the approved request type (checked above).
        const range = target.from
          ? resolveRange({ preset: 'custom', from: target.from, to: target.to })
          : resolveRange({ preset: 'all' });
        range.preset = target.preset || range.preset;
        range.label = target.preset === 'all' ? 'All time' : range.label;
        const gen = await generateReport(type, range, session, type === 'leads' ? session.name : null);
        if (gen.error) {
          await audit(req, session, 'export_download_failed', 'crm_export_requests',
            target.id, { request_id: target.id, report_type: type,
              code: (gen.error.body && gen.error.body.code) || gen.error.status });
          return res.status(502).json({ error: 'Report data could not be loaded, so your approval is still valid. Try again.' });
        }
        // One-time claim AFTER generation, BEFORE sending any bytes.
        const nowIso = new Date().toISOString();
        if (target.storage === 'table') {
          const claim = await sb('crm_export_requests?id=eq.' + encodeURIComponent(target.id) +
            '&status=eq.approved&downloaded_at=is.null&expires_at=gt.' +
            encodeURIComponent(nowIso),
            { method: 'PATCH', body: JSON.stringify({ status: 'downloaded', downloaded_at: nowIso, updated_at: nowIso }) });
          if (!claim.ok || !Array.isArray(claim.body) || !claim.body.length) {
            return denied(req, session, res, 409,
              'This approved export has already been downloaded or has expired.',
              { attempted: 'download', request_id: target.id });
          }
          await audit(req, session, 'export_downloaded', 'crm_export_requests',
            target.id, { request_id: target.id, report_type: type,
              preset: range.preset, from: range.from, to: range.to,
              rows: gen.rows, truncated: gen.truncated });
        } else {
          const claimId = crypto.randomUUID();
          const saved = await insertAuditStrict(req, session, 'export_downloaded',
            target.id, { request_id: target.id, claim_id: claimId,
              report_type: type, preset: range.preset,
              from: range.from, to: range.to, rows: gen.rows,
              truncated: gen.truncated });
          if (!saved) {
            return res.status(503).json({ error: 'Download could not be recorded, so the file was not sent. Try again.' });
          }
          // First claim wins: if a concurrent download claimed earlier, abort
          // before sending bytes (our claim row stays, state = downloaded).
          const claims = await sb('crm_audit_log?select=id,detail&action=eq.export_downloaded' +
            '&record_id=eq.' + encodeURIComponent(target.id) + '&order=id.asc&limit=10');
          const first = claims.ok && Array.isArray(claims.body) && claims.body[0];
          if (!first) {
            // Claim was recorded but cannot be verified as first: fail
            // closed (no bytes) rather than risk a double download.
            return denied(req, session, res, 503,
              'Download could not be verified, so the file was not sent. Send a new export request.',
              { attempted: 'download', request_id: target.id });
          }
          if (first.detail && first.detail.claim_id &&
              first.detail.claim_id !== claimId) {
            return denied(req, session, res, 409,
              'This approved export has already been downloaded.',
              { attempted: 'download', request_id: target.id });
          }
        }
        return sendXlsx(res, gen);
      }
      // Admin direct download, any type/range.
      if (!REPORT_TYPES.includes(type)) {
        return res.status(400).json({ error: 'Unknown report type. Use: ' + REPORT_TYPES.join(', ') + '.' });
      }
      const range = resolveRange(body);
      if (range.error) return res.status(400).json({ error: range.error });
      const gen = await generateReport(type, range, session, null);
      if (gen.error) {
        await audit(req, session, 'export_download_failed', null, null,
          { report_type: type, preset: range.preset, from: range.from, to: range.to,
            code: (gen.error.body && gen.error.body.code) || gen.error.status });
        return res.status(502).json({ error: 'Report data could not be loaded. If this continues, ask the admin to check sql/004 and sql/005 migrations.' });
      }
      await audit(req, session, 'export_downloaded', null, null,
        { report_type: type, preset: range.preset, from: range.from,
          to: range.to, rows: gen.rows, truncated: gen.truncated, admin: true });
      return sendXlsx(res, gen);
    }

    return res.status(400).json({ error: 'Unknown action. Use request, approve, reject or download.' });
  } catch (e) {
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
}

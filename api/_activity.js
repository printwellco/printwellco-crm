// Unified admin activity timeline (underscore = not a Vercel function;
// dispatched from api/audit.js ?activity=1, admin-only there).
// Merges per-agent + per-customer: lead notes, call/baat log entries,
// WhatsApp/Facebook/Instagram chat messages, Kiara replies, recorded
// Kiara test previews, follow-up created/reminded/escalated/done
// history, abandoned-cart agent notes and the audit log itself.
// Customer phone numbers are masked to last 4 in the response; channel
// identities show as Facebook/Instagram customer, never raw ids.
import { sb, audit, maskPhone } from './_lib.js';

const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);
export function identityKey(v) {
  const t = String(v || '').trim();
  if (/^(fb|ig):/.test(t)) return t;
  const d = last10(t);
  return d.length === 10 ? 'ph:' + d : (t ? 'raw:' + t : '');
}
export function channelOf(v) {
  const t = String(v || '');
  if (t.startsWith('fb:')) return 'Facebook';
  if (t.startsWith('ig:')) return 'Instagram';
  return 'WhatsApp';
}
function maskedIdentity(v) {
  const t = String(v || '');
  if (t.startsWith('fb:')) return 'Facebook customer';
  if (t.startsWith('ig:')) return 'Instagram customer';
  return maskPhone(t);
}
const isTestRow = (r) => /\b(test|dummy)\b/i.test(
  String((r && (r.name || r.status)) || ''));

// Page through a table (newest first) instead of silently truncating
// at PostgREST's ~1000-row cap. Hard ceiling + truncated flag so the
// UI can state the window honestly.
async function fetchAll(table, select, cap = 5000) {
  const rows = [];
  for (let offset = 0; offset < cap; offset += 1000) {
    const r = await sb(table + '?select=' + select +
      '&order=id.desc&limit=1000&offset=' + offset);
    if (!r.ok || !Array.isArray(r.body)) {
      return { rows, truncated: false, error: table };
    }
    rows.push(...r.body);
    if (r.body.length < 1000) return { rows, truncated: false };
  }
  return { rows, truncated: true };
}

const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
// Parse note stamps: new '[02 Jan 2027, 03:40 am IST] Note: … — by X'
// and legacy '[02 Jan, 03:40 am] Note: … — by X' (year unknown -> null).
export function parseNoteEntries(notes) {
  const out = [];
  for (const line of String(notes || '').split('\n')) {
    const m = line.trim().match(
      /^\[([^\]]+)\]\s*(Note|Call):\s*(.*?)(?:\s+—\s+by\s+(.+))?$/);
    if (!m) continue;
    let at = null;
    const dm = m[1].match(/(\d{1,2})\s+(\w{3})(?:\s+(\d{4}))?,?\s+(\d{1,2}):(\d{2})\s*(am|pm)?/i);
    if (dm && dm[3] && MONTHS[dm[2]] !== undefined) {
      let h = Number(dm[4]) % 12;
      if (/pm/i.test(dm[6] || '')) h += 12;
      // Stamp is IST wall time; convert to UTC.
      at = new Date(Date.UTC(Number(dm[3]), MONTHS[dm[2]], Number(dm[1]),
        h, Number(dm[5])) - 19800000).toISOString();
    }
    out.push({ kind: m[2] === 'Call' ? 'call' : 'note', at,
      stamp: m[1], text: m[3], agent: (m[4] || '').trim() });
  }
  return out;
}

export function buildTimeline(data, filters = {}) {
  const agent = String(filters.agent || '').trim();
  const customer = String(filters.customer || '').trim().toLowerCase();
  const custDigits = last10(customer);
  const from = filters.from || '';
  const to = filters.to || '';
  const items = [];
  const leadByKey = new Map();
  for (const l of data.leads || []) {
    const k = identityKey(l.phone);
    if (k && !leadByKey.has(k)) leadByKey.set(k, l);
  }
  const matchCustomer = (name, identity) => {
    if (!customer) return true;
    if (String(name || '').toLowerCase().includes(customer)) return true;
    if (custDigits.length >= 4 &&
        last10(identity).endsWith(custDigits.slice(-4)) &&
        last10(identity).includes(custDigits)) return true;
    return String(identity || '').toLowerCase() === customer;
  };
  const push = (it) => {
    if (agent && agent !== '__unassigned' &&
        String(it.agent || '').trim() !== agent) return;
    if (agent === '__unassigned' && String(it.agent || '').trim()) return;
    if (!matchCustomer(it.customer, it.identity)) return;
    const day = it.at ? new Date(Date.parse(it.at) + 19800000)
      .toISOString().slice(0, 10) : '';
    if ((from || to) && (!day || (from && day < from) || (to && day > to))) return;
    items.push({ at: it.at || null, day, kind: it.kind,
      agent: String(it.agent || '').trim() || 'Unassigned',
      customer: it.customer || 'Customer',
      identity: maskedIdentity(it.identity),
      channel: it.channel || channelOf(it.identity),
      label: it.label, text: String(it.text || '').slice(0, 2000),
      test: !!it.test });
  };

  for (const l of data.leads || []) {
    for (const e of parseNoteEntries(l.notes)) {
      push({ ...e, agent: e.agent || l.agent, customer: l.name,
        identity: l.phone, label: e.kind === 'call' ? 'Call / Baat' : 'Agent Note' });
    }
  }
  const chatByKey = new Map();
  for (const c of data.chats || []) {
    const k = identityKey(c.phone);
    if (k && !chatByKey.has(k)) chatByKey.set(k, c);
  }
  for (const m of data.messages || []) {
    const k = identityKey(m.phone);
    const chat = chatByKey.get(k);
    const lead = leadByKey.get(k);
    const sender = String(m.sender || '').toLowerCase();
    const who = sender === 'kiara' ? 'Kiara'
      : sender === 'agent' ? ('Agent' + (m.agent ? ' ' + m.agent : ''))
      : 'Customer';
    push({ at: m.created_at, kind: 'chat',
      agent: m.agent || (chat && chat.agent) || (lead && lead.agent) || '',
      customer: (chat && chat.name) || (lead && lead.name) || 'Customer',
      identity: m.phone, label: who + ' · ' + channelOf(m.phone),
      text: m.body || m.text || '',
      test: isTestRow(chat) || isTestRow(lead) });
  }
  for (const f of data.followups || []) {
    const base = { agent: f.agent, customer: f.name, identity: f.phone };
    push({ ...base, at: f.created_at, kind: 'followup',
      label: 'Follow-up created', text: f.note || '' });
    const markers = String(f.note || '').matchAll(
      /\[(reminded|escalated):([^\]]*)\]/g);
    for (const mk of markers) {
      push({ ...base, at: Number.isFinite(Date.parse(mk[2]))
          ? new Date(mk[2]).toISOString() : null,
        kind: 'followup',
        label: mk[1] === 'reminded' ? 'Follow-up reminded' : 'Follow-up escalated to admin',
        text: '' });
    }
    if (f.done) {
      push({ ...base, at: f.done_at || null, kind: 'followup',
        label: f.done_at ? 'Follow-up done' : 'Follow-up done (time not recorded)',
        text: f.note || '' });
    } else {
      push({ ...base, at: f.time, kind: 'followup',
        label: 'Follow-up pending (due)', text: f.note || '' });
    }
  }
  for (const c of data.carts || []) {
    if (!c.agent_note) continue;
    push({ at: c.updated_at || c.created_at, kind: 'note',
      agent: c.agent, customer: c.customer_name || c.name || 'Customer',
      identity: c.phone, label: 'Abandoned-cart agent note',
      text: c.agent_note });
  }
  for (const a of data.audit || []) {
    if (a.action === 'kiara_test_chat') {
      push({ at: a.created_at, kind: 'test', agent: '',
        customer: 'Kiara test (preview)', identity: '',
        channel: 'Preview', label: 'Kiara test chat — preview only, nothing sent',
        text: (a.detail && a.detail.preview) || '', test: true });
    } else if (!agent || agent === '__unassigned' ||
        String((a.detail && a.detail.agent) || '') === agent) {
      // Audit rows are admin context; when filtering by one agent,
      // only rows explicitly tagged with that agent are kept.
      if (!customer) {
        push({ at: a.created_at, kind: 'audit', agent: agent || '',
          customer: a.table_name || 'System', identity: '',
          channel: 'System',
          label: 'Audit: ' + a.action + ' by ' + (a.actor_role || 'System'),
          text: a.record_id ? ('Record ' + a.record_id) : '' });
      }
    }
  }
  items.sort((x, y) => String(y.at || '').localeCompare(String(x.at || '')));
  return items;
}

export async function activityHandler(req, res, session) {
  if (req.method === 'POST') {
    // Recorded Kiara test preview: clearly labelled, sends nothing.
    const preview = 'Customer: "Hoodie price?" · Kiara: "Hello! I am ' +
      'Kiara from Print Well Co. Hoodie price depends on quantity — ' +
      'how many pieces do you need?"';
    await audit(req, session, 'kiara_test_chat', 'crm_chats', null,
      { preview, sent: false });
    return res.status(200).json({ ok: true, test: true, sent: false,
      label: 'Kiara test chat — preview only, nothing was sent to any customer.',
      preview });
  }
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed.' });
  }
  const q = req.query || {};
  const [leads, followups, chats, messages, auditRows, carts] =
    await Promise.all([
      fetchAll('crm_leads', 'id,name,phone,agent,notes,status,value,lead_date,created_at'),
      fetchAll('crm_followups', 'id,name,phone,note,agent,time,done,created_at,done_at'),
      fetchAll('crm_chats', 'id,name,phone,agent,status,updated_at,created_at'),
      fetchAll('crm_messages', 'id,phone,sender,body,text,agent,created_at'),
      fetchAll('crm_audit_log', 'id,actor_email,actor_role,action,table_name,record_id,detail,created_at', 2000),
      fetchAll('crm_abandoned_carts', 'id,customer_name,phone,agent,agent_note,updated_at,created_at'),
    ]);
  // done_at may not exist before sql/007: follow-ups retry without it.
  // Every fetch error (incl. carts pre-sql/006) is SURFACED (errors list + UI warning),
  // never silently shown as an empty timeline.
  const errors = [];
  for (const [name, part] of [['leads', leads], ['chats', chats],
      ['messages', messages], ['audit', auditRows], ['carts', carts]]) {
    if (part.error) errors.push(name);
  }
  const data = { leads: leads.rows, followups: followups.rows,
    chats: chats.rows, messages: messages.rows,
    audit: auditRows.rows, carts: carts.error ? [] : carts.rows };
  if (followups.error) {
    const retry = await fetchAll('crm_followups',
      'id,name,phone,note,agent,time,done,created_at');
    data.followups = retry.rows;
    if (retry.error) errors.push('followups');
  }
  const items = buildTimeline(data, {
    agent: q.agent, customer: q.customer, from: q.from, to: q.to });
  const limit = Math.min(1000, Math.max(1, Number(q.limit) || 500));
  return res.status(200).json({ ok: true, total: items.length,
    errors, partial: errors.length > 0,
    truncated: !!(leads.truncated || messages.truncated ||
      followups.truncated || chats.truncated),
    items: items.slice(0, limit) });
}

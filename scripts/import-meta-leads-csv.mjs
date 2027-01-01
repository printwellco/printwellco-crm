// Fallback import for Meta leads downloaded as CSV from Ads Manager /
// Leads Center (use only if the Graph backfill route is blocked).
// Usage:
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/import-meta-leads-csv.mjs leads.csv
// Dedupe: Meta lead id column (id / lead_id) -> crm_leads.source_lead_id UNIQUE.
// Phone numbers are masked in output. Re-running the same file inserts nothing twice.
import fs from 'node:fs';

const base = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
const file = process.argv[2];
if (!base || !key || !file) {
  console.error('Usage: SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node import-meta-leads-csv.mjs <file.csv>');
  process.exit(1);
}
const H = { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Prefer: 'return=representation,resolution=ignore-duplicates' };

function parseCsv(text) {
  const rows = []; let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(v => v.trim()));
}

const rows = parseCsv(fs.readFileSync(file, 'utf8'));
const header = rows[0].map(h => h.trim().toLowerCase());
const idx = name => header.indexOf(name);
const pick = (r, names) => { for (const n of names) { const i = idx(n); if (i >= 0 && r[i]) return r[i].trim(); } return ''; };

// Round-robin across Agents (same rotation as live Meta import), starting
// after the agent on the most recent auto-assigned lead. The old version
// dumped every CSV lead on the first agent.
const ur = await fetch(base + '/rest/v1/crm_users?select=name,role&order=id.asc', { headers: H });
const users = ur.ok ? await ur.json() : [];
const agents = users.filter(u => u.role === 'Agent').map(u => u.name);
const fallbackAgent = (users.find(u => u.role === 'Admin') || {}).name || '';
let agentIdx = 0;
if (agents.length > 1) {
  const lr = await fetch(base + '/rest/v1/crm_leads?select=agent&created_by=eq.meta&order=id.desc&limit=1', { headers: H });
  const last = lr.ok ? await lr.json() : [];
  const i = last.length ? agents.indexOf(last[0].agent) : -1;
  if (i >= 0) agentIdx = (i + 1) % agents.length;
}
const nextAgent = () => agents.length ? agents[agentIdx++ % agents.length] : fallbackAgent;

let inserted = 0, duplicates = 0, failed = 0;
for (const r of rows.slice(1)) {
  const leadId = pick(r, ['id', 'lead_id', 'leadgen_id']).replace(/^l:/, '');
  const known = ['id', 'lead_id', 'leadgen_id', 'created_time', 'full_name', 'name', 'phone_number', 'whatsapp_number', 'email', 'platform', 'campaign_name', 'form_name', 'form_id', 'ad_name'];
  const extras = header.map((h, i) => [h, (r[i] || '').trim()])
    .filter(([h, v]) => v && !known.includes(h))
    .map(([h, v]) => h.replace(/_/g, ' ') + ': ' + v);
  const phoneRaw = pick(r, ['phone_number', 'whatsapp_number']);
  const digits = phoneRaw.replace(/\D/g, '');
  const row = {
    name: pick(r, ['full_name', 'name']),
    phone: digits.length === 10 ? '+91' + digits : (digits ? '+' + digits : phoneRaw),
    email: pick(r, ['email']),
    platform: pick(r, ['platform']),
    campaign: pick(r, ['campaign_name']),
    // Store the form ID (live Graph import does the same) so form counts
    // match; the hoodie export carries only the form name.
    form: pick(r, ['form_id']) ||
      (pick(r, ['form_name']).includes('Staff Hoodies') ? '4274969532802667' : pick(r, ['form_name'])),
    requirement: extras.join(' | '),
    notes: 'Meta Instant Form lead ' + leadId + ' (CSV import)',
    source: 'Meta', created_by: 'meta', status: 'New', agent: nextAgent(),
    lead_date: (pick(r, ['created_time']) || new Date().toISOString()).slice(0, 10),
    source_lead_id: leadId || null,
  };
  const res = await fetch(base + '/rest/v1/crm_leads?on_conflict=source_lead_id', {
    method: 'POST', headers: H, body: JSON.stringify(row),
  });
  if (!res.ok) { failed++; console.error('Lead ' + leadId + ' failed: HTTP ' + res.status); continue; }
  const body = await res.json().catch(() => []);
  if (Array.isArray(body) && body.length) {
    inserted++;
    // First-response follow-up, same as live import (15 minutes).
    await fetch(base + '/rest/v1/crm_followups', { method: 'POST', headers: H, body: JSON.stringify({
      name: row.name + ' (' + row.phone + ')', phone: row.phone, agent: row.agent,
      time: new Date(Date.now() + 15 * 60 * 1000).toISOString(), done: false,
      note: 'New Meta lead: ' + (row.requirement || row.campaign || 'Instant Form enquiry'),
    }) });
  } else duplicates++;
}
console.log(JSON.stringify({ rows: rows.length - 1, inserted, duplicates, failed, agents }));
if (failed) process.exit(1);

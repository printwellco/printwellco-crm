// Shared Meta lead import: used by the leadgen webhook and the admin backfill.
// Dedupe key is the Meta leadgen id (crm_leads.source_lead_id, UNIQUE).
import { sb, maskPhone } from './_lib.js';

export function normalizePhone(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length === 10) return '+91' + d;
  if (d.length === 12 && d.startsWith('91')) return '+' + d;
  if (d.length > 10) return '+' + d;
  return String(raw || '').trim();
}

// Round-robin assignment across agents (lowest id first, so Jasmeet gets the
// first lead; the next lead goes to the next agent, and so on). The rotation
// point is the agent on the most recent AUTO-assigned lead of ANY source
// (Meta form, WhatsApp, Facebook, Instagram — all created_by='meta'), so a
// run of chat leads rotates too instead of all landing on one agent until a
// Meta lead arrives. Manual/agent-entered leads do not move the rotation.
// Survives restarts; sequential inserts rotate one by one. With a single
// agent every lead still goes to that agent; with none, the admin takes it.
export async function pickAgent() {
  const r = await sb('crm_users?select=name,role&order=id.asc');
  const users = Array.isArray(r.body) ? r.body : [];
  const agents = users.filter(u => u.role === 'Agent');
  if (!agents.length) {
    const admin = users.find(u => u.role === 'Admin');
    return admin ? admin.name : '';
  }
  if (agents.length === 1) return agents[0].name;
  const last = await sb('crm_leads?select=agent,source,created_by&order=id.desc&limit=50');
  const AUTO_SOURCES = ['Meta', 'WhatsApp', 'Facebook', 'Instagram'];
  const lastRow = (Array.isArray(last.body) ? last.body : [])
    .find(l => l.created_by === 'meta' || AUTO_SOURCES.includes(l.source));
  const lastAgent = lastRow ? lastRow.agent : null;
  const idx = agents.findIndex(u => u.name === lastAgent);
  return agents[(idx + 1) % agents.length].name; // idx -1 (none/unknown) -> first agent
}

const KNOWN = ['full_name', 'name', 'phone_number', 'whatsapp_number', 'email', 'street_address'];

export async function importMetaLead(lead) {
  // lead: Graph API object {id, created_time, platform, campaign_name, form_id, field_data[]}
  const f = {};
  for (const x of lead.field_data || []) f[x.name] = (x.values || [])[0] || '';
  const extras = Object.entries(f)
    .filter(([k, v]) => !KNOWN.includes(k) && v)
    .map(([k, v]) => k.replace(/_/g, ' ') + ': ' + v);
  const row = {
    name: f.full_name || f.name || '',
    phone: normalizePhone(f.phone_number || f.whatsapp_number || ''),
    email: f.email || '',
    address: f.street_address || '',
    platform: lead.platform || '',
    campaign: lead.campaign_name || '',
    form: lead.form_id || '',
    requirement: extras.join(' | '),
    notes: 'Meta Instant Form lead ' + lead.id,
    source: 'Meta',
    created_by: 'meta', // server-set; qualifies for echo credit (webhook.js)
    status: 'New',
    agent: await pickAgent(),
    lead_date: (lead.created_time || new Date().toISOString()).slice(0, 10),
    source_lead_id: String(lead.id),
  };
  // Insert; on unique conflict (duplicate webhook/backfill) report duplicate.
  const r = await sb('crm_leads?on_conflict=source_lead_id', {
    method: 'POST',
    headers: { Prefer: 'return=representation,resolution=ignore-duplicates' },
    body: JSON.stringify(row),
  });
  if (!r.ok) return { ok: false, status: r.status, phone: maskPhone(row.phone) };
  const inserted = Array.isArray(r.body) && r.body.length > 0;
  if (inserted) {
    // First-response follow-up so the lead is never left without a reminder.
    const due = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    await sb('crm_followups', {
      method: 'POST',
      body: JSON.stringify({
        name: row.name + ' (' + row.phone + ')', phone: row.phone,
        agent: row.agent, time: due, done: false,
        note: 'New Meta lead: ' + (row.requirement || row.campaign || 'Instant Form enquiry'),
      }),
    });
  }
  return { ok: true, inserted, duplicate: !inserted, phone: maskPhone(row.phone), agent: row.agent };
}

export async function fetchGraphLead(leadgenId) {
  const token = process.env.PAGE_ACCESS_TOKEN;
  if (!token) return null;
  const fields = 'id,created_time,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,form_id,platform,is_organic,field_data';
  const r = await fetch('https://graph.facebook.com/v21.0/' + encodeURIComponent(leadgenId) +
    '?fields=' + fields, { headers: { Authorization: 'Bearer ' + token } });
  if (!r.ok) return null;
  return r.json();
}

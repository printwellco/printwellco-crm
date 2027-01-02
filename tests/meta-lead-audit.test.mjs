// Meta lead sync audit (2 Jan 2027): multi-form auto-sync config,
// Page-id alias subscribe, generic campaign row, opt-in/Kiara gates.
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; };

const { configuredLeadFormIds } = await import('../api/meta-backfill.js');
ok(JSON.stringify(configuredLeadFormIds({})) === '["4274969532802667"]',
  'default auto-sync form is the hoodie form');
ok(JSON.stringify(configuredLeadFormIds(
  { META_LEAD_FORM_IDS: '4274969532802667, 123456789012345 ,bad,123456789012345' }))
  === '["4274969532802667","123456789012345"]',
  'env forms parsed, invalid dropped, deduped');
ok(configuredLeadFormIds({ META_LEAD_FORM_IDS:
  Array.from({ length: 15 }, (_, i) => String(100000000000000 + i)).join(',') }).length === 10,
  'auto-sync forms capped at 10');

const backfill = read('../api/meta-backfill.js');
ok(backfill.includes('configuredLeadFormIds()') && backfill.includes('forms_synced'),
  'auto-sync pulls every configured form');
ok(backfill.includes('syncLeadCampaigns(leads)'),
  'generic campaign row synced for new campaigns');
ok(!backfill.includes('sendMyOperatorWhatsApp') && !backfill.includes('/chat/messages'),
  'lead import never messages the customer (form submit is not WhatsApp opt-in)');

const sub = read('../api/subscribe-page.js');
ok(sub.includes('pageIdCandidates(page)') && sub.includes('encodeURIComponent(p.id)'),
  'subscribe matches profile/real Page id alias, subscribes real id');
ok(sub.includes('leadgen,messages,messaging_postbacks'),
  'page subscription includes leadgen');

const leadgen = read('../api/leadgen.js');
ok(leadgen.includes('timingSafeEqual') && leadgen.includes('bad signature'),
  'leadgen webhook signature fail-closed');
const lead = read('../api/_lead.js');
ok(lead.includes("on_conflict=source_lead_id") && lead.includes('pickAgent'),
  'dedupe on source_lead_id + agent assignment on import');
ok(lead.includes('15 * 60 * 1000'), 'first-response follow-up at +15 min');

const wa = read('../api/_myoperator-whatsapp.js');
ok(wa.includes("MYOPERATOR_WHATSAPP_KIARA_ENABLED") && wa.includes("=== '1'"),
  'Kiara via MyOperator dormant unless explicitly enabled');

console.log('meta-lead-audit: ' + n + ' assertions PASS');

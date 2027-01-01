// Meta campaigns backend: seed floors, clicks unknown, insights parsing,
// WhatsApp status (no numbers), agent campaigns-export approval rules.
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-at-least-32-chars-long!!';
const { hoodieCampaignPatch, HOODIE_CAMPAIGN } = await import('../api/meta-backfill.js');
const { parseCampaignInsights } = await import('../api/_lead.js');

// Seed: verified 31 Dec impressions/reach, clicks unknown (absent patch)
let patch = hoodieCampaignPatch(null, 16, null);
assert.equal(patch.views, 605); assert.equal(patch.reach, 531);
assert.equal(patch.spent, 403.85); assert.equal(patch.clicks, undefined);
assert.equal(HOODIE_CAMPAIGN.views, 605); assert.equal(HOODIE_CAMPAIGN.reach, 531);
// Existing higher values never lowered; clicks untouched without insights
patch = hoodieCampaignPatch({ views: 900, reach: 800, spent: 500, clicks: 7 }, 16, null);
assert.equal(patch.views, undefined); assert.equal(patch.clicks, undefined);
// Existing zero row raised to seed floor
patch = hoodieCampaignPatch({ views: 0, reach: 0, spent: 403.85, clicks: 0 }, 16, null);
assert.equal(patch.views, 605); assert.equal(patch.reach, 531); assert.equal(patch.clicks, undefined);
// Graph insights: real clicks/spend/views win when higher
patch = hoodieCampaignPatch({ views: 605, reach: 531, spent: 403.85, clicks: 0 }, 16,
  { views: 700, reach: 600, clicks: 42, spent: 410.5 });
assert.deepEqual([patch.views, patch.reach, patch.clicks, patch.spent], [700, 600, 42, 410.5]);

// Insights parsing: exact campaign match only, numeric coercion
const body = { data: [
  { campaign_name: 'Other', impressions: '9999', reach: '9', clicks: '9', spend: '9' },
  { campaign_name: HOODIE_CAMPAIGN.name, impressions: '700', reach: '600', clicks: '42', spend: '410.50' },
]};
assert.deepEqual(parseCampaignInsights(body, HOODIE_CAMPAIGN.name),
  { views: 700, reach: 600, clicks: 42, spent: 410.5 });
assert.equal(parseCampaignInsights(body, 'Missing'), null);
assert.equal(parseCampaignInsights(null, HOODIE_CAMPAIGN.name), null);

// Source guards: insights on auto sync + error surfaced; no numbers shown
const mb = readFileSync(new URL('../api/meta-backfill.js', import.meta.url), 'utf8');
assert.ok(mb.includes('fetchCampaignInsights(HOODIE_CAMPAIGN.name)'), 'insights fetch wired');
assert.ok(mb.includes('insights_error') && mb.includes('insights_hint'), 'insights error surfaced');
const rep = readFileSync(new URL('../api/_reports.js', import.meta.url), 'utf8');
assert.ok(rep.includes("['leads', 'campaigns']"), 'agent may request campaigns with approval');
assert.ok(rep.includes('target.reportType'), 'download type must match approved request');
const health = readFileSync(new URL('../api/health.js', import.meta.url), 'utf8');
assert.ok(health.includes('official_number') && health.includes('not-displayed'));
for (const src of [mb, rep, health]) {
  assert.ok(!/\b\d{10}\b/.test(src.replace(/4065868013678941|4274969532802667/g,'')), 'no 10-digit phone number in code');
}
assert.ok(rep.includes("(Number(c.clicks)||0)>0?num(c.clicks):''"),
  'Excel clicks blank when unknown, never 0');
console.log('META CAMPAIGNS TESTS PASSED');

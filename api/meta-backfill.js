// Admin-only backfill for Meta Instant Form leads that never reached the CRM
// (for example the 31 Dec "Print Well — Local Staff Hoodies" campaign leads).
// POST /api/meta-backfill {form_id:"..."}  -> imports that form's leads
// POST /api/meta-backfill {leadgen_ids:["...","..."]} -> imports listed leads
// POST /api/meta-backfill?diagnose=1 {form_id:"..."} (or {diagnose:true})
//   -> token type/scopes/expiry, Page match, form access; imports nothing.
// Lead fetches use the Page access token resolved via /me/accounts matching
// META_PAGE_ID (raw PAGE_ACCESS_TOKEN fallback) — a user/system-user token
// used directly on /{form_id}/leads fails HTTP 400. Graph errors are
// returned sanitized (code/subcode/type/message + hint, never token/PII).
// Dedupe on source_lead_id makes re-running safe. Phone numbers are masked
// in the response; full details live only in the CRM behind login.
//
// CSV fallback (Graph blocked: Page not in the token portfolio / no Leads
// Access grant, and no password may be re-asked): POST {csv_leads:[{id,
// created_time, full_name, phone_number, platform, campaign_name, form_name,
// business_type, staff, need, area}]} imports rows exported from Leads
// Center for the hoodie form. Auth is an Admin session OR machine auth
// (Bearer CRON_SECRET / x-cron-secret, same fail-closed timing-safe pattern
// as api/_shopify-sync.js). Machine auth works for csv_leads plus hoodie-form auto/status —
// Graph fetch/diagnose/manual import still need an Admin session, and a
// csv_leads request mixed with form_id/leadgen_ids/diagnose/auto is rejected
// so the machine secret can never reach Graph. Rows are field-allowlisted
// and validated before any write, then imported through the same
// importMetaLead path as Graph leads (source_lead_id dedupe, round-robin
// agent assignment, 15-minute follow-up), so re-running inserts nothing.
import crypto from 'node:crypto';
import { readSession, rateLimited, tooMany, audit, sb } from './_lib.js';
import {
  resolvePageAccessToken, fetchGraphLeadDetailed, fetchFormLeads,
  diagnoseMetaLeadAccess, importMetaLead, normalizePhone,
  fetchCampaignInsights,
} from './_lead.js';

const HOODIE_FORM_ID = '4274969532802667';
// Forms the 30s auto-sync pulls. A NEW campaign form must be added here
// via META_LEAD_FORM_IDS (comma list) in Vercel — until then its leads
// arrive only via the leadgen webhook or a manual admin import. The
// hoodie form stays the default so existing behaviour never regresses.
export function configuredLeadFormIds(env = process.env) {
  const ids = String(env.META_LEAD_FORM_IDS || '').split(',')
    .map(x => x.trim()).filter(x => /^\d{5,25}$/.test(x));
  return [...new Set(ids.length ? ids : [HOODIE_FORM_ID])].slice(0, 10);
}
// Hoodie lead-form campaign (31 Dec 2026, paused 1 Jan 2027): its leads
// reached crm_leads but no crm_campaigns row was ever created, so the
// campaign pivot / Meta graphs (which read crm_campaigns) hid it behind
// old high-spend campaigns. syncHoodieCampaign() below upserts that row
// idempotently (dedupe by campaign name, case-insensitive) after every
// hoodie lead import — CSV, manual backfill and 30s auto-sync alike.
// Known Ads Manager facts: spend Rs 403.85, budget Rs 300/day, paused.
// Verified 31 Dec check: impressions 605, reach 531 (seeded as floors,
// labelled in the UI). Clicks were NOT recorded then, so clicks stay
// unknown (0 in DB, shown as \u2014 in UI, CPC \u2014) until Graph insights
// on the 30s auto-sync returns a real click count \u2014 never invented.
// Values are only ever raised to a known floor, never lowered, so a
// later relaunch or a fuller Ads Manager sync is not clobbered.
export const HOODIE_CAMPAIGN = {
  name: 'Print Well \u2014 Local Staff Hoodies \u2014 Lead Form',
  status: 'PAUSED', start_date: '2026-12-31', spent: 403.85, budget: 300,
  views: 605, reach: 531, // verified 31 Dec check
};
// Pure patch builder (tested): seed floors + optional Graph insights.
export function hoodieCampaignPatch(existing, result, insights) {
  const patch = { result: String(result) };
  const floor = (field, seed) => {
    const cur = Number(existing && existing[field]) || 0;
    const ins = insights && Number.isFinite(Number(insights[field]))
      ? Number(insights[field]) : null;
    const next = Math.max(cur, seed || 0, ins || 0);
    if (!existing || next > cur) patch[field] = next;
  };
  floor('views', HOODIE_CAMPAIGN.views);
  floor('reach', HOODIE_CAMPAIGN.reach);
  floor('spent', HOODIE_CAMPAIGN.spent);
  // Clicks: only a real Graph insights value may set them.
  if (insights && Number.isFinite(Number(insights.clicks))) {
    const cur = Number(existing && existing.clicks) || 0;
    if (!existing || Number(insights.clicks) > cur) patch.clicks = Number(insights.clicks);
  }
  return patch;
}
async function syncHoodieCampaign(insightsResult) {
  try {
    const leadsR = await sb('crm_leads?select=form,campaign&limit=1000&order=id.desc');
    if (!leadsR.ok || !Array.isArray(leadsR.body)) return { ok: false };
    const count = leadsR.body.filter(x =>
      String(x.form || '') === HOODIE_FORM_ID ||
      String(x.campaign || '').trim().toLowerCase() === HOODIE_CAMPAIGN.name.toLowerCase()).length;
    if (!count) return { ok: true, skipped: true };
    const campR = await sb('crm_campaigns?select=id,name,spent,result,views,reach,clicks&limit=1000');
    if (!campR.ok || !Array.isArray(campR.body)) return { ok: false };
    const existing = campR.body.find(c =>
      String(c.name || '').trim().toLowerCase() === HOODIE_CAMPAIGN.name.toLowerCase());
    const result = Math.max(count, parseFloat(existing && existing.result) || 0);
    const insights = insightsResult && insightsResult.ok ? insightsResult.insights : null;
    const insightsMeta = insightsResult ? {
      insights_ok: !!insightsResult.ok,
      ...(insightsResult.ok ? { insights } : {
        insights_error: insightsResult.graph_error, insights_hint: insightsResult.hint }),
    } : {};
    if (existing) {
      const patch = hoodieCampaignPatch(existing, result, insights);
      const r = await sb('crm_campaigns?id=eq.' + encodeURIComponent(existing.id),
        { method: 'PATCH', body: JSON.stringify(patch) });
      return { ok: r.ok, updated: r.ok, result, ...insightsMeta };
    }
    const patch = hoodieCampaignPatch(null, result, insights);
    const r = await sb('crm_campaigns', { method: 'POST', body: JSON.stringify({
      name: HOODIE_CAMPAIGN.name, status: HOODIE_CAMPAIGN.status,
      start_date: HOODIE_CAMPAIGN.start_date, budget: HOODIE_CAMPAIGN.budget,
      views: patch.views, reach: patch.reach,
      clicks: patch.clicks || 0, spent: patch.spent, result: String(result),
    }) });
    return { ok: r.ok, inserted: r.ok, result, ...insightsMeta };
  } catch { return { ok: false }; } // never fail a lead import over campaign sync
}
// Generic campaign row for any non-hoodie Meta campaign: without it a
// new campaign's leads land in crm_leads but stay invisible in the
// campaign pivot/graphs. Result = CRM lead count for that campaign
// name; spend/views/clicks stay 0/unknown until Ads insights sync —
// never invented. Hoodie keeps its seeded sync above.
export async function syncLeadCampaigns(leads) {
  const names = [...new Set((leads || [])
    .map(l => String(l.campaign_name || '').trim()).filter(Boolean)
    .filter(n => n.toLowerCase() !== HOODIE_CAMPAIGN.name.toLowerCase()))];
  if (!names.length) return { ok: true, campaigns: 0 };
  try {
    const [leadsR, campR] = await Promise.all([
      sb('crm_leads?select=campaign&limit=2000&order=id.desc'),
      sb('crm_campaigns?select=id,name,result&limit=1000'),
    ]);
    if (!leadsR.ok || !campR.ok) return { ok: false };
    let done = 0;
    for (const name of names) {
      const count = (leadsR.body || []).filter(x =>
        String(x.campaign || '').trim().toLowerCase() === name.toLowerCase()).length;
      const existing = (campR.body || []).find(c =>
        String(c.name || '').trim().toLowerCase() === name.toLowerCase());
      const result = String(Math.max(count, parseFloat(existing && existing.result) || 0));
      const r = existing
        ? await sb('crm_campaigns?id=eq.' + encodeURIComponent(existing.id),
            { method: 'PATCH', body: JSON.stringify({ result }) })
        : await sb('crm_campaigns', { method: 'POST', body: JSON.stringify({
            name, status: 'ACTIVE', start_date: new Date().toISOString().slice(0, 10),
            budget: 0, views: 0, reach: 0, clicks: 0, spent: 0, result }) });
      if (r.ok) done++;
    }
    return { ok: done === names.length, campaigns: done };
  } catch { return { ok: false }; }
}
const CSV_MAX_ROWS = 100;
// Allowlisted CSV columns with length caps; anything else in a row is
// dropped and never reaches the database.
const CSV_CAPS = {
  created_time: 40, full_name: 120, phone_number: 20, platform: 30,
  campaign_name: 200, form_name: 200, business_type: 120, staff: 60,
  need: 200, area: 120,
};

function secretMatches(given, expected) {
  if (!given || !expected) return false;
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function machineAuthorized(req) {
  const expected = process.env.CRON_SECRET || '';
  if (expected.length < 16) return false; // fail closed: unset/short secret
  const bearer = String((req.headers && req.headers.authorization) || '');
  const token = bearer.startsWith('Bearer ') ? bearer.slice(7) : '';
  return secretMatches(token, expected) ||
    secretMatches(req.headers && req.headers['x-cron-secret'], expected);
}

// One CSV row -> Graph-like lead for importMetaLead, or null when invalid.
// business_type/staff/need/area ride in field_data so importMetaLead folds
// them into the lead requirement exactly like a Graph form answer.
function cleanCsvLead(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = String(raw.id == null ? '' : raw.id).trim();
  if (!/^\d{5,25}$/.test(id)) return null;
  const out = {};
  for (const [field, cap] of Object.entries(CSV_CAPS)) {
    const v = raw[field];
    if (v === null || v === undefined) { out[field] = ''; continue; }
    if (typeof v !== 'string' && typeof v !== 'number') return null;
    const s = String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    if (s.length > cap) return null;
    out[field] = s;
  }
  if (!out.full_name) return null;
  // Phone must normalize to a full +91 number (10 digits, or 12 with 91);
  // anything else is rejected rather than stored half-formed.
  const digits = out.phone_number.replace(/\D/g, '');
  const phone = (digits.length === 10 || (digits.length === 12 && digits.startsWith('91')))
    ? normalizePhone(out.phone_number) : '';
  if (!/^\+91\d{10}$/.test(phone)) return null;
  let createdTime = out.created_time;
  if (createdTime) {
    const t = Date.parse(createdTime);
    if (!Number.isFinite(t) || t < Date.parse('2020-01-01') ||
        t > Date.now() + 24 * 60 * 60 * 1000) return null;
    createdTime = new Date(t).toISOString();
  }
  const field = (name, value) => ({ name, values: [value] });
  return {
    id,
    created_time: createdTime || new Date().toISOString(),
    platform: out.platform,
    campaign_name: out.campaign_name,
    form_id: HOODIE_FORM_ID,
    field_data: [
      field('full_name', out.full_name),
      field('phone_number', phone),
      field('business_type', out.business_type),
      field('staff', out.staff),
      field('need', out.need),
      field('area', out.area),
    ],
  };
}

async function handleCsvImport(req, res, session, body) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed.' });
  }
  // Rate-limit before auth so secret guessing is throttled too.
  if (rateLimited(req, 'meta-csv-import', 30, 60 * 60 * 1000)) return tooMany(res);
  const admin = !!session && session.role === 'Admin' && !session.preview;
  const machine = !admin && machineAuthorized(req);
  if (!admin && !machine) {
    return session
      ? res.status(403).json({ error: 'Admin access required.' })
      : res.status(401).json({ error: 'Not signed in.' });
  }
  const query = req.query || {};
  if (body.diagnose === true || query.diagnose === '1' || query.diagnose === 'true' ||
      body.auto === true || body.form_id || body.leadgen_ids) {
    return res.status(400).json({ error: 'csv_leads cannot be combined with Graph import or diagnose.' });
  }
  const rows = body.csv_leads;
  if (!Array.isArray(rows) || !rows.length || rows.length > CSV_MAX_ROWS) {
    return res.status(400).json({ error: 'csv_leads must be an array of 1 to ' + CSV_MAX_ROWS + ' leads.' });
  }
  // Validate every row before any write: one bad row rejects the batch.
  const leads = [];
  for (let i = 0; i < rows.length; i++) {
    const lead = cleanCsvLead(rows[i]);
    if (!lead) return res.status(400).json({ error: 'Invalid csv_leads row at index ' + i + '.' });
    leads.push(lead);
  }
  let inserted = 0, duplicates = 0, failed = 0;
  const detail = [];
  for (const lead of leads) {
    let r;
    try { r = await importMetaLead(lead); }
    catch { r = { ok: false, phone: '******' }; } // DB throw: count, keep going, dedupe-safe re-run
    if (!r.ok) failed++;
    else if (r.inserted) inserted++;
    else duplicates++;
    detail.push({
      leadgen_id: String(lead.id), inserted: !!r.inserted,
      duplicate: !!r.duplicate, phone: r.phone,
      ...(r.inserted && r.agent ? { agent: r.agent } : {}),
    });
  }
  const campaignSync = await syncHoodieCampaign();
  await audit(req, admin ? session : { email: 'csv-import', role: 'System' },
    'meta_csv_import', 'crm_leads', HOODIE_FORM_ID, {
      found: leads.length, inserted, duplicates, failed,
      source: 'csv', auth: admin ? 'admin' : 'machine',
    });
  return res.status(200).json({
    ok: true, csv: true, found: leads.length, inserted, duplicates, failed, detail,
    campaign_sync: campaignSync,
  });
}

export default async function handler(req, res) {
  const body = req.body || {};
  const session = readSession(req);
  // Admin never holds leads (Tarun 2 Jan): machine/admin route unassigns
  // every lead/chat currently assigned to an Admin user. Idempotent.
  if (body.unassign_admin === true) {
    const admin = !!session && session.role === 'Admin' && !session.preview;
    if (!admin && !machineAuthorized(req)) {
      return session ? res.status(403).json({ error: 'Admin access required.' })
                     : res.status(401).json({ error: 'Not signed in.' });
    }
    const usersR = await sb('crm_users?select=name,role&limit=200');
    const admins = (Array.isArray(usersR.body) ? usersR.body : [])
      .filter(u => u.role === 'Admin').map(u => String(u.name || '').trim()).filter(Boolean);
    const counts = { leads: 0, chats: 0, admins: admins.length };
    for (const name of admins) {
      const enc = encodeURIComponent(name);
      for (const [key, path] of [['leads', 'crm_leads?agent=eq.' + enc],
                                 ['chats', 'crm_chats?agent=eq.' + enc]]) {
        const r = await sb(path, { method: 'PATCH', body: JSON.stringify({ agent: '' }) });
        if (r.ok && Array.isArray(r.body)) counts[key] += r.body.length;
      }
    }
    const un = await sb("crm_leads?select=id&agent=eq.&limit=2000");
    counts.unassigned_leads = Array.isArray(un.body) ? un.body.length : null;
    await audit(req, admin ? session : { email: 'unassign-admin', role: 'System' },
      'unassign_admin_leads', 'crm_leads', null, counts);
    return res.status(200).json({ ok: true, ...counts });
  }
  if (Object.prototype.hasOwnProperty.call(body, 'csv_leads')) {
    return handleCsvImport(req, res, session, body);
  }
  // Machine caller (external scheduler): 30s in-CRM auto-sync only runs
  // while a signed-in CRM tab is open+visible, so leads stalled otherwise.
  // Scheduler may POST {auto:true,form_id} or {status:true,form_id} with
  // CRON_SECRET for the hoodie form ONLY; manual/diagnose stay Admin-only.
  const statusReq = body.status === true &&
    (!body.form_id || String(body.form_id) === HOODIE_FORM_ID) &&
    body.diagnose !== true && !(Array.isArray(body.leadgen_ids) && body.leadgen_ids.length);
  const autoReq = body.auto === true &&
    (!body.form_id || configuredLeadFormIds().includes(String(body.form_id))) &&
    body.diagnose !== true && !(Array.isArray(body.leadgen_ids) && body.leadgen_ids.length);
  let cron = false;
  if (!session && (autoReq || statusReq) && machineAuthorized(req)) cron = true;
  const effSession = session || (cron ? { uid: 'cron', email: 'meta-auto-cron', role: 'System' } : null);
  if (!effSession) return res.status(401).json({ error: 'Not signed in.' });
  // Auto-sync (Tarun 2 Jan: Meta leads every 30s): signed-in CRM polls this
  // for the hoodie lead form only; server throttles Graph pulls to 25s and
  // dedupe makes repeats safe. Manual import/diagnose stay Admin-only.
  const auto = body.auto === true &&
    (!body.form_id || configuredLeadFormIds().includes(String(body.form_id))) &&
    body.diagnose !== true && !(req.query && (req.query.diagnose === '1' || req.query.diagnose === 'true')) &&
    !(Array.isArray(body.leadgen_ids) && body.leadgen_ids.length);
  if ((auto || statusReq) && effSession.preview) return res.status(403).json({ error: 'Not available in preview.' });
  if (!auto && !statusReq && (effSession.role !== 'Admin' || effSession.preview)) return res.status(403).json({ error: 'Admin access required.' });
  if (statusReq && !cron && effSession.role !== 'Admin') return res.status(403).json({ error: 'Admin access required.' });
  const query = req.query || {};
  const diagnose = body.diagnose === true || query.diagnose === '1' || query.diagnose === 'true';
  if (req.method !== 'POST' && !(diagnose && req.method === 'GET')) {
    return res.status(405).json({ error: 'Method not allowed.' });
  }
  if (statusReq) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
    if (rateLimited(req, 'meta-status:' + effSession.uid, 30, 60 * 1000)) return tooMany(res);
    const rows = [];
    for (let offset = 0; ; offset += 1000) {
      const r = await sb('crm_leads?select=source_lead_id,form,source&order=id.asc&limit=1000&offset=' + offset);
      if (!r.ok || !Array.isArray(r.body)) return res.status(502).json({ error: 'database query failed' });
      rows.push(...r.body);
      if (r.body.length < 1000) break;
    }
    const formRows = rows.filter(x => String(x.form || '') === HOODIE_FORM_ID ||
      String(x.form || '').includes('Staff Hoodies'));
    return res.status(200).json({
      ok: true, status: true, form_id: HOODIE_FORM_ID,
      crm_form_leads: formRows.length,
      crm_form_lead_ids: formRows.map(x => String(x.source_lead_id || '')).filter(Boolean),
      crm_meta_leads: rows.filter(x => x.source === 'Meta').length,
      crm_leads_total: rows.length,
      graph_configured: !!process.env.PAGE_ACCESS_TOKEN,
    });
  }
  if (auto) {
    if (rateLimited(req, 'meta-auto:' + effSession.uid, cron ? 6 : 4, 60 * 1000)) return tooMany(res);
    if (globalThis.__metaAutoLast && Date.now() - globalThis.__metaAutoLast < 25000) {
      return res.status(200).json({ ok: true, auto: true, throttled: true, inserted: 0 });
    }
    globalThis.__metaAutoLast = Date.now();
  } else if (rateLimited(req, (diagnose ? 'meta-diagnose:' : 'meta-backfill:') + effSession.uid,
      diagnose ? 30 : 10, 60 * 60 * 1000)) return tooMany(res);
  if (!process.env.PAGE_ACCESS_TOKEN) {
    return res.status(503).json({ error: 'PAGE_ACCESS_TOKEN is not configured on the server.' });
  }

  if (diagnose) {
    const formId = body.form_id || query.form_id || null;
    if (formId && !/^\d{5,25}$/.test(String(formId))) {
      return res.status(400).json({ error: 'form_id must be numeric.' });
    }
    const diagnostic = await diagnoseMetaLeadAccess(formId);
    await audit(req, effSession, 'meta_diagnose', 'crm_leads', formId, {
      page_matched: diagnostic.page_matched,
      token_source: diagnostic.token_source,
      form_metadata_ok: diagnostic.form ? diagnostic.form.metadata_ok : null,
      form_on_page: diagnostic.form ? diagnostic.form.on_configured_page : null,
      graph_error_code: diagnostic.form && diagnostic.form.metadata_error
        ? diagnostic.form.metadata_error.code : null,
    });
    return res.status(200).json({ ok: true, diagnose: true, diagnostic });
  }

  const { form_id, leadgen_ids } = body;
  // Validate before any Graph call: numeric ids only, hard cap, so the
  // endpoint never fetches arbitrary Graph objects or silently drops ids.
  if (Array.isArray(leadgen_ids) && leadgen_ids.length &&
      (leadgen_ids.length > 100 ||
       leadgen_ids.some(id => !/^\d{5,25}$/.test(String(id))))) {
    return res.status(400).json({ error: 'leadgen_ids must be up to 100 numeric ids.' });
  }
  let leads = [];
  let fetchMeta = {};
  const fetchFailures = [];
  try {
    const resolved = await resolvePageAccessToken();
    fetchMeta = { token_source: resolved.source, page_matched: resolved.page_matched };
    if (Array.isArray(leadgen_ids) && leadgen_ids.length) {
      for (const id of leadgen_ids) {
        const r = await fetchGraphLeadDetailed(id, resolved);
        if (r.lead) leads.push(r.lead);
        else fetchFailures.push({ leadgen_id: String(id), graph_error: r.graph_error, hint: r.hint });
      }
      if (!leads.length && fetchFailures.length) {
        await audit(req, effSession, 'meta_backfill', 'crm_leads', null, {
          found: 0, fetch_failed: fetchFailures.length, ...fetchMeta,
          graph_error_code: fetchFailures[0].graph_error && fetchFailures[0].graph_error.code,
        });
        return res.status(502).json({
          error: 'Meta lead fetch failed (HTTP ' +
            ((fetchFailures[0].graph_error && fetchFailures[0].graph_error.http_status) || 0) + ').',
          graph_error: fetchFailures[0].graph_error,
          hint: fetchFailures[0].hint,
          fetch_failures: fetchFailures,
          ...fetchMeta,
          ...(resolved.accounts_error ? { accounts_error: resolved.accounts_error } : {}),
        });
      }
    } else if (auto || (form_id && /^\d{5,25}$/.test(String(form_id)))) {
      // Auto-sync pulls EVERY configured form (META_LEAD_FORM_IDS), not
      // just the form_id the browser sent — a new campaign form added to
      // env syncs with no code change. Manual import stays single-form.
      const formIds = auto ? configuredLeadFormIds() : [String(form_id)];
      let r = null;
      for (const fid of formIds) {
        const fr = await fetchFormLeads(fid, resolved, auto ? { limit: 25 } : {});
        leads = leads.concat(fr.leads);
        if (!r || (fr.graph_error && !r.graph_error)) r = fr;
        if (fr.incomplete && !fetchMeta.incomplete)
          fetchMeta = { incomplete: true, graph_error: fr.graph_error, hint: fr.hint };
      }
      fetchMeta = { token_source: r.token_source, page_matched: r.page_matched,
        forms_synced: formIds, ...fetchMeta };
      if (r.graph_error && !r.incomplete && !leads.length) {
        // On 30s auto-sync still seed/refresh campaign insights so the
        // Meta Campaigns panel shows verified values + any insights error.
        const campaignSync = auto
          ? await syncHoodieCampaign(await fetchCampaignInsights(HOODIE_CAMPAIGN.name))
          : null;
        await audit(req, effSession, 'meta_backfill', 'crm_leads', String(form_id), {
          found: 0, ...fetchMeta, graph_error_code: r.graph_error.code,
        });
        return res.status(auto ? 200 : 502).json({
          ok: false, auto: !!auto,
          error: 'Meta lead fetch failed (HTTP ' + (r.graph_error.http_status || 0) + ').',
          graph_error: r.graph_error,
          hint: r.hint,
          ...fetchMeta,
          ...(campaignSync ? { campaign_sync: campaignSync } : {}),
          ...(r.accounts_error ? { accounts_error: r.accounts_error } : {}),
        });
      }
      if (r.incomplete) {
        // Import what was fetched (dedupe-safe) and surface the error so the
        // admin fixes access and re-runs for the rest.
        fetchMeta = { ...fetchMeta, incomplete: true, graph_error: r.graph_error, hint: r.hint };
      }
    } else {
      return res.status(400).json({ error: 'Provide a numeric form_id or leadgen_ids.' });
    }
  } catch (e) {
    return res.status(502).json({ error: 'Meta lead fetch failed. Try again.' });
  }

  let inserted = 0, duplicates = 0, failed = 0;
  const detail = [];
  for (const lead of leads) {
    let r;
    try { r = await importMetaLead(lead); }
    catch { r = { ok: false, phone: '******' }; } // DB throw: count, keep going, dedupe-safe re-run
    if (!r.ok) failed++;
    else if (r.inserted) inserted++;
    else duplicates++;
    detail.push({ leadgen_id: String(lead.id), inserted: !!r.inserted, duplicate: !!r.duplicate, phone: r.phone });
  }
  const isHoodie = String(form_id || '') === HOODIE_FORM_ID ||
    leads.some(l => String(l.form_id || '') === HOODIE_FORM_ID);
  // Graph insights fetch rides the 30s auto-sync (not manual/CSV imports);
  // its error is surfaced in campaign_sync for the UI, never hidden.
  const campaignSync = isHoodie
    ? await syncHoodieCampaign(auto
        ? await fetchCampaignInsights(HOODIE_CAMPAIGN.name) : null)
    : null;
  const leadCampaignSync = await syncLeadCampaigns(leads);
  await audit(req, effSession, 'meta_backfill', 'crm_leads', form_id ? String(form_id) : null, {
    found: leads.length, inserted, duplicates, failed,
    fetch_failed: fetchFailures.length,
    token_source: fetchMeta.token_source, page_matched: fetchMeta.page_matched,
    incomplete: !!fetchMeta.incomplete,
    graph_error_code: fetchMeta.graph_error ? fetchMeta.graph_error.code : null,
  });
  return res.status(200).json({
    ok: true, found: leads.length, inserted, duplicates, failed, detail,
    ...(campaignSync ? { campaign_sync: campaignSync } : {}),
    lead_campaign_sync: leadCampaignSync,
    ...fetchMeta,
    ...(fetchFailures.length ? { fetch_failures: fetchFailures } : {}),
  });
}

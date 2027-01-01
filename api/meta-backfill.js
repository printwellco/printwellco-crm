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
import { readSession, rateLimited, tooMany, audit } from './_lib.js';
import {
  resolvePageAccessToken, fetchGraphLeadDetailed, fetchFormLeads,
  diagnoseMetaLeadAccess, importMetaLead,
} from './_lead.js';

export default async function handler(req, res) {
  const session = readSession(req);
  if (!session) return res.status(401).json({ error: 'Not signed in.' });
  const body = req.body || {};
  // Auto-sync (Tarun 2 Jan: Meta leads every 30s): signed-in CRM polls this
  // for the hoodie lead form only; server throttles Graph pulls to 25s and
  // dedupe makes repeats safe. Manual import/diagnose stay Admin-only.
  const AUTO_FORM_ID = '4274969532802667';
  const auto = body.auto === true && String(body.form_id || '') === AUTO_FORM_ID &&
    body.diagnose !== true && !(req.query && (req.query.diagnose === '1' || req.query.diagnose === 'true')) &&
    !(Array.isArray(body.leadgen_ids) && body.leadgen_ids.length);
  if (auto && session.preview) return res.status(403).json({ error: 'Not available in preview.' });
  if (!auto && (session.role !== 'Admin' || session.preview)) return res.status(403).json({ error: 'Admin access required.' });
  const query = req.query || {};
  const diagnose = body.diagnose === true || query.diagnose === '1' || query.diagnose === 'true';
  if (req.method !== 'POST' && !(diagnose && req.method === 'GET')) {
    return res.status(405).json({ error: 'Method not allowed.' });
  }
  if (auto) {
    if (rateLimited(req, 'meta-auto:' + session.uid, 4, 60 * 1000)) return tooMany(res);
    if (globalThis.__metaAutoLast && Date.now() - globalThis.__metaAutoLast < 25000) {
      return res.status(200).json({ ok: true, auto: true, throttled: true, inserted: 0 });
    }
    globalThis.__metaAutoLast = Date.now();
  } else if (rateLimited(req, (diagnose ? 'meta-diagnose:' : 'meta-backfill:') + session.uid,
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
    await audit(req, session, 'meta_diagnose', 'crm_leads', formId, {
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
        await audit(req, session, 'meta_backfill', 'crm_leads', null, {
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
    } else if (form_id && /^\d{5,25}$/.test(String(form_id))) {
      const r = await fetchFormLeads(form_id, resolved, auto ? { limit: 25 } : {});
      leads = r.leads;
      fetchMeta = { token_source: r.token_source, page_matched: r.page_matched };
      if (r.graph_error && !r.incomplete) {
        await audit(req, session, 'meta_backfill', 'crm_leads', String(form_id), {
          found: 0, ...fetchMeta, graph_error_code: r.graph_error.code,
        });
        return res.status(auto ? 200 : 502).json({
          ok: false, auto: !!auto,
          error: 'Meta lead fetch failed (HTTP ' + (r.graph_error.http_status || 0) + ').',
          graph_error: r.graph_error,
          hint: r.hint,
          ...fetchMeta,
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
  await audit(req, session, 'meta_backfill', 'crm_leads', form_id ? String(form_id) : null, {
    found: leads.length, inserted, duplicates, failed,
    fetch_failed: fetchFailures.length,
    token_source: fetchMeta.token_source, page_matched: fetchMeta.page_matched,
    incomplete: !!fetchMeta.incomplete,
    graph_error_code: fetchMeta.graph_error ? fetchMeta.graph_error.code : null,
  });
  return res.status(200).json({
    ok: true, found: leads.length, inserted, duplicates, failed, detail,
    ...fetchMeta,
    ...(fetchFailures.length ? { fetch_failures: fetchFailures } : {}),
  });
}

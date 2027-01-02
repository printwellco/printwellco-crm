// Print Well Co. CRM — MyOperator WhatsApp Business API client (server only).
// Underscore file: NOT a Vercel function (12-function cap).
//
// Docs (MyOperator Postman, Whatsapp Business APIs):
//   Base https://publicapi.myoperator.co
//   Auth: Authorization: Bearer MYOPERATOR_WHATSAPP_API_TOKEN
//         X-MYOP-COMPANY-ID: MYOPERATOR_COMPANY_ID
//   POST /chat/messages                 send free text / approved template
//   GET  /chat/phone-numbers?company_id=  discover phone_number_id
//   GET  /chat/templates                list templates (approved check)
//   POST /chat/conversations/{id}/mark-read
//   POST /chat/conversations/{id}/assign
// Incoming messages have NO list/history endpoint: they arrive only via
// MyOperator webhooks (support enablement pending), handled in
// api/_myoperator.js behind the fail-closed X-MyOperator-Secret header.
// Kiara auto-reply over this route stays dormant until (a) a webhook
// event actually arrives AND (b) MYOPERATOR_WHATSAPP_KIARA_ENABLED=1.
// Never run this send path and Meta coexistence sending on the same
// number at once; the chat's recorded source decides the route.
// Tokens are never logged, returned, or stored.

const DEFAULT_BASE = 'https://publicapi.myoperator.co';
const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);
const str = (v) => (v === null || v === undefined ? '' : String(v).trim());

export function myOperatorWhatsAppConfig(env = process.env) {
  const token = str(env.MYOPERATOR_WHATSAPP_API_TOKEN);
  const companyId = str(env.MYOPERATOR_COMPANY_ID);
  let base = str(env.MYOPERATOR_WHATSAPP_BASE_URL) || DEFAULT_BASE;
  // Only an https base is ever used; anything else falls back to the
  // documented host so a bad env value cannot redirect the token.
  if (!/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(base)) base = DEFAULT_BASE;
  return {
    configured: !!(token && companyId),
    token, companyId, base: base.replace(/\/$/, ''),
    phoneNumberId: str(env.MYOPERATOR_WHATSAPP_PHONE_NUMBER_ID),
    kiaraEnabled: str(env.MYOPERATOR_WHATSAPP_KIARA_ENABLED) === '1',
  };
}

async function api(cfg, path, { method = 'GET', body, fetchImpl } = {}) {
  const doFetch = fetchImpl || fetch;
  let r;
  try {
    r = await doFetch(cfg.base + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + cfg.token,
        'X-MYOP-COMPANY-ID': cfg.companyId,
        'Content-Type': 'application/json',
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return { ok: false, status: 0, json: null, errorCode: 'network' };
  }
  const json = await r.json().catch(() => null);
  // Provider can return HTTP 200 with an error body; treat as failure.
  const bodyError = json && (json.status === 'error' || json.success === false ||
    (json.error && !json.data && !json.message_id));
  if (!r.ok || bodyError) {
    const code = (json && (json.error_code || json.code ||
      (json.error && (json.error.code || json.error.error_code)))) ||
      ('http_' + r.status);
    return { ok: false, status: r.status, json, errorCode: String(code).slice(0, 60) };
  }
  return { ok: true, status: r.status, json };
}

// ---- phone_number_id discovery (cached; env override wins) -------------
let phoneIdCache = null; // {value, at}
export function _resetPhoneIdCacheForTests() { phoneIdCache = null; }

function extractPhoneNumbers(json) {
  const lists = [json, json && json.data, json && json.data && json.data.phone_numbers,
    json && json.phone_numbers, json && json.data && json.data.items];
  for (const l of lists) if (Array.isArray(l)) return l;
  return [];
}

export async function resolvePhoneNumberId(deps = {}) {
  const cfg = deps.config || myOperatorWhatsAppConfig(deps.env);
  if (!cfg.configured) return { ok: false, errorCode: 'not_configured' };
  if (cfg.phoneNumberId) return { ok: true, phoneNumberId: cfg.phoneNumberId, source: 'env' };
  const now = Number(deps.now) || Date.now();
  if (phoneIdCache && now - phoneIdCache.at < 10 * 60 * 1000) {
    return { ok: true, phoneNumberId: phoneIdCache.value, source: 'cache' };
  }
  const r = await api(cfg,
    '/chat/phone-numbers?company_id=' + encodeURIComponent(cfg.companyId),
    { fetchImpl: deps.fetchImpl });
  if (!r.ok) return { ok: false, errorCode: r.errorCode };
  const ids = [...new Set(extractPhoneNumbers(r.json)
    .map(n => str(n && (n.phone_number_id || n.id || n.waba_phone_number_id)))
    .filter(Boolean))];
  if (!ids.length) return { ok: false, errorCode: 'no_phone_number' };
  // More than one number and no env pin: refuse rather than guess which
  // number a customer message would be sent from.
  if (ids.length > 1) return { ok: false, errorCode: 'ambiguous_phone_number' };
  phoneIdCache = { value: ids[0], at: now };
  return { ok: true, phoneNumberId: ids[0], source: 'discovered' };
}

// ---- templates (approved-only gate for template sends) ------------------
let templateCache = null; // {list, at}
export function _resetTemplateCacheForTests() { templateCache = null; }

export async function listMyOperatorTemplates(deps = {}) {
  const cfg = deps.config || myOperatorWhatsAppConfig(deps.env);
  if (!cfg.configured) return { ok: false, errorCode: 'not_configured', templates: [] };
  const now = Number(deps.now) || Date.now();
  if (templateCache && now - templateCache.at < 5 * 60 * 1000) {
    return { ok: true, templates: templateCache.list, cached: true };
  }
  const r = await api(cfg, '/chat/templates', { fetchImpl: deps.fetchImpl });
  if (!r.ok) return { ok: false, errorCode: r.errorCode, templates: [] };
  const raw = extractPhoneNumbers(r.json); // same list-shape tolerance
  const templates = raw.map(t => ({
    name: str(t && (t.name || t.template_name)),
    language: str(t && (t.language || t.language_code)) || 'en',
    status: str(t && t.status).toLowerCase(),
    category: str(t && t.category).toLowerCase(),
  })).filter(t => t.name);
  templateCache = { list: templates, at: now };
  return { ok: true, templates };
}

export async function findApprovedTemplate(name, language, deps = {}) {
  const want = str(name);
  const lang = str(language) || 'en';
  if (!want) return { ok: false, errorCode: 'template_required' };
  const list = await listMyOperatorTemplates(deps);
  if (!list.ok) return { ok: false, errorCode: list.errorCode };
  const hit = list.templates.find(t => t.name === want &&
    (t.language === lang || t.language.startsWith(lang)));
  if (!hit) return { ok: false, errorCode: 'template_not_found' };
  if (hit.status !== 'approved') return { ok: false, errorCode: 'template_not_approved' };
  return { ok: true, template: hit };
}

// ---- send ----------------------------------------------------------------
// Exactly one of text / template. Returns {ok,id,conversationId} only on
// provider acceptance; callers record the CRM row ONLY then (honest fail,
// Mark Done gate can never be unlocked by a failed send).
export async function sendMyOperatorWhatsApp(input = {}, deps = {}) {
  const cfg = deps.config || myOperatorWhatsAppConfig(deps.env);
  if (!cfg.configured) return { ok: false, errorCode: 'not_configured' };
  const digits = last10(input.to);
  if (digits.length < 10) return { ok: false, errorCode: 'invalid_number' };
  const text = str(input.text).slice(0, 4000);
  const tpl = input.template && typeof input.template === 'object' ? input.template : null;
  if (!text && !tpl) return { ok: false, errorCode: 'empty_message' };
  if (text && tpl) return { ok: false, errorCode: 'text_or_template' };

  let data;
  if (tpl) {
    // Approved templates only, verified against the live template list;
    // a template the provider has not approved is never sent.
    const approved = await findApprovedTemplate(tpl.name, tpl.language, { ...deps, config: cfg });
    if (!approved.ok) return { ok: false, errorCode: approved.errorCode };
    const params = Array.isArray(tpl.params) ? tpl.params.slice(0, 20) : [];
    const bodyVars = {};
    params.forEach((p, i) => { bodyVars[String(i + 1)] = str(p).slice(0, 500); });
    data = { type: 'template', context: {
      template_name: approved.template.name,
      language: approved.template.language,
      ...(params.length ? { body: bodyVars } : {}),
    } };
  } else {
    data = { type: 'text', body: text };
  }

  const phone = await resolvePhoneNumberId({ ...deps, config: cfg });
  if (!phone.ok) return { ok: false, errorCode: phone.errorCode };

  const payload = {
    phone_number_id: phone.phoneNumberId,
    customer_country_code: '91',
    customer_number: digits,
    data,
    ...(str(input.conversationId) ? { conversation_id: str(input.conversationId) } : {}),
    ...(str(input.replyToMessageId) ? { reply_to_message_id: str(input.replyToMessageId) } : {}),
  };
  const r = await api(cfg, '/chat/messages',
    { method: 'POST', body: payload, fetchImpl: deps.fetchImpl });
  if (!r.ok) return { ok: false, errorCode: r.errorCode };
  const j = r.json || {};
  const d = (j.data && typeof j.data === 'object') ? j.data : j;
  const id = str(d.message_id || d.id || j.message_id);
  if (!id) return { ok: false, errorCode: 'no_message_id' };
  return { ok: true, id, conversationId: str(d.conversation_id || j.conversation_id),
    status: str(d.message_status || d.status) };
}

export async function markMyOperatorConversationRead(conversationId, deps = {}) {
  const cfg = deps.config || myOperatorWhatsAppConfig(deps.env);
  if (!cfg.configured || !str(conversationId)) return { ok: false, errorCode: 'not_configured' };
  const r = await api(cfg, '/chat/conversations/' +
    encodeURIComponent(str(conversationId)) + '/mark-read',
    { method: 'POST', body: {}, fetchImpl: deps.fetchImpl });
  return r.ok ? { ok: true } : { ok: false, errorCode: r.errorCode };
}

export async function assignMyOperatorConversation(conversationId, assigneeUuid, deps = {}) {
  const cfg = deps.config || myOperatorWhatsAppConfig(deps.env);
  if (!cfg.configured || !str(conversationId)) return { ok: false, errorCode: 'not_configured' };
  const body = str(assigneeUuid)
    ? { assignee_id: str(assigneeUuid) } : { unassign: true };
  const r = await api(cfg, '/chat/conversations/' +
    encodeURIComponent(str(conversationId)) + '/assign',
    { method: 'POST', body, fetchImpl: deps.fetchImpl });
  return r.ok ? { ok: true } : { ok: false, errorCode: r.errorCode };
}

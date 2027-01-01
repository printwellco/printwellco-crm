// Kiara coexistence (WhatsApp Business app + Cloud API on the SAME shared
// inbox number) via Meta Embedded Signup — server-side helpers only.
// Underscore file: NOT a Vercel function (12-function cap is full); the
// admin endpoint is dispatched from api/subscribe.js by body.action.
//
// Flow (Meta Embedded Signup v4, coexistence branch):
//   1. Admin opens Settings > Connect Shared WhatsApp and starts the flow.
//      Browser calls FB.login({config_id, response_type:'code',
//      override_default_response_type:true, extras:{setup:{},
//      featureType:'whatsapp_business_app_onboarding',
//      sessionInfoVersion:'3'}}). The featureType is what offers
//      "connect your existing WhatsApp Business app number" (QR / in-app
//      confirmation on the shared-number phone) instead of the standard
//      add-a-number flow, which must NEVER be used for the shared number
//      (it can remove the number from the app).
//   2. The popup postMessages WA_EMBEDDED_SIGNUP session events; the
//      coexistence finish event is FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING
//      and may omit phone_number_id, so the number is discovered
//      server-side from the WABA. FB.login returns a short-lived auth code.
//   3. Server exchanges the code for a business token (app secret stays
//      server-side; the token is NEVER returned to the browser, logged,
//      or stored), subscribes this app to the WABA with all coexistence
//      webhook fields, and requests the one-time contact + history syncs
//      (Meta: within 24 hours of onboarding, each sync once only).
//   4. Response is masked status only (last-4 tails) plus the WABA id and
//      phone_number_id the admin must paste into Vercel env (ids, not
//      secrets, and never a phone number).
//
// Fail-closed: missing env returns a 503 naming the missing env vars.
// No fake success anywhere: every ok flag comes from a Graph response.
import { whatsappEnv, whatsappAccountIds, whatsappSubscribeToken } from './_lib.js';

export const COEXISTENCE_FIELDS = ['messages', 'smb_message_echoes',
  'smb_app_state_sync', 'history', 'account_update'];
export const GRAPH = 'https://graph.facebook.com/v21.0';
// Masked tail of the shared inbox number — the ONLY number this flow may
// connect. Guards against onboarding the official/test number by mistake:
// subscribe + sync never run unless the discovered number ends with this.
export const SHARED_LAST4 = '2892';

export function coexistenceEnv() {
  const wa = whatsappEnv();
  return {
    appId: process.env.META_APP_ID || '',
    // Created by the admin in Meta App Dashboard > Facebook Login for
    // Business > Configurations (Embedded Signup Builder). No default:
    // a wrong/invented config_id would launch the wrong flow.
    configId: process.env.META_EMBEDDED_SIGNUP_CONFIG_ID || '',
    appSecret: process.env.META_APP_SECRET || wa.appSecret || '',
    verifyToken: wa.verifyToken,
    accountIds: whatsappAccountIds(),
    phoneNumberId: wa.phoneNumberId,
    hasToken: !!wa.token,
    hasSubscribeToken: !!whatsappSubscribeToken(),
  };
}

// Boolean presence only — safe for the admin health diagnosis.
export function coexistenceEnvPresence() {
  const e = coexistenceEnv();
  return {
    meta_app_id: !!e.appId,
    meta_embedded_signup_config_id: !!e.configId,
    meta_app_secret: !!e.appSecret,
    whatsapp_verify_token: !!e.verifyToken,
    whatsapp_account_ids: e.accountIds.length,
    whatsapp_phone_number_id: !!e.phoneNumberId,
    whatsapp_token: e.hasToken,
    whatsapp_system_token: e.hasSubscribeToken,
  };
}

// Env vars that must exist BEFORE the QR/signup step can run.
export function coexistenceMissingEnv() {
  const e = coexistenceEnv();
  const missing = [];
  if (!e.appId) missing.push('META_APP_ID');
  if (!e.configId) missing.push('META_EMBEDDED_SIGNUP_CONFIG_ID');
  if (!e.appSecret) missing.push('META_APP_SECRET (or WHATSAPP_APP_SECRET)');
  if (!e.verifyToken) missing.push('WHATSAPP_VERIFY_TOKEN');
  return missing;
}

const last4 = (v) => {
  const s = String(v || '');
  return s.length >= 4 ? s.slice(-4) : null;
};
const numericId = (v) => (/^\d{5,25}$/.test(String(v || '').trim())
  ? String(v).trim() : '');

async function graph(fetchImpl, path, token, init = {}) {
  const r = await fetchImpl(GRAPH + path, {
    ...init,
    headers: { Authorization: 'Bearer ' + token, ...(init.headers || {}) },
    signal: AbortSignal.timeout(10000),
  });
  const body = await r.json().catch(() => ({}));
  return { ok: r.ok && !(body && body.error), status: r.status, body,
    errorCode: body && body.error ? String(body.error.code || '') : '',
    errorSubcode: body && body.error
      ? String(body.error.error_subcode || '') : '' };
}

// Step 3a: exchange the Embedded Signup auth code. The returned token is
// used only inside this request (subscribe + sync) and never leaves it.
export async function exchangeSignupCode(code, fetchImpl = fetch) {
  const e = coexistenceEnv();
  const url = GRAPH + '/oauth/access_token?client_id=' +
    encodeURIComponent(e.appId) + '&client_secret=' +
    encodeURIComponent(e.appSecret) + '&code=' + encodeURIComponent(code);
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(10000) });
  const body = await r.json().catch(() => ({}));
  if (!r.ok || !body.access_token) {
    return { ok: false, status: r.status,
      errorCode: String((body.error && body.error.code) || ('http_' + r.status)) };
  }
  return { ok: true, token: body.access_token };
}

// If the session event carried no waba_id, recover it from the token's
// granular scopes (whatsapp_business_management target ids).
export async function wabaIdFromToken(token, fetchImpl = fetch) {
  const e = coexistenceEnv();
  const appToken = e.appId + '|' + e.appSecret;
  const r = await graph(fetchImpl,
    '/debug_token?input_token=' + encodeURIComponent(token), appToken);
  const scopes = (r.body && r.body.data &&
    r.body.data.granular_scopes) || [];
  for (const s of scopes) {
    if (/whatsapp_business_(management|messaging)/.test(s.scope || '')) {
      const id = (s.target_ids || []).map(numericId).find(Boolean);
      if (id) return id;
    }
  }
  return '';
}

// Discover the coexistence phone number on the WABA (the finish event may
// omit phone_number_id). Prefer the session's id, then is_on_biz_app.
export async function discoverPhone(wabaId, sessionPhoneId, token,
  fetchImpl = fetch) {
  const r = await graph(fetchImpl, '/' + wabaId +
    '/phone_numbers?fields=id,display_phone_number,is_on_biz_app,platform_type,verified_name',
    token);
  const list = (r.body && Array.isArray(r.body.data)) ? r.body.data : [];
  if (!list.length) return { ok: false, errorCode: r.errorCode || 'no_phone_numbers' };
  let pick = null;
  if (sessionPhoneId) {
    pick = list.find(p => String(p.id) === String(sessionPhoneId)) || null;
    if (!pick) return { ok: false, errorCode: 'session_phone_not_on_waba' };
  } else {
    const biz = list.filter(p => p.is_on_biz_app);
    if (biz.length === 1) pick = biz[0];
    else if (list.length === 1) pick = list[0];
    else return { ok: false, errorCode: 'ambiguous_phone_numbers' };
  }
  const digits = String(pick.display_phone_number || '').replace(/\D/g, '');
  return { ok: true, phoneNumberId: String(pick.id),
    displayLast4: digits.length >= 4 ? digits.slice(-4) : null,
    isOnBizApp: !!pick.is_on_biz_app,
    platformType: pick.platform_type || null,
    verifiedName: pick.verified_name || null, count: list.length };
}

export async function subscribeWaba(wabaId, token, fetchImpl = fetch) {
  const post = await graph(fetchImpl, '/' + wabaId + '/subscribed_apps',
    token, { method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'subscribed_fields=' +
        encodeURIComponent(COEXISTENCE_FIELDS.join(',')) });
  const read = await graph(fetchImpl, '/' + wabaId + '/subscribed_apps', token);
  const subs = (read.body && Array.isArray(read.body.data))
    ? read.body.data : [];
  const fields = [...new Set(subs.flatMap(x => x.subscribed_fields || []))];
  return { ok: post.ok, status: post.status, errorCode: post.errorCode,
    subscribed_fields: fields,
    missing_fields: COEXISTENCE_FIELDS.filter(f => !fields.includes(f)) };
}

// One-time contact + history syncs. Meta allows each once, within 24h of
// onboarding; error 2593107 = already requested (not a failure to retry),
// 2593108 = window missed (offboard + onboard again — admin decision).
export async function requestSyncs(phoneNumberId, token, fetchImpl = fetch) {
  const out = {};
  for (const syncType of ['smb_app_state_sync', 'history']) {
    const r = await graph(fetchImpl, '/' + phoneNumberId + '/smb_app_data',
      token, { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp',
          sync_type: syncType }) });
    out[syncType] = r.ok ? 'requested'
      : r.errorCode === '2593107' ? 'already_requested'
      : r.errorCode === '2593108' ? 'window_missed_reonboard_required'
      : 'failed_' + (r.errorCode || r.status);
  }
  return out;
}

// Full exchange action. deps.fetchImpl is injectable for offline tests.
export async function coexistenceExchange(body, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const missing = coexistenceMissingEnv();
  if (missing.length) {
    return { status: 503, json: { ok: false,
      error: 'Coexistence signup is not configured on the server yet.',
      missing_env: missing } };
  }
  const code = String((body && body.code) || '').trim();
  if (!code || code.length > 2000) {
    return { status: 400, json: { ok: false,
      error: 'Missing Embedded Signup auth code. Start the connect flow again.' } };
  }
  const event = String((body && body.event) || '');
  if (event && event !== 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' &&
      event !== 'FINISH') {
    return { status: 400, json: { ok: false,
      error: 'Signup did not finish (' + event.slice(0, 60) +
        '). Nothing was connected; start again and choose the existing WhatsApp Business app number.' } };
  }
  const ex = await exchangeSignupCode(code, fetchImpl);
  if (!ex.ok) {
    return { status: 502, json: { ok: false,
      error: 'Meta rejected the signup code (error ' + ex.errorCode +
        '). Codes expire in minutes — run the connect flow again.' } };
  }
  let wabaId = numericId(body.waba_id) ||
    numericId((body.messaging_account_ids || [])[0]);
  if (!wabaId) wabaId = await wabaIdFromToken(ex.token, fetchImpl);
  if (!wabaId) {
    return { status: 502, json: { ok: false,
      error: 'Signup finished but no WhatsApp Business Account id was returned. Nothing was subscribed; run the flow again.' } };
  }
  const phone = await discoverPhone(wabaId,
    numericId(body.phone_number_id), ex.token, fetchImpl);
  if (phone.ok && phone.displayLast4 !== SHARED_LAST4) {
    // Wrong number onboarded (official/test/other): subscribe and sync
    // must NOT run. Nothing was changed by this server; admin must
    // offboard that number in Meta and re-run with the shared number.
    return { status: 409, json: { ok: false, coexistence: false,
      display_last4: phone.displayLast4, waba_last4: last4(wabaId),
      error: 'The connected number ends with ' +
        (phone.displayLast4 || 'unknown') + ', not the shared inbox ' +
        'number (ending ' + SHARED_LAST4 + '). Nothing was subscribed ' +
        'or synced. Do not use the official number here — offboard the ' +
        'wrong number in Meta, then run Connect again and choose the ' +
        'existing WhatsApp Business app number on the shared-number phone.' } };
  }
  const sub = await subscribeWaba(wabaId, ex.token, fetchImpl);
  const syncs = phone.ok && phone.isOnBizApp
    ? await requestSyncs(phone.phoneNumberId, ex.token, fetchImpl) : {};
  const syncOk = phone.ok && phone.isOnBizApp &&
    Object.values(syncs).every(v =>
      v === 'requested' || v === 'already_requested');
  return { status: 200, json: {
    // Honest ok: coexistence confirmed on the app, every webhook field
    // subscribed, and both one-time syncs accepted. Partial state still
    // returns the env values below so the admin is not stranded.
    ok: sub.ok && phone.ok && phone.isOnBizApp &&
      sub.missing_fields.length === 0 && syncOk,
    coexistence: true,
    waba_id: wabaId,               // id for Vercel env, not a secret
    waba_last4: last4(wabaId),
    phone_number_id: phone.ok ? phone.phoneNumberId : null,
    phone_number_id_last4: phone.ok ? last4(phone.phoneNumberId) : null,
    display_last4: phone.ok ? phone.displayLast4 : null,
    is_on_biz_app: phone.ok ? phone.isOnBizApp : null,
    platform_type: phone.ok ? phone.platformType : null,
    verified_name: phone.ok ? phone.verifiedName : null,
    subscribed_fields: sub.subscribed_fields,
    missing_fields: sub.missing_fields,
    syncs,
    // Exact next step: these env values, then ONE redeploy. The token is
    // deliberately absent — Kiara's sending token is a permanent
    // system-user token created in Meta Business Settings (env plan doc).
    set_in_vercel: {
      WHATSAPP_ACCOUNT_IDS: wabaId,
      WHATSAPP_PHONE_NUMBER_ID: phone.ok ? phone.phoneNumberId : '(discovery failed — re-run Verify)',
    },
    note: 'Connected. Set the two env values above in Vercel, confirm WHATSAPP_TOKEN is a permanent system-user token for this account, redeploy once, then send a test Hi from another phone: it must appear in the WhatsApp Business app AND the CRM inbox, and Kiara replies from the shared number.',
  } };
}

// Verify action: re-check the configured account with the env token.
export async function coexistenceVerify(deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const e = coexistenceEnv();
  const token = whatsappSubscribeToken();
  const missing = [];
  if (!token) missing.push('WHATSAPP_SYSTEM_TOKEN (or WHATSAPP_TOKEN)');
  if (!e.accountIds.length) missing.push('WHATSAPP_ACCOUNT_IDS');
  if (!e.phoneNumberId) missing.push('WHATSAPP_PHONE_NUMBER_ID');
  if (missing.length) {
    return { status: 503, json: { ok: false,
      error: 'Coexistence verify is not configured yet.', missing_env: missing } };
  }
  const phone = await graph(fetchImpl, '/' + e.phoneNumberId +
    '?fields=display_phone_number,is_on_biz_app,platform_type,verified_name,quality_rating',
    token);
  const digits = String((phone.body &&
    phone.body.display_phone_number) || '').replace(/\D/g, '');
  const accounts = {};
  let allOk = phone.ok;
  for (const id of e.accountIds) {
    const read = await graph(fetchImpl, '/' + id + '/subscribed_apps', token);
    const subs = (read.body && Array.isArray(read.body.data))
      ? read.body.data : [];
    const fields = [...new Set(subs.flatMap(x => x.subscribed_fields || []))];
    const miss = COEXISTENCE_FIELDS.filter(f => !fields.includes(f));
    accounts[last4(id)] = { subscribed_fields: fields, missing_fields: miss,
      ok: read.ok && miss.length === 0 };
    if (!accounts[last4(id)].ok) allOk = false;
  }
  const isOnBizApp = !!(phone.body && phone.body.is_on_biz_app);
  const displayLast4 = digits.length >= 4 ? digits.slice(-4) : null;
  const rightNumber = displayLast4 === SHARED_LAST4;
  return { status: 200, json: {
    ok: allOk && isOnBizApp && rightNumber,
    is_on_biz_app: isOnBizApp,
    platform_type: (phone.body && phone.body.platform_type) || null,
    display_last4: digits.length >= 4 ? digits.slice(-4) : null,
    verified_name: (phone.body && phone.body.verified_name) || null,
    quality_rating: (phone.body && phone.body.quality_rating) || null,
    phone_number_id_last4: last4(e.phoneNumberId),
    accounts,
    note: !rightNumber
      ? 'Configured number ends with ' + (displayLast4 || 'unknown') +
        ', not the shared inbox number (ending ' + SHARED_LAST4 + '). ' +
        'WHATSAPP_PHONE_NUMBER_ID points at the wrong number — fix env ' +
        'to the shared number id from the Connect step, then redeploy.'
      : isOnBizApp
      ? 'Number is in coexistence mode (app + CRM). Send a test Hi and confirm it lands in both.'
      : 'Number is NOT in coexistence mode yet (is_on_biz_app is false). Run Connect Shared WhatsApp with the QR step on the shared-number phone — do not use the standard add-number flow.',
  } };
}

// Config for the browser flow. app_id/config_id are public identifiers
// (they ship in every Embedded Signup page); no secret is included.
export function coexistenceConfig() {
  const e = coexistenceEnv();
  const missing = coexistenceMissingEnv();
  return { status: 200, json: {
    ok: missing.length === 0,
    ready: missing.length === 0,
    app_id: e.appId || null,
    config_id: e.configId || null,
    missing_env: missing,
    fields: COEXISTENCE_FIELDS,
    env_presence: coexistenceEnvPresence(),
  } };
}

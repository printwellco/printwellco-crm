// Print Well Co. CRM — Abandoned Cart recovery (Kiara + agent follow-up).
// Underscore file = NOT a Vercel function (Hobby caps deployments at 12
// functions and the CRM already uses all 12). Routed as
// /api/abandoned-cart via a vercel.json rewrite to
// /api/reminders?cart=1, which dispatches here (same pattern as
// _shopify-sync.js). Adding it as its own api/*.js file would break
// the deploy (exceeded_serverless_functions_per_deployment).
//
// Flow (Tarun, 2027-01-02):
//   Shopify abandoned checkout -> sync caller POSTs it here
//   (action=ingest, CRON_SECRET). The existing Shopify Flow
//   abandoned-checkout tag workflow is the store-side signal; the tag
//   alone cannot push data to the CRM, so the caller that already syncs
//   Shopify orders also fetches tagged abandoned checkouts and posts
//   them, and posts action=cancel when the tag is removed / order placed.
//   abandon + 30 min -> Kiara WhatsApp message naming the item.
//   abandon + 35 min -> round-robin agent (existing _lead.js pickAgent),
//     lead + follow-up created, agent alerted on WhatsApp.
//   Order placed at any point -> converted/cancelled, nothing more sent.
//   Agent reads the follow-up, adds a note, and Kiara sends a
//   config-defined offer (action=offer, signed-in agent/admin only).
//
// Safety rules (strict, fail closed):
//   - Feature is DISABLED until crm_settings 'abandoned_cart' says
//     enabled:true (seeded disabled by sql/006). Test mode restricts
//     customer messages to config test_phones (shared/test number
//     testing first). The official customer number is never touched by
//     this code: sends go through whatsappEnv() (shared inbox) only.
//   - Free-form text ONLY inside the 24-hour customer-service window
//     (customer messaged us within 24h) or with explicit WhatsApp
//     opt-in inside that window. Outside the window ONLY an approved
//     template, and a template is sent ONLY with explicit opt-in —
//     no opt-in + no window = no message at all. A customer STOP
//     always wins. Kiara never promises a discount: template text,
//     free-form text and offer text are config placeholders Tarun sets;
//     nothing offer-shaped is hard-coded here.
//   - Idempotent per checkout_id: the 30-minute message and the
//     35-minute assignment are each claimed with one atomic conditional
//     PATCH (message_status='pending' / agent IS NULL), so overlapping
//     scheduler runs can never double-send or double-assign. A claim
//     that crashes mid-send is marked failed, never resent blindly.
//   - Scheduler: external cron calls action=tick every minute with
//     CRON_SECRET (Vercel Hobby cron is once/day, safety net only).
//     The reminders endpoint also runs one tick per call, best-effort.
//   - Quiet hours 21:00-09:00 IST (Tarun, 2027-01-02): a tick that
//     STARTS at night is a complete no-op — no +30 customer message,
//     no +35 assignment/lead/follow-up creation, no agent WhatsApp
//     alert, no expiry/claim/repair writes. Carts stay pending
//     untouched and are picked up at/after 09:00 IST; the existing
//     >6h grace rule then marks a stale +30 message skipped_late
//     instead of sending a wrong late-night/early-morning message.
//     A tick that CROSSES 21:00 IST mid-run also stops: zero sends,
//     and every internal write step (converted/skipped_late patch,
//     assignment claim, chat/lead/follow-up creation, repair
//     recreation, expiry/stale-claim patch) re-checks the clock
//     first and stops at the next step boundary; the morning tick /
//     repair pass then completes it exactly once (claims and
//     source_lead_id/marker dedupe make that safe). Only two writes
//     may still land after 21:00 on a crossing tick, both deliberate:
//     releasing a just-taken send claim back to pending (so the
//     morning re-decides instead of a stale claim marking it failed)
//     and bookkeeping for a send Meta already accepted before 21:00.
//     A request already in flight at 21:00:00 can likewise complete.
//     The agent-triggered offer is never sent at night (note saved).
import crypto from 'node:crypto';
import { sb, dbConfig, audit, rateLimited, tooMany, readSession,
  whatsappEnv, maskPhone, isQuietHoursIST } from './_lib.js';
import { pickAgent, normalizePhone } from './_lead.js';

export const MESSAGE_DELAY_MS = 30 * 60 * 1000;  // abandon + 30 min
export const ASSIGN_DELAY_MS = 35 * 60 * 1000;   // abandon + 35 min
const MESSAGE_GRACE_MS = 6 * 3600 * 1000;        // stale-message cap
const CART_EXPIRY_MS = 7 * 24 * 3600 * 1000;     // never act on old carts
const CLAIM_STALE_MS = 15 * 60 * 1000;           // crashed claim -> failed
const WINDOW_MS = 24 * 3600 * 1000;              // WhatsApp 24h window
const MAX_CHECKOUTS = 50;

const DEFAULT_CONFIG = {
  enabled: false, test_mode: true, test_phones: [],
  template_name: '', template_language: 'en',
  template_param_fields: ['name', 'item', 'value', 'checkout_url'],
  freeform_message: '', offers_enabled: false,
  offer_template_name: '', offers: [],
};

const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);
const iso = (ms) => new Date(ms).toISOString();

function secretMatches(given, expected) {
  if (!given || !expected) return false;
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}
function cronAuthorized(req) {
  const expected = process.env.CRON_SECRET || '';
  if (expected.length < 16) return false; // fail closed
  const bearer = String((req.headers && req.headers.authorization) || '');
  const token = bearer.startsWith('Bearer ') ? bearer.slice(7) : '';
  return secretMatches(token, expected) ||
    secretMatches(req.headers && req.headers['x-cron-secret'], expected);
}

// ---------- Config (crm_settings, seeded disabled by sql/006) ----------
export async function loadConfig() {
  const r = await sb("crm_settings?select=value&key=eq.abandoned_cart&limit=1");
  if (!r.ok || !Array.isArray(r.body)) return null; // table missing etc.
  const v = r.body[0] && r.body[0].value;
  const cfg = { ...DEFAULT_CONFIG, ...(v && typeof v === 'object' ? v : {}) };
  cfg.enabled = cfg.enabled === true;
  cfg.test_mode = cfg.test_mode !== false; // default ON unless turned off
  cfg.test_phones = Array.isArray(cfg.test_phones)
    ? cfg.test_phones.map(last10).filter(d => d.length === 10) : [];
  cfg.offers_enabled = cfg.offers_enabled === true;
  cfg.offers = Array.isArray(cfg.offers) ? cfg.offers : [];
  return cfg;
}

// ---------- Ingest: allowlist + clean one checkout ----------
export function cleanCheckout(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const checkoutId = String(raw.checkout_id || raw.id || '').trim().slice(0, 128);
  if (!checkoutId) return null;
  const abandonedMs = Date.parse(raw.abandoned_at || raw.updated_at || '');
  if (!Number.isFinite(abandonedMs)) return null;
  const items = [];
  if (Array.isArray(raw.items)) {
    for (const it of raw.items.slice(0, 20)) {
      if (!it || typeof it !== 'object') continue;
      const title = String(it.title || it.name || '').trim().slice(0, 200);
      if (!title) continue;
      const qty = Math.max(1, Math.min(999, Number(it.quantity || it.qty) || 1));
      const price = Number(it.price);
      items.push({ title, quantity: qty,
        ...(Number.isFinite(price) && price >= 0 ? { price } : {}) });
    }
  }
  const itemSummary = String(raw.item_summary || '').trim().slice(0, 500) ||
    items.map(i => (i.quantity > 1 ? i.quantity + ' x ' : '') + i.title).join(', ');
  const value = Number(raw.cart_value != null ? raw.cart_value : raw.total);
  const phone = normalizePhone(raw.phone || '');
  const lastMsgMs = Date.parse(raw.last_customer_message_at || '');
  return {
    checkout_id: checkoutId,
    customer_name: String(raw.customer_name || raw.name || '').trim().slice(0, 200),
    phone: last10(phone).length === 10 ? '+91' + last10(phone) : '',
    email: String(raw.email || '').trim().toLowerCase().slice(0, 200),
    items, item_summary: itemSummary.slice(0, 500),
    cart_value: Number.isFinite(value) && value >= 0 ? value : 0,
    currency: String(raw.currency || 'INR').trim().slice(0, 8) || 'INR',
    checkout_url: /^https:\/\//.test(String(raw.checkout_url || ''))
      ? String(raw.checkout_url).slice(0, 1000) : '',
    abandoned_at: iso(abandonedMs),
    // Explicit opt-in only: anything but boolean true means NO opt-in.
    whatsapp_opt_in: raw.whatsapp_opt_in === true,
    last_customer_message_at: Number.isFinite(lastMsgMs) ? iso(lastMsgMs) : null,
  };
}

// Insert new checkouts; refresh item/value/opt-in on still-pending ones.
// abandoned_at is NEVER moved by a re-ingest (timers stay anchored to the
// first abandon), and terminal carts (converted/cancelled/expired) are
// never resurrected.
export async function ingestCheckouts(list) {
  const cleaned = [];
  for (const raw of list) {
    const c = cleanCheckout(raw);
    if (!c) return { error: 'Invalid checkout in request.' };
    cleaned.push(c);
  }
  let inserted = 0, updated = 0, skipped = 0;
  for (const c of cleaned) {
    const found = await sb('crm_abandoned_carts?select=id,status&checkout_id=eq.' +
      encodeURIComponent(c.checkout_id) + '&limit=1');
    if (!found.ok || !Array.isArray(found.body)) return { error: 'database query failed' };
    const existing = found.body[0];
    if (!existing) {
      const r = await sb('crm_abandoned_carts?on_conflict=checkout_id', {
        method: 'POST',
        headers: { Prefer: 'return=representation,resolution=ignore-duplicates' },
        body: JSON.stringify(c),
      });
      if (!r.ok) return { error: 'database insert failed', inserted, updated, skipped };
      if (Array.isArray(r.body) && r.body.length) inserted++; else skipped++;
    } else if (existing.status === 'pending' || existing.status === 'message_sent') {
      const { checkout_id, abandoned_at, ...patch } = c;
      patch.updated_at = iso(Date.now());
      const r = await sb('crm_abandoned_carts?id=eq.' + existing.id,
        { method: 'PATCH', body: JSON.stringify(patch) });
      if (!r.ok) return { error: 'database update failed', inserted, updated, skipped };
      updated++;
    } else skipped++; // converted/cancelled/expired/assigned: leave alone
  }
  return { inserted, updated, skipped };
}

// Order placed / Flow tag removed: cancel anything not yet finished.
// Already-sent messages stay sent (history), but no assignment, offer or
// further message happens after this.
export async function cancelCheckouts(checkoutIds, orderNo) {
  let cancelled = 0;
  for (const rawId of checkoutIds.slice(0, MAX_CHECKOUTS)) {
    const id = String(rawId || '').trim().slice(0, 128);
    if (!id) continue;
    const found = await sb('crm_abandoned_carts?select=id,status,message_status,offer_status' +
      '&checkout_id=eq.' + encodeURIComponent(id) + '&limit=1');
    const cart = Array.isArray(found.body) ? found.body[0] : null;
    if (!cart || ['converted', 'cancelled', 'expired'].includes(cart.status)) continue;
    const patch = {
      status: orderNo ? 'converted' : 'cancelled',
      followup_status: 'cancelled', updated_at: iso(Date.now()),
      ...(orderNo ? { converted_order_no: String(orderNo).slice(0, 64) } : {}),
      ...(cart.message_status === 'pending' ? { message_status: 'cancelled' } : {}),
      ...(cart.offer_status === 'pending' || cart.offer_status === 'disabled'
        ? { offer_status: 'cancelled' } : {}),
    };
    // Conditional on still-active status so a concurrent tick/cancel race
    // can never resurrect or double-count a finished cart.
    const r = await sb('crm_abandoned_carts?id=eq.' + cart.id +
      '&status=in.(pending,message_sent,assigned)',
      { method: 'PATCH', body: JSON.stringify(patch) });
    if (r.ok && Array.isArray(r.body) && r.body.length) cancelled++;
  }
  return { cancelled };
}

// ---------- Send decision (pure; unit-tested) ----------
// Returns { action: 'freeform'|'template'|'skip', reason }.
// Strict order: STOP > test mode > 24h window > opt-in template > skip.
export function decideSend({ phone, optIn, lastInboundMs, nowMs, cfg,
  templateName, freeformConfigured, stopped }) {
  if (stopped) return { action: 'skip', reason: 'skipped_optout' };
  if (cfg.test_mode && !cfg.test_phones.includes(last10(phone)))
    return { action: 'skip', reason: 'skipped_test_mode' };
  const inWindow = Number.isFinite(lastInboundMs) &&
    nowMs - lastInboundMs >= 0 && nowMs - lastInboundMs < WINDOW_MS;
  if (inWindow) {
    if (freeformConfigured) return { action: 'freeform', reason: 'in_24h_window' };
    if (optIn && templateName) return { action: 'template', reason: 'in_window_no_freeform' };
    return { action: 'skip', reason: 'skipped_no_message_config' };
  }
  if (!optIn) return { action: 'skip', reason: 'skipped_no_optin' };
  if (!templateName) return { action: 'skip', reason: 'skipped_no_template' };
  return { action: 'template', reason: 'optin_template' };
}

export function renderText(template, cart) {
  const first = String(cart.customer_name || '').trim().split(/\s+/)[0] || 'there';
  const value = cart.cart_value
    ? '₹' + Number(cart.cart_value).toLocaleString('en-IN') : '';
  return String(template || '')
    .replaceAll('{name}', first)
    .replaceAll('{item}', cart.item_summary || 'your item')
    .replaceAll('{value}', value)
    .replaceAll('{checkout_url}', cart.checkout_url || '')
    .replace(/[ \t]{2,}/g, ' ').trim().slice(0, 4000);
}

function templateParams(cfg, cart) {
  const first = String(cart.customer_name || '').trim().split(/\s+/)[0] || 'there';
  const values = {
    name: first,
    item: cart.item_summary || 'your item',
    value: cart.cart_value ? '₹' + Number(cart.cart_value).toLocaleString('en-IN') : '-',
    checkout_url: cart.checkout_url || '-',
  };
  const fields = Array.isArray(cfg.template_param_fields) && cfg.template_param_fields.length
    ? cfg.template_param_fields : DEFAULT_CONFIG.template_param_fields;
  return fields.map(f => ({ type: 'text', text: String(values[f] != null ? values[f] : '-') }));
}

// WhatsApp Cloud API send through the shared inbox env only. Returns the
// Meta message id, or null on any failure. Never logs phone/body.
async function sendWhatsApp(phone, payload) {
  const { token, phoneNumberId } = whatsappEnv();
  if (!token || !phoneNumberId) return null;
  try {
    const r = await fetch('https://graph.facebook.com/v21.0/' + phoneNumberId + '/messages', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp',
        to: '91' + last10(phone), ...payload }),
    });
    const j = await r.json().catch(() => null);
    return r.ok && j && j.messages && j.messages[0] ? String(j.messages[0].id) : null;
  } catch { return null; }
}

// Record a Kiara outbound in the shared inbox (sender='kiara', agent=''
// so it can never unlock an agent's Mark Done gate) and keep the chat
// row's last_message fresh. Best-effort: recording never blocks sending.
async function recordKiaraMessage(cart, body, waId) {
  try {
    const phone = '+91' + last10(cart.phone);
    const found = await sb('crm_chats?select=id,agent&phone=eq.' +
      encodeURIComponent(phone) + '&limit=1');
    const chat = Array.isArray(found.body) ? found.body[0] : null;
    let chatId = chat ? chat.id : null;
    if (chat) {
      await sb('crm_chats?id=eq.' + chat.id, { method: 'PATCH',
        body: JSON.stringify({ last_message: body.slice(0, 500),
          updated_at: iso(Date.now()),
          ...(cart.agent && !chat.agent ? { agent: cart.agent } : {}) }) });
    } else {
      const ins = await sb('crm_chats', { method: 'POST', body: JSON.stringify({
        name: cart.customer_name || phone, phone, agent: cart.agent || '',
        status: 'Open', last_message: body.slice(0, 500),
        updated_at: iso(Date.now()) }) });
      chatId = ins.ok && Array.isArray(ins.body) && ins.body[0] ? ins.body[0].id : null;
    }
    const core = { phone, sender: 'kiara', body, agent: '' };
    const ext = { ...core, text: body, direction: 'outbound',
      created_at: iso(Date.now()),
      ...(chatId ? { chat_id: chatId } : {}),
      ...(waId ? { wa_message_id: waId } : {}) };
    const path = waId ? 'crm_messages?on_conflict=wa_message_id' : 'crm_messages';
    const headers = waId
      ? { Prefer: 'return=representation,resolution=ignore-duplicates' } : undefined;
    const ins = await sb(path, { method: 'POST', headers, body: JSON.stringify(ext) });
    if (!ins.ok) await sb('crm_messages', { method: 'POST', body: JSON.stringify(core) });
  } catch { /* inbox recording is best-effort */ }
}

// Latest inbound customer message for this phone: drives the 24h window
// and STOP detection. Returns { lastInboundMs, stopped }.
async function inboundContext(cart) {
  let lastInboundMs = Date.parse(cart.last_customer_message_at || '');
  let stopped = false;
  try {
    const r = await sb('crm_messages?select=body,sender,created_at&phone=eq.' +
      encodeURIComponent('+91' + last10(cart.phone)) +
      '&sender=eq.customer&order=id.desc&limit=5');
    const rows = Array.isArray(r.body) ? r.body : [];
    for (const row of rows) {
      const ms = Date.parse(row.created_at || '');
      if (Number.isFinite(ms) && (!Number.isFinite(lastInboundMs) || ms > lastInboundMs))
        lastInboundMs = ms;
    }
    // Opt-out persists: a STOP sent at/after the abandon blocks recovery
    // even if the customer later sends another message (a fresh checkout
    // opt-in after an older STOP is the only thing that clears it).
    const abandonedMs = Date.parse(cart.abandoned_at || '');
    const STOP_RE = /^\s*(please\s+)?(stop|unsubscribe|opt[\s-]?out)\b|\bstop\s+(messages?|sending|texting)\b/i;
    stopped = rows.some(row => STOP_RE.test(String(row.body || '')) &&
      (!Number.isFinite(abandonedMs) ||
        !Number.isFinite(Date.parse(row.created_at || '')) ||
        Date.parse(row.created_at) >= abandonedMs));
  } catch { /* fall back to ingest-provided timestamp */ }
  return { lastInboundMs, stopped };
}

// Converted already? An order for the same phone/email dated on/after
// the abandon day cancels recovery. Unparseable order dates fail open
// (agent still gets the cart); the sync caller's action=cancel on Flow
// tag removal is the primary signal.
async function convertedOrder(cart) {
  const abandonedMs = Date.parse(cart.abandoned_at);
  const checks = [];
  if (last10(cart.phone).length === 10)
    checks.push('crm_orders?select=order_no,phone,order_date&phone=ilike.*' +
      last10(cart.phone) + '*&order=id.desc&limit=10');
  if (cart.email)
    checks.push('crm_orders?select=order_no,email,order_date&email=eq.' +
      encodeURIComponent(cart.email) + '&order=id.desc&limit=10');
  for (const path of checks) {
    try {
      const r = await sb(path);
      for (const o of Array.isArray(r.body) ? r.body : []) {
        if (o.phone && last10(o.phone) !== last10(cart.phone)) continue;
        const ms = Date.parse(o.order_date || '');
        if (Number.isFinite(ms) && ms >= abandonedMs - 24 * 3600 * 1000)
          return String(o.order_no || '');
      }
    } catch { /* order check is best-effort */ }
  }
  return null;
}

async function patchCart(id, patch, extraFilter) {
  const r = await sb('crm_abandoned_carts?id=eq.' + id + (extraFilter || ''),
    { method: 'PATCH', body: JSON.stringify({ ...patch, updated_at: iso(Date.now()) }) });
  return r.ok && Array.isArray(r.body) ? r.body : null;
}

// ---------- +30 min: Kiara message ----------
async function processMessage(cart, cfg, nowMs, counts, clock = () => nowMs) {
  const orderNo = await convertedOrder(cart);
  // Crossed 21:00 IST during the order lookup: write nothing (no
  // converted / skipped_late patch) and send nothing; the morning
  // tick re-decides this cart from the same pending state.
  if (isQuietHoursIST(clock())) return;
  if (orderNo) {
    await patchCart(cart.id, { status: 'converted', message_status: 'cancelled',
      followup_status: 'cancelled', converted_order_no: orderNo });
    counts.converted++; return;
  }
  if (nowMs - Date.parse(cart.abandoned_at) > MESSAGE_DELAY_MS + MESSAGE_GRACE_MS) {
    const claimed = await patchCart(cart.id, { message_status: 'skipped_late' },
      '&message_status=eq.pending');
    if (claimed && claimed.length) counts.skipped++;
    return;
  }
  // Quiet hours: defer untouched (still pending). At/after 09:00 IST
  // the grace check above decides send vs skipped_late.
  if (isQuietHoursIST(clock())) return;
  // Atomic claim: only the run that flips pending -> claimed may send.
  // Status filter stops a cart converted/cancelled after the tick read it
  // from being messaged (assigned is allowed: +35 may win a race at +35).
  const claimed = await patchCart(cart.id,
    { message_status: 'claimed', message_claimed_at: iso(nowMs) },
    '&message_status=eq.pending&status=in.(pending,message_sent,assigned)');
  if (!claimed || !claimed.length) return; // another run owns it
  const { lastInboundMs, stopped } = await inboundContext(cart);
  const decision = decideSend({ phone: cart.phone, optIn: cart.whatsapp_opt_in === true,
    lastInboundMs, nowMs, cfg, templateName: cfg.template_name,
    freeformConfigured: !!String(cfg.freeform_message || '').trim(), stopped });
  if (decision.action === 'skip') {
    if (isQuietHoursIST(clock())) {
      await patchCart(cart.id, { message_status: 'pending' },
        '&message_status=eq.claimed');
      return;
    }
    await patchCart(cart.id, { message_status: decision.reason });
    counts.skipped++; return;
  }
  let body, payload;
  if (decision.action === 'freeform') {
    body = renderText(cfg.freeform_message, cart);
    payload = { type: 'text', text: { body } };
  } else {
    body = '[Template: ' + cfg.template_name + '] ' +
      renderText('{item} {value}', cart);
    payload = { type: 'template', template: { name: cfg.template_name,
      language: { code: cfg.template_language || 'en' },
      components: [{ type: 'body', parameters: templateParams(cfg, cart) }] } };
  }
  // Last-line quiet-hours guard (tick crossed 21:00 IST mid-send):
  // release the claim back to pending so the morning tick re-decides
  // under the grace rule instead of a stale claim marking it failed.
  if (isQuietHoursIST(clock())) {
    await patchCart(cart.id, { message_status: 'pending' },
      '&message_status=eq.claimed');
    return;
  }
  const waId = await sendWhatsApp(cart.phone, payload);
  if (!waId) { // Meta rejected / not configured: mark failed, no blind resend
    await patchCart(cart.id, { message_status: 'failed' });
    counts.failed++; return;
  }
  // Conditional: if the cart converted while Meta was sending, record the
  // send but never resurrect the cart back to message_sent/assigned.
  await patchCart(cart.id, { message_status: 'sent', message_sent_at: iso(nowMs),
    message_wa_id: waId, status: cart.agent ? 'assigned' : 'message_sent' },
    '&status=in.(pending,message_sent,assigned)');
  await recordKiaraMessage(cart, body, waId);
  counts.message_sent++;
}

// ---------- +35 min: agent assignment + lead + follow-up + alert ----------
async function processAssign(cart, cfg, nowMs, counts, clock = () => nowMs) {
  // Quiet hours: no assignment, lead or follow-up creation at night.
  // The cart stays unassigned and is assigned at/after 09:00 IST,
  // when the agent alert + follow-up reminder can actually go out.
  if (isQuietHoursIST(clock())) return;
  const orderNo = await convertedOrder(cart);
  // Crossed 21:00 IST mid-assignment: stop before any internal write
  // (converted patch, assignment claim, chat, lead, follow-up). The
  // cart stays unassigned and is assigned at/after 09:00 IST.
  if (isQuietHoursIST(clock())) return;
  if (orderNo) {
    await patchCart(cart.id, { status: 'converted', followup_status: 'cancelled',
      converted_order_no: orderNo,
      ...(cart.message_status === 'pending' ? { message_status: 'cancelled' } : {}) });
    counts.converted++; return;
  }
  const agent = await pickAgent(JSON.stringify(cart.items || cart.item || ''));
  if (isQuietHoursIST(clock())) return; // crossed during agent pick
  if (!agent) {
    await patchCart(cart.id, { followup_status: 'no_agent' });
    counts.failed++; return;
  }
  // Atomic claim: only the run that sets agent (was NULL) assigns.
  // followup_status stays 'pending' until the follow-up row really exists,
  // so a crash mid-assignment is visible to the repair pass in runCartTick.
  const claimed = await patchCart(cart.id,
    { agent, assigned_at: iso(nowMs), status: 'assigned',
      followup_status: 'pending' },
    '&agent=is.null&status=in.(pending,message_sent)');
  if (!claimed || !claimed.length) return;
  const assigned = { ...cart, agent };
  if (isQuietHoursIST(clock())) return; // claim stands; repair at 09:00
  // Give the agent the customer's chat in the CRM inbox (Kiara's +30 record
  // leaves agent=''), otherwise send-message 403s and the agent cannot
  // reply from the CRM or unlock Mark Done. Never steal another agent's
  // existing chat. No message is sent here.
  try {
    if (last10(cart.phone).length === 10) {
      const phone = '+91' + last10(cart.phone);
      const found = await sb('crm_chats?select=id,agent,phone&phone=ilike.*' +
        last10(cart.phone) + '*&limit=5');
      const chat = (Array.isArray(found.body) ? found.body : [])
        .find(c => last10(c.phone) === last10(cart.phone));
      if (isQuietHoursIST(clock())) return; // no chat write at night
      if (chat && !chat.agent) {
        await sb('crm_chats?id=eq.' + chat.id, { method: 'PATCH',
          body: JSON.stringify({ agent, updated_at: iso(nowMs) }) });
      } else if (!chat) {
        await sb('crm_chats', { method: 'POST', body: JSON.stringify({
          name: cart.customer_name || phone, phone, agent, status: 'Open',
          last_message: 'Abandoned cart: ' + (cart.item_summary || 'item'),
          updated_at: iso(nowMs) }) });
      }
    }
  } catch { /* inbox assignment is best-effort; lead/follow-up still run */ }
  // Lead for the agent pipeline. created_by='system' is server-set only
  // (never accepted from the browser, see api/db.js), so it may credit
  // the agent for WhatsApp echoes like a Meta lead, and it advances the
  // round-robin rotation. source_lead_id dedupes per checkout.
  if (isQuietHoursIST(clock())) return; // no lead creation at night
  let leadId = null;
  const lead = await sb('crm_leads?on_conflict=source_lead_id', {
    method: 'POST',
    headers: { Prefer: 'return=representation,resolution=ignore-duplicates' },
    body: JSON.stringify({
      name: cart.customer_name || 'Abandoned cart customer',
      phone: cart.phone, email: cart.email || '', address: '',
      platform: 'Shopify', campaign: '', form: '',
      requirement: 'Abandoned cart: ' + (cart.item_summary || 'item'),
      notes: 'Abandoned checkout ' + cart.checkout_id +
        (cart.checkout_url ? ' ' + cart.checkout_url : ''),
      source: 'Abandoned Cart', created_by: 'system', status: 'New',
      agent, value: cart.cart_value || 0,
      lead_date: iso(nowMs).slice(0, 10),
      source_lead_id: 'cart:' + cart.checkout_id,
    }),
  });
  if (lead.ok && Array.isArray(lead.body) && lead.body[0]) leadId = lead.body[0].id;
  // Follow-up due NOW: the existing reminders cadence alerts the agent
  // immediately, repeats every ~2 min, and escalates to admin if missed.
  // Mark Done still needs the agent's own recorded reply (sql/004 gate).
  if (isQuietHoursIST(clock())) return; // no follow-up creation at night
  const fu = await sb('crm_followups', { method: 'POST', body: JSON.stringify({
    name: (cart.customer_name || 'Customer') + ' (' + cart.phone + ')',
    phone: cart.phone, agent, time: iso(nowMs), done: false,
    note: 'Abandoned cart follow-up: ' + (cart.item_summary || 'item') +
      (cart.cart_value ? ' (₹' + Number(cart.cart_value).toLocaleString('en-IN') + ')' : '') +
      '. Kiara message: ' + (cart.message_status || 'pending') +
      (cart.checkout_url ? '. Checkout: ' + cart.checkout_url : '') +
      ' [cart:' + cart.checkout_id + ']',
  }) });
  const followupId = fu.ok && Array.isArray(fu.body) && fu.body[0] ? fu.body[0].id : null;
  // Direct WhatsApp alert to the agent (same pattern as reminders.js).
  // If the tick crossed into quiet hours after assignment, the alert
  // is withheld; the follow-up reminder fires at/after 09:00 IST.
  let alertStatus = isQuietHoursIST(clock()) ? 'quiet_hours' : 'failed';
  try {
    if (alertStatus === 'quiet_hours') throw new Error('quiet hours');
    const users = await sb('crm_users?select=name,phone&name=eq.' +
      encodeURIComponent(agent) + '&limit=1');
    const phone = Array.isArray(users.body) && users.body[0]
      ? last10(users.body[0].phone) : '';
    if (phone.length === 10 && isQuietHoursIST(clock())) {
      alertStatus = 'quiet_hours'; // crossed during the users lookup
    } else if (phone.length === 10) {
      const waId = await sendWhatsApp(phone, { type: 'text', text: { body:
        'Abandoned Cart Alert: ' + (cart.customer_name || 'Customer') +
        ' left ' + (cart.item_summary || 'an item') +
        (cart.cart_value ? ' (₹' + Number(cart.cart_value).toLocaleString('en-IN') + ')' : '') +
        ' in the cart. Please connect with the customer now.\nOpen CRM: https://printwellco-crm.vercel.app' } });
      if (waId) alertStatus = 'sent';
    }
  } catch { /* follow-up reminder is the backup alert */ }
  if (isQuietHoursIST(clock())) return; // repair pass finishes at 09:00
  await patchCart(cart.id, { lead_id: leadId, followup_id: followupId,
    agent_alert_status: alertStatus,
    followup_status: followupId ? 'assigned' : 'failed' });
  counts.assigned++;
}

// ---------- Scheduler tick (every minute via external cron) ----------
// nowArg: epoch ms (tests / fixed tick time), a clock function
// (reminders passes its live clock), or omitted for the live clock.
// The clock is re-read before every cart so a tick crossing 21:00 IST
// stops instead of sending/assigning into the night.
export async function runCartTick(nowArg) {
  const clock = typeof nowArg === 'function' ? nowArg
    : Number.isFinite(nowArg) ? () => nowArg : () => Date.now();
  const nowMs = clock();
  const counts = { message_sent: 0, assigned: 0, skipped: 0,
    converted: 0, failed: 0, expired: 0 };
  // Quiet hours first, before any database read/write: no customer
  // message, no assignment/lead/follow-up, no agent alert, and no
  // expiry/claim/repair mutation. Everything resumes at 09:00 IST.
  if (isQuietHoursIST(nowMs))
    return { ...counts, quiet_hours: true, skipped_reason: 'quiet_hours' };
  if (!dbConfig()) return { ...counts, skipped_reason: 'db_not_configured' };
  const cfg = await loadConfig();
  if (!cfg) return { ...counts, skipped_reason: 'settings_unavailable' };
  if (!cfg.enabled) return { ...counts, skipped_reason: 'disabled' };
  const dueBefore = iso(nowMs - MESSAGE_DELAY_MS);
  const r = await sb('crm_abandoned_carts?select=*&status=in.(pending,message_sent)' +
    '&abandoned_at=lte.' + encodeURIComponent(dueBefore) +
    '&order=abandoned_at.asc&limit=100');
  if (!r.ok || !Array.isArray(r.body))
    return { ...counts, skipped_reason: 'carts_unavailable' };
  for (const cart of r.body) {
    if (isQuietHoursIST(clock())) break; // crossed 21:00 IST mid-tick
    const abandonedMs = Date.parse(cart.abandoned_at);
    if (!Number.isFinite(abandonedMs) || abandonedMs > nowMs) continue;
    if (nowMs - abandonedMs > CART_EXPIRY_MS) {
      if (isQuietHoursIST(clock())) break; // no expiry write at night
      const done = await patchCart(cart.id,
        { status: 'expired', followup_status: 'cancelled',
          ...(cart.message_status === 'pending'
            ? { message_status: 'cancelled' } : {}) },
        '&status=in.(pending,message_sent)');
      if (done && done.length) counts.expired++;
      continue;
    }
    if (cart.message_status === 'claimed' && cart.message_claimed_at &&
        nowMs - Date.parse(cart.message_claimed_at) > CLAIM_STALE_MS) {
      if (isQuietHoursIST(clock())) break; // no stale-claim write at night
      // Crashed mid-send: never resend blindly (could duplicate).
      await patchCart(cart.id, { message_status: 'failed' },
        '&message_status=eq.claimed');
      counts.failed++;
      cart.message_status = 'failed';
    }
    if (cart.message_status === 'pending' &&
        nowMs >= abandonedMs + MESSAGE_DELAY_MS) {
      if (last10(cart.phone).length === 10)
        await processMessage(cart, cfg, nowMs, counts, clock);
      else { // no dialable number: agent still gets the cart at +35
        if (isQuietHoursIST(clock())) break;
        const done = await patchCart(cart.id,
          { message_status: 'skipped_no_phone' }, '&message_status=eq.pending');
        if (done && done.length) counts.skipped++;
      }
    }
    // Re-read message_status for the follow-up note after a send/skip.
    if (!cart.agent && nowMs >= abandonedMs + ASSIGN_DELAY_MS) {
      if (isQuietHoursIST(clock())) break; // no assignment at night
      const fresh = await sb('crm_abandoned_carts?select=*&id=eq.' + cart.id + '&limit=1');
      const row = Array.isArray(fresh.body) ? fresh.body[0] : null;
      if (row && !row.agent &&
          ['pending', 'message_sent'].includes(row.status))
        await processAssign(row, cfg, nowMs, counts, clock);
    }
  }
  // Repair: assignment claimed but lead/follow-up creation failed or the
  // run crashed mid-assignment (followup_status pending/failed, no
  // follow-up row, assigned >10 min ago so an in-flight assign is never
  // raced). Recreate once (markers dedupe), so the agent is never left
  // assigned with no lead or reminder.
  try {
    if (isQuietHoursIST(clock())) return { ...counts, quiet_hours: true };
    const broken = await sb('crm_abandoned_carts?select=*&status=eq.assigned' +
      '&followup_id=is.null&assigned_at=lte.' +
      encodeURIComponent(iso(nowMs - 10 * 60 * 1000)) +
      '&or=(followup_status.eq.failed,followup_status.eq.pending)' +
      '&order=id.asc&limit=20');
    for (const cart of Array.isArray(broken.body) ? broken.body : []) {
      // Crossed 21:00 IST: stop recreating lead/follow-up rows; the
      // morning repair pass retries (dedupe markers make it once-only).
      if (isQuietHoursIST(clock())) return { ...counts, quiet_hours: true };
      if (!cart.lead_id) {
        const lead = await sb('crm_leads?on_conflict=source_lead_id', {
          method: 'POST',
          headers: { Prefer: 'return=representation,resolution=ignore-duplicates' },
          body: JSON.stringify({
            name: cart.customer_name || 'Abandoned cart customer',
            phone: cart.phone, email: cart.email || '', address: '',
            platform: 'Shopify', campaign: '', form: '',
            requirement: 'Abandoned cart: ' + (cart.item_summary || 'item'),
            notes: 'Abandoned checkout ' + cart.checkout_id,
            source: 'Abandoned Cart', created_by: 'system', status: 'New',
            agent: cart.agent, value: cart.cart_value || 0,
            lead_date: iso(nowMs).slice(0, 10),
            source_lead_id: 'cart:' + cart.checkout_id }) });
        let leadId = lead.ok && Array.isArray(lead.body) && lead.body[0]
          ? lead.body[0].id : null;
        if (!leadId) {
          const ex = await sb('crm_leads?select=id&source_lead_id=eq.' +
            encodeURIComponent('cart:' + cart.checkout_id) + '&limit=1');
          leadId = Array.isArray(ex.body) && ex.body[0] ? ex.body[0].id : null;
        }
        if (leadId && !isQuietHoursIST(clock()))
          await patchCart(cart.id, { lead_id: leadId });
      }
      const marker = '[cart:' + cart.checkout_id + ']';
      const existing = await sb('crm_followups?select=id&note=ilike.*' +
        encodeURIComponent(marker) + '*&limit=1');
      let fuId = Array.isArray(existing.body) && existing.body[0]
        ? existing.body[0].id : null;
      if (!fuId && isQuietHoursIST(clock()))
        return { ...counts, quiet_hours: true };
      if (!fuId) {
        const fu = await sb('crm_followups', { method: 'POST', body: JSON.stringify({
          name: (cart.customer_name || 'Customer') + ' (' + cart.phone + ')',
          phone: cart.phone, agent: cart.agent, time: iso(nowMs), done: false,
          note: 'Abandoned cart follow-up: ' + (cart.item_summary || 'item') +
            ' ' + marker }) });
        fuId = fu.ok && Array.isArray(fu.body) && fu.body[0] ? fu.body[0].id : null;
      }
      if (fuId && !isQuietHoursIST(clock())) await patchCart(cart.id,
        { followup_id: fuId, followup_status: 'assigned' });
    }
  } catch { /* repair is best-effort */ }
  return counts;
}

// ---------- Agent note -> Kiara offer (config-driven stub) ----------
// The agent's follow-up note is stored as Kiara's context. Offers come
// only from config (empty/disabled by default): with offers off, this
// saves the note and sends nothing. One offer send per cart, claimed
// atomically, same opt-in/window/template rules as the +30 message.
export async function sendOffer({ cartId, note, offerId, session, nowMs: nowArg }) {
  // Explicit nowMs is for tests; otherwise the live clock is re-read
  // at send time so an offer cannot cross into quiet hours.
  const clock = typeof nowArg === 'function' ? nowArg
    : Number.isFinite(nowArg) ? () => nowArg : () => Date.now();
  const nowMs = clock();
  const found = await sb('crm_abandoned_carts?select=*&id=eq.' +
    encodeURIComponent(cartId) + '&limit=1');
  const cart = Array.isArray(found.body) ? found.body[0] : null;
  if (!cart) return { status: 404, body: { error: 'Abandoned cart not found.' } };
  const isAdmin = session.role === 'Admin';
  if (!isAdmin && cart.agent !== session.name)
    return { status: 403, body: { error: 'This cart is not assigned to you.' } };
  if (['converted', 'cancelled', 'expired'].includes(cart.status))
    return { status: 409, body: { error: 'This cart is already ' + cart.status + '.' } };
  if (last10(cart.phone).length !== 10)
    return { status: 400, body: { error: 'This cart has no valid customer phone number.' } };
  const cleanNote = String(note || '').trim().slice(0, 2000);
  if (cleanNote) await patchCart(cart.id, { agent_note: cleanNote });
  // Quiet hours 21:00-09:00 IST: the note above is internal and saved,
  // but Kiara must not send the offer to the customer at night. No
  // claim is taken, so the agent can retry the same offer after
  // 09:00 IST (offer_status is left exactly as it was).
  if (isQuietHoursIST(clock()))
    return { status: 200, body: { ok: true, sent: false, reason: 'quiet_hours',
      message: 'Note saved. Offers are not sent during quiet hours (9 PM to 9 AM IST). Please try again after 9 AM.' } };
  const cfg = await loadConfig();
  if (!cfg || !cfg.enabled)
    return { status: 200, body: { ok: true, sent: false, reason: 'feature_disabled',
      message: 'Note saved. Abandoned cart offers are not enabled yet.' } };
  const offer = cfg.offers.find(o => o && String(o.id) === String(offerId || '')) ||
    (cfg.offers.length === 1 ? cfg.offers[0] : null);
  if (!cfg.offers_enabled || !offer || !String(offer.text || '').trim()) {
    if (cart.offer_status === 'disabled' || cart.offer_status === 'pending')
      await patchCart(cart.id, { offer_status: 'disabled' });
    return { status: 200, body: { ok: true, sent: false, reason: 'offers_disabled',
      message: 'Note saved for Kiara. Offers are not configured yet, so nothing was sent.' } };
  }
  if (cart.offer_status === 'sent')
    return { status: 200, body: { ok: true, sent: false, reason: 'already_sent',
      message: 'Kiara already sent an offer for this cart.' } };
  // A failed/opted-out offer is never retried blindly: Meta may have
  // accepted a send whose response was lost, and a STOP must stay final
  // for this cart. Retry is allowed only from config/consent skips.
  if (cart.offer_status === 'failed' || cart.offer_status === 'skipped_optout')
    return { status: 200, body: { ok: true, sent: false, reason: 'offer_' + cart.offer_status,
      message: 'Note saved. The offer was not sent again; please ask the admin to check this cart.' } };
  // Re-check right before claiming: crossing during config load must
  // not take a claim at night either.
  if (isQuietHoursIST(clock()))
    return { status: 200, body: { ok: true, sent: false, reason: 'quiet_hours',
      message: 'Note saved. Offers are not sent during quiet hours (9 PM to 9 AM IST). Please try again after 9 AM.' } };
  const claimed = await patchCart(cart.id,
    { offer_status: 'claimed', offer_id: String(offer.id) },
    '&offer_status=in.(disabled,pending,skipped_no_optin,skipped_no_template,skipped_test_mode)' +
    '&status=in.(pending,message_sent,assigned)');
  if (!claimed || !claimed.length)
    return { status: 200, body: { ok: true, sent: false, reason: 'already_claimed' } };
  const { lastInboundMs, stopped } = await inboundContext(cart);
  const decision = decideSend({ phone: cart.phone,
    optIn: cart.whatsapp_opt_in === true, lastInboundMs, nowMs, cfg,
    templateName: cfg.offer_template_name || cfg.template_name,
    freeformConfigured: true, stopped });
  if (decision.action === 'skip') {
    if (isQuietHoursIST(clock())) {
      await patchCart(cart.id, { offer_status: 'pending' },
        '&offer_status=eq.claimed');
      return { status: 200, body: { ok: true, sent: false, reason: 'quiet_hours',
        message: 'Note saved. Offers are not sent during quiet hours (9 PM to 9 AM IST). Please try again after 9 AM.' } };
    }
    await patchCart(cart.id, { offer_status: decision.reason });
    return { status: 200, body: { ok: true, sent: false, reason: decision.reason,
      message: 'Offer not sent: customer has not opted in or the 24-hour window is closed.' } };
  }
  let body, payload;
  if (decision.action === 'freeform') {
    body = renderText(offer.text, cart);
    payload = { type: 'text', text: { body } };
  } else {
    body = '[Template: ' + (cfg.offer_template_name || cfg.template_name) + '] ' +
      renderText(offer.text, cart);
    payload = { type: 'template', template: {
      name: cfg.offer_template_name || cfg.template_name,
      language: { code: cfg.template_language || 'en' },
      components: [{ type: 'body', parameters: templateParams(cfg, cart) }] } };
  }
  if (isQuietHoursIST(clock())) {
    // Crossed into quiet hours after claiming: release the claim to
    // pending (a retryable state) and send nothing.
    await patchCart(cart.id, { offer_status: 'pending' },
      '&offer_status=eq.claimed');
    return { status: 200, body: { ok: true, sent: false, reason: 'quiet_hours',
      message: 'Note saved. Offers are not sent during quiet hours (9 PM to 9 AM IST). Please try again after 9 AM.' } };
  }
  const waId = await sendWhatsApp(cart.phone, payload);
  if (!waId) {
    await patchCart(cart.id, { offer_status: 'failed' });
    return { status: 502, body: { error: 'WhatsApp could not send the offer. Nothing was promised to the customer.' } };
  }
  await patchCart(cart.id, { offer_status: 'sent', offer_sent_at: iso(nowMs) });
  await recordKiaraMessage({ ...cart }, body, waId);
  return { status: 200, body: { ok: true, sent: true } };
}

// ---------- HTTP handler (dispatched from api/reminders.js) ----------
// nowMs is injectable for tests only, never read from the request.
export default async function handler(req, res, nowMs) {
  if (!dbConfig())
    return res.status(503).json({ error: 'Server is not configured. Contact the admin.' });
  const action = String((req.query && req.query.action) ||
    (req.body && req.body.action) || 'tick');
  try {
    if (action === 'offer') {
      const session = readSession(req);
      if (!session) return res.status(401).json({ error: 'Not signed in.' });
      if (session.preview)
        return res.status(403).json({ error: 'Preview login is read-only.' });
      if (session.mcp)
        return res.status(403).json({ error: 'Please set your own password first, then continue.', must_change_password: true });
      if (req.method !== 'POST')
        return res.status(405).json({ error: 'Method not allowed.' });
      if (rateLimited(req, 'cart-offer:' + session.uid, 60, 60 * 1000))
        return tooMany(res);
      const cartId = Number((req.body || {}).cart_id);
      if (!Number.isInteger(cartId) || cartId <= 0)
        return res.status(400).json({ error: 'cart_id is required.' });
      const out = await sendOffer({ cartId, note: (req.body || {}).note,
        offerId: (req.body || {}).offer_id, session, nowMs });
      if (out.body && out.body.sent)
        await audit(req, session, 'cart_offer_sent', 'crm_abandoned_carts', cartId, {});
      return res.status(out.status).json(out.body);
    }
    // Machine actions: CRON_SECRET only, fail closed (shopify-sync pattern).
    if (!cronAuthorized(req)) return res.status(401).json({ error: 'unauthorized' });
    if (rateLimited(req, 'abandoned-cart', 240, 60 * 1000)) return tooMany(res);
    if (action === 'tick') {
      const counts = await runCartTick(nowMs);
      return res.status(200).json({ ok: true, ...counts });
    }
    if (req.method !== 'POST')
      return res.status(405).json({ error: 'Method not allowed.' });
    if (action === 'ingest') {
      const list = req.body && Array.isArray(req.body.checkouts) ? req.body.checkouts : null;
      if (!list) return res.status(400).json({ error: 'checkouts array is required.' });
      if (list.length > MAX_CHECKOUTS)
        return res.status(400).json({ error: 'Too many checkouts in one request (max ' + MAX_CHECKOUTS + ').' });
      const out = await ingestCheckouts(list);
      if (out.error) return res.status(400).json(out);
      await audit(req, { email: 'abandoned-cart', role: 'System' }, 'ingest',
        'crm_abandoned_carts', null, out);
      return res.status(200).json(out);
    }
    if (action === 'cancel') {
      const ids = req.body && Array.isArray(req.body.checkout_ids) ? req.body.checkout_ids : null;
      if (!ids) return res.status(400).json({ error: 'checkout_ids array is required.' });
      const out = await cancelCheckouts(ids, (req.body || {}).order_no);
      return res.status(200).json(out);
    }
    return res.status(400).json({ error: 'Unknown action.' });
  } catch (e) {
    console.error('abandoned-cart: handler failed', e && e.message);
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
}

export { maskPhone };

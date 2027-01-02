// CRM inbox reply -> customer, through official Meta messaging APIs only.
// Underscore file = NOT a Vercel function (Hobby caps deployments at 12
// functions; this CRM already uses all 12). Public route contract is
// unchanged: POST /api/send-message {phone, text} -> {ok, recorded},
// rewritten in vercel.json to /api/db?send=message, which dispatches here.
// Adding it as its own api/*.js file would break the deploy
// (exceeded_serverless_functions_per_deployment).
// WhatsApp: Cloud API from PHONE_NUMBER_ID (shared inbox number; the official
// 987 number is untouched until Coexistence approval). Facebook/Instagram:
// Messenger Platform Send API with PAGE_ACCESS_TOKEN, recipient = PSID/IGSID
// stored as 'fb:<id>' / 'ig:<id>' in crm_chats.phone.
// Rules: signed-in session required; agents may reply only to chats assigned
// to them (replying to an unassigned chat claims it first); preview sessions are read-only; the outbound row is recorded with
// sender='agent' ONLY after Meta accepts the message, so a failed send can
// never unlock the Mark Done gate.
import { sb, dbConfig, readSession, rateLimited, tooMany, audit, whatsappEnv,
  canonicalPhone, identityKey, isQuietHoursIST, quietHoursResumeIST, maskPhone } from './_lib.js';
import { sendMyOperatorWhatsApp, myOperatorWhatsAppConfig }
  from './_myoperator-whatsapp.js';

const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);

async function recordOutbound(identity, agent, body, waId) {
  const core = { phone: identity, sender: 'agent', body, agent };
  const ext = { ...core, text: body, direction: 'outbound',
    created_at: new Date().toISOString(),
    ...(waId ? { wa_message_id: String(waId) } : {}) };
  const path = waId ? 'crm_messages?on_conflict=wa_message_id' : 'crm_messages';
  const headers = waId ? { Prefer: 'return=representation,resolution=ignore-duplicates' } : undefined;
  let ins = await sb(path, { method: 'POST', headers, body: JSON.stringify(ext) });
  if (!ins.ok) ins = await sb('crm_messages', { method: 'POST', body: JSON.stringify(core) });
  const canon = canonicalPhone(identity) || identity;
  const chatPath = /^(fb|ig):/.test(canon)
    ? 'crm_chats?phone=eq.' + encodeURIComponent(canon)
    : 'crm_chats?phone=ilike.*' + canon.slice(3) + '*';
  await sb(chatPath,
    { method: 'PATCH', body: JSON.stringify({ last_message: body, updated_at: new Date().toISOString() }) });
  return ins.ok;
}

// nowMs injectable for tests only; never read from the request.
export default async function handler(req, res, nowMs) {
  const clock = Number.isFinite(nowMs) ? () => nowMs : () => Date.now();
  if (!dbConfig()) return res.status(503).json({ error: 'Server is not configured. Contact the admin.' });
  const session = readSession(req);
  if (!session) return res.status(401).json({ error: 'Not signed in.' });
  if (session.preview) return res.status(403).json({ error: 'Preview login is read-only.' });
  if (session.mcp) return res.status(403).json({ error: 'Please set your own password first, then continue.', must_change_password: true });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  if (rateLimited(req, 'send-message:' + session.uid, 60, 60 * 1000)) return tooMany(res);

  const identity = String((req.body || {}).phone || '').trim();
  const text = String((req.body || {}).text || '').trim().slice(0, 4000);
  const tplIn = (req.body || {}).template;
  const template = tplIn && typeof tplIn === 'object' && String(tplIn.name || '').trim()
    ? { name: String(tplIn.name).trim().slice(0, 120),
        language: String(tplIn.language || 'en').trim().slice(0, 20),
        params: Array.isArray(tplIn.params)
          ? tplIn.params.slice(0, 20).map(v => String(v).slice(0, 500)) : [] }
    : null;
  if (!identity || (!text && !template)) return res.status(400).json({ error: 'Chat and message text are required.' });
  if (text && template) return res.status(400).json({ error: 'Send either a message or a template, not both.' });

  // Chat must exist; agents reply only to their own assigned chats.
  // Lookup is by CANONICAL identity: every format variant row
  // (+91 / 91 / 0 / spaces) of this customer is considered, so an
  // Unassigned duplicate can never be used to reply while another
  // agent holds a variant — and holding one duplicate does not
  // authorise a reply when another agent holds a second duplicate.
  const canon = canonicalPhone(identity) || identity;
  const key = identityKey(identity);
  const lookupFor = (cols) => /^(fb|ig):/.test(canon)
    ? 'crm_chats?select=' + cols + '&phone=eq.' + encodeURIComponent(canon) + '&limit=100'
    : 'crm_chats?select=' + cols + '&phone=ilike.*' + canon.slice(3) + '*&limit=100';
  // source/provider_conversation_id arrive with sql/011; pre-011 the
  // select fails and we retry core columns (route stays Meta).
  let lookup = lookupFor('id,phone,agent,source,provider_conversation_id');
  let found = await sb(lookup);
  if (!found.ok) { lookup = lookupFor('id,phone,agent'); found = await sb(lookup); }
  if (!found.ok || !Array.isArray(found.body)) {
    return res.status(502).json({ error: 'database query failed' });
  }
  const rows = found.body.filter(c => identityKey(c.phone) === key);
  const isAdmin = session.role === 'Admin';
  const otherHeld = rows.some(c => String(c.agent || '').trim() &&
    String(c.agent).trim() !== session.name);
  const chat = rows.find(c => String(c.agent || '').trim() === session.name) ||
    rows.find(c => !String(c.agent || '').trim()) || rows[0] || null;
  if (!chat) return res.status(404).json({ error: 'Chat not found. Refresh the inbox.' });
  if (!isAdmin && otherHeld) {
    await audit(req, session, 'send_denied_duplicate', 'crm_chats', chat.id);
    return res.status(403).json({ error: 'This chat is assigned to another agent.' });
  }
  if (!isAdmin && String(chat.agent || '').trim() &&
      String(chat.agent).trim() !== session.name) {
    await audit(req, session, 'send_denied_not_assigned', 'crm_chats', chat.id);
    return res.status(403).json({ error: 'This chat is not assigned to you.' });
  }
  // Quiet hours 21:00-09:00 IST (Tarun 03:35): a manual message to a
  // live customer at night is allowed ONLY as a reply to a
  // customer-initiated message within the last 24 hours. Proactive
  // manual sends are deferred (not sent, not silently dropped: the
  // agent is told, and the deferral is audit-logged for admin).
  // Route: a chat recorded source='myoperator' (shared WhatsApp inbox
  // via MyOperator) replies through the MyOperator WhatsApp API; every
  // other WhatsApp chat keeps the existing Meta route. Never both send
  // paths on the same number — the recorded source decides.
  const isWhatsAppChat = !/^(fb|ig):/.test(canon);
  const viaMyOperator = isWhatsAppChat &&
    (String(chat.source || '') === 'myoperator' ||
     String(process.env.MYOPERATOR_WHATSAPP_DEFAULT_SEND || '') === '1');
  if (template && !viaMyOperator) {
    return res.status(400).json({ error: 'Template sending is available on shared WhatsApp chats. For this chat, reply with a message inside the 24-hour window.' });
  }
  // Recent thread once: STOP opt-out + last customer message drive the
  // quiet-hours rule and the MyOperator 24-hour free-text window.
  let lastInbound = 0; let stopped = false;
  if (viaMyOperator || isQuietHoursIST(clock())) {
    const msgLookup = /^(fb|ig):/.test(canon)
      ? 'crm_messages?select=phone,sender,direction,body,created_at&phone=eq.' +
        encodeURIComponent(canon) + '&order=id.desc&limit=100'
      : 'crm_messages?select=phone,sender,direction,body,created_at&phone=ilike.*' +
        canon.slice(3) + '*&order=id.desc&limit=100';
    const mr = await sb(msgLookup);
    const thread = (mr.ok && Array.isArray(mr.body) ? mr.body : [])
      .filter(m => identityKey(m.phone) === key);
    const inboundRows = thread.filter(m =>
      String(m.sender || '').toLowerCase() === 'customer' ||
      String(m.direction || '').toLowerCase() === 'inbound');
    const times = inboundRows.map(m => Date.parse(m.created_at || ''))
      .filter(Number.isFinite);
    lastInbound = times.length ? Math.max(...times) : 0;
    const latestInbound = inboundRows
      .slice().sort((a, b) => Date.parse(b.created_at || 0) -
        Date.parse(a.created_at || 0))[0];
    stopped = !!(latestInbound &&
      /^\s*(stop|unsubscribe|opt[\s-]?out)\s*[.!]?\s*$/i
        .test(String(latestInbound.body || '')));
  }
  if (viaMyOperator && stopped) {
    return res.status(409).json({ ok: false, sent: false,
      error: 'This customer opted out (STOP). No message was sent.' });
  }
  if (isQuietHoursIST(clock())) {
    if (!(lastInbound && clock() - lastInbound <= 24 * 3600 * 1000)) {
      await audit(req, session, 'quiet_hours_deferred_send', 'crm_chats', chat.id,
        { channel: canon.startsWith('fb:') ? 'facebook'
            : canon.startsWith('ig:') ? 'instagram' : 'whatsapp',
          customer: maskPhone(canon), resume_at: quietHoursResumeIST(clock()) });
      return res.status(409).json({ ok: false, sent: false,
        quiet_hours: true, deferred: true,
        resume_at: quietHoursResumeIST(clock()),
        error: 'Quiet hours (9 PM to 9 AM IST): this customer has not messaged in the last 24 hours, so the message was not sent. It is logged for the admin — please send after 9 AM IST.' });
    }
  }
  if (!isAdmin && String(chat.agent || '').trim() !== session.name) {
    // Replying to an UNASSIGNED shared-inbox chat claims it first
    // (guarded update: exactly one agent wins a race).
    let claimed = false;
    if (!String(chat.agent || '').trim()) {
      const guard = chat.agent === null ? '&agent=is.null'
        : '&agent=eq.' + encodeURIComponent(chat.agent || '');
      const r = await sb('crm_chats?id=eq.' + chat.id + guard, {
        method: 'PATCH', headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ agent: session.name,
          updated_at: new Date().toISOString() }),
      });
      if (r.ok && Array.isArray(r.body) && r.body.length) claimed = true;
      if (claimed) {
        // Duplicate race re-check, rollback if another agent claimed
        // a format-variant duplicate at the same moment.
        const again = await sb(lookup);
        const rows2 = (again.ok && Array.isArray(again.body) ? again.body : [])
          .filter(c => identityKey(c.phone) === key);
        if (rows2.some(c => String(c.agent || '').trim() &&
            String(c.agent).trim() !== session.name)) {
          await sb('crm_chats?id=eq.' + chat.id + '&agent=eq.' +
            encodeURIComponent(session.name), { method: 'PATCH',
            body: JSON.stringify({ agent: chat.agent }) });
          claimed = false;
        } else {
          await audit(req, session, 'claim_chat', 'crm_chats', chat.id,
            { via: 'reply' });
        }
      }
    }
    if (!claimed) {
      await audit(req, session, 'send_denied_not_assigned', 'crm_chats', chat.id);
      return res.status(403).json({ error: 'This chat is not assigned to you.' });
    }
  }
  // Recorded under the SENDER's own name: an admin reply must never unlock
  // the assigned agent's Mark Done gate (only the agent's own reply does).
  const agentName = session.name;

  try {
    let waId = null;
    if (identity.startsWith('fb:') || identity.startsWith('ig:')) {
      const token = process.env.PAGE_ACCESS_TOKEN;
      if (!token) return res.status(503).json({ error: 'Facebook/Instagram sending is not configured on the server.' });
      const r = await fetch('https://graph.facebook.com/v21.0/me/messages', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipient: { id: identity.slice(3) },
          messaging_type: 'RESPONSE', message: { text } }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(502).json({ error: 'Meta could not send this message. The 24-hour reply window may be closed.' });
      waId = j.message_id || null;
    } else if (viaMyOperator) {
      const digits = last10(identity);
      if (digits.length < 10) return res.status(400).json({ error: 'Invalid customer number.' });
      if (!myOperatorWhatsAppConfig().configured) {
        return res.status(503).json({ error: 'Shared WhatsApp sending is not configured on the server.' });
      }
      // Free text only inside the customer-initiated 24-hour window;
      // outside it an approved template is required (provider rule).
      if (!template && !(lastInbound && clock() - lastInbound <= 24 * 3600 * 1000)) {
        return res.status(409).json({ ok: false, sent: false,
          error: 'The 24-hour reply window is closed. Send an approved template instead.' });
      }
      const sent = await sendMyOperatorWhatsApp({
        to: identity, text: template ? '' : text, template,
        conversationId: chat.provider_conversation_id || '' });
      if (!sent.ok) {
        const msg = sent.errorCode === 'template_not_approved'
          ? 'That template is not approved. Pick an approved template.'
          : sent.errorCode === 'template_not_found'
            ? 'That template was not found on the shared WhatsApp account.'
            : sent.errorCode === 'ambiguous_phone_number'
              ? 'Shared WhatsApp number is not pinned on the server. Ask the admin to set it.'
              : 'Shared WhatsApp could not send this message. The 24-hour reply window may be closed; use an approved template.';
        return res.status(502).json({ error: msg });
      }
      waId = sent.id;
    } else {
      const digits = last10(identity);
      if (digits.length < 10) return res.status(400).json({ error: 'Invalid customer number.' });
      const { token, phoneNumberId: phoneId } = whatsappEnv();
      if (!token || !phoneId) return res.status(503).json({ error: 'WhatsApp sending is not configured on the server.' });
      const r = await fetch('https://graph.facebook.com/v21.0/' + phoneId + '/messages', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: '91' + digits,
          type: 'text', text: { body: text } }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !(j.messages && j.messages[0])) {
        return res.status(502).json({ error: 'WhatsApp could not send this message. The 24-hour reply window may be closed; use an approved template from the shared inbox.' });
      }
      waId = j.messages[0].id;
    }
    const recordedBody = template
      ? '[Template: ' + template.name + ']' +
        (template.params.length ? ' ' + template.params.join(' | ') : '')
      : text;
    const recorded = await recordOutbound(canon, agentName, recordedBody, waId);
    await audit(req, session, 'send_message', 'crm_chats', chat.id,
      { channel: identity.startsWith('fb:') ? 'facebook' : identity.startsWith('ig:') ? 'instagram' : 'whatsapp',
        route: viaMyOperator ? 'myoperator' : 'meta',
        ...(template ? { template: template.name } : {}), recorded });
    return res.status(200).json({ ok: true, recorded });
  } catch (e) {
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
}

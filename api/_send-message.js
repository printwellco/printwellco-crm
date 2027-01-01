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
// to them; preview sessions are read-only; the outbound row is recorded with
// sender='agent' ONLY after Meta accepts the message, so a failed send can
// never unlock the Mark Done gate.
import { sb, dbConfig, readSession, rateLimited, tooMany, audit } from './_lib.js';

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
  await sb('crm_chats?phone=eq.' + encodeURIComponent(identity),
    { method: 'PATCH', body: JSON.stringify({ last_message: body, updated_at: new Date().toISOString() }) });
  return ins.ok;
}

export default async function handler(req, res) {
  if (!dbConfig()) return res.status(503).json({ error: 'Server is not configured. Contact the admin.' });
  const session = readSession(req);
  if (!session) return res.status(401).json({ error: 'Not signed in.' });
  if (session.preview) return res.status(403).json({ error: 'Preview login is read-only.' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  if (rateLimited(req, 'send-message:' + session.uid, 60, 60 * 1000)) return tooMany(res);

  const identity = String((req.body || {}).phone || '').trim();
  const text = String((req.body || {}).text || '').trim().slice(0, 4000);
  if (!identity || !text) return res.status(400).json({ error: 'Chat and message text are required.' });

  // Chat must exist; agents reply only to their own assigned chats.
  const found = await sb('crm_chats?select=id,phone,agent&phone=eq.' +
    encodeURIComponent(identity) + '&limit=1');
  const chat = Array.isArray(found.body) ? found.body[0] : null;
  if (!chat) return res.status(404).json({ error: 'Chat not found. Refresh the inbox.' });
  const isAdmin = session.role === 'Admin';
  if (!isAdmin && chat.agent !== session.name) {
    await audit(req, session, 'send_denied_not_assigned', 'crm_chats', chat.id);
    return res.status(403).json({ error: 'This chat is not assigned to you.' });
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
    } else {
      const digits = last10(identity);
      if (digits.length < 10) return res.status(400).json({ error: 'Invalid customer number.' });
      const token = process.env.WHATSAPP_TOKEN;
      const phoneId = process.env.PHONE_NUMBER_ID;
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
    const recorded = await recordOutbound(identity, agentName, text, waId);
    await audit(req, session, 'send_message', 'crm_chats', chat.id,
      { channel: identity.startsWith('fb:') ? 'facebook' : identity.startsWith('ig:') ? 'instagram' : 'whatsapp', recorded });
    return res.status(200).json({ ok: true, recorded });
  } catch (e) {
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
}

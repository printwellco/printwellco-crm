import { readSession, whatsappEnv } from './_lib.js';

// GET /api/health -> public liveness only.
// GET /api/health?whatsapp=1 -> signed-in WhatsApp integration status:
// configured/not-configured booleans only. No phone number (official,
// shared or personal) and no account/phone-number id is ever returned.
export default async function handler(req, res) {
  const q = req.query || {};
  if (q.whatsapp === '1' || q.whatsapp === 'true') {
    const session = readSession(req);
    if (!session) return res.status(401).json({ error: 'Not signed in.' });
    const wa = whatsappEnv();
    const configured = {
      token: !!wa.token,
      phone_number_id: !!wa.phoneNumberId,
      verify_token: !!wa.verifyToken,
      app_secret: !!wa.appSecret,
    };
    const integrated = configured.token && configured.phone_number_id && configured.verify_token;
    return res.status(200).json({
      ok: true, whatsapp: {
        integrated,
        configured,
        kiara: 'dummy-test-available',
        priya: 'dummy-test-available', // legacy key kept for backward compatibility (pre-Kiara rename)
        inbox: integrated ? 'shared-inbox-connected' : 'shared-inbox-not-configured',
        official_number: 'untouched-not-displayed',
        shared_number: 'not-displayed',
        note: integrated
          ? 'Shared inbox is configured. Kiara dummy test sends nothing.'
          : 'WhatsApp is not fully configured on the server yet. Kiara dummy test sends nothing.',
      },
    });
  }
  return res.status(200).json({ ok: true, service: 'printwellco-crm', time: new Date().toISOString() });
}

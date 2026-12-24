// Meta WhatsApp Cloud API webhook (Vercel serverless)
// Env vars in Vercel: VERIFY_TOKEN, WHATSAPP_TOKEN, PHONE_NUMBER_ID
export default async function handler(req, res) {
  if (req.method === 'GET') {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && token === process.env.VERIFY_TOKEN) {
      return res.status(200).send(challenge);
    }
    return res.status(403).send('Forbidden');
  }
  if (req.method === 'POST') {
    // TODO: parse message, save lead to DB (Supabase/Neon free tier),
    // allot agent round-robin, reply via Graph API.
    return res.status(200).json({ received: true });
  }
  return res.status(405).send('Method not allowed');
}

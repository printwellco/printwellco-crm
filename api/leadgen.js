// Meta Lead Ads webhook.
// GET: verification handshake (VERIFY_TOKEN, WHATSAPP_VERIFY_TOKEN fallback).
// POST: X-Hub-Signature-256 verified with META_APP_SECRET on the raw body,
// then each leadgen_id is fetched from Graph and imported with dedupe.
// Fail closed: without META_APP_SECRET nothing is imported.
import crypto from 'node:crypto';
import { fetchGraphLead, importMetaLead } from './_lead.js';
import shopifyWebhookHandler from './_shopify-webhook.js';

export const config = { api: { bodyParser: false } };

function readRaw(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function signatureOk(raw, header) {
  if (!header) return false;
  // Lead Ads and WhatsApp may live on the same Meta app; accept either
  // configured app secret, fail closed when neither is set.
  const secrets = [process.env.META_APP_SECRET, process.env.WHATSAPP_APP_SECRET].filter(Boolean);
  return secrets.some(secret => {
    const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
    const a = Buffer.from(String(header)), b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
}

export default async function handler(req, res) {
  // /api/shopify-webhook rewrites here (see vercel.json): this is the
  // raw-body function, which Shopify HMAC verification requires.
  if (req.query && req.query.source === 'shopify') {
    const raw = await readRaw(req);
    return shopifyWebhookHandler(req, res, raw);
  }
  if (req.method === 'GET') {
    const verifyToken = process.env.VERIFY_TOKEN || process.env.WHATSAPP_VERIFY_TOKEN;
    if (verifyToken && req.query['hub.verify_token'] === verifyToken) {
      return res.status(200).send(req.query['hub.challenge']);
    }
    return res.status(403).send('bad token');
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });

  const raw = await readRaw(req);
  if (!signatureOk(raw, req.headers['x-hub-signature-256'])) {
    return res.status(401).json({ error: 'bad signature' });
  }
  let body = {};
  try { body = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ error: 'bad json' }); }

  const results = [];
  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      if (change.field !== 'leadgen') continue;
      const leadId = change.value && change.value.leadgen_id;
      if (!leadId) continue;
      const lead = await fetchGraphLead(leadId);
      if (!lead) { results.push({ leadgen_id: String(leadId), ok: false, error: 'graph fetch failed' }); continue; }
      const r = await importMetaLead(lead);
      results.push({ leadgen_id: String(leadId), ...r });
    }
  }
  // Always 200 after a valid signature so Meta does not retry-storm;
  // failures are visible in the response log and fixed via admin backfill.
  return res.status(200).json({ ok: true, results });
}

// Print Well Co. — Shiprocket delivery-PIN serviceability endpoint.
// Vercel serverless function for the existing CRM app
// (printwellco-crm.vercel.app). Deploy as api/serviceability.js so the
// public route is https://printwellco-crm.vercel.app/api/serviceability
//
// Required Vercel environment variables (Production; never hardcode,
// never commit, never print):
//   SHIPROCKET_API_EMAIL       Shiprocket API-user email
//   SHIPROCKET_API_PASSWORD    Shiprocket API-user password
//   SHIPROCKET_PICKUP_PINCODE  6-digit pickup PIN code registered in Shiprocket
//
// Request:  GET /api/serviceability?pincode=110001
// Response: 200 { "serviceable": true }  — Shiprocket lists >=1 courier
//           200 { "serviceable": false } — Shiprocket lists no courier
//           400 { "error": "invalid pincode" }
//           429 { "error": "too many requests" }
//           502 { "error": "..." } — config/upstream failure. This is NOT
//               proof a PIN is unserviceable; the theme must not claim
//               "serviceable" on a 502 (it shows the contact-team line).

const ALLOWED_ORIGINS = new Set([
  'https://printwellco.in',
  'https://www.printwellco.in',
]);
const PIN_RE = /^[1-9][0-9]{5}$/;
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // re-auth well before expiry; 401 also forces refresh
const RESULT_TTL_MS = 60 * 60 * 1000; // cache a PIN answer for 1 hour
const RATE_LIMIT = 30; // requests per IP per minute (basic abuse guard)
const RATE_WINDOW_MS = 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 8000;

let tokenCache = { token: null, at: 0 };
const resultCache = new Map(); // pincode -> { serviceable, at }
const rateBuckets = new Map(); // ip -> [timestamps]

function resetForTests() {
  tokenCache = { token: null, at: 0 };
  resultCache.clear();
  rateBuckets.clear();
}

function setCors(req, res) {
  const origin = req.headers && (req.headers.origin || req.headers.Origin);
  res.setHeader('Vary', 'Origin');
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Accept, Content-Type');
    res.setHeader('Access-Control-Max-Age', '86400');
    return true;
  }
  return !origin; // no Origin (server-side/health check) is allowed through
}

function clientIp(req) {
  const fwd = req.headers && req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function rateLimited(ip) {
  const now = Date.now();
  const hits = (rateBuckets.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  hits.push(now);
  rateBuckets.set(ip, hits);
  if (rateBuckets.size > 5000) { // bound memory on a warm instance
    for (const [k, v] of rateBuckets) {
      if (!v.length || now - v[v.length - 1] >= RATE_WINDOW_MS) rateBuckets.delete(k);
    }
  }
  return hits.length > RATE_LIMIT;
}

async function fetchWithTimeout(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function getToken(email, password, forceRefresh) {
  if (!forceRefresh && tokenCache.token && Date.now() - tokenCache.at < TOKEN_TTL_MS) {
    return tokenCache.token;
  }
  const r = await fetchWithTimeout('https://apiv2.shiprocket.in/v1/external/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!r.ok) throw new Error('shiprocket auth failed');
  const data = await r.json().catch(() => null);
  if (!data || !data.token) throw new Error('shiprocket auth failed');
  tokenCache = { token: data.token, at: Date.now() };
  return tokenCache.token;
}

async function checkWithShiprocket(pickup, delivery, email, password) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getToken(email, password, attempt > 0);
    const url = 'https://apiv2.shiprocket.in/v1/external/courier/serviceability/'
      + '?pickup_postcode=' + encodeURIComponent(pickup)
      + '&delivery_postcode=' + encodeURIComponent(delivery)
      + '&cod=0&weight=0.5';
    const r = await fetchWithTimeout(url, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: 'Bearer ' + token },
    });
    if (r.status === 401 && attempt === 0) { // stale cached token: re-auth once
      tokenCache = { token: null, at: 0 };
      continue;
    }
    const data = await r.json().catch(() => null);
    const couriers = data && data.data && data.data.available_courier_companies;
    if (r.ok && Array.isArray(couriers)) return couriers.length > 0;
    // Shiprocket may answer a genuinely unserviceable PIN with a 404 /
    // "no courier" style body instead of an empty list. Only that clear
    // signal counts as false; every other upstream problem is a 502.
    const message = String((data && (data.message || data.error)) || '');
    if ((r.status === 404 || (data && data.status === 404))
        && /not serviceable|no courier|not available|unserviceable/i.test(message)) {
      return false;
    }
    throw new Error('shiprocket serviceability failed');
  }
  throw new Error('shiprocket serviceability failed');
}

export default async function handler(req, res) {
  const corsOk = setCors(req, res);
  if (req.method === 'OPTIONS') {
    return res.status(corsOk ? 204 : 403).end();
  }
  if (!corsOk) return res.status(403).json({ error: 'origin not allowed' });
  if (req.method !== 'GET') return res.status(405).json({ error: 'method not allowed' });
  if (rateLimited(clientIp(req))) {
    return res.status(429).json({ error: 'too many requests' });
  }

  let pincode = req.query && req.query.pincode;
  if (!pincode && req.url) {
    try { pincode = new URL(req.url, 'https://printwellco-crm.vercel.app').searchParams.get('pincode'); }
    catch { pincode = null; }
  }
  pincode = String(pincode || '').trim();
  if (!PIN_RE.test(pincode)) {
    return res.status(400).json({ error: 'invalid pincode' });
  }

  const cached = resultCache.get(pincode);
  if (cached && Date.now() - cached.at < RESULT_TTL_MS) {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.status(200).json({ serviceable: cached.serviceable });
  }

  const email = process.env.SHIPROCKET_API_EMAIL;
  const password = process.env.SHIPROCKET_API_PASSWORD;
  const pickup = String(process.env.SHIPROCKET_PICKUP_PINCODE || '').trim();
  if (!email || !password || !PIN_RE.test(pickup)) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(502).json({ error: 'serviceability check is not configured' });
  }

  try {
    const serviceable = await checkWithShiprocket(pickup, pincode, email, password);
    resultCache.set(pincode, { serviceable, at: Date.now() });
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.status(200).json({ serviceable });
  } catch {
    // Never leak upstream bodies/credentials; never claim serviceable.
    res.setHeader('Cache-Control', 'no-store');
    return res.status(502).json({ error: 'serviceability check unavailable' });
  }
}

handler.__resetForTests = resetForTests;

// Print Well Co. CRM — shared server-side security helpers.
// Server only. Never import this file from browser code.
// Required Vercel env (Production): SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
// SESSION_SECRET (32+ random chars). All fail closed when missing.
// AUTH_MODE=supabase -> passwords live in Supabase Auth (preferred, final state).
// AUTH_MODE unset/legacy -> scrypt hashes in crm_users.pass_hash (migration window only).
import crypto from 'node:crypto';

export function dbConfig() {
  const base = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) return null;
  return { base: base.replace(/\/$/, ''), key };
}
export function authMode() {
  return process.env.AUTH_MODE === 'supabase' ? 'supabase' : 'legacy';
}

// WhatsApp (official Meta Cloud API) env names. Vercel may carry either the
// WHATSAPP_-prefixed names or the older short names; accept both so a naming
// mismatch never silently disables Kiara/reminders. Read at call time (env
// can change between invocations/tests), never at module load. Values are
// secrets/ids from Vercel only — never hard-code them here.
// Precedence: WHATSAPP_* first for the WhatsApp number/verify token (the
// names reportedly set in Vercel); the app secret falls back to
// META_APP_SECRET only when WHATSAPP_APP_SECRET is unset, so a distinct
// Lead Ads app secret (api/leadgen.js, opposite precedence) is not clobbered
// when both are configured.
export function whatsappEnv() {
  return {
    token: process.env.WHATSAPP_TOKEN || process.env.WHATSAPP_ACCESS_TOKEN || '',
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || process.env.PHONE_NUMBER_ID || '',
    verifyToken: process.env.WHATSAPP_VERIFY_TOKEN || process.env.VERIFY_TOKEN || '',
    appSecret: process.env.WHATSAPP_APP_SECRET || process.env.META_APP_SECRET || '',
  };
}

// Kiara is ON by default, 24x7. No enabled/test_mode flag can silently
// turn her off: only an explicit KIARA_ENABLED=false|0|off kill switch
// stops auto-replies (recording + lead creation still run). Unset/typo =
// ON — fail-safe towards answering the customer.
export function kiaraEnabled() {
  const v = String(process.env.KIARA_ENABLED ?? process.env.PRIYA_ENABLED ?? '').trim().toLowerCase();
  return v !== 'false' && v !== '0' && v !== 'off';
}
// A 'Needs Human' handoff auto-resumes after this much outbound inactivity
// (no Kiara/agent reply), so a night handoff never leaves Kiara silent
// forever. Default 6h, env KIARA_HANDOFF_RESUME_HOURS tunable 1..72.
export const priyaEnabled = kiaraEnabled; // legacy alias
export function handoffResumeMs() {
  const h = Number(process.env.KIARA_HANDOFF_RESUME_HOURS ?? process.env.PRIYA_HANDOFF_RESUME_HOURS);
  const hours = (Number.isFinite(h) && h >= 1 && h <= 72) ? h : 6;
  return hours * 60 * 60 * 1000;
}

export async function sb(path, options = {}) {
  const cfg = dbConfig();
  if (!cfg) throw new Error('db not configured');
  const r = await fetch(cfg.base + '/rest/v1/' + path, {
    ...options,
    headers: {
      apikey: cfg.key,
      Authorization: 'Bearer ' + cfg.key,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
      ...(options.headers || {}),
    },
  });
  const text = await r.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { ok: r.ok, status: r.status, body };
}

// Supabase Auth (GoTrue) calls. Service-role key is server-only.
export async function supaAuth(path, options = {}) {
  const cfg = dbConfig();
  if (!cfg) throw new Error('db not configured');
  const r = await fetch(cfg.base + '/auth/v1/' + path, {
    method: options.method || 'GET',
    headers: {
      apikey: cfg.key,
      Authorization: 'Bearer ' + (options.bearer || cfg.key),
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    body: options.body,
  });
  const text = await r.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { ok: r.ok, status: r.status, body };
}

// ---- Password hashing: scrypt (legacy migration window only)
export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const N = 16384, r = 8, p = 1;
  const hash = crypto.scryptSync(String(password), salt, 64, { N, r, p });
  return ['scrypt', N, r, p, salt.toString('base64'), hash.toString('base64')].join('$');
}
export function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const [, N, r, p, saltB64, hashB64] = parts;
    const expected = Buffer.from(hashB64, 'base64');
    const actual = crypto.scryptSync(String(password), Buffer.from(saltB64, 'base64'),
      expected.length, { N: Number(N), r: Number(r), p: Number(p) });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch { return false; }
}

// ---- Session: HS256 JWT in an httpOnly cookie, verified on every API call.
// Role/name always come from crm_users at login time, never from the client.
const SESSION_COOKIE = 'pwc_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const b64url = (s) => Buffer.from(s).toString('base64url');

function sessionSecret() {
  const s = process.env.SESSION_SECRET;
  return s && s.length >= 32 ? s : null;
}
// Temporary PREVIEW-only viewer login (owner checking a preview deployment
// before the auth migration has run). Fail-closed unless ALL hold:
// VERCEL_ENV=preview, PREVIEW_TEMP_PASSWORD set in Preview env only (>=12
// chars, typed by the owner into Vercel — never in chat/code), and
// PREVIEW_TEMP_LOGIN_UNTIL is a future timestamp. The session it issues is
// flagged preview:true and every write/admin-action endpoint rejects it
// (read-only). Remove both env vars after the preview check; production
// never gets them, and this returns false there regardless.
export function previewTempPasswordMatches(password) {
  if (process.env.VERCEL_ENV !== 'preview') return false;
  const expected = process.env.PREVIEW_TEMP_PASSWORD || '';
  const until = Date.parse(process.env.PREVIEW_TEMP_LOGIN_UNTIL || '');
  // Window capped at 48h so a far-future typo cannot leave this live.
  if (expected.length < 12 || !Number.isFinite(until) ||
      until <= Date.now() || until > Date.now() + 48 * 3600e3) return false;
  const a = crypto.createHash('sha256').update(String(password || '')).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}
export function issueSession(res, user, options = {}) {
  const secret = sessionSecret();
  if (!secret) return false;
  const now = Math.floor(Date.now() / 1000);
  let ttlSec = SESSION_TTL_MS / 1000;
  if (options.preview) {
    const until = Date.parse(process.env.PREVIEW_TEMP_LOGIN_UNTIL || '');
    if (!Number.isFinite(until) || until <= Date.now()) return false;
    ttlSec = Math.min(ttlSec, Math.floor((until - Date.now()) / 1000));
    if (ttlSec <= 0) return false;
  }
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    iss: 'printwellco-crm', aud: 'printwellco-crm',
    sub: String(user.id), uid: user.id, email: user.email,
    name: user.name, role: user.role,
    ...(options.preview ? { preview: true } : {}),
    iat: now, exp: now + ttlSec,
  }));
  const sig = crypto.createHmac('sha256', secret).update(header + '.' + payload).digest('base64url');
  res.setHeader('Set-Cookie',
    `${SESSION_COOKIE}=${header}.${payload}.${sig}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${ttlSec}`);
  return true;
}
export function clearSession(res) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
}
export function verifyJwt(token) {
  const secret = sessionSecret();
  if (!secret || !token) return null;
  const parts = String(token).split('.');
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  let head;
  try { head = JSON.parse(Buffer.from(header, 'base64url').toString('utf8')); } catch { return null; }
  if (head.alg !== 'HS256' || head.typ !== 'JWT') return null; // no alg confusion / none
  const expected = crypto.createHmac('sha256', secret).update(header + '.' + payload).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (data.iss !== 'printwellco-crm' || data.aud !== 'printwellco-crm') return null;
    if (!data.exp || data.exp * 1000 < Date.now()) return null;
    if (!data.uid || !data.role) return null;
    return data;
  } catch { return null; }
}
export function readSession(req) {
  const cookie = String((req.headers && req.headers.cookie) || '');
  const match = cookie.split(';').map(s => s.trim()).find(s => s.startsWith(SESSION_COOKIE + '='));
  if (!match) return null;
  const session = verifyJwt(match.slice(SESSION_COOKIE.length + 1));
  if (session && session.preview) {
    // Preview sessions die with the window / outside preview, even if the
    // JWT itself has not expired and even if env vars are later removed.
    const until = Date.parse(process.env.PREVIEW_TEMP_LOGIN_UNTIL || '');
    if (process.env.VERCEL_ENV !== 'preview' ||
        !process.env.PREVIEW_TEMP_PASSWORD ||
        !Number.isFinite(until) || until <= Date.now()) return null;
  }
  return session;
}

// ---- Rate limiting (per serverless instance; pair with Vercel WAF in prod).
// Returns true when the caller is OVER the limit and must be rejected 429.
const buckets = new Map();
export function clientIp(req) {
  const fwd = String((req && req.headers && req.headers['x-forwarded-for']) || '');
  return (fwd.split(',')[0] || '').trim() || 'unknown';
}
export function rateLimited(req, key, limit, windowMs) {
  const now = Date.now();
  const k = key + '|' + clientIp(req);
  let arr = (buckets.get(k) || []).filter(t => now - t < windowMs);
  if (arr.length >= limit) { buckets.set(k, arr); return true; }
  arr.push(now);
  buckets.set(k, arr);
  if (buckets.size > 5000) {
    for (const [kk, vv] of buckets) if (!vv.length || now - vv[vv.length - 1] > windowMs) buckets.delete(kk);
  }
  return false;
}
export function tooMany(res) {
  if (res.setHeader) res.setHeader('Retry-After', '900');
  return res.status(429).json({ error: 'Too many attempts. Wait a few minutes and try again.' });
}

// ---- Audit log: best-effort insert into crm_audit_log, never blocks the action.
// Detail must contain ids/counts only — never passwords, tokens or full phone numbers.
export async function audit(req, session, action, tableName, recordId, detail) {
  try {
    await sb('crm_audit_log', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        actor_email: session ? session.email : 'system',
        actor_role: session ? session.role : 'System',
        action, table_name: tableName || null,
        record_id: recordId != null ? String(recordId) : null,
        detail: detail || {},
        ip: req ? clientIp(req) : null,
      }),
    });
  } catch { /* audit failure must not break CRM work */ }
}

// ---- Never send password material to the browser
export function sanitizeUser(u) {
  if (!u) return u;
  const { pass, pass_hash, otp, otp_expires, reset_token_hash, reset_expires_at, auth_user_id, ...safe } = u;
  return safe;
}
export function sanitizeRows(table, rows) {
  if (table !== 'crm_users' || !Array.isArray(rows)) return rows;
  return rows.map(sanitizeUser);
}
export function maskPhone(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  return d.length >= 4 ? '******' + d.slice(-4) : '******';
}

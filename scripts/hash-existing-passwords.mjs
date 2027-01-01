// One-time migration: hash every plain-text crm_users.pass into pass_hash,
// then null the plain value. Run AFTER sql/001_security.sql and a fresh backup.
// Usage (values never printed):
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/hash-existing-passwords.mjs
// Re-running is safe: rows that already have pass_hash are skipped.
import crypto from 'node:crypto';

const base = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!base || !key) { console.error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.'); process.exit(1); }
const H = { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Prefer: 'return=representation' };

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 });
  return ['scrypt', 16384, 8, 1, salt.toString('base64'), hash.toString('base64')].join('$');
}

const r = await fetch(base + '/rest/v1/crm_users?select=id,email,pass,pass_hash', { headers: H });
if (!r.ok) { console.error('Fetch failed: HTTP ' + r.status); process.exit(1); }
const users = await r.json();
let hashed = 0, skipped = 0, failed = 0;
for (const u of users) {
  if (u.pass_hash) { skipped++; continue; }
  if (!u.pass) { console.error('User ' + u.id + ' has no password at all — set one manually.'); failed++; continue; }
  const up = await fetch(base + '/rest/v1/crm_users?id=eq.' + u.id, {
    method: 'PATCH', headers: H,
    body: JSON.stringify({ pass_hash: hashPassword(u.pass), pass: null }),
  });
  if (up.ok) hashed++; else { failed++; console.error('User ' + u.id + ' update failed: HTTP ' + up.status); }
}
console.log(JSON.stringify({ total: users.length, hashed, skipped, failed }));
if (failed) process.exit(1);

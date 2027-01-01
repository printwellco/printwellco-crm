// One-time migration: create Supabase Auth users for every crm_users row and
// link auth_user_id. Run BEFORE sql/002 (while plain `pass` still exists) so
// people keep the same password. If `pass` is already gone, users get a
// random password and must use Forgot Password (needs SMTP) — the script
// says so loudly per user. Idempotent: linked users are skipped.
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY. Never prints passwords.
import crypto from 'node:crypto';

const base = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
if (!base || !key) { console.error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY'); process.exit(1); }
const H = { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };

const r = await fetch(base + '/rest/v1/crm_users?select=id,email,pass,auth_user_id', { headers: H });
if (!r.ok) { console.error('crm_users read failed HTTP ' + r.status); process.exit(1); }
const users = await r.json();
let created = 0, linked = 0, skipped = 0, failed = 0;

async function findAuthUser(email) {
  const lr = await fetch(base + '/auth/v1/admin/users?per_page=200', { headers: H });
  if (!lr.ok) return null;
  const j = await lr.json();
  return (j.users || []).find(u => String(u.email || '').toLowerCase() === email) || null;
}

for (const u of users) {
  const email = String(u.email || '').trim().toLowerCase();
  if (!email) { console.error('User ' + u.id + ' has no email — fix manually.'); failed++; continue; }
  if (u.auth_user_id) { skipped++; continue; }
  let authUser = await findAuthUser(email);
  if (!authUser) {
    const password = u.pass && String(u.pass).length >= 8
      ? String(u.pass)
      : crypto.randomBytes(24).toString('base64url');
    const cr = await fetch(base + '/auth/v1/admin/users', {
      method: 'POST', headers: H,
      body: JSON.stringify({ email, password, email_confirm: true }),
    });
    const cj = await cr.json().catch(() => null);
    if (!cr.ok || !cj || !cj.id) {
      console.error('Create failed for user ' + u.id + ' HTTP ' + cr.status); failed++; continue;
    }
    authUser = cj; created++;
    if (!u.pass || String(u.pass).length < 8) {
      console.log('User ' + u.id + ' (' + email + '): random password set — must use Forgot Password.');
    }
  }
  const up = await fetch(base + '/rest/v1/crm_users?id=eq.' + u.id, {
    method: 'PATCH', headers: H,
    body: JSON.stringify({ auth_user_id: authUser.id }),
  });
  if (!up.ok) { console.error('Link failed for user ' + u.id + ' HTTP ' + up.status); failed++; continue; }
  linked++;
}
console.log(`Done. created=${created} linked=${linked} already-linked=${skipped} failed=${failed} total=${users.length}`);
if (failed) process.exit(1);
console.log('Next: set AUTH_MODE=supabase in Vercel, redeploy, test admin+agent login, then run sql/002 and sql/003.');

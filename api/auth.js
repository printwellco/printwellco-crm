// POST /api/auth {action:'login',email,password}
// POST /api/auth {action:'logout'}
// GET  /api/auth            -> current session user (or 401)
// POST /api/auth {action:'change-password',currentPassword,newPassword}
// POST /api/auth {action:'admin-reset-password',userId|email,newPassword}
//   Admin-only agent lockout recovery that needs NO SMTP/OTP delivery:
//   the admin sets a temporary password and hands it to the agent in person;
//   the agent then changes it via change-password. Agent targets only.
// AUTH_MODE=supabase: password checked by Supabase Auth; role/name from crm_users.
// Legacy mode: scrypt hash in crm_users (migration window only, then dropped).
// Either way the browser only gets an httpOnly HS256 JWT session cookie.
import crypto from 'node:crypto';
import { sb, supaAuth, authMode, verifyPassword, hashPassword, issueSession, clearSession,
  readSession, sanitizeUser, dbConfig, rateLimited, tooMany, audit,
  previewTempPasswordMatches, withDefaultAgentRights, parseRightsValue } from './_lib.js';
import { distributeUnassignedWork } from './_lead.js';

async function findUser(email) {
  const r = await sb('crm_users?email=eq.' + encodeURIComponent(email) + '&select=*');
  return Array.isArray(r.body) ? r.body[0] : null;
}

// must_change_password lives in sql/007. Before that SQL runs the column
// may not exist: writes are best-effort and never block login/password
// change (the flag simply starts persisting once 007 is applied).
async function setMustChange(userId, value) {
  try {
    await sb('crm_users?id=eq.' + encodeURIComponent(userId), {
      method: 'PATCH', body: JSON.stringify({ must_change_password: !!value }),
    });
  } catch { /* column may not exist yet */ }
}
export default async function handler(req, res) {
  if (!dbConfig()) return res.status(503).json({ error: 'Server is not configured. Contact the admin.' });
  try {
    if (req.method === 'GET') {
      const s = readSession(req);
      if (!s) return res.status(401).json({ error: 'Not signed in.' });
      let mcp = !!s.mcp;
      if (!s.preview && s.email) {
        try {
          const u = await findUser(String(s.email).toLowerCase());
          if (u) mcp = !!u.must_change_password;
        } catch { /* session flag stands */ }
      }
      return res.status(200).json({ user: { id: s.uid, email: s.email, name: s.name, role: s.role, preview: !!s.preview, must_change_password: mcp } });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
    const { action } = req.body || {};

    if (action === 'logout') {
      const s = readSession(req);
      clearSession(res);
      await audit(req, s, 'logout', 'crm_users', s && s.uid);
      return res.status(200).json({ ok: true });
    }

    if (action === 'login') {
      const email = String(req.body.email || '').trim().toLowerCase();
      const password = String(req.body.password || '');
      if (!email || !password) return res.status(400).json({ error: 'Email and password are required.' });
      if (rateLimited(req, 'login:' + email, 10, 15 * 60 * 1000)) return tooMany(res);
      const user = await findUser(email);
      let ok = false;
      let preview = false;
      if (user && user.role === 'Admin' && previewTempPasswordMatches(password)) {
        ok = true; preview = true; // preview-only read-only viewer session
      } else if (user && authMode() === 'supabase') {
        const r = await supaAuth('token?grant_type=password', {
          method: 'POST', body: JSON.stringify({ email, password }),
        });
        // Token must belong to this CRM user (auth_user_id link), not just any account.
        ok = r.ok && r.body && r.body.user &&
          (!user.auth_user_id || r.body.user.id === user.auth_user_id) &&
          String(r.body.user.email || '').toLowerCase() === email;
      } else if (user) {
        ok = !!user.pass_hash && verifyPassword(password, user.pass_hash);
        // One-time migration window: SQL added pass_hash before the hash
        // script ran, so existing rows still have only the legacy plain
        // password. Accept it once (timing-safe), then immediately replace
        // it with a scrypt hash and clear the plain value. After SQL 002
        // drops the plain column this branch can never match.
        if (!ok && !user.pass_hash && typeof user.pass === 'string' && user.pass) {
          const a = Buffer.from(password); const b = Buffer.from(user.pass);
          ok = a.length === b.length && crypto.timingSafeEqual(a, b);
          if (ok) {
            const up = await sb('crm_users?id=eq.' + encodeURIComponent(user.id) + '&pass_hash=is.null', {
              method: 'PATCH', headers: { Prefer: 'return=representation' },
              body: JSON.stringify({ pass_hash: hashPassword(password), pass: null }),
            });
            if (!up.ok || !Array.isArray(up.body) || !up.body.length) ok = false;
          }
        }
      }
      // One generic error: do not reveal whether the email exists.
      if (!ok) {
        await audit(req, null, 'login_failed', 'crm_users', user && user.id, { email_domain: email.split('@')[1] || '' });
        return res.status(401).json({ error: 'Incorrect email or password.' });
      }
      // Future-agent auto-setup: an agent whose rights were never set
      // (or predate a right key) gets the defaults saved automatically
      // on login — no manual Settings step before they can work.
      if (!preview && user.role === 'Agent') {
        const merged = withDefaultAgentRights(user.rights);
        if (JSON.stringify(merged) !== JSON.stringify(parseRightsValue(user.rights))) {
          try {
            const up = await sb('crm_users?id=eq.' + encodeURIComponent(user.id), {
              method: 'PATCH', body: JSON.stringify({ rights: JSON.stringify(merged) }),
            });
            if (up.ok) user.rights = JSON.stringify(merged);
          } catch { /* defaults also apply server-side when missing */ }
        }
      }
      if (!issueSession(res, user, { preview })) {
        return res.status(503).json({ error: 'Server is not configured. Contact the admin.' });
      }
      await audit(req, { email: user.email, role: user.role }, 'login', 'crm_users', user.id, { mode: preview ? 'preview-temp' : authMode() });
      // Self-heal empty agent dashboards: distribute any Unassigned
      // backlog (leads/follow-ups/chats/carts) across current agents by
      // department / priority weight / daily cap before the CRM loads.
      // This is what gives an already-created agent (e.g. Mansi) her
      // share on next sign-in. Preview sessions never mutate data.
      // Best-effort: a distribution failure must never block sign-in.
      let distribution = null;
      if (!preview) {
        try {
          distribution = await distributeUnassignedWork();
          const moved = distribution.leads + distribution.followups +
            distribution.chats + distribution.carts;
          if (moved) await audit(req, { email: user.email, role: user.role },
            'distribute_unassigned', 'crm_users', user.id,
            { trigger: 'login', ...distribution });
        } catch { distribution = null; }
      }
      return res.status(200).json({ user: { ...sanitizeUser(user), preview },
        distribution });
    }

    if (action === 'change-password') {
      const s = readSession(req);
      if (!s) return res.status(401).json({ error: 'Not signed in.' });
      if (s.preview) return res.status(403).json({ error: 'Preview login is read-only.' });
      if (rateLimited(req, 'change-password:' + s.uid, 10, 15 * 60 * 1000)) return tooMany(res);
      const current = String(req.body.currentPassword || '');
      const next = String(req.body.newPassword || '');
      if (next.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
      // The temporary/current password can never be re-set as the new
      // one — that would defeat the forced first-login change.
      if (next === current) return res.status(400).json({
        error: 'New password must be different from your current (temporary) password.' });
      const user = await findUser(String(s.email).toLowerCase());
      if (!user) return res.status(401).json({ error: 'Current password is incorrect.' });
      if (authMode() === 'supabase') {
        // Re-authenticate with current password, then update via that user token.
        const r = await supaAuth('token?grant_type=password', {
          method: 'POST', body: JSON.stringify({ email: user.email, password: current }),
        });
        if (!r.ok || !r.body || !r.body.access_token) {
          return res.status(401).json({ error: 'Current password is incorrect.' });
        }
        const up = await supaAuth('user', {
          method: 'PUT', bearer: r.body.access_token,
          body: JSON.stringify({ password: next }),
        });
        if (!up.ok) return res.status(502).json({ error: 'Password could not be saved. Try again.' });
      } else {
        if (!verifyPassword(current, user.pass_hash)) {
          return res.status(401).json({ error: 'Current password is incorrect.' });
        }
        const up = await sb('crm_users?id=eq.' + encodeURIComponent(user.id), {
          method: 'PATCH', body: JSON.stringify({ pass_hash: hashPassword(next), pass: null }),
        });
        if (!up.ok) return res.status(502).json({ error: 'Password could not be saved. Try again.' });
      }
      await setMustChange(user.id, false);
      // Re-issue the session without the forced-change flag so the
      // agent can work immediately after setting their own password.
      issueSession(res, { ...user, must_change_password: false }, {});
      await audit(req, s, 'change_password', 'crm_users', user.id, { mode: authMode() });
      return res.status(200).json({ ok: true, must_change_password: false });
    }

    if (action === 'admin-reset-password') {
      const s = readSession(req);
      if (!s) return res.status(401).json({ error: 'Not signed in.' });
      if (s.preview) return res.status(403).json({ error: 'Preview login is read-only.' });
      if (s.role !== 'Admin') {
        await audit(req, s, 'admin_reset_denied', 'crm_users', req.body.userId);
        return res.status(403).json({ error: 'Admin access required.' });
      }
      if (rateLimited(req, 'admin-reset:' + s.uid, 10, 15 * 60 * 1000)) return tooMany(res);
      const next = String(req.body.newPassword || '');
      if (next.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
      let target = null;
      if (req.body.userId !== undefined && req.body.userId !== null && req.body.userId !== '') {
        if (!/^\d+$/.test(String(req.body.userId))) return res.status(400).json({ error: 'Bad user id.' });
        const r = await sb('crm_users?id=eq.' + encodeURIComponent(req.body.userId) + '&select=*');
        target = Array.isArray(r.body) ? r.body[0] : null;
      } else if (req.body.email) {
        target = await findUser(String(req.body.email).trim().toLowerCase());
      } else {
        return res.status(400).json({ error: 'Agent user id or email is required.' });
      }
      if (!target) return res.status(404).json({ error: 'Agent login not found.' });
      // Agent lockout only: an admin password is never reset from a session
      // (use change-password, or the Supabase dashboard if fully locked out).
      if (target.role === 'Admin') {
        await audit(req, s, 'admin_reset_denied_admin_target', 'crm_users', target.id);
        return res.status(403).json({ error: 'Admin passwords cannot be reset here.' });
      }
      if (authMode() === 'supabase') {
        if (!target.auth_user_id) {
          return res.status(409).json({
            error: 'This agent login is not linked to Supabase Auth yet. Run the migration first.',
          });
        }
        // Service-role Admin API: sets the password directly, no email/SMTP.
        const up = await supaAuth('admin/users/' + encodeURIComponent(target.auth_user_id), {
          method: 'PUT', body: JSON.stringify({ password: next }),
        });
        if (!up.ok) return res.status(502).json({ error: 'Password could not be saved. Try again.' });
      } else {
        const up = await sb('crm_users?id=eq.' + encodeURIComponent(target.id), {
          method: 'PATCH',
          body: JSON.stringify({
            pass_hash: hashPassword(next), pass: null,
            reset_token_hash: null, reset_expires_at: null,
          }),
        });
        if (!up.ok) return res.status(502).json({ error: 'Password could not be saved. Try again.' });
      }
      await setMustChange(target.id, true);
      await audit(req, s, 'admin_reset_password', 'crm_users', target.id, { mode: authMode() });
      return res.status(200).json({ ok: true, user: sanitizeUser(target) });
    }

    return res.status(400).json({ error: 'Unknown action.' });
  } catch (e) {
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
}

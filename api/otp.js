// Forgot password: strict two steps, rate-limited, audit-logged.
// 1) send   -> email OTP via Supabase Auth (needs custom SMTP to deliver a code)
// 2) verify -> OTP checked; one-time reset credential issued to the verifier only
// 3) reset  -> credential required; new password set in Supabase Auth
//              (AUTH_MODE=supabase) or as scrypt hash (legacy migration window).
// No plain password/OTP is ever stored in crm_users. The old 'VERIFIED' flag
// race is gone: reset needs the credential only the verifier received.
// Anti-enumeration: send/verify/reset answer identically whether or not the
// email has a CRM account (a failed OTP email is audit-logged, not revealed;
// the admin Reset Password button is the no-SMTP lockout fallback).
import crypto from 'node:crypto';
import { sb, supaAuth, authMode, hashPassword, dbConfig, rateLimited, tooMany, audit } from './_lib.js';

function tokenHash(t) {
  return crypto.createHash('sha256').update(String(t)).digest('hex');
}

export default async function handler(req, res) {
  if (!dbConfig()) return res.status(503).json({ error: 'Server is not configured. Contact the admin.' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  const { action, email, otp, newpass, resetToken } = req.body || {};
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) return res.status(400).json({ error: 'Email is required.' });
  if (!['send', 'verify', 'reset'].includes(action)) {
    return res.status(400).json({ error: 'Unknown action.' });
  }
  // Validate before any account lookup so the error cannot reveal existence.
  if (action === 'reset' && String(newpass || '').length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }
  const limit = action === 'send' ? 5 : 10;
  if (rateLimited(req, 'otp-' + action + ':' + cleanEmail, limit, 15 * 60 * 1000)) return tooMany(res);
  try {
    const r = await sb('crm_users?email=eq.' + encodeURIComponent(cleanEmail) + '&select=id,email,role');
    const user = Array.isArray(r.body) ? r.body[0] : null;
    // Same response either way for send — including when the OTP email
    // itself fails — so account existence is not revealed.
    if (action === 'send') {
      if (user) {
        const sr = await supaAuth('otp', {
          method: 'POST',
          body: JSON.stringify({ email: cleanEmail, create_user: false }),
        });
        await audit(req, null, sr.ok ? 'otp_send' : 'otp_send_failed', 'crm_users', user.id);
      }
      return res.status(200).json({ ok: true, sentTo: cleanEmail });
    }

    if (action === 'verify') {
      // Verify is attempted even for unknown emails; result is only honoured
      // for a real CRM user, and the error is identical either way.
      const vr = await supaAuth('verify', {
        method: 'POST',
        body: JSON.stringify({ type: 'email', email: cleanEmail, token: String(otp || '') }),
      });
      if (!vr.ok || !user) {
        await audit(req, null, 'otp_verify_failed', 'crm_users', user && user.id);
        return res.status(400).json({ error: 'Invalid or expired OTP.' });
      }
      await audit(req, null, 'otp_verify', 'crm_users', user.id);
      if (authMode() === 'supabase') {
        // Supabase access token is the reset credential; password is set with it.
        const token = vr.body && vr.body.access_token;
        if (!token) return res.status(502).json({ error: 'OTP verified but reset could not start. Try again.' });
        return res.status(200).json({ ok: true, resetToken: token });
      }
      const token = crypto.randomBytes(32).toString('base64url');
      await sb('crm_users?id=eq.' + user.id, {
        method: 'PATCH',
        body: JSON.stringify({
          reset_token_hash: tokenHash(token),
          reset_expires_at: new Date(Date.now() + 10 * 60000).toISOString(),
        }),
      });
      return res.status(200).json({ ok: true, resetToken: token });
    }

    if (action === 'reset') {
      // Unknown email gets the same error as a bad/expired reset credential.
      if (!user) return res.status(400).json({ error: 'Reset link expired. Request a new OTP.' });
      if (authMode() === 'supabase') {
        if (!resetToken) return res.status(400).json({ error: 'Reset link expired. Request a new OTP.' });
        // Confirm the token belongs to this user before changing the password.
        const me = await supaAuth('user', { method: 'GET', bearer: resetToken });
        if (!me.ok || !me.body || String(me.body.email || '').toLowerCase() !== cleanEmail) {
          return res.status(400).json({ error: 'Reset link expired. Request a new OTP.' });
        }
        const up = await supaAuth('user', {
          method: 'PUT', bearer: resetToken,
          body: JSON.stringify({ password: String(newpass) }),
        });
        if (!up.ok) return res.status(502).json({ error: 'Password could not be saved. Try again.' });
      } else {
        const full = await sb('crm_users?id=eq.' + user.id + '&select=id,reset_token_hash,reset_expires_at');
        const row = Array.isArray(full.body) ? full.body[0] : null;
        const ok = row && row.reset_token_hash && resetToken &&
          Buffer.from(tokenHash(resetToken)).length === Buffer.from(row.reset_token_hash).length &&
          crypto.timingSafeEqual(Buffer.from(tokenHash(resetToken)), Buffer.from(row.reset_token_hash)) &&
          new Date(row.reset_expires_at) > new Date();
        if (!ok) return res.status(400).json({ error: 'Reset link expired. Request a new OTP.' });
        const up = await sb('crm_users?id=eq.' + user.id, {
          method: 'PATCH',
          body: JSON.stringify({
            pass_hash: hashPassword(newpass), pass: null,
            reset_token_hash: null, reset_expires_at: null,
          }),
        });
        if (!up.ok) return res.status(502).json({ error: 'Password could not be saved. Try again.' });
      }
      // User set their own password via OTP: clear forced-change flag
      // (best-effort; column arrives with sql/007).
      try { await sb('crm_users?id=eq.' + user.id, { method: 'PATCH',
        body: JSON.stringify({ must_change_password: false }) }); } catch {}
      await audit(req, null, 'password_reset', 'crm_users', user.id, { mode: authMode() });
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: 'Unknown action.' });
  } catch (e) {
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
}

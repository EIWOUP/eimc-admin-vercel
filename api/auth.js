/* /api/auth
   GET                                   -> { admin: { id, name, accountId, sessionId, exp }, mail } or { admin: null }
   POST { action:'login', id, password, remember }
   POST { action:'logout' }
   Every attempt, success, lock-out and sign-out is written to admin_activity. */
import { body, configured, currentAdmin, endSession, fail, normId, sameOrigin, send, startSession, tooManyFails, verify } from './_auth.js';
import { origin } from './_ctx.js';
import { logActivity } from './_activity.js';
import { mailMode } from './_mail.js';

const BAD = 'That admin ID and password do not match.';

export default async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      const admin = await currentAdmin(req);
      if (!admin) return send(res, 200, { admin: null });
      return send(res, 200, { admin, mail: mailMode() });
    }
    if (req.method !== 'POST') return fail(res, 405, 'Method not allowed.');
    if (!sameOrigin(req)) return fail(res, 403, 'Bad origin.');
    const b = await body(req);
    const o = origin(req);

    if (b.action === 'logout') {
      const admin = await currentAdmin(req);
      const ended = await endSession(req, res);
      if (admin) await logActivity({ kind: 'logout', action: 'signed_out', admin, origin: o, sessionId: ended?.id || admin.sessionId });
      return send(res, 200, { ok: true });
    }

    if (b.action === 'login') {
      if (!configured()) return fail(res, 503, 'Admin sign-in is not set up: add ADMIN_SECRET (16+ characters) to the environment.');
      const id = normId(b.id), password = String(b.password || '').slice(0, 200);
      const failed = async (reason, account) => {
        await logActivity({ kind: 'login_failed', action: `login_${reason}`, origin: o, adminId: id || null,
          admin: account ? { accountId: account.id, id: account.admin_id } : {}, details: { reason, remember: !!b.remember } });
      };
      if (await tooManyFails(o.ip, id)) {
        await failed('locked');
        return fail(res, 429, 'Too many attempts. Wait 15 minutes and try again.', 'locked');
      }
      if (!id || !password) { await failed('empty'); return fail(res, 401, BAD, 'auth'); }
      const a = await verify(id, password);
      const reason = !a ? 'unknown_id' : !a.ok ? 'bad_password' : a.status !== 'active' ? 'disabled' : null;
      if (reason) {
        await failed(reason, a);
        await new Promise(r => setTimeout(r, 450));
        return fail(res, 401, reason === 'disabled' ? 'This admin account is disabled.' : BAD, 'auth');
      }
      const s = await startSession(req, res, a, !!b.remember);
      await logActivity({ kind: 'login', action: 'signed_in', origin: o, sessionId: s.sessionId,
        admin: { accountId: a.id, id: a.admin_id }, details: { remember: !!b.remember, expires_at: new Date(s.exp).toISOString() } });
      return send(res, 200, { ok: true, exp: s.exp, name: a.full_name });
    }
    return fail(res, 400, 'Unknown action.');
  } catch (e) {
    console.error('auth', e);
    return fail(res, 500, 'The server could not sign you in. Is the database reachable?');
  }
}

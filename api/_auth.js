/* Admin sign-in: named operator accounts in admin_accounts (admin ID "ADMIN$EIMC" + 8 digits or
   letters, bcrypt password), and one admin_sessions row per sign-in.
   The cookie is HMAC-signed (ADMIN_SECRET) and carries the session id plus a random token whose
   SHA-256 must match the row, so a session can be ended from the server at any time (sign-out,
   revoke, account disabled) and every request knows exactly which operator made it. */
import crypto from 'node:crypto';
import { one, q } from './_db.js';
import { als, clientIp, origin } from './_ctx.js';

export { clientIp };
export const COOKIE = 'eimc_admin';
const HOURS = 12;
const LONG_DAYS = 7;
const LOCK_MIN = 15, MAX_FAILS_IP = 6, MAX_FAILS_ID = 5;

const b64 = s => Buffer.from(s).toString('base64url');
const secret = () => process.env.ADMIN_SECRET || '';
const sign = data => crypto.createHmac('sha256', secret()).update(data).digest('base64url');
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');

export const configured = () => secret().length >= 16;
/* what was typed, as stored: no spaces, capitals */
export const normId = s => String(s || '').replace(/\s/g, '').toUpperCase().slice(0, 40);
export const ADMIN_ID_RE = /^ADMIN\$EIMC[A-Z0-9]{8}$/;

/* the account for an admin ID and whether the password matches (bcrypt in the database).
   An unknown ID still spends the bcrypt time, so the answer time does not reveal which IDs exist. */
export async function verify(id, password) {
  const a = await one(`SELECT id, admin_id, full_name, status, password_hash = crypt($2, password_hash) AS ok
                         FROM admin_accounts WHERE admin_id = $1`, [id, password]);
  if (!a) await q(`SELECT crypt($1, gen_salt('bf', 10))`, [password]);
  return a;
}

/* failed sign-ins in the last 15 minutes from this IP, or for this admin ID */
export async function tooManyFails(ip, id) {
  const r = await one(`SELECT count(*) FILTER (WHERE ip IS NOT DISTINCT FROM $1::inet)::int AS by_ip,
                              count(*) FILTER (WHERE admin_id = $2)::int AS by_id
                         FROM admin_activity WHERE kind = 'login_failed' AND result = 'ok' AND at > now() - make_interval(mins => $3)`,
    [ip, id, LOCK_MIN]);
  return r.by_ip >= MAX_FAILS_IP || r.by_id >= MAX_FAILS_ID;
}

function cookieHeader(req, value, maxAgeSec) {
  const secure = req.headers['x-forwarded-proto'] === 'https' || process.env.VERCEL ? '; Secure' : '';
  const age = maxAgeSec == null ? '' : `; Max-Age=${maxAgeSec}`;
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict${secure}${age}`;
}

/* a new session row and its cookie; returns { sessionId, exp } */
export async function startSession(req, res, account, remember) {
  const ms = remember ? LONG_DAYS * 864e5 : HOURS * 36e5;
  const token = crypto.randomBytes(32).toString('base64url');
  const o = origin(req);
  const s = await one(`INSERT INTO admin_sessions (admin_account_id, token_hash, remember, ip, user_agent, city, region, country, expires_at)
                       VALUES ($1, $2, $3, $4::inet, $5, $6, $7, $8, now() + make_interval(secs => $9)) RETURNING id, expires_at`,
    [account.id, sha(token), !!remember, o.ip, o.ua, o.city, o.region, o.country, ms / 1000]);
  await q(`UPDATE admin_accounts SET last_login_at = now(), last_login_ip = $2::inet WHERE id = $1`, [account.id, o.ip]);
  const exp = new Date(s.expires_at).getTime();
  const payload = b64(JSON.stringify({ s: String(s.id), t: token, exp }));
  res.setHeader('Set-Cookie', cookieHeader(req, `${payload}.${sign(payload)}`, remember ? LONG_DAYS * 86400 : null));
  return { sessionId: s.id, exp };
}

function readCookie(req) {
  if (!configured()) return null;
  const m = String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]+)\\.([A-Za-z0-9_-]+)`));
  if (!m) return null;
  const [, payload, sig] = m;
  const want = Buffer.from(sign(payload)), got = Buffer.from(sig);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  try {
    const p = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!/^\d{1,18}$/.test(String(p.s)) || typeof p.t !== 'string') return null;
    return p;
  } catch { return null; }
}

/* the admin for this request: { accountId, id, name, sessionId, exp } or null */
export async function currentAdmin(req) {
  const p = readCookie(req);
  if (!p) return null;
  const r = await one(`SELECT s.id AS session_id, s.expires_at, s.expires_at <= now() AS expired,
                              s.last_seen_at < now() - interval '60 seconds' AS stale,
                              a.id AS account_id, a.admin_id, a.full_name, a.status
                         FROM admin_sessions s JOIN admin_accounts a ON a.id = s.admin_account_id
                        WHERE s.id = $1 AND s.token_hash = $2 AND s.ended_at IS NULL`, [p.s, sha(p.t)]);
  if (!r || r.status !== 'active') return null;
  if (r.expired) {
    await q(`UPDATE admin_sessions SET ended_at = expires_at, end_reason = 'expired' WHERE id = $1 AND ended_at IS NULL`, [r.session_id]);
    return null;
  }
  if (r.stale) await q(`UPDATE admin_sessions SET last_seen_at = now() WHERE id = $1`, [r.session_id]);
  return { accountId: r.account_id, id: r.admin_id, name: r.full_name, sessionId: r.session_id, exp: new Date(r.expires_at).getTime() };
}

/* sign-out: end this session's row (if the cookie is valid) and clear the cookie */
export async function endSession(req, res) {
  const p = readCookie(req);
  let ended = null;
  if (p) {
    ended = await one(`UPDATE admin_sessions SET ended_at = now(), end_reason = 'signed_out'
                        WHERE id = $1 AND token_hash = $2 AND ended_at IS NULL RETURNING id, admin_account_id`, [p.s, sha(p.t)]);
  }
  res.setHeader('Set-Cookie', cookieHeader(req, '', 0));
  return ended;
}

/* small JSON helpers shared by the routes */
export function send(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}
export const fail = (res, status, message, code) => send(res, status, { error: message, code: code || null });

export async function body(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch { return {}; } }
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 2_000_000) break; }
  try { return JSON.parse(raw || '{}'); } catch { return {}; }
}

/* only accept same-site writes */
export function sameOrigin(req) {
  const o = req.headers.origin;
  if (!o) return true;
  try { return new URL(o).host === req.headers.host; } catch { return false; }
}

export function query(req) {
  if (req.query && typeof req.query === 'object') return req.query;
  return Object.fromEntries(new URL(req.url, 'http://x').searchParams);
}

export class UserError extends Error { constructor(m, status = 400) { super(m); this.status = status; } }

/* wrap a route: signed-in admin only, JSON errors. The handler runs with the admin and the
   request's origin in context, so audit() and the activity log know who did it. */
export function guarded(handler) {
  return async (req, res) => {
    try {
      if (!configured()) return fail(res, 503, 'Admin sign-in is not set up: add ADMIN_SECRET (16+ characters) to the environment.');
      const admin = await currentAdmin(req);
      if (!admin) return fail(res, 401, 'Your admin session has ended. Sign in again.', 'expired');
      if (req.method !== 'GET' && !sameOrigin(req)) return fail(res, 403, 'Bad origin.');
      return await als.run({ admin, origin: origin(req) }, () => handler(req, res, admin));
    } catch (e) {
      if (e instanceof UserError) return fail(res, e.status, e.message);
      if (e && e.code && /^[0-9A-Z]{5}$/.test(e.code)) {   // a PostgreSQL error: show it, the admin can act on it
        return fail(res, 400, `Database: ${e.message}${e.detail ? ` (${e.detail})` : ''}`, e.code);
      }
      console.error('admin api', e);
      return fail(res, 500, 'Something went wrong on the server. Try again.');
    }
  };
}

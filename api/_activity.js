/* The admin activity record (table admin_activity): every sign-in attempt, sign-out, change,
   SQL statement and page opened by an EIMC-Admin operator. Secrets are never stored. */
import { one } from './_db.js';
import { current } from './_ctx.js';

/* keys whose values are never written to the record (the fact that they changed still is) */
const SECRET = /password|secret|cvv|_enc$|_hash$|^(token|access_token|refresh_token|otp|pin|totp)$/i;
const HIDDEN = '[hidden]';

export function redact(v, depth = 0) {
  if (depth > 6) return '…';
  if (Array.isArray(v)) return v.slice(0, 200).map(x => redact(x, depth + 1));
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    return Object.fromEntries(Object.entries(v).slice(0, 200)
      .map(([k, x]) => [k, SECRET.test(k) ? (x == null || x === '' ? x : HIDDEN) : redact(x, depth + 1)]));
  }
  if (typeof v === 'string' && v.length > 4000) return `${v.slice(0, 4000)}… (${v.length} characters)`;
  return v;
}

/* only the fields that changed: { field: [before, after] }, secrets shown as [hidden] */
const NOISE = new Set(['updated_at', 'last_seen_at', 'last_used_at']);
export function diff(before, after) {
  if (!before && !after) return null;
  const out = {};
  for (const k of new Set([...Object.keys(before || {}), ...Object.keys(after || {})])) {
    if (NOISE.has(k)) continue;
    const a = before?.[k] ?? null, b = after?.[k] ?? null;
    if (JSON.stringify(a) !== JSON.stringify(b)) out[k] = SECRET.test(k) ? [a == null ? null : HIDDEN, b == null ? null : HIDDEN] : [redact(a), redact(b)];
  }
  return Object.keys(out).length ? out : null;
}

const COLS = `admin_account_id, admin_id, session_id, kind, action, target_user_id, target, details, result, error, duration_ms,
              ip, user_agent, city, region, country`;

function values(e) {
  const c = current() || {};
  const a = e.admin || c.admin || {};
  const o = e.origin || c.origin || {};
  return [a.accountId || null, e.adminId || a.id || null, e.sessionId || a.sessionId || null, e.kind, String(e.action).slice(0, 80),
    e.targetUserId || null, e.target ? String(e.target).slice(0, 200) : null, e.details == null ? null : JSON.stringify(e.details),
    e.error ? 'error' : 'ok', e.error ? String(e.error).slice(0, 1000) : null, e.ms == null ? null : Math.round(e.ms),
    o.ip || null, o.ua || null, o.city || null, o.region || null, o.country || null];
}

/* write one line; a failure to log is reported but never breaks the request */
export async function logActivity(e) {
  try {
    const r = await one(`INSERT INTO admin_activity (${COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::inet,$13,$14,$15,$16) RETURNING id`, values(e));
    return r.id;
  } catch (err) { console.error('admin activity log failed', err); return null; }
}

/* a page opened: one line per page (and parameters) per session every 2 minutes, so pages that
   refresh themselves do not flood the record */
export async function logView(e) {
  try {
    const v = values({ ...e, kind: 'view' });
    await one(`INSERT INTO admin_activity (${COLS})
               SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::inet,$13,$14,$15,$16
                WHERE NOT EXISTS (SELECT 1 FROM admin_activity
                                   WHERE kind = 'view' AND session_id IS NOT DISTINCT FROM $3 AND action = $5
                                     AND details IS NOT DISTINCT FROM $8::jsonb AND result = 'ok' AND at > now() - interval '2 minutes')`, v);
  } catch (err) { console.error('admin view log failed', err); }
}

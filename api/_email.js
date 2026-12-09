/* Email codes: Gmail-only addresses and the 6-digit code that proves the inbox is theirs.
   (Not a route: Vercel skips files that start with _ .)

   Rules (DB 18_email_verify.sql holds the tables and verify_email()):
     * only @gmail.com, and no '+' (abc+1@gmail.com is the same inbox as abc@gmail.com). Dots
       are allowed but users.email_canonical drops them, so a.b.c@ and abc@ are one account.
     * a code is 6 digits, works for 10 minutes, dies after 5 wrong tries or when a newer one is
       sent. Only HMAC-SHA256(secret, user:purpose:code) is stored, never the code.
     * at most one code a minute and 5 an hour per account, 20 an hour per network.
     * app_policy.email_verify_required is the switch (EIMC-Admin -> Access).
   The website has the same file (api/_email.js): keep the two alike. Here EIMC-Admin uses it to
   send a new code for a customer (sentBy 'admin:<id>') and to show their code history. */
import crypto from 'node:crypto';
import { many, one, q } from './_db.js';
import { mailMode, sendMail } from './_mail.js';

export const CODE_MINUTES = 10;
export const MAX_TRIES = 5;
const GAP_SEC = 60;
const PER_USER_HOUR = 5;
const PER_IP_HOUR = 20;

export class EmailError extends Error {
  constructor(message, code = 'invalid', status = 400, extra = {}) { super(message); this.code = code; this.status = status; this.extra = extra; }
}

/* -> the address, lowercased; throws EmailError with a message a customer can act on */
export function gmailOnly(raw) {
  const e = String(raw ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) throw new EmailError('Enter a valid email address.');
  const [name, domain] = e.split('@');
  if (domain !== 'gmail.com') throw new EmailError('Use a Gmail address (ending in @gmail.com).');
  if (name.includes('+')) throw new EmailError('Use your plain Gmail address, without + and anything after it.');
  const bare = name.replace(/\./g, '');
  if (!/^[a-z0-9.]+$/.test(name) || !bare.length || bare.length > 64 || name.startsWith('.') || name.endsWith('.') || name.includes('..'))
    throw new EmailError('That is not a valid Gmail address.');
  return e;
}

/* same as eimc.email_canonical() in SQL */
export const canonical = e => {
  const x = String(e ?? '').trim().toLowerCase();
  return x.endsWith('@gmail.com') ? x.split('@')[0].replace(/\./g, '') + '@gmail.com' : x;
};

/* true when the switch is on */
export async function codesRequired() {
  const r = await one(`SELECT (to_jsonb(p) ->> 'email_verify_required')::boolean AS on FROM app_policy p`);
  return r?.on === true;
}

/* where a user stands: { required, verified, email, pending, needed } (needed = locked until verified) */
export async function emailState(userId) {
  const [u, required] = await Promise.all([
    one(`SELECT email, email_verified, pending_email FROM users WHERE id = $1`, [userId]),
    codesRequired(),
  ]);
  if (!u) return null;
  return { required, verified: u.email_verified, email: u.email, pending: u.pending_email, needed: required && !u.email_verified };
}

function secret() {
  const s = process.env.EMAIL_CODE_SECRET || process.env.EIMC_SIGNING_KEY || '';
  if (s.length < 16) throw new Error('EMAIL_CODE_SECRET is not set');
  return s;
}
const hashOf = (userId, purpose, code) => crypto.createHmac('sha256', secret()).update(`${userId}:${purpose}:${code}`).digest('hex');
const mask = e => { const [n, d] = String(e).split('@'); return `${n.slice(0, 2)}${'•'.repeat(Math.max(2, n.length - 2))}@${d}`; };

/* seconds until another code may be sent (0 = now) */
export async function resendIn(userId) {
  const r = await one(`SELECT greatest(0, $2 - extract(epoch FROM now() - max(created_at)))::int AS s
                         FROM email_codes WHERE user_id = $1`, [userId, GAP_SEC]);
  return r?.s || 0;
}

/* Sends a new code to `email` for `purpose` ('signup' | 'change').
   sentBy 'customer' obeys every limit; an admin ('admin:<id>') only the one-a-minute gap.
   -> { sent: true, to (masked), resendIn, minutes } ; throws EmailError */
export async function sendCode({ userId, email, purpose, ip = null, sentBy = 'customer' }) {
  const customer = sentBy === 'customer';
  const wait = await resendIn(userId);
  if (wait > 0) throw new EmailError(`Wait ${wait} seconds before asking for another code.`, 'wait', 429, { resendIn: wait });
  if (customer) {
    const n = await one(
      `SELECT count(*) FILTER (WHERE user_id = $1)::int AS by_user,
              count(*) FILTER (WHERE $2::inet IS NOT NULL AND ip = $2::inet)::int AS by_ip
         FROM email_codes WHERE created_at > now() - interval '1 hour' AND sent_by = 'customer'`, [userId, ip]);
    if (n.by_user >= PER_USER_HOUR || n.by_ip >= PER_IP_HOUR)
      throw new EmailError('Too many codes asked for. Try again in an hour, or write to support@eimc.app.', 'limit', 429);
  }
  if (mailMode() === 'outbox' && process.env.VERCEL)
    throw new EmailError('We cannot send emails just now. Try again in a few minutes.', 'mail', 503);

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  await q(`UPDATE email_codes SET dead = true WHERE user_id = $1 AND used_at IS NULL AND NOT dead`, [userId]);
  const row = await one(
    `INSERT INTO email_codes (user_id, email, purpose, code_hash, expires_at, ip, sent_by)
     VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5), $6, $7) RETURNING id`,
    [userId, email, purpose, hashOf(userId, purpose, code), CODE_MINUTES, ip, sentBy]);

  const { subject, text, html } = codeEmail(code, purpose);
  const r = await sendMail({ to: email, subject, text, html });
  if (r.mode === 'outbox' && !process.env.VERCEL) console.log(`[email code] ${email}: ${code} (no mail server set: shown here for local testing only)`);
  await q(`UPDATE email_codes SET sent_ok = $2, send_error = $3, dead = dead OR NOT $2 WHERE id = $1`, [row.id, !!r.ok, r.ok ? null : r.error]);
  if (!r.ok) throw new EmailError('We could not send the email. Check the address, then try again in a minute.', 'mail', 502);
  return { sent: true, to: mask(email), resendIn: GAP_SEC, minutes: CODE_MINUTES };
}


/* The code email: plain and light on purpose, with no links, no web address and no images, so
   spam filters treat it as a personal note rather than a marketing mail. */
function codeEmail(code, purpose) {
  const subject = `Your EIMC code: ${code}`;
  const lead = purpose === 'change' ? 'Your code to confirm this as your new EIMC email is:' : 'Your EIMC verification code is:';
  const after = `It works for ${CODE_MINUTES} minutes. Enter it on the page where you asked for it.`;
  const ignore = 'If you did not ask for this code, ignore this email and nothing happens.';
  const text = `${lead}

${code}

${after}

${ignore}

EIMC`;
  const p = 'margin:0 0 14px';
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${subject}</title></head>
<body style="margin:0;padding:0;background:#ffffff">
<div style="max-width:480px;margin:0 auto;padding:28px 20px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#1f2328">
<p style="${p}">${lead}</p>
<p style="margin:0 0 18px;font-size:30px;font-weight:700;letter-spacing:6px;color:#111111">${code}</p>
<p style="${p}">${after}</p>
<p style="${p};font-size:13px;color:#59636e">${ignore}</p>
<p style="margin:0;font-size:13px;color:#59636e">EIMC</p>
</div></body></html>`;
  return { subject, text, html };
}

/* Checks a code typed by the customer. -> the email_codes row it matched (email, purpose);
   throws EmailError. A match is used up at once, so it cannot be used twice. */
export async function checkCode({ userId, purpose, code }) {
  const c = String(code ?? '').replace(/\D/g, '');
  if (c.length !== 6) throw new EmailError('Enter the 6-digit code from the email.');
  const row = await one(
    `SELECT id, email, purpose, code_hash, attempts, expires_at <= now() AS expired
       FROM email_codes WHERE user_id = $1 AND purpose = $2 AND used_at IS NULL AND NOT dead AND sent_ok
      ORDER BY created_at DESC LIMIT 1`, [userId, purpose]);
  if (!row || row.expired) throw new EmailError('This code has expired. Press Resend for a new one.', 'expired');
  const good = crypto.timingSafeEqual(Buffer.from(row.code_hash, 'hex'), Buffer.from(hashOf(userId, purpose, c), 'hex'));
  if (!good) {
    const left = MAX_TRIES - row.attempts - 1;
    await q(`UPDATE email_codes SET attempts = attempts + 1, dead = attempts + 1 >= $2 WHERE id = $1`, [row.id, MAX_TRIES]);
    throw new EmailError(left > 0
      ? `That code is not right. ${left} ${left === 1 ? 'try' : 'tries'} left.`
      : 'Too many wrong tries. Press Resend for a new code.', left > 0 ? 'wrong' : 'expired');
  }
  const used = await one(`UPDATE email_codes SET used_at = now() WHERE id = $1 AND used_at IS NULL RETURNING id`, [row.id]);
  if (!used) throw new EmailError('This code was already used. Press Resend for a new one.', 'expired');
  return row;
}

/* the last few codes of one account, for EIMC-Admin (never the code itself) */
export const codeHistory = userId => many(
  `SELECT id, email, purpose, created_at, expires_at, attempts, used_at, dead, sent_ok, send_error, sent_by, host(ip) AS ip
     FROM email_codes WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`, [userId]);

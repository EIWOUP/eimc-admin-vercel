/* POST /api/do  { action, args }   - every change the admin makes.
   Each write lands in the same tables eimc.vercel.app reads, so the
   customer's account page shows it on their next load, and each one
   leaves a line in audit_log with actor 'admin'. */
import crypto from 'node:crypto';
import { audit, many, one, q, tx } from './_db.js';
import { current } from './_ctx.js';
import { diff, logActivity, redact } from './_activity.js';
import { UserError, body, guarded, send } from './_auth.js';
import { fill, mailMode, renderEmail, sendMail } from './_mail.js';
import { EmailError, emailState, sendCode } from './_email.js';
import { qi, relayCall, tableMeta } from './q.js';

const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const nul = (v, max = 200) => { const s = str(v, max); return s === '' ? null : s; };
const bool = v => v === true || v === 'true' || v === 1;
const id = v => { const s = String(v ?? ''); if (!/^\d{1,18}$/.test(s)) throw new UserError('Bad id.'); return s; };
const pick = (v, list, label) => { if (!list.includes(v)) throw new UserError(`Choose a valid ${label}.`); return v; };
const date = (v, label) => { if (v == null || v === '') return null; const d = new Date(v); if (isNaN(d)) throw new UserError(`${label} is not a valid date.`); return d.toISOString(); };
const ver = (v, label = 'The version') => { const s = str(v, 30).replace(/^v/i, ''); if (!/^\d+(\.\d+){1,3}$/.test(s)) throw new UserError(`${label} must look like 1.25.218.94`); return s; };
const httpsUrl = (v, label) => {
  const s = nul(v, 500); if (!s) return null;
  let u; try { u = new URL(s); } catch { throw new UserError(`${label} is not a valid link.`); }
  if (u.protocol !== 'https:') throw new UserError(`${label} must start with https://`);
  return s;
};

const SUB_STATUS = ['trialing', 'active', 'past_due', 'halted', 'cancelled', 'expired'];
const CYCLES = ['trial', 'monthly'];   // eimc.vercel.app sells monthly only (plus the 1-day Pro trial)
const USER_STATUS = ['active', 'suspended', 'deleted'];
const ROLES = ['customer', 'admin', 'support'];
const TICKET_STATUS = ['open', 'in_progress', 'waiting_customer', 'resolved', 'closed'];
const PRIORITY = ['low', 'normal', 'high', 'urgent'];
const IDEA_STATUS = ['new', 'review', 'considering', 'planned', 'shipped'];
const ORDER_STATUS = ['created', 'paid', 'failed', 'refunded', 'cancelled'];
const CHANNELS = ['in_app', 'push', 'email', 'sms', 'whatsapp'];
const ABUSE_SIGNALS = ['licence_copied', 'token_reuse', 'device_mismatch', 'many_places', 'pc_churn', 'shared_pc', 'signup_burst', 'code_flood'];
const adminActor = () => `admin:${current()?.admin?.accountId || '?'}`;
const licenceKey = () => 'EIMC-' + Array.from({ length: 3 }, () => crypto.randomBytes(2).toString('hex').toUpperCase()).join('-');

async function planPrice(c, code, cycle) {
  const r = await c.query(`SELECT price_monthly, max_devices FROM plans WHERE code = $1`, [code]);
  if (!r.rowCount) throw new UserError('Unknown plan.');
  const p = r.rows[0];
  return { price: cycle === 'trial' ? 0 : p.price_monthly, devices: p.max_devices };
}


/* ═══════════════════════════════════════════════════════ coupons (rules: DB 16_coupons.sql) */
const COUPON_RE = /^[A-Z0-9][A-Z0-9_-]{2,31}$/;
const couponCode = v => { const c = String(v ?? '').replace(/\s+/g, '').toUpperCase(); if (!COUPON_RE.test(c)) throw new UserError('A code is 3 to 32 letters, digits, - or _, starting with a letter or digit.'); return c; };
const money = (v, label) => { const n = Number(v); if (!isFinite(n) || n < 0) throw new UserError(`${label} is not a valid amount.`); return Math.round(n * 100) / 100; };
const wholeOrNull = (v, label, min = 1, max = 1e6) => {
  if (v == null || v === '') return null;
  const n = Number(v); if (!Number.isInteger(n) || n < min || n > max) throw new UserError(`${label} must be a whole number from ${min} to ${max}.`); return n;
};
const couponDiscount = (c, price) => {
  let d = c.kind === 'percent' ? Math.round(price * c.value) / 100 : c.value;
  if (c.max_discount != null) d = Math.min(d, c.max_discount);
  return Math.min(d, price);
};
/* the fields of a coupon from the form, checked; partial = only what was sent (edit) */
async function couponFields(c, d) {
  const o = {};
  o.name = str(d.name, 60); if (!o.name) throw new UserError('Give the coupon a name customers will read, like "Diwali offer".');
  o.note = nul(d.note, 500);
  o.campaign = nul(d.campaign, 40);
  if (o.campaign && !/^[\w .-]+$/.test(o.campaign)) throw new UserError('A campaign tag uses letters, digits, spaces, - _ or . only.');
  o.kind = pick(d.kind, ['percent', 'amount'], 'discount type');
  o.value = money(d.value, 'The discount');
  if (!(o.value > 0)) throw new UserError('The discount must be more than 0.');
  if (o.kind === 'percent' && o.value >= 100) throw new UserError('A percent discount must be below 100 (every purchase keeps at least ₹1 to pay).');
  o.max_discount = o.kind === 'percent' && d.max_discount !== '' && d.max_discount != null ? money(d.max_discount, 'The cap') || null : null;
  const plans = (await c.query(`SELECT code, name, price_monthly FROM plans WHERE price_monthly > 0`)).rows;
  const wanted = Array.isArray(d.plan_codes) ? d.plan_codes.filter(Boolean) : d.plan_codes ? String(d.plan_codes).split(',').map(x => x.trim()).filter(Boolean) : [];
  for (const w of wanted) if (!plans.some(p => p.code === w)) throw new UserError(`Unknown paid plan: ${w}.`);
  o.plan_codes = wanted.length ? wanted : null;
  o.starts_at = date(d.starts_at, 'Start') || new Date().toISOString();
  o.ends_at = date(d.ends_at, 'End');
  if (!o.ends_at) throw new UserError('Every coupon needs an end date and time.');
  if (new Date(o.ends_at) <= new Date(o.starts_at)) throw new UserError('The end must be after the start.');
  o.max_redemptions = wholeOrNull(d.max_redemptions, 'Total uses');
  o.max_per_user = wholeOrNull(d.max_per_user, 'Uses per customer', 1, 100) || 1;
  o.new_customers_only = bool(d.new_customers_only);
  o.active = d.active == null ? true : bool(d.active);
  // at least Rs 1 must remain on every plan it applies to
  for (const p of plans.filter(p => !o.plan_codes || o.plan_codes.includes(p.code))) {
    const left = Math.round((p.price_monthly - couponDiscount(o, p.price_monthly)) * 100) / 100;
    if (left < 1) throw new UserError(`On ${p.name} (₹${p.price_monthly}) this leaves ₹${left} to pay. At least ₹1 must remain: lower the discount.`);
  }
  return o;
}
/* allowed customers from "EIMC12345678, someone@example.com" (empty = everyone) */
async function couponAllowList(c, cid, raw) {
  if (raw == null) return;
  const items = (Array.isArray(raw) ? raw : String(raw).split(/[\s,;]+/)).map(x => String(x).trim()).filter(Boolean);
  const ids = [];
  for (const it of items) {
    const u = (await c.query(`SELECT id FROM users WHERE upper(client_id) = upper($1) OR lower(email) = lower($1) LIMIT 1`, [it])).rows[0];
    if (!u) throw new UserError(`No customer with client ID or email "${it}".`);
    ids.push(u.id);
  }
  await c.query(`DELETE FROM coupon_users WHERE coupon_id = $1`, [cid]);
  if (ids.length) await c.query(`INSERT INTO coupon_users (coupon_id, user_id) SELECT $1, unnest($2::bigint[]) ON CONFLICT DO NOTHING`, [cid, ids]);
}
const couponUsed = async (c, cid) => (await c.query(`SELECT count(*)::int AS n FROM coupon_redemptions WHERE coupon_id = $1 AND status IN ('redeemed', 'refunded')`, [cid])).rows[0].n;
const me = () => current()?.admin?.accountId || null;
async function insertCoupon(c, code, o) {
  try {
    return (await c.query(
      `INSERT INTO coupons (code, name, note, campaign, kind, value, max_discount, plan_codes, starts_at, ends_at, max_redemptions, max_per_user,
                            new_customers_only, active, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $15) RETURNING id, code`,
      [code, o.name, o.note, o.campaign, o.kind, o.value, o.max_discount, o.plan_codes, o.starts_at, o.ends_at, o.max_redemptions, o.max_per_user,
       o.new_customers_only, o.active, me()])).rows[0];
  } catch (e) { if (e.code === '23505') throw new UserError(`The code ${code} is already taken.`); throw e; }
}
/* an order typed by hand with a coupon code: link it, and record the use (once per order) */
async function linkOrderCoupon(c, orderId) {
  const o = (await c.query(`SELECT o.*, k.id AS kid FROM orders o LEFT JOIN coupons k ON upper(k.code) = upper(o.coupon_code) WHERE o.id = $1`, [orderId])).rows[0];
  if (!o) return;
  await c.query(`UPDATE orders SET coupon_id = $2, coupon_code = CASE WHEN $2::bigint IS NULL THEN coupon_code ELSE upper(coupon_code) END WHERE id = $1`, [orderId, o.kid]);
  const has = (await c.query(`SELECT id, source FROM coupon_redemptions WHERE order_id = $1`, [orderId])).rows[0];
  const status = o.status === 'paid' ? 'redeemed' : o.status === 'refunded' ? 'refunded' : null;
  if (has && has.source !== 'manual') {                   // a checkout use: only follow the order's status
    if (status) await c.query(`UPDATE coupon_redemptions SET status = $2, refunded_at = CASE WHEN $2 = 'refunded' THEN coalesce(refunded_at, now()) ELSE NULL END WHERE id = $1`, [has.id, status]);
    return;
  }
  if (!o.kid || !status) { if (has) await c.query(`DELETE FROM coupon_redemptions WHERE id = $1`, [has.id]); return; }
  const vals = [o.kid, o.coupon_code.toUpperCase(), o.user_id, o.subscription_id, orderId, status, o.amount, o.discount, Math.round((o.amount - o.discount) * 100) / 100, Math.round(o.total * 100)];
  if (has) {
    await c.query(`UPDATE coupon_redemptions SET coupon_id = $2, code = $3, user_id = $4, subscription_id = $5, order_id = $6, status = $7, list_price = $8,
                     discount = $9, final_price = $10, final_paise = $11, refunded_at = CASE WHEN $7 = 'refunded' THEN coalesce(refunded_at, now()) ELSE NULL END
                   WHERE id = $1`, [has.id, ...vals]);
  } else {
    await c.query(`INSERT INTO coupon_redemptions (coupon_id, code, user_id, subscription_id, order_id, source, mode, status, list_price, discount,
                                                   final_price, final_paise, reserved_at, redeemed_at, refunded_at)
                   VALUES ($1, $2, $3, $4, $5, 'manual', 'live', $6, $7, $8, $9, $10, now(), now(), CASE WHEN $6 = 'refunded' THEN now() END)`, vals);
  }
}

/* ═══════════════════════════════════════════════════════ users */
const actions = {
  async updateUser([uid, d = {}]) {
    uid = id(uid);
    const first = str(d.first_name, 60), last = str(d.last_name, 60), email = str(d.email, 320).toLowerCase();
    const phoneRaw = str(d.phone, 20).replace(/[\s-]/g, '');
    if (!first) throw new UserError('First name is required.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new UserError('Enter a valid email address.');
    if (phoneRaw && !/^\+?\d{10,15}$/.test(phoneRaw)) throw new UserError('Enter a valid mobile number.');
    const phone = phoneRaw ? (phoneRaw.startsWith('+') ? phoneRaw : `+91${phoneRaw.slice(-10)}`) : null;
    const status = pick(d.status, USER_STATUS, 'status'), role = pick(d.role, ROLES, 'role');
    const clientId = d.client_id == null || d.client_id === '' ? null : String(d.client_id).replace(/\s/g, '').toUpperCase();
    if (clientId != null && !/^EIMC[1-9]\d{7}$/.test(clientId)) throw new UserError('Client ID must be EIMC and 8 digits, like EIMC27492718.');
    const joined = d.created_at ? date(d.created_at, 'Joined date') : null;
    await tx(async c => {
      const was = (await c.query(`SELECT email_verified FROM users WHERE id = $1 FOR UPDATE`, [uid])).rows[0];
      await c.query(`UPDATE users SET first_name = $2, last_name = $3, email = $4, phone = $5, status = $6, role = $7,
                       blocked_reason = $8, email_verified = $9, phone_verified = $10,
                       client_id = coalesce($11::text, client_id), created_at = coalesce($12::timestamptz, created_at) WHERE id = $1`,
        [uid, first, last, email, phone, status, role, nul(d.blocked_reason, 300), bool(d.email_verified), bool(d.phone_verified), clientId, joined]);
      // a suspended or deleted account is signed out everywhere at once
      if (status !== 'active') await c.query(`UPDATE sessions SET revoked = true WHERE user_id = $1 AND NOT revoked`, [uid]);
      // ticking "Email verified" on a sign-up still waiting for its code does what the code does:
      // eimc.verify_email() also starts the 1-day Pro trial if they never had a plan
      if (was && !was.email_verified && bool(d.email_verified)) await c.query(`SELECT eimc.verify_email($1, $2)`, [uid, adminActor()]);
      await audit(c, uid, 'admin.user.updated', { status, role, email });
    }).catch(e => { if (e.code === '23505') throw new UserError('That client ID, email (or a dotted copy of the same Gmail) or mobile number already belongs to another account.'); throw e; });
  },

  /* ---- email codes (DB 18_email_verify.sql, api/_email.js) */
  // a new 6-digit code: to the sign-up email while unverified, else to the pending new email
  async emailCodeSend([uid]) {
    uid = id(uid);
    const es = await emailState(uid);
    if (!es) throw new UserError('That user does not exist.');
    if (es.verified && !es.pending) throw new UserError('Their email is already verified and no change is waiting.');
    try {
      const r = await sendCode({ userId: uid, email: es.verified ? es.pending : es.email, purpose: es.verified ? 'change' : 'signup', sentBy: adminActor() });
      await audit(null, uid, 'admin.email_code.sent', { to: es.verified ? es.pending : es.email });
      return r;
    } catch (e) { if (e instanceof EmailError) throw new UserError(e.message); throw e; }
  },
  // verified without a code (they showed the email some other way); starts the trial like the code
  async emailVerify([uid]) {
    uid = id(uid);
    const r = (await one(`SELECT eimc.verify_email($1, $2) AS r`, [uid, adminActor()])).r;
    await audit(null, uid, 'admin.email.verified', r);
    return r;
  },
  async emailPendingCancel([uid]) {
    uid = id(uid);
    await q(`UPDATE users SET pending_email = NULL WHERE id = $1`, [uid]);
    await q(`UPDATE email_codes SET dead = true WHERE user_id = $1 AND purpose = 'change' AND used_at IS NULL`, [uid]);
    await audit(null, uid, 'admin.email.pending_cancelled', null);
  },
  // the switch: on = new sign-ups get no trial until their Gmail code is entered
  async emailVerifySwitch([on]) {
    const v = bool(on);
    if (v && mailMode() === 'outbox') throw new UserError('No mail server is set up (SMTP_HOST, SMTP_USER, SMTP_PASS in Vercel). Codes could not be sent, so new customers would be stuck. Set Gmail up first.');
    await q(`UPDATE app_policy SET email_verify_required = $1, updated_at = now()`, [v]);
    await audit(null, null, 'admin.email_verify.switch', { on: v });
    return { on: v };
  },
  /* the web terminal's button on the website (DB 21): off, only the listed testers, or everyone with access */
  async webTerminalSet([mode]) {
    mode = pick(mode, ['off', 'testers', 'everyone'], 'choice');
    await q(`UPDATE app_policy SET web_terminal = $1, updated_at = now()`, [mode]);
    await audit(null, null, 'admin.web_terminal.set', { mode });
    return { mode };
  },
  async webTesterAdd([who]) {
    who = str(who, 254);
    if (!who) throw new UserError('Write the client ID or the email of the customer.');
    const u = await one(`SELECT id, full_name FROM users WHERE role = 'customer' AND status <> 'deleted'
                            AND (upper(client_id::text) = upper($1) OR lower(email) = lower($1))`, [who]);
    if (!u) throw new UserError('No customer has that client ID or email.');
    const r = await one(`INSERT INTO web_testers (user_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING user_id`, [u.id]);
    if (!r) throw new UserError(`${u.full_name} is already a tester.`);
    await audit(null, u.id, 'admin.web_tester.added', null);
    return { name: u.full_name };
  },
  async webTesterRemove([uid]) {
    uid = id(uid);
    await q(`DELETE FROM web_testers WHERE user_id = $1`, [uid]);
    await audit(null, uid, 'admin.web_tester.removed', null);
  },
  // proves the Gmail settings work: one email to the admin who presses the button
  async mailTest([to]) {
    const me = current()?.admin;
    const acct = me?.accountId ? await one(`SELECT email, full_name FROM admin_accounts WHERE id = $1`, [me.accountId]) : null;
    const dest = str(to, 320).toLowerCase() || acct?.email;
    if (!dest || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(dest)) throw new UserError('Enter the address to send the test to.');
    const mode = mailMode();
    if (mode === 'outbox') throw new UserError('No mail server is set up yet: add SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS and MAIL_FROM in Vercel, then redeploy.');
    const subject = 'EIMC test email';
    const text = `This is a test from EIMC-Admin.

If you can read this, customers will get their 6-digit codes from **${process.env.MAIL_FROM || process.env.SMTP_USER}**.`;
    const r = await sendMail({ to: dest, subject, text: text.replace(/\*\*/g, ''), html: renderEmail({ subject, body: text }) });
    await audit(null, null, 'admin.mail.test', { to: dest, ok: r.ok, mode, error: r.error || null });
    if (!r.ok) throw new UserError(`Gmail refused it: ${r.error}. Check SMTP_USER and the app password.`);
    return { to: dest, mode };
  },

  async updateProfile([uid, d = {}]) {
    uid = id(uid);
    const gstin = str(d.gstin, 15).toUpperCase();
    if (gstin && !/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin)) throw new UserError('That is not a valid 15-character GSTIN.');
    const F = ['city', 'state', 'pincode', 'country', 'address_line1', 'address_line2', 'company_name', 'experience', 'trades', 'language',
      'billing_name', 'billing_line1', 'billing_line2', 'billing_city', 'billing_state', 'billing_pin'];
    const vals = F.map(k => nul(d[k], 200));
    vals[F.indexOf('country')] ||= 'India';
    vals[F.indexOf('language')] ||= 'English';
    await q(`INSERT INTO user_profiles (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [uid]);
    await q(`UPDATE user_profiles SET ${F.map((k, i) => `${k} = $${i + 2}`).join(', ')}, gstin = $${F.length + 2},
               date_of_birth = $${F.length + 3}, updated_at = now() WHERE user_id = $1`,
      [uid, ...vals, gstin || null, d.date_of_birth ? date(d.date_of_birth, 'Date of birth') : null]);
    await audit(null, uid, 'admin.profile.updated');
  },

  async updatePrefs([uid, d = {}]) {
    uid = id(uid);
    const F = ['renewal', 'invoices', 'product', 'setups', 'offers', 'email_billing', 'email_product_updates', 'email_marketing', 'sms_alerts', 'whatsapp_alerts', 'push_alerts'];
    await q(`INSERT INTO notification_preferences (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [uid]);
    await q(`UPDATE notification_preferences SET ${F.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE user_id = $1`,
      [uid, ...F.map(k => bool(d[k]))]);
    await audit(null, uid, 'admin.prefs.updated');
  },

  async setPassword([uid, password, signOut]) {
    uid = id(uid);
    const p = String(password || '');
    if (p.length < 8 || p.length > 128) throw new UserError('Use 8 to 128 characters.');
    await tx(async c => {
      await c.query(`SELECT eimc.set_password($1, $2)`, [uid, p]);
      await c.query(`UPDATE user_security SET failed_login_count = 0, locked_until = NULL WHERE user_id = $1`, [uid]);
      if (signOut !== false) await c.query(`UPDATE sessions SET revoked = true WHERE user_id = $1 AND NOT revoked`, [uid]);
      await audit(c, uid, 'admin.password.set', { signedOut: signOut !== false });
    });
  },

  async signOutEverywhere([uid]) {
    uid = id(uid);
    const r = await q(`UPDATE sessions SET revoked = true WHERE user_id = $1 AND NOT revoked`, [uid]);
    await audit(null, uid, 'admin.sessions.revoked', { count: r.rowCount });
    return { count: r.rowCount };
  },

  async revokeSession([sid]) {
    if (!/^[0-9a-f-]{36}$/i.test(String(sid))) throw new UserError('Bad session id.');
    const r = await one(`UPDATE sessions SET revoked = true WHERE id = $1 RETURNING user_id`, [sid]);
    if (r) await audit(null, r.user_id, 'admin.session.revoked');
  },

  async unlock([uid]) {
    uid = id(uid);
    await q(`INSERT INTO user_security (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [uid]);
    await q(`UPDATE user_security SET failed_login_count = 0, locked_until = NULL WHERE user_id = $1`, [uid]);
    // clear the live site's 15-minute login lock for this account's ids
    await q(`DELETE FROM login_history h USING users u WHERE u.id = $1 AND NOT h.success AND h.at > now() - interval '15 minutes'
               AND (h.user_id = u.id OR lower(h.login_id) IN (lower(u.email), lower(u.client_id)))`, [uid]);
    await audit(null, uid, 'admin.user.unlocked');
  },

  async setTwoFactor([uid, on]) {
    uid = id(uid);
    await q(`UPDATE user_security SET two_factor_enabled = $2, two_factor_method = CASE WHEN $2 THEN coalesce(two_factor_method, 'email') END,
               totp_secret_enc = CASE WHEN $2 THEN totp_secret_enc END WHERE user_id = $1`, [uid, bool(on)]);
    await audit(null, uid, bool(on) ? 'admin.2fa.enabled' : 'admin.2fa.disabled');
  },

  async deleteUser([uid, hard]) {
    uid = id(uid);
    if (bool(hard)) {
      const r = await one(`DELETE FROM users WHERE id = $1 RETURNING client_id, full_name, email`, [uid]);
      if (!r) throw new UserError('That user no longer exists.');
      await audit(null, null, 'admin.user.deleted', r);
      return { deleted: true };
    }
    await tx(async c => {
      await c.query(`UPDATE users SET status = 'deleted' WHERE id = $1`, [uid]);
      await c.query(`UPDATE sessions SET revoked = true WHERE user_id = $1`, [uid]);
      await audit(c, uid, 'admin.user.soft_deleted');
    });
  },

  async createUser([d = {}]) {
    const first = str(d.first_name, 60), last = str(d.last_name, 60), email = str(d.email, 320).toLowerCase();
    const phoneRaw = str(d.phone, 20).replace(/[\s-]/g, '');
    const password = String(d.password || '');
    if (!first) throw new UserError('First name is required.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new UserError('Enter a valid email address.');
    if (phoneRaw && !/^\+?\d{10,15}$/.test(phoneRaw)) throw new UserError('Enter a valid mobile number.');
    if (password.length < 8) throw new UserError('The password needs at least 8 characters.');
    const phone = phoneRaw ? (phoneRaw.startsWith('+') ? phoneRaw : `+91${phoneRaw.slice(-10)}`) : null;
    const plan = d.plan && d.plan !== 'none' ? d.plan : null;
    return tx(async c => {
      const u = (await c.query(`INSERT INTO users (first_name, last_name, email, phone, password_hash, email_verified)
                                VALUES ($1, $2, $3, $4, crypt($5, gen_salt('bf', 10)), $6) RETURNING id, client_id`,
        [first, last, email, phone, password, bool(d.email_verified)])).rows[0];
      await c.query(`INSERT INTO user_profiles (user_id, city, state, billing_name) VALUES ($1, $2, $3, $4)`, [u.id, nul(d.city, 80), nul(d.state, 80), `${first} ${last}`.trim()]);
      await c.query(`INSERT INTO user_security (user_id) VALUES ($1)`, [u.id]);
      await c.query(`INSERT INTO notification_preferences (user_id) VALUES ($1)`, [u.id]);
      if (plan) {
        const cycle = pick(d.cycle || 'monthly', CYCLES, 'billing cycle');
        const { price, devices } = await planPrice(c, plan, cycle);
        const days = Math.max(1, Math.min(3660, +d.days || (cycle === 'trial' ? 1 : 30)));
        await c.query(`INSERT INTO subscriptions (user_id, plan_code, billing_cycle, status, price, current_period_start, current_period_end, trial_end, seats, auto_renew)
                       VALUES ($1, $2, $3, $4, $5, now(), now() + make_interval(days => $6), CASE WHEN $3 = 'trial' THEN now() + make_interval(days => $6) END, $7, $3 <> 'trial')`,
          [u.id, plan, cycle, cycle === 'trial' ? 'trialing' : 'active', price, days, devices]);
        await c.query(`INSERT INTO licences (user_id, licence_key, max_devices) VALUES ($1, $2, $3)`, [u.id, licenceKey(), devices]);
      }
      await audit(c, u.id, 'admin.user.created', { plan });
      return { id: u.id, client_id: u.client_id };
    }).catch(e => { if (e.code === '23505') throw new UserError('That email or mobile number already belongs to another account.'); throw e; });
  },

  /* ═══════════════════════════════════════════════════════ subscription */
  async saveSubscription([uid, d = {}]) {
    uid = id(uid);
    const plan = str(d.plan_code, 20);
    const cycle = pick(d.billing_cycle, CYCLES, 'billing cycle');
    const status = pick(d.status, SUB_STATUS, 'status');
    const end = date(d.current_period_end, 'Period end');
    const start = date(d.current_period_start, 'Period start');
    const trialEnd = cycle === 'trial' ? (date(d.trial_end, 'Trial end') || end) : null;
    const nextCycle = d.next_cycle ? pick(d.next_cycle, ['monthly'], 'next cycle') : null;
    return tx(async c => {
      const { price: listPrice, devices } = await planPrice(c, plan, cycle);
      const price = d.price === '' || d.price == null ? listPrice : Math.max(0, Number(d.price));
      if (!isFinite(price)) throw new UserError('Price is not a number.');
      const seats = d.seats ? Math.max(1, Math.min(50, +d.seats)) : devices;
      const cur = (await c.query(`SELECT * FROM subscriptions WHERE user_id = $1 AND is_current FOR UPDATE`, [uid])).rows[0];
      const vals = [plan, cycle, status, price, start, end, trialEnd, bool(d.cancel_at_period_end), bool(d.auto_renew), nextCycle, seats, nul(d.cancel_reason, 500)];
      let subId;
      if (cur && cur.plan_code === plan && cur.billing_cycle === cycle) {
        // same plan: edit the current row in place
        await c.query(`UPDATE subscriptions SET plan_code = $2, billing_cycle = $3, status = $4, price = $5,
                         current_period_start = coalesce($6, current_period_start), current_period_end = $7, trial_end = $8,
                         cancel_at_period_end = $9, auto_renew = $10, next_cycle = $11, seats = $12, cancel_reason = $13,
                         cancelled_at = CASE WHEN $4 = 'cancelled' OR $9 THEN coalesce(cancelled_at, now()) END
                       WHERE id = $1`, [cur.id, ...vals]);
        subId = cur.id;
      } else {
        // a plan or cycle change: keep the old row as history, start a new current one
        if (cur) await c.query(`UPDATE subscriptions SET is_current = false, status = CASE WHEN status IN ('active','trialing','past_due') THEN 'expired' ELSE status END WHERE id = $1`, [cur.id]);
        const r = await c.query(`INSERT INTO subscriptions (user_id, plan_code, billing_cycle, status, price, current_period_start, current_period_end, trial_end,
                                   cancel_at_period_end, auto_renew, next_cycle, seats, cancel_reason, payment_method_id, started_at)
                                 VALUES ($1, $2, $3, $4, $5, coalesce($6, now()), $7, $8, $9, $10, $11, $12, $13,
                                   (SELECT id FROM payment_methods WHERE user_id = $1 AND is_default AND status = 'active' LIMIT 1), now())
                                 RETURNING id`, [uid, ...vals]);
        subId = r.rows[0].id;
      }
      // the licence follows the plan's device limit
      await c.query(`INSERT INTO licences (user_id, licence_key, max_devices) VALUES ($1, $2, $3)
                     ON CONFLICT (user_id) DO UPDATE SET max_devices = EXCLUDED.max_devices`, [uid, licenceKey(), seats]);
      await audit(c, uid, 'admin.subscription.saved', { from: cur ? `${cur.plan_code}/${cur.billing_cycle}/${cur.status}` : null, to: `${plan}/${cycle}/${status}`, end });
      return { id: subId };
    });
  },

  /* +days of access, from today or from the current end, whichever is later */
  async extend([uid, days]) {
    uid = id(uid);
    const n = Math.round(+days);
    if (!(n >= -3660 && n <= 3660 && n !== 0)) throw new UserError('Days must be between -3660 and 3660.');
    const r = await one(`UPDATE subscriptions SET
          current_period_end = greatest(coalesce(CASE WHEN status = 'trialing' THEN trial_end END, current_period_end), now()) + make_interval(days => $2),
          trial_end = CASE WHEN status = 'trialing' THEN greatest(trial_end, now()) + make_interval(days => $2) ELSE trial_end END,
          status = CASE WHEN $2 > 0 AND status IN ('expired','halted','past_due') THEN 'active' ELSE status END
        WHERE user_id = $1 AND is_current RETURNING current_period_end, status`, [uid, n]);
    if (!r) throw new UserError('This user has no subscription. Give them a plan first.');
    await audit(null, uid, 'admin.subscription.extended', { days: n, until: r.current_period_end });
    return r;
  },

  async subQuick([uid, what]) {
    uid = id(uid);
    const SQL = {
      cancel: `cancel_at_period_end = true, auto_renew = false, cancelled_at = now(), status = CASE WHEN status = 'active' THEN 'cancelled' ELSE status END`,
      resume: `cancel_at_period_end = false, auto_renew = true, cancelled_at = NULL, cancel_reason = NULL,
               status = CASE WHEN status = 'cancelled' AND current_period_end > now() THEN 'active' ELSE status END`,
      expire: `status = 'expired', current_period_end = least(current_period_end, now()), trial_end = CASE WHEN trial_end > now() THEN now() ELSE trial_end END, auto_renew = false`,
      activate: `status = 'active', current_period_end = greatest(current_period_end, now() + interval '1 day')`,
      past_due: `status = 'past_due'`,
      halt: `status = 'halted'`,
    };
    if (!Object.hasOwn(SQL, what)) throw new UserError('Unknown change.');
    const r = await q(`UPDATE subscriptions SET ${SQL[what]} WHERE user_id = $1 AND is_current`, [uid]);
    if (!r.rowCount) throw new UserError('This user has no subscription.');
    await audit(null, uid, `admin.subscription.${what}`);
  },

  async removePlan([uid]) {
    uid = id(uid);
    const r = await q(`UPDATE subscriptions SET is_current = false, status = 'expired', auto_renew = false WHERE user_id = $1 AND is_current`, [uid]);
    await audit(null, uid, 'admin.subscription.removed', { rows: r.rowCount });
  },

  /* ═══════════════════════════════════════════════════════ abuse flags */
  // "Reviewed": the flag stays hidden until new evidence arrives after this moment.
  async abuseReview([uid, signal, note]) {
    uid = id(uid);
    const sigs = signal === 'all'
      ? (await many(`SELECT DISTINCT signal FROM eimc.abuse_flags() WHERE user_id = $1`, [uid])).map(r => r.signal)
      : [pick(signal, ABUSE_SIGNALS, 'flag')];
    for (const s of sigs) {
      await q(`INSERT INTO abuse_reviews (user_id, signal, reviewed_by, note) VALUES ($1, $2, 'admin', $3)
               ON CONFLICT (user_id, signal) DO UPDATE SET reviewed_at = now(), reviewed_by = 'admin', note = EXCLUDED.note`,
        [uid, s, nul(note, 500)]);
    }
    await audit(null, uid, 'admin.abuse.reviewed', { signals: sigs, note: nul(note, 500) });
    return { reviewed: sigs.length };
  },

  /* ═══════════════════════════════════════════════════════ licence & devices */
  async licence([uid, what, value]) {
    uid = id(uid);
    if (what === 'issue' || what === 'regenerate') {
      const key = licenceKey();
      await q(`INSERT INTO licences (user_id, licence_key, max_devices) VALUES ($1, $2, coalesce((SELECT seats FROM subscriptions WHERE user_id = $1 AND is_current), 1))
               ON CONFLICT (user_id) DO UPDATE SET licence_key = EXCLUDED.licence_key, last_issued_at = now(), revoked = false`, [uid, key]);
      await audit(null, uid, `admin.licence.${what}`);
      return { key };
    }
    if (what === 'signout_all') {         // every terminal must sign in again with the password
      const r = await q(`UPDATE app_refresh_tokens SET revoked = true WHERE user_id = $1 AND NOT revoked`, [uid]);
      await q(`INSERT INTO licence_events (user_id, event, reason, details) VALUES ($1, 'signout', 'ADMIN_SIGNOUT_ALL', '{"by":"admin"}')`, [uid]);
      await audit(null, uid, 'admin.licence.signout_all', { tokens: r.rowCount });
      return { tokens: r.rowCount };
    }
    const SQL = {
      revoke: () => [`revoked = true, broker_status = 'expired'`],
      restore: () => [`revoked = false`],
      devices: () => [`max_devices = $2`, Math.max(1, Math.min(50, +value || 1))],
      broker: () => [`broker_status = $2`, pick(value, ['connected', 'not connected', 'expired'], 'broker status')],
      version: () => [`app_version = $2`, str(value, 40) || 'v1.25.218.94'],
      key: () => {
        const k = str(value, 40).toUpperCase();
        if (!/^EIMC-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(k)) throw new UserError('Use the form EIMC-XXXX-XXXX-XXXX (letters and digits).');
        return [`licence_key = $2, last_issued_at = now()`, k];
      },
      broker_client: () => [`broker_client_masked = $2`, nul(value, 40)],
      broker_since: () => [`broker_since = $2`, date(value, 'Connected since')],
    };
    if (!Object.hasOwn(SQL, what)) throw new UserError('Unknown licence change.');
    const [set, v] = SQL[what]();
    const r = await q(`UPDATE licences SET ${set} WHERE user_id = $1`, v === undefined ? [uid] : [uid, v])
      .catch(e => { if (e.code === '23505') throw new UserError('Another account already has that licence key.'); throw e; });
    if (!r.rowCount) throw new UserError('This user has no licence yet. Issue one first.');
    await audit(null, uid, `admin.licence.${what}`, v === undefined ? null : { value: v });
  },

  /* revoke  = sign the PC out and free its slot (it can sign in again if a slot is free)
     restore = give the slot back without a sign-in
     block   = permanent ban for this PC on this account; unblock lifts it
     delete  = forget the PC entirely */
  async device([did, what, reason]) {
    did = id(did);
    const SQL = {
      revoke:  [`revoked = true`],
      restore: [`revoked = false`],
      block:   [`blocked = true, blocked_reason = $2`, nul(reason, 200)],
      unblock: [`blocked = false, blocked_reason = NULL`],
    };
    if (what !== 'delete' && !Object.hasOwn(SQL, what)) throw new UserError('Unknown PC change.');
    const r = await tx(async c => {
      const row = what === 'delete'
        ? (await c.query(`DELETE FROM devices WHERE id = $1 RETURNING user_id, label`, [did])).rows[0]
        : (await c.query(`UPDATE devices SET ${SQL[what][0]} WHERE id = $1 RETURNING user_id, label`,
            SQL[what].length > 1 ? [did, SQL[what][1]] : [did])).rows[0];
      if (!row) throw new UserError('That device was not found.');
      if (what === 'revoke' || what === 'block') {
        await c.query(`UPDATE app_refresh_tokens SET revoked = true WHERE device_id = $1 AND NOT revoked`, [did]);
        await c.query(`INSERT INTO licence_events (user_id, device_id, event, reason, details) VALUES ($1, $2, 'signout', $3, '{"by":"admin"}')`,
          [row.user_id, did, what === 'block' ? 'ADMIN_BLOCK' : 'ADMIN_SIGNOUT']);
      }
      return row;
    });
    await audit(null, r.user_id, `admin.device.${what}`, { label: r.label, ...(what === 'block' && reason ? { reason: str(reason, 200) } : {}) });
  },

  async deviceEdit([did, d = {}]) {
    did = id(did);
    const r = await one(`UPDATE devices SET label = $2, os = $3, app_version = $4 WHERE id = $1 RETURNING user_id`,
      [did, nul(d.label, 60), nul(d.os, 60), nul(d.app_version, 40)]);
    if (!r) throw new UserError('That device was not found.');
    await audit(null, r.user_id, 'admin.device.edited', { label: d.label });
  },

  /* ═══════════════════════════════════════════════════════ terminal: versions, cutoff, status, notices (DB 08) */
  async policySave([d = {}]) {
    const min = ver(d.min_supported_version, 'The minimum version');
    const message = str(d.update_message, 500);
    if (!message) throw new UserError('Write the message customers see when their version is too old.');
    const ttl = Math.round(+d.licence_ttl_hours);
    if (!(ttl >= 1 && ttl <= 168)) throw new UserError('Licence length must be 1 to 168 hours.');
    // A minimum newer than the latest release would lock everyone out with nothing to update to.
    const latest = await one(`SELECT version, eimc.version_is_older(version, $1) AS behind FROM app_releases WHERE is_latest AND channel = 'stable'`, [min]);
    if (latest?.behind) throw new UserError(`The minimum (${min}) is newer than the latest release (${latest.version}). Publish that release first, or customers would have nothing to update to.`);
    const was = await one(`SELECT min_supported_version, licence_ttl_hours FROM app_policy`);
    await q(`UPDATE app_policy SET min_supported_version = $1, update_message = $2, licence_ttl_hours = $3, updated_at = now()`, [min, message, ttl]);
    await audit(null, null, 'admin.policy.saved', { min_supported_version: min, was: was.min_supported_version, licence_ttl_hours: ttl });
  },

  /* the go-live switch for live market data; only on with Dhan's written OK */
  async relaySwitch([on, confirmed]) {
    on = bool(on);
    if (on && confirmed !== 'DHAN-CONFIRMED') throw new UserError('Tick the box confirming EIMC-DATA has approved this in writing first.');
    await q(`UPDATE app_policy SET relay_enabled = $1, updated_at = now()`, [on]);
    await audit(null, null, on ? 'admin.relay.enabled' : 'admin.relay.disabled');
  },

  /* ═══════════════════════════════════ relay server controls (Relay server page) */
  /* reconnect customers: { conn_ids:[..] } | { user_id } | { all:true }; their terminals reconnect at once */
  async relayKick([target = {}]) {
    const body = {};
    if (target.all === true) body.all = true;
    else if (target.user_id != null) body.user_id = Number(id(target.user_id));
    else if (Array.isArray(target.conn_ids)) body.conn_ids = target.conn_ids.map(Number).filter(n => Number.isInteger(n) && n > 0).slice(0, 2000);
    if (!body.all && !body.user_id && !body.conn_ids?.length) throw new UserError('Choose who to reconnect.');
    const { data } = await relayCall('/admin/kick', { method: 'POST', body });
    await audit(null, body.user_id || null, 'admin.relay.reconnect', { ...body, closed: data?.closed ?? 0 });
    return data;
  },

  /* close every Dhan socket; the relay reopens them within a second or two */
  async relayRestart() {
    const { data } = await relayCall('/admin/restart-upstream', { method: 'POST', body: {} });
    await audit(null, null, 'admin.relay.restart_upstream', { closed: data?.closed ?? 0 });
    return data;
  },

  /* which books get 200-level depth: up to 3 of "NIFTY-FUT" / "NSE_FNO:35001"; null = the relay's default */
  async relayDeep([spec]) {
    let v = null;
    if (spec != null && spec !== 'default') {
      const parts = String(spec).split(',').map(s => s.trim()).filter(Boolean)
        .map(s => (/^[A-Za-z0-9&]+-FUT$/i.test(s) ? s.toUpperCase() : s));
      if (parts.length > 3) throw new UserError('EIMC-DATA allows at most 3 books at 200 levels.');
      for (const p of parts) if (!/^[A-Z0-9&]+-FUT$/.test(p) && !/^(NSE_FNO|BSE_FNO|NSE_EQ|BSE_EQ|MCX_COMM):\d{1,12}$/.test(p))
        throw new UserError(`"${p}" is not a book: use an index future like NIFTY-FUT or a key like NSE_FNO:35001.`);
      v = [...new Set(parts)].join(',');
    }
    try { await q(`UPDATE app_policy SET relay_deep = $1, updated_at = now()`, [v]); }
    catch (e) { if (e.code === '42703') throw new UserError('The database needs 11_relay_monitor.sql first.'); throw e; }
    await audit(null, null, 'admin.relay.deep_list', { relay_deep: v });
    return { relay_deep: v };
  },

  async relayAlertAck([alertId]) {
    await q(`UPDATE relay_alerts SET acked_at = now(), acked_by = 'admin' WHERE id = $1 AND acked_at IS NULL`, [id(alertId)]);
  },

  async serviceSave([d = {}]) {
    const down = bool(d.is_down);
    const reason = nul(d.reason, 120), message = nul(d.message, 1000), back = date(d.expected_back_at, 'Expected back');
    if (down && !reason && !message) throw new UserError('Say why the service is down: customers see this.');
    // planned maintenance (DB 15): announced in advance, takes nothing down
    const pStart = date(d.planned_start, 'Planned start'), pEnd = date(d.planned_end, 'Planned end'), pMsg = nul(d.planned_message, 1000);
    if (!pStart !== !pEnd) throw new UserError('Planned maintenance needs both a start and an end (or neither).');
    if (pStart && pEnd <= pStart) throw new UserError('Planned maintenance must end after it starts.');
    if (pStart && new Date(pEnd) <= new Date()) throw new UserError('That planned maintenance has already ended. Pick a time in the future, or clear it.');
    if (pStart && !pMsg) throw new UserError('Say what customers should expect during the planned maintenance.');
    await q(`UPDATE service_status SET is_down = $1, reason = $2, message = $3, expected_back_at = $4,
               planned_start = $5, planned_end = $6, planned_message = $7, updated_at = now()`,
      [down, reason, message, back, pStart, pEnd, pStart ? pMsg : null]);
    await audit(null, null, down ? 'admin.service.down' : 'admin.service.up', { reason, planned: pStart ? { start: pStart, end: pEnd } : null });
  },

  async releaseSave([rid, d = {}]) {
    rid = rid == null || rid === '' ? null : id(rid);
    const version = ver(d.version);
    const channel = pick(d.channel || 'stable', ['stable', 'beta'], 'channel');
    const url = httpsUrl(d.download_url, 'Download link');
    const sha = nul(d.sha256, 64)?.toLowerCase() ?? null;
    if (sha && !/^[0-9a-f]{64}$/.test(sha)) throw new UserError('SHA-256 must be 64 hex characters (certutil -hashfile Setup.exe SHA256).');
    const size = d.size_bytes === '' || d.size_bytes == null ? null : Math.round(+d.size_bytes);
    if (size != null && !(size > 0)) throw new UserError('Size must be a positive number of bytes.');
    const notes = nul(d.notes, 4000), at = date(d.released_at, 'Release date');
    const latest = bool(d.is_latest);
    const r = await tx(async c => {
      if (latest) await c.query(`UPDATE app_releases SET is_latest = false WHERE channel = $1 AND is_latest AND id IS DISTINCT FROM $2`, [channel, rid]);
      const vals = [version, channel, url, sha, size, notes, latest, at];
      return rid
        ? (await c.query(`UPDATE app_releases SET version = $2, channel = $3, download_url = $4, sha256 = $5, size_bytes = $6, notes = $7,
                                 is_latest = $8, released_at = coalesce($9, released_at) WHERE id = $1 RETURNING id`, [rid, ...vals])).rows[0]
        : (await c.query(`INSERT INTO app_releases (version, channel, download_url, sha256, size_bytes, notes, is_latest, released_at)
                          VALUES ($1, $2, $3, $4, $5, $6, $7, coalesce($8, now())) RETURNING id`, vals)).rows[0];
    }).catch(e => { if (e.code === '23505') throw new UserError(`Version ${version} already exists.`); throw e; });
    if (!r) throw new UserError('That release was not found.');
    await audit(null, null, rid ? 'admin.release.edited' : 'admin.release.created', { version, channel, latest });
    return { id: r.id };
  },

  async releaseDelete([rid]) {
    rid = id(rid);
    const r = await one(`SELECT version, is_latest FROM app_releases WHERE id = $1`, [rid]);
    if (!r) throw new UserError('That release was not found.');
    if (r.is_latest) throw new UserError('This is the latest release. Mark another one latest first.');
    await q(`DELETE FROM app_releases WHERE id = $1`, [rid]);
    await audit(null, null, 'admin.release.deleted', { version: r.version });
  },

  async noticeSave([nid, d = {}]) {
    nid = nid == null || nid === '' ? null : id(nid);
    const title = str(d.title, 120), text = str(d.body, 2000);
    if (!title || !text) throw new UserError('A notice needs a title and a message.');
    const level = pick(d.level || 'info', ['info', 'warning', 'critical'], 'level');
    const shown = pick(d.shown_on || 'both', ['site', 'terminal', 'both', 'web', 'windows'], 'place');
    const plan = nul(d.plan_code, 40);
    if (plan && !(await one(`SELECT 1 FROM plans WHERE code = $1`, [plan]))) throw new UserError('Unknown plan.');
    const starts = date(d.starts_at, 'Starts') || new Date().toISOString(), ends = date(d.ends_at, 'Ends');
    if (ends && new Date(ends) <= new Date(starts)) throw new UserError('It must end after it starts.');
    const vals = [title, text, level, shown, plan, starts, ends];
    const r = nid
      ? await one(`UPDATE announcements SET title = $2, body = $3, level = $4, shown_on = $5, plan_code = $6, starts_at = $7, ends_at = $8 WHERE id = $1 RETURNING id`, [nid, ...vals])
      : await one(`INSERT INTO announcements (title, body, level, shown_on, plan_code, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, vals);
    if (!r) throw new UserError('That notice was not found.');
    await audit(null, null, nid ? 'admin.notice.edited' : 'admin.notice.created', { title, level, shown_on: shown, plan });
    return { id: r.id };
  },

  async noticeEnd([nid]) {
    nid = id(nid);
    // ends must be after starts (DB check), so a notice that has not started yet, or only just
    // started, gets its start pulled back a second: "end now" means now.
    const r = await one(`UPDATE announcements SET ends_at = now(), starts_at = least(starts_at, now() - interval '1 second')
                          WHERE id = $1 AND (ends_at IS NULL OR ends_at > now()) RETURNING title`, [nid]);
    if (!r) throw new UserError('That notice has already ended.');
    await audit(null, null, 'admin.notice.ended', { title: r.title });
  },

  async noticeDelete([nid]) {
    nid = id(nid);
    const r = await one(`DELETE FROM announcements WHERE id = $1 RETURNING title`, [nid]);
    if (!r) throw new UserError('That notice was not found.');
    await audit(null, null, 'admin.notice.deleted', { title: r.title });
  },

  /* ═══════════════════════════════════════════════════════ market data: the house Dhan token */
  /* Stored encrypted with EIMC_BROKER_KEY (pgcrypto); the relay decrypts it with the same key.
     The token is never sent back to the browser, only its client id and expiry. */
  async houseToken([d = {}]) {
    const key = process.env.EIMC_BROKER_KEY || '';
    if (key.length < 32) throw new UserError('EIMC_BROKER_KEY is not set on this server (32+ characters). Add it in Vercel, redeploy, then paste the token again.');
    const token = String(d.token ?? '').trim().replace(/^Bearer\s+/i, '');
    if (token.length > 4000 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token))
      throw new UserError('That does not look like a EIMC-DATA access token (three parts separated by dots).');
    let claims;
    try { claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')); } catch { throw new UserError('That token could not be read.'); }
    if (claims.iss && claims.iss !== 'dhan') throw new UserError('That token was not issued by EIMC-DATA.');
    const exp = Number(claims.exp);
    if (!exp) throw new UserError('That token has no expiry, so it is not a EIMC-DATA access token.');
    if (exp * 1000 <= Date.now()) throw new UserError('That token has already expired. Generate a new one on the EIMC-DATA web portal.');
    const inToken = claims.dhanClientId ? String(claims.dhanClientId) : null;
    const clientId = nul(d.client_id, 20) || inToken;
    if (!clientId || !/^\d{5,20}$/.test(clientId)) throw new UserError('Enter the EIMC-DATA client ID (digits).');
    if (inToken && inToken !== clientId) throw new UserError(`This token belongs to EIMC-DATA client ••••${inToken.slice(-4)}, not the one entered.`);
    await q(`UPDATE house_broker SET client_id = $1, access_token_enc = pgp_sym_encrypt($2, $3), token_expires_at = to_timestamp($4),
                    updated_at = now(), updated_by = 'admin'`, [clientId, token, key, exp]);
    const expires = new Date(exp * 1000).toISOString();
    await audit(null, null, 'admin.house_token.saved', { client: `••••${clientId.slice(-4)}`, expires });
    return { client_id: clientId, token_expires_at: expires };
  },

  async houseTokenClear() {
    await q(`UPDATE house_broker SET access_token_enc = NULL, token_expires_at = NULL, updated_at = now(), updated_by = 'admin'`);
    await audit(null, null, 'admin.house_token.cleared');
  },

  /* add or edit a saved payment method (only what the gateway would show: never a full card number or CVV) */
  async paymentMethodSave([uid, pid, d = {}]) {
    uid = id(uid);
    const type = pick(d.method_type || 'card', ['card', 'upi', 'netbanking'], 'method type');
    const card = type === 'card';
    const last4 = card ? String(d.card_last4 || '').trim() : null;
    if (card && !/^\d{4}$/.test(last4)) throw new UserError('Last 4 digits: exactly 4 numbers.');
    const mm = card ? Math.round(+d.card_exp_month) : null, yy = card ? Math.round(+d.card_exp_year) : null;
    if (card && !(mm >= 1 && mm <= 12)) throw new UserError('Expiry month must be 1 to 12.');
    if (card && !(yy >= 2000 && yy <= 2100)) throw new UserError('Expiry year looks wrong.');
    const brand = card ? pick(d.card_brand || 'visa', ['visa', 'mastercard', 'rupay', 'amex', 'diners'], 'card brand') : null;
    const funding = card && d.card_funding ? pick(d.card_funding, ['credit', 'debit', 'prepaid'], 'card type') : null;
    const status = pick(d.status || 'active', ['active', 'expired', 'removed'], 'status');
    const vals = [type, brand, last4, mm, yy, card ? nul(d.card_holder_name, 80) : null, card ? nul(d.card_issuer_bank, 80) : nul(d.bank_name, 80),
      funding, type === 'upi' ? nul(d.upi_vpa_masked, 80) : null, status];
    return tx(async c => {
      let row;
      if (pid) {
        row = (await c.query(`UPDATE payment_methods SET method_type = $3, card_brand = $4, card_last4 = $5, card_exp_month = $6, card_exp_year = $7,
                                card_holder_name = $8, card_issuer_bank = CASE WHEN $3 = 'card' THEN $9 END, bank_name = CASE WHEN $3 <> 'card' THEN $9 END,
                                card_funding = $10, upi_vpa_masked = $11, status = $12, is_default = is_default AND $12 = 'active'
                              WHERE id = $1 AND user_id = $2 RETURNING id`, [id(pid), uid, ...vals])).rows[0];
        if (!row) throw new UserError('That payment method was not found.');
      } else {
        row = (await c.query(`INSERT INTO payment_methods (user_id, method_type, card_brand, card_last4, card_exp_month, card_exp_year, card_holder_name,
                                card_issuer_bank, bank_name, card_funding, upi_vpa_masked, status, provider, is_default)
                              VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $2 = 'card' THEN $8 END, CASE WHEN $2 <> 'card' THEN $8 END, $9, $10, $11, 'manual',
                                NOT EXISTS (SELECT 1 FROM payment_methods WHERE user_id = $1 AND is_default AND status = 'active') AND $11 = 'active')
                              RETURNING id`, [uid, ...vals])).rows[0];
      }
      await audit(c, uid, pid ? 'admin.payment_method.edited' : 'admin.payment_method.added', { type, last4 });
      return row;
    });
  },

  async paymentMethod([pid, what]) {
    pid = id(pid);
    const pm = await one(`SELECT user_id FROM payment_methods WHERE id = $1`, [pid]);
    if (!pm) throw new UserError('That payment method was not found.');
    await tx(async c => {
      if (what === 'default') {
        await c.query(`UPDATE payment_methods SET is_default = false WHERE user_id = $1 AND is_default`, [pm.user_id]);
        await c.query(`UPDATE payment_methods SET is_default = true, status = 'active' WHERE id = $1`, [pid]);
        await c.query(`UPDATE subscriptions SET payment_method_id = $1 WHERE user_id = $2 AND is_current`, [pid, pm.user_id]);
      } else if (what === 'remove') {
        await c.query(`UPDATE payment_methods SET status = 'removed', is_default = false WHERE id = $1`, [pid]);
      } else throw new UserError('Unknown change.');
      await audit(c, pm.user_id, `admin.payment_method.${what}`);
    });
  },


  /* ═══════════════════════════════════════════════════════ coupons */
  async couponCreate([d = {}]) {
    const code = couponCode(d.code);
    return tx(async c => {
      const o = await couponFields(c, d);
      const k = await insertCoupon(c, code, o);
      await couponAllowList(c, k.id, d.allowed);
      await audit(c, null, 'admin.coupon.created', { code, kind: o.kind, value: o.value, ends_at: o.ends_at });
      return { id: String(k.id), code: k.code };
    });
  },
  async couponSave([cid, d = {}]) {
    cid = id(cid);
    return tx(async c => {
      const was = (await c.query(`SELECT * FROM coupons WHERE id = $1 FOR UPDATE`, [cid])).rows[0];
      if (!was) throw new UserError('That coupon was not found.');
      const o = await couponFields(c, d);
      const code = d.code == null ? was.code : couponCode(d.code);
      // once customers have used it, what it gives is fixed: make a copy to offer something else
      if (await couponUsed(c, cid)) {
        const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
        if (code !== was.code || o.kind !== was.kind || o.value !== Number(was.value) || !same(o.max_discount, was.max_discount == null ? null : Number(was.max_discount))
            || !same(o.plan_codes, was.plan_codes)) {
          throw new UserError('Customers have used this coupon, so its code, type, discount and plans are fixed. Duplicate it to offer a different discount.');
        }
      }
      await c.query(`UPDATE coupons SET code = $2, name = $3, note = $4, campaign = $5, kind = $6, value = $7, max_discount = $8, plan_codes = $9,
                       starts_at = $10, ends_at = $11, max_redemptions = $12, max_per_user = $13, new_customers_only = $14, active = $15, updated_by = $16
                     WHERE id = $1`,
        [cid, code, o.name, o.note, o.campaign, o.kind, o.value, o.max_discount, o.plan_codes, o.starts_at, o.ends_at, o.max_redemptions,
         o.max_per_user, o.new_customers_only, o.active, me()])
        .catch(e => { if (e.code === '23505') throw new UserError(`The code ${code} is already taken.`); throw e; });
      await couponAllowList(c, cid, d.allowed);
      await audit(c, null, 'admin.coupon.updated', { code, kind: o.kind, value: o.value, ends_at: o.ends_at, active: o.active });
      return { id: cid, code };
    });
  },
  async couponToggle([cid, on]) {
    cid = id(cid);
    const r = await q(`UPDATE coupons SET active = $2, updated_by = $3 WHERE id = $1 RETURNING code`, [cid, bool(on), me()]);
    if (!r.rowCount) throw new UserError('That coupon was not found.');
    await audit(null, null, `admin.coupon.${bool(on) ? 'enabled' : 'disabled'}`, { code: r.rows[0].code });
  },
  async couponArchive([cid, archived = true]) {
    cid = id(cid);
    const r = await q(`UPDATE coupons SET archived_at = CASE WHEN $2 THEN coalesce(archived_at, now()) END, updated_by = $3 WHERE id = $1 RETURNING code`,
      [cid, bool(archived), me()]);
    if (!r.rowCount) throw new UserError('That coupon was not found.');
    await audit(null, null, `admin.coupon.${bool(archived) ? 'archived' : 'restored'}`, { code: r.rows[0].code });
  },
  async couponDelete([cid]) {
    cid = id(cid);
    await tx(async c => {
      const k = (await c.query(`SELECT code FROM coupons WHERE id = $1 FOR UPDATE`, [cid])).rows[0];
      if (!k) throw new UserError('That coupon was not found.');
      if (await couponUsed(c, cid)) throw new UserError('Customers have used this coupon, so it stays on record. Archive it instead.');
      const held = (await c.query(`SELECT count(*)::int AS n FROM coupon_redemptions WHERE coupon_id = $1 AND status = 'reserved' AND expires_at > now()`, [cid])).rows[0].n;
      if (held) throw new UserError('A customer has a checkout open with this coupon right now. Switch it off, then delete it in an hour.');
      await c.query(`UPDATE checkouts SET redemption_id = NULL WHERE redemption_id IN (SELECT id FROM coupon_redemptions WHERE coupon_id = $1)`, [cid]);
      await c.query(`DELETE FROM coupon_redemptions WHERE coupon_id = $1`, [cid]);
      await c.query(`DELETE FROM coupons WHERE id = $1`, [cid]);
      await audit(c, null, 'admin.coupon.deleted', { code: k.code });
    });
  },
  async couponDuplicate([cid, newCode]) {
    cid = id(cid);
    const code = couponCode(newCode);
    return tx(async c => {
      const k = (await c.query(`SELECT * FROM coupons WHERE id = $1`, [cid])).rows[0];
      if (!k) throw new UserError('That coupon was not found.');
      const ends = new Date(k.ends_at) > new Date() ? k.ends_at : new Date(Date.now() + 30 * 864e5).toISOString();
      const n = await insertCoupon(c, code, { ...k, value: Number(k.value), max_discount: k.max_discount == null ? null : Number(k.max_discount),
        starts_at: new Date().toISOString(), ends_at: ends, active: false });
      await c.query(`INSERT INTO coupon_users (coupon_id, user_id) SELECT $1, user_id FROM coupon_users WHERE coupon_id = $2`, [n.id, cid]);
      await audit(c, null, 'admin.coupon.created', { code, copy_of: k.code });
      return { id: String(n.id), code };
    });
  },
  /* many single-use codes at once (PREFIX-XXXXXX), each its own coupon, tagged with one campaign */
  async couponGenerate([d = {}]) {
    const count = wholeOrNull(d.count, 'How many', 1, 500);
    if (!count) throw new UserError('Say how many codes to make (1 to 500).');
    const prefix = String(d.prefix ?? '').replace(/\s+/g, '').toUpperCase();
    if (!/^[A-Z0-9]{2,12}$/.test(prefix)) throw new UserError('The prefix is 2 to 12 letters or digits.');
    if (!str(d.campaign, 40)) throw new UserError('Give the batch a campaign tag, so its codes can be found and compared together.');
    const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';     // no 0/O or 1/I: easy to read out
    return tx(async c => {
      const o = await couponFields(c, { ...d, max_redemptions: 1, max_per_user: 1 });
      const codes = [];
      while (codes.length < count) {
        const tail = Array.from(crypto.randomBytes(6), b => ALPHA[b % ALPHA.length]).join('');
        const code = `${prefix}-${tail}`;
        if ((await c.query(`SELECT 1 FROM coupons WHERE upper(code) = $1`, [code])).rowCount || codes.includes(code)) continue;
        await insertCoupon(c, code, o);
        codes.push(code);
      }
      await audit(c, null, 'admin.coupon.generated', { count, prefix, campaign: o.campaign, kind: o.kind, value: o.value });
      return { count, codes, campaign: o.campaign };
    });
  },

  /* ═══════════════════════════════════════════════════════ orders */
  async orderStatus([oid, status]) {
    oid = id(oid);
    status = pick(status, ORDER_STATUS, 'order status');
    await tx(async c => {
      const o = (await c.query(`UPDATE orders SET status = $2 WHERE id = $1 RETURNING user_id, order_no, total`, [oid, status])).rows[0];
      if (!o) throw new UserError('That order was not found.');
      const ps = { paid: 'captured', failed: 'failed', refunded: 'refunded' }[status];
      if (ps) await c.query(`UPDATE payments SET status = $2 WHERE order_id = $1`, [oid, ps]);
      if (status === 'refunded') await c.query(`UPDATE invoices SET status = 'refunded' WHERE order_id = $1`, [oid]);
      if (status === 'paid') await c.query(`UPDATE invoices SET status = 'paid' WHERE order_id = $1`, [oid]);
      if (status === 'cancelled') await c.query(`UPDATE invoices SET status = 'void' WHERE order_id = $1`, [oid]);
      await linkOrderCoupon(c, oid);
      await audit(c, o.user_id, `admin.order.${status}`, { order: o.order_no, total: o.total });
    });
  },

  /* edit an order and keep its payment and invoice in step */
  async orderEdit([oid, d = {}]) {
    oid = id(oid);
    const amount = Number(d.amount), discount = Math.max(0, Number(d.discount || 0)), gst = d.gst_rate === '' || d.gst_rate == null ? 18 : Number(d.gst_rate);
    if (!(amount >= 0)) throw new UserError('Amount is not a number.');
    if (discount > amount) throw new UserError('Discount is larger than the amount.');
    if (!(gst >= 0 && gst <= 50)) throw new UserError('GST rate must be 0 to 50 %.');
    const when = d.created_at ? date(d.created_at, 'Order date') : null;
    const inv = str(d.invoice_no, 40);
    return tx(async c => {
      const o = (await c.query(`UPDATE orders SET description = $2, amount = $3, discount = $4, gst_rate = $5, coupon_code = $6,
                                  created_at = coalesce($7::timestamptz, created_at)
                                WHERE id = $1 RETURNING id, user_id, order_no, amount, discount, gst_amount, total, created_at`,
        [oid, str(d.description, 200) || 'Order', amount, discount, gst, nul(d.coupon_code, 40), when])).rows[0];
      if (!o) throw new UserError('That order was not found.');
      await c.query(`UPDATE payments SET amount = $2, paid_at = $3 WHERE order_id = $1`, [oid, o.total, o.created_at]);
      await c.query(`UPDATE invoices SET subtotal = $2, gst_amount = $3, total = $4, issued_at = $5,
                       invoice_no = CASE WHEN $6 = '' THEN invoice_no ELSE $6 END WHERE order_id = $1`,
        [oid, o.amount - o.discount, o.gst_amount, o.total, o.created_at, inv])
        .catch(e => { if (e.code === '23505') throw new UserError('Another order already uses that invoice number.'); throw e; });
      await linkOrderCoupon(c, oid);
      await audit(c, o.user_id, 'admin.order.edited', { order: o.order_no, total: o.total });
      return o;
    });
  },

  /* a manual order: offline payment, a comp, a correction. Paid ones get an invoice. */
  async createOrder([uid, d = {}]) {
    uid = id(uid);
    const amount = Math.max(0, Number(d.amount));
    let discount = Math.max(0, Number(d.discount || 0));
    if (!isFinite(amount)) throw new UserError('Amount is not a number.');
    if (discount > amount) throw new UserError('Discount is larger than the amount.');
    const status = pick(d.status || 'paid', ORDER_STATUS, 'order status');
    const cycle = d.billing_cycle ? pick(d.billing_cycle, CYCLES, 'billing cycle') : null;
    return tx(async c => {
      const u = (await c.query(`SELECT u.full_name, p.billing_name, p.gstin FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id WHERE u.id = $1`, [uid])).rows[0];
      if (!u) throw new UserError('That user does not exist.');
      // a known coupon code with no discount typed: take its discount (the first month of a WhatsApp sale)
      const k = d.coupon_code ? (await c.query(`SELECT * FROM coupons WHERE upper(code) = upper($1)`, [str(d.coupon_code, 40).replace(/\s+/g, '')])).rows[0] : null;
      if (k && !discount && amount > 0) {
        discount = Math.round(Math.min(couponDiscount({ kind: k.kind, value: Number(k.value), max_discount: k.max_discount == null ? null : Number(k.max_discount) }, amount), amount - 1) * 100) / 100;
        if (discount < 0) discount = 0;
      }
      const o = (await c.query(`INSERT INTO orders (user_id, subscription_id, plan_code, billing_cycle, description, amount, discount, coupon_code, status, provider_order_id)
                                VALUES ($1, (SELECT id FROM subscriptions WHERE user_id = $1 AND is_current), $2, $3, $4, $5, $6, $7, $8, $9)
                                RETURNING id, order_no, gst_amount, total`,
        [uid, nul(d.plan_code, 20), cycle, str(d.description, 200) || 'Manual order', amount, discount, nul(d.coupon_code, 40), status, `admin_${Date.now()}`])).rows[0];
      if (status === 'paid') {
        await c.query(`INSERT INTO payments (order_id, user_id, amount, status, provider, provider_payment_id) VALUES ($1, $2, $3, 'captured', 'manual', $4)`,
          [o.id, uid, o.total, `manual_${o.id}`]);
        const no = (await c.query(`SELECT 'EIMC/' || to_char(now(), 'YY') || '-' || lpad(nextval('eimc.invoice_no_seq')::text, 5, '0') AS n`)).rows[0].n;
        await c.query(`INSERT INTO invoices (invoice_no, order_id, user_id, billing_name, billing_gstin, subtotal, gst_amount, total, status)
                       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'paid')`,
          [no, o.id, uid, u.billing_name || u.full_name, u.gstin, amount - discount, o.gst_amount, o.total]);
      }
      await linkOrderCoupon(c, o.id);
      await audit(c, uid, 'admin.order.created', { order: o.order_no, total: o.total, status, ...(k ? { coupon: k.code, discount } : {}) });
      return o;
    });
  },

  /* ═══════════════════════════════════════════════════════ support */
  async ticketReply([tid, text, status]) {
    tid = id(tid);
    const msg = str(text, 4000);
    if (!msg) throw new UserError('Write a reply first.');
    const next = status ? pick(status, TICKET_STATUS, 'ticket status') : 'waiting_customer';
    await tx(async c => {
      const t = (await c.query(`UPDATE support_tickets SET status = $2, resolved_at = CASE WHEN $2 IN ('resolved','closed') THEN now() END
                                WHERE id = $1 RETURNING user_id, ticket_no, subject`, [tid, next])).rows[0];
      if (!t) throw new UserError('That ticket was not found.');
      await c.query(`INSERT INTO support_messages (ticket_id, sender, body) VALUES ($1, 'agent', $2)`, [tid, msg]);
      await c.query(`INSERT INTO notifications (user_id, channel, title, body) VALUES ($1, 'in_app', $2, $3)`,
        [t.user_id, `Reply on ${t.ticket_no}: ${t.subject}`.slice(0, 200), msg.slice(0, 500)]);
      await audit(c, t.user_id, 'admin.ticket.replied', { ticket: t.ticket_no, status: next });
    });
  },

  async ticketSet([tid, d = {}]) {
    tid = id(tid);
    const status = pick(d.status, TICKET_STATUS, 'ticket status'), priority = pick(d.priority, PRIORITY, 'priority');
    const r = await one(`UPDATE support_tickets SET status = $2, priority = $3,
                           resolved_at = CASE WHEN $2 IN ('resolved','closed') THEN coalesce(resolved_at, now()) END
                         WHERE id = $1 RETURNING user_id, ticket_no`, [tid, status, priority]);
    if (!r) throw new UserError('That ticket was not found.');
    await audit(null, r.user_id, 'admin.ticket.updated', { ticket: r.ticket_no, status, priority });
  },

  async ticketDelete([tid]) {
    tid = id(tid);
    const r = await one(`DELETE FROM support_tickets WHERE id = $1 RETURNING user_id, ticket_no`, [tid]);
    if (r) await audit(null, r.user_id, 'admin.ticket.deleted', { ticket: r.ticket_no });
  },

  /* ═══════════════════════════════════════════════════════ ideas board */
  async ideaSave([fid, d = {}]) {
    const title = str(d.title, 90);
    if (!title) throw new UserError('The idea needs a title.');
    const status = pick(d.status, IDEA_STATUS, 'status');
    const vals = [title, str(d.description, 1200), status, str(d.tag, 30) || 'Terminal', Math.max(0, Math.round(+d.base_votes || 0)), nul(d.shipped_version, 30)];
    if (fid) {
      fid = id(fid);
      await q(`UPDATE feature_requests SET title = $2, description = $3, status = $4, tag = $5, base_votes = $6, shipped_version = $7 WHERE id = $1`, [fid, ...vals]);
      await audit(null, null, 'admin.idea.updated', { id: fid, status });
      return { id: fid };
    }
    const r = await one(`INSERT INTO feature_requests (title, description, status, tag, base_votes, shipped_version) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, vals);
    await audit(null, null, 'admin.idea.created', { id: r.id });
    return r;
  },
  async ideaDelete([fid]) {
    fid = id(fid);
    await q(`DELETE FROM feature_requests WHERE id = $1`, [fid]);
    await audit(null, null, 'admin.idea.deleted', { id: fid });
  },

  /* ═══════════════════════════════════════════════════════ plans */
  async planSave([code, d = {}]) {
    const name = str(d.name, 40);
    if (!name) throw new UserError('The plan needs a name.');
    const pm = Number(d.price_monthly), dev = Math.round(+d.max_devices);
    if (!(pm >= 0)) throw new UserError('The price must be a number, 0 or more.');   // one price per plan; discounts are coupons
    if (!(dev >= 1 && dev <= 50)) throw new UserError('Devices must be 1 to 50.');
    const live = d.live_data === undefined ? null : bool(d.live_data);   // null: an older page that has no Live data box
    const r = await q(`UPDATE plans SET name = $2, description = $3, price_monthly = $4, max_devices = $5, is_sellable = $6, sort_order = $7,
                              live_data = coalesce($8, live_data) WHERE code = $1`,
      [str(code, 20), name, str(d.description, 200), pm, dev, bool(d.is_sellable), Math.round(+d.sort_order || 0), live]);
    if (!r.rowCount) throw new UserError('Unknown plan.');
    await audit(null, null, 'admin.plan.updated', { code, price_monthly: pm, on_sale: bool(d.is_sellable), live_data: live });
  },
  // Remove a plan nobody has ever had. A plan with subscriptions, orders or checkouts is part of
  // the books (invoices name it), so it can only be hidden; Free is what an ended plan falls back to.
  async planDelete([code]) {
    const c0 = str(code, 20);
    if (c0 === 'free') throw new UserError('Free cannot be removed: customers fall back to it when a plan ends. Hide it instead.');
    const p = await one(`SELECT code, name,
        (SELECT count(*) FROM subscriptions WHERE plan_code = $1)::int AS subs,
        (SELECT count(*) FROM orders WHERE plan_code = $1)::int AS orders,
        (SELECT count(*) FROM checkouts WHERE plan_code = $1)::int AS checkouts
      FROM plans WHERE code = $1`, [c0]);
    if (!p) throw new UserError('Unknown plan.');
    if (p.subs || p.orders || p.checkouts) {
      throw new UserError(`${p.name} has ${[p.subs && `${p.subs} subscription${p.subs === 1 ? '' : 's'}`, p.orders && `${p.orders} order${p.orders === 1 ? '' : 's'}`, p.checkouts && `${p.checkouts} checkout${p.checkouts === 1 ? '' : 's'}`].filter(Boolean).join(', ')} on record, so it cannot be removed. Untick "On sale" to hide it from the website instead.`);
    }
    await tx(async c => {
      await c.query(`DELETE FROM gateway_plans WHERE plan_code = $1`, [c0]);      // Razorpay's copy of its price
      await c.query(`DELETE FROM plans WHERE code = $1`, [c0]);                   // its features and plan notices go with it
    });
    await audit(null, null, 'admin.plan.deleted', { code: c0, name: p.name });
  },
  async planCreate([d = {}]) {
    const code = str(d.code, 20).toLowerCase();
    if (!/^[a-z][a-z0-9_]{1,19}$/.test(code)) throw new UserError('Code: lowercase letters, digits, underscore.');
    await q(`INSERT INTO plans (code, name, description, price_monthly, max_devices, is_sellable, sort_order)
             VALUES ($1, $2, $3, $4, $5, false, (SELECT coalesce(max(sort_order), 0) + 1 FROM plans))`,
      [code, str(d.name, 40) || code, str(d.description, 200), Math.max(0, +d.price_monthly || 0), Math.max(1, +d.max_devices || 1)])
      .catch(e => { if (e.code === '23505') throw new UserError('A plan with that code already exists.'); throw e; });
    await audit(null, null, 'admin.plan.created', { code });
  },
  async planFeature([code, feature, on]) {
    if (bool(on)) await q(`INSERT INTO plan_features (plan_code, feature_code) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [str(code, 20), str(feature, 40)]);
    else await q(`DELETE FROM plan_features WHERE plan_code = $1 AND feature_code = $2`, [str(code, 20), str(feature, 40)]);
    await audit(null, null, 'admin.plan.feature', { code, feature, on: bool(on) });
  },

  /* ═══════════════════════════════════════════════════════ messaging: email + push */
  async audience([target]) { const list = await audienceOf(target); return { count: list.length, sample: list.slice(0, 12).map(u => ({ id: u.id, client_id: u.client_id, name: u.full_name, email: u.email })) }; },

  async notify([target, m = {}]) {
    const channels = (Array.isArray(m.channels) ? m.channels : [m.channel]).filter(ch => CHANNELS.includes(ch));
    if (!channels.length) throw new UserError('Pick at least one channel.');
    const title = str(m.title, 200), text = str(m.body, 8000);
    if (!title || !text) throw new UserError('Add a title and a message.');
    const people = await audienceOf(target);
    if (!people.length) throw new UserError('Nobody matches that audience.');
    if (people.length > 2000) throw new UserError('That is more than 2,000 people. Narrow the audience.');

    const out = { people: people.length, push: 0, in_app: 0, email: 0, emailFailed: 0, errors: [], mode: null };
    const rows = [];
    for (const ch of channels.filter(c => c !== 'email')) {
      for (const u of people) rows.push([u.id, ch, fill(title, u), fill(text, u).slice(0, 4000)]);
      out[ch] = people.length;
    }
    if (channels.includes('email')) {
      const queue = [...people];
      const work = async () => {
        while (queue.length) {
          const u = queue.shift();
          const subject = fill(title, u), bodyText = fill(text, u);
          const r = await sendMail({ to: u.email, subject, text: bodyText, html: renderEmail({ subject, body: bodyText, cta: m.cta, ctaUrl: m.ctaUrl }) });
          out.mode = r.mode;
          if (r.ok) { out.email++; rows.push([u.id, 'email', subject, bodyText.slice(0, 4000)]); }
          else { out.emailFailed++; if (out.errors.length < 5) out.errors.push(`${u.email}: ${r.error}`); }
        }
      };
      await Promise.all(Array.from({ length: Math.min(5, people.length) }, work));
    }
    // one multi-row insert for the record
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500);
      await q(`INSERT INTO notifications (user_id, channel, title, body) VALUES ${chunk.map((_, j) => `($${j * 4 + 1}, $${j * 4 + 2}, $${j * 4 + 3}, $${j * 4 + 4})`).join(', ')}`, chunk.flat());
    }
    await audit(null, people.length === 1 ? people[0].id : null, 'admin.message.sent',
      { channels, title, people: people.length, email: out.email, emailFailed: out.emailFailed, mode: out.mode, target: typeof target === 'string' ? target : 'selected' });
    return out;
  },

  async previewEmail([m = {}, uid]) {
    const u = uid ? await audienceOf({ ids: [uid] }).then(r => r[0]) : null;
    const sample = u || { full_name: 'Gaurav Ahir', first_name: 'Gaurav', last_name: 'Ahir', email: 'customer@example.com', client_id: 'EIMC27492718', plan_name: 'Pro', sub_status: 'active', access_until: new Date(Date.now() + 20 * 864e5) };
    const subject = fill(str(m.title, 200) || 'Your subject', sample);
    const text = fill(str(m.body, 8000) || 'Your message', sample);
    return { subject, text, html: renderEmail({ subject, body: text, cta: m.cta, ctaUrl: m.ctaUrl }) };
  },

  async noteDelete([nid]) { await q(`DELETE FROM notifications WHERE id = $1`, [id(nid)]); },
  async noteRead([nid, on]) { await q(`UPDATE notifications SET is_read = $2 WHERE id = $1`, [id(nid), bool(on)]); },

  /* ═══════════════════════════════════════════════════════ database explorer */
  async rowSave([table, pk, values = {}]) {
    const meta = await tableMeta();
    const cols = meta[table];
    if (!cols) throw new UserError('Unknown table.');
    const pks = cols.filter(c => c.pk);
    const editable = cols.filter(c => !c.generated && Object.hasOwn(values, c.column_name));
    const set = editable.map((c, i) => `${qi(c.column_name)} = $${i + 1}`);
    const vals = editable.map(c => (values[c.column_name] === null ? null : String(values[c.column_name])));
    let r;
    if (pk && Object.keys(pk).length) {
      if (!pks.length || !pks.every(c => Object.hasOwn(pk, c.column_name))) throw new UserError('This table has no primary key to edit by.');
      if (!set.length) return { rows: 0 };
      const where = pks.map((c, i) => `${qi(c.column_name)}::text = $${vals.length + i + 1}`).join(' AND ');
      r = await q(`UPDATE eimc.${qi(table)} SET ${set.join(', ')} WHERE ${where}`, [...vals, ...pks.map(c => String(pk[c.column_name]))]);
    } else {
      const given = editable.filter(c => values[c.column_name] !== '' || c.nullable === false);
      const gv = given.map(c => (values[c.column_name] === null ? null : String(values[c.column_name])));
      r = given.length
        ? await q(`INSERT INTO eimc.${qi(table)} (${given.map(c => qi(c.column_name)).join(', ')}) VALUES (${given.map((_, i) => `$${i + 1}`).join(', ')})`, gv)
        : await q(`INSERT INTO eimc.${qi(table)} DEFAULT VALUES`);
    }
    await audit(null, null, pk ? 'admin.db.row_updated' : 'admin.db.row_inserted', { table, pk: pk || null });
    return { rows: r.rowCount };
  },

  async rowDelete([table, pk]) {
    const meta = await tableMeta();
    const cols = meta[table];
    if (!cols) throw new UserError('Unknown table.');
    const pks = cols.filter(c => c.pk);
    if (!pks.length || !pk || !pks.every(c => Object.hasOwn(pk, c.column_name))) throw new UserError('This table has no primary key to delete by.');
    const r = await q(`DELETE FROM eimc.${qi(table)} WHERE ${pks.map((c, i) => `${qi(c.column_name)}::text = $${i + 1}`).join(' AND ')}`, pks.map(c => String(pk[c.column_name])));
    await audit(null, null, 'admin.db.row_deleted', { table, pk });
    return { rows: r.rowCount };
  },
};

/* who a message goes to: { ids:[..] } or a segment name */
const SEGMENTS = {
  all: `true`,
  paying: `s.status IN ('active','past_due') AND s.billing_cycle <> 'trial'`,
  trialing: `s.status = 'trialing'`,
  at_risk: `s.status IN ('past_due','halted')`,
  churned: `s.status IN ('cancelled','expired')`,
  expiring: `eimc.access_until(s) BETWEEN now() AND now() + interval '7 days'`,
  no_plan: `(s.id IS NULL OR s.plan_code = 'free')`,
  inactive: `(u.last_login_at IS NULL OR u.last_login_at < now() - interval '14 days')`,
  plan_pro: `s.plan_code = 'pro'`,
  offers_opt_in: `np.offers`,
};
async function audienceOf(target) {
  const base = `SELECT u.id, u.client_id, u.first_name, u.last_name, u.full_name, u.email, pl.name AS plan_name, s.status AS sub_status, eimc.access_until(s) AS access_until
      FROM users u LEFT JOIN subscriptions s ON s.user_id = u.id AND s.is_current LEFT JOIN plans pl ON pl.code = s.plan_code
      LEFT JOIN notification_preferences np ON np.user_id = u.id`;
  if (target && typeof target === 'object' && Array.isArray(target.ids)) {
    const ids = target.ids.map(String).filter(v => /^\d{1,18}$/.test(v)).slice(0, 5000);
    if (!ids.length) return [];
    return many(`${base} WHERE u.id = ANY($1::bigint[]) AND u.status <> 'deleted' ORDER BY u.id`, [ids]);
  }
  if (typeof target !== 'string' || !Object.hasOwn(SEGMENTS, target)) throw new UserError('Choose who to send to.');
  return many(`${base} WHERE u.role = 'customer' AND u.status = 'active' AND (${SEGMENTS[target]}) ORDER BY u.id`);
}

/* ═══════════════════════════════════════════════ admin accounts (EIMC-Admin operators) */
async function adminTarget(aid) {
  const a = await one(`SELECT id, admin_id, full_name, status FROM admin_accounts WHERE id = $1`, [id(aid)]);
  if (!a) throw new UserError('No such admin account.');
  return a;
}
Object.assign(actions, {
  /* end one admin sign-in (any operator's) */
  async adminSessionEnd([sid]) {
    const r = await one(`UPDATE admin_sessions SET ended_at = now(), end_reason = 'revoked' WHERE id = $1 AND ended_at IS NULL
                         RETURNING id, admin_account_id`, [id(sid)]);
    if (!r) throw new UserError('That session has already ended.');
    return { ended: 1, self: String(r.id) === String(current()?.admin?.sessionId) };
  },
  /* end every open sign-in of one operator (yourself included, if you choose) */
  async adminSignOutAll([aid]) {
    const a = await adminTarget(aid);
    const r = await q(`UPDATE admin_sessions SET ended_at = now(), end_reason = 'revoked' WHERE admin_account_id = $1 AND ended_at IS NULL`, [a.id]);
    return { ended: r.rowCount, self: String(a.id) === String(current()?.admin?.accountId) };
  },
  /* disable or enable an operator; disabling ends their sessions. You cannot disable yourself. */
  async adminStatus([aid, status]) {
    const a = await adminTarget(aid);
    status = pick(status, ['active', 'disabled'], 'status');
    if (status === 'disabled' && String(a.id) === String(current()?.admin?.accountId)) throw new UserError('You cannot disable your own account.');
    if (status === 'disabled') {
      const left = await one(`SELECT count(*)::int AS n FROM admin_accounts WHERE status = 'active' AND id <> $1`, [a.id]);
      if (!left.n) throw new UserError('At least one admin account must stay active.');
    }
    await q(`UPDATE admin_accounts SET status = $2 WHERE id = $1`, [a.id, status]);
    if (status === 'disabled') await q(`UPDATE admin_sessions SET ended_at = now(), end_reason = 'disabled' WHERE admin_account_id = $1 AND ended_at IS NULL`, [a.id]);
    return { ok: true };
  },
  /* change your own password (the current one is required); your other sign-ins end */
  async adminPassword([currentPw, nextPw]) {
    const me = current()?.admin;
    const a = await one(`SELECT password_hash = crypt($2, password_hash) AS ok FROM admin_accounts WHERE id = $1`, [me.accountId, String(currentPw || '')]);
    if (!a?.ok) throw new UserError('Your current password is not right.');
    const pw = String(nextPw || '');
    if (pw.length < 10 || !/[A-Za-z]/.test(pw) || !/\d/.test(pw)) throw new UserError('Use at least 10 characters with letters and numbers.');
    await q(`UPDATE admin_accounts SET password_hash = crypt($2, gen_salt('bf', 10)), password_changed_at = now() WHERE id = $1`, [me.accountId, pw]);
    await q(`UPDATE admin_sessions SET ended_at = now(), end_reason = 'revoked' WHERE admin_account_id = $1 AND ended_at IS NULL AND id <> $2`, [me.accountId, me.sessionId]);
    return { ok: true };
  },
});

/* ═══════════════════════════════════════════════ the activity record for /api/do */
const READS = new Set(['audience', 'previewEmail']);
/* actions whose first argument is a customer (users.id) */
const UID0 = new Set(['updateUser', 'updateProfile', 'updatePrefs', 'setPassword', 'signOutEverywhere', 'unlock', 'setTwoFactor', 'deleteUser',
  'saveSubscription', 'extend', 'subQuick', 'removePlan', 'abuseReview', 'licence', 'paymentMethodSave', 'createOrder']);
/* actions whose first argument is a row that belongs to a customer */
const OWNER = { revokeSession: 'sessions', device: 'devices', deviceEdit: 'devices', paymentMethod: 'payment_methods', orderStatus: 'orders',
  orderEdit: 'orders', ticketReply: 'support_tickets', ticketSet: 'support_tickets', ticketDelete: 'support_tickets', noteDelete: 'notifications',
  noteRead: 'notifications', ideaSave: 'feature_requests', ideaDelete: 'feature_requests' };
/* the row an action changes, read before and after so the record shows exactly what changed */
const row = (table, col = 'id') => a => (a[0] == null || a[0] === '' || typeof a[0] === 'object' ? null
  : [`SELECT to_jsonb(t) AS r FROM eimc.${table} t WHERE ${col}::text = $1 LIMIT 1`, [String(a[0])]]);
const single = table => () => [`SELECT to_jsonb(t) AS r FROM eimc.${table} t LIMIT 1`, []];
const SNAP = {
  updateUser: row('users'), setPassword: row('users'), deleteUser: row('users'),
  unlock: row('user_security', 'user_id'), setTwoFactor: row('user_security', 'user_id'),
  updateProfile: row('user_profiles', 'user_id'), updatePrefs: row('notification_preferences', 'user_id'),
  licence: row('licences', 'user_id'), device: row('devices'), deviceEdit: row('devices'), paymentMethod: row('payment_methods'),
  orderStatus: row('orders'), orderEdit: row('orders'), ticketSet: row('support_tickets'), ticketDelete: row('support_tickets'),
  ideaSave: row('feature_requests'), ideaDelete: row('feature_requests'), noteDelete: row('notifications'), noteRead: row('notifications'),
  planSave: row('plans', 'code'), releaseSave: row('app_releases'), releaseDelete: row('app_releases'),
  noticeSave: row('announcements'), noticeEnd: row('announcements'), noticeDelete: row('announcements'),
  policySave: single('app_policy'), webTerminalSet: single('app_policy'), relaySwitch: single('app_policy'), relayDeep: single('app_policy'),
  serviceSave: single('service_status'), houseToken: single('house_broker'), houseTokenClear: single('house_broker'),
  adminStatus: row('admin_accounts'),
  couponSave: row('coupons'), couponToggle: row('coupons'), couponArchive: row('coupons'), couponDelete: row('coupons'),
};
/* the current subscription: the same before and after even when the action replaces the row */
const SUB = a => (/^\d{1,18}$/.test(String(a[0] ?? '')) ? [`SELECT to_jsonb(t) - 'id' - 'created_at' AS r FROM eimc.subscriptions t WHERE user_id = $1 AND is_current LIMIT 1`, [String(a[0])]] : null);
for (const k of ['saveSubscription', 'extend', 'subQuick', 'removePlan']) SNAP[k] = SUB;
const LABEL = {
  device: a => `PC ${a[0]}`, deviceEdit: a => `PC ${a[0]}`, orderStatus: a => `order ${a[0]}`, orderEdit: a => `order ${a[0]}`,
  ticketReply: a => `ticket ${a[0]}`, ticketSet: a => `ticket ${a[0]}`, ticketDelete: a => `ticket ${a[0]}`,
  ideaSave: a => `idea ${a[0] ?? 'new'}`, ideaDelete: a => `idea ${a[0]}`, planSave: a => `plan ${a[0]}`, planFeature: a => `plan ${a[0]}`,
  releaseSave: a => `release ${a[0] ?? 'new'}`, releaseDelete: a => `release ${a[0]}`, noticeSave: a => `notice ${a[0] ?? 'new'}`,
  noticeEnd: a => `notice ${a[0]}`, noticeDelete: a => `notice ${a[0]}`, rowSave: a => `table ${a[0]}`, rowDelete: a => `table ${a[0]}`,
  policySave: () => 'version policy', webTerminalSet: () => 'web terminal switch', webTesterAdd: a => `web tester ${a[0]}`, webTesterRemove: a => `web tester ${a[0]}`, relaySwitch: () => 'live data switch', relayDeep: () => '200-level list', serviceSave: () => 'service status',
  houseToken: () => 'house data account', houseTokenClear: () => 'house data account', notify: a => `message to ${typeof a[0] === 'string' ? a[0] : 'picked people'}`,
  relayKick: () => 'relay connections', relayRestart: () => 'relay data link', relayAlertAck: a => `relay alert ${a[0]}`,
  adminSessionEnd: a => `admin session ${a[0]}`, adminSignOutAll: a => `admin account ${a[0]}`, adminStatus: a => `admin account ${a[0]}`,
  adminPassword: () => 'own admin password',
  couponCreate: a => `coupon ${a[0]?.code ? String(a[0].code).toUpperCase() : 'new'}`, couponSave: a => `coupon ${a[0]}`, couponToggle: a => `coupon ${a[0]}`,
  couponArchive: a => `coupon ${a[0]}`, couponDelete: a => `coupon ${a[0]}`, couponDuplicate: a => `coupon ${a[0]}`,
  couponGenerate: a => `coupon batch ${a[0]?.campaign || ''}`.trim(),
};
/* admin-account actions name the operator they touched, not just a row number */
async function adminLabel(action, args) {
  if (!['adminSessionEnd', 'adminSignOutAll', 'adminStatus'].includes(action) || !/^\d{1,18}$/.test(String(args[0] ?? ''))) return null;
  try {
    const r = action === 'adminSessionEnd'
      ? await one(`SELECT a.full_name, a.admin_id FROM admin_sessions s JOIN admin_accounts a ON a.id = s.admin_account_id WHERE s.id = $1`, [String(args[0])])
      : await one(`SELECT full_name, admin_id FROM admin_accounts WHERE id = $1`, [String(args[0])]);
    return r ? `${action === 'adminSessionEnd' ? `session ${args[0]} of ` : ''}${r.full_name} (${r.admin_id})` : null;
  } catch { return null; }
}

async function snapshot(action, args) {
  try {
    if (action === 'rowSave' || action === 'rowDelete') {
      const [table, pk] = args;
      const cols = (await tableMeta())[table];
      if (!cols || !pk || typeof pk !== 'object') return null;
      const pks = cols.filter(c => c.pk);
      if (!pks.length || !pks.every(c => Object.hasOwn(pk, c.column_name))) return null;
      const r = await one(`SELECT to_jsonb(t) AS r FROM eimc.${qi(table)} t WHERE ${pks.map((c, i) => `${qi(c.column_name)}::text = $${i + 1}`).join(' AND ')}`,
        pks.map(c => String(pk[c.column_name])));
      return r?.r || null;
    }
    const spec = SNAP[action]?.(args);
    if (!spec) return null;
    return (await one(spec[0], spec[1]))?.r || null;
  } catch { return null; }
}

async function targetUser(action, args, result) {
  try {
    if (UID0.has(action) && /^\d{1,18}$/.test(String(args[0] ?? ''))) return String(args[0]);
    if (action === 'createUser' && result?.id) return String(result.id);
    const t = OWNER[action];
    if (t && /^\d{1,18}$/.test(String(args[0] ?? ''))) return (await one(`SELECT user_id FROM eimc.${t} WHERE id = $1`, [String(args[0])]))?.user_id ?? null;
  } catch { /* the record still says what was done */ }
  return null;
}

/* arguments as recorded: secrets by name, plus the positional passwords of setPassword / adminPassword */
function recordedArgs(action, args) {
  if (action === 'adminPassword') return ['[hidden]', '[hidden]'];
  const a = [...args];
  if (action === 'setPassword' && a[1] != null) a[1] = '[hidden]';
  return redact(a);
}

export default guarded(async (req, res) => {
  if (req.method !== 'POST') throw new UserError('Method not allowed.', 405);
  const b = await body(req);
  const fn = Object.hasOwn(actions, b.action) ? actions[b.action] : null;
  if (!fn) throw new UserError('Unknown action.');
  const args = Array.isArray(b.args) ? b.args : [];
  const read = READS.has(b.action);
  const target = (await adminLabel(b.action, args)) || LABEL[b.action]?.(args) || null;
  const t0 = Date.now();
  const before = read ? null : await snapshot(b.action, args);
  let targetId = read ? null : await targetUser(b.action, args, null);   // before a delete removes the row
  try {
    const result = await fn(args);
    if (!targetId && !read) targetId = await targetUser(b.action, args, result);
    const after = read ? null : await snapshot(b.action, args);
    const changes = read ? null : diff(before, after);
    await logActivity({ kind: read ? 'view' : 'change', action: b.action, targetUserId: targetId, target,
      details: { args: recordedArgs(b.action, args), ...(changes ? { changes } : {}), ...(before && !after && !read ? { removed: redact(before) } : {}),
                 ...(result && typeof result === 'object' && !Array.isArray(result) ? { result: redact(result) } : {}) },
      ms: Date.now() - t0 });
    return send(res, 200, result ?? { ok: true });
  } catch (e) {
    await logActivity({ kind: read ? 'view' : 'change', action: b.action, targetUserId: targetId, target,
      details: { args: recordedArgs(b.action, args) }, error: e?.message || String(e), ms: Date.now() - t0 });
    throw e;
  }
});


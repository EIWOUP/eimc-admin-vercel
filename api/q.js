/* GET /api/q?v=<view>[&id=..]   - every read the admin makes.
   Views: overview, users, user, subs, orders, activity, tickets, ticket, ideas, plans,
          messages, tables, table, search, pulse, access, cutoff, market, relay, relayHistory, abuse, adminActivity,
          coupons (list + overview), coupon (one coupon: funnel, money, uses, attempts, history)
   Every view but the top-bar pulse is written to admin_activity (kind 'view'). */
import { many, one, q } from './_db.js';
import { UserError, guarded, query, send } from './_auth.js';
import { current } from './_ctx.js';
import { logView, redact } from './_activity.js';
import { mailMode } from './_mail.js';
import { codeHistory } from './_email.js';

const TZ = 'Asia/Kolkata';
const id = v => { const s = String(v ?? ''); if (!/^\d{1,18}$/.test(s)) throw new UserError('Bad id.'); return s; };

/* a device `d`: windows | web (the web terminal, in a browser) | server (the web server itself). DB 22 */
const KIND = `eimc.device_kind(d.os)`;
const ACTIVE_PC = `NOT d.revoked AND NOT d.blocked`;

/* ════════════════════════════════════════════════ overview: pure analysis */
async function overview() {
  const [k, signups, revenue, logins, heat, plans, statuses, geo, os, versions, methods, expiring, risk, feed, ideas, funnel, tickets] = await Promise.all([
    one(`WITH cur AS (SELECT s.*, eimc.access_until(s) AS au FROM subscriptions s WHERE s.is_current)
      SELECT
        (SELECT count(*) FROM users WHERE role = 'customer' AND status <> 'deleted') AS users,
        (SELECT count(*) FROM users WHERE role = 'customer' AND created_at > now() - interval '30 days') AS users_30,
        (SELECT count(*) FROM users WHERE role = 'customer' AND created_at > now() - interval '60 days' AND created_at <= now() - interval '30 days') AS users_prev30,
        (SELECT count(*) FROM users WHERE status = 'suspended') AS suspended,
        (SELECT count(*) FROM cur WHERE au IS NOT NULL) AS with_access,
        (SELECT count(*) FROM cur WHERE status IN ('active','past_due') AND billing_cycle <> 'trial' AND plan_code <> 'free') AS paying,
        (SELECT coalesce(sum(price), 0)
           FROM cur WHERE status IN ('active','past_due') AND billing_cycle <> 'trial') AS mrr,
        (SELECT coalesce(sum(price), 0)
           FROM cur WHERE status = 'cancelled' AND au IS NOT NULL) AS mrr_leaving,
        (SELECT count(*) FROM cur WHERE status = 'trialing') AS trialing,
        (SELECT count(*) FROM cur WHERE status IN ('past_due','halted')) AS at_risk,
        (SELECT count(*) FROM cur WHERE status IN ('cancelled','expired')) AS churned,
        (SELECT count(*) FROM cur WHERE cancel_at_period_end) AS cancelling,
        (SELECT coalesce(sum(total), 0) FROM orders WHERE status = 'paid') AS revenue_all,
        (SELECT coalesce(sum(total), 0) FROM orders WHERE status = 'paid' AND created_at > now() - interval '30 days') AS revenue_30,
        (SELECT coalesce(sum(total), 0) FROM orders WHERE status = 'paid' AND created_at > now() - interval '60 days' AND created_at <= now() - interval '30 days') AS revenue_prev30,
        (SELECT coalesce(sum(total), 0) FROM orders WHERE status = 'refunded') AS refunded,
        (SELECT count(*) FROM orders WHERE status = 'paid') AS paid_orders,
        (SELECT count(*) FROM orders WHERE status = 'failed') AS failed_orders,
        (SELECT count(*) FROM orders WHERE status = 'failed' AND created_at > now() - interval '30 days') AS failed_30,
        (SELECT count(*) FROM login_history WHERE success AND at > now() - interval '24 hours') AS logins_24h,
        (SELECT count(*) FROM login_history WHERE NOT success AND at > now() - interval '24 hours') AS fails_24h,
        (SELECT count(DISTINCT user_id) FROM login_history WHERE success AND at > now() - interval '7 days') AS active_7d,
        (SELECT count(DISTINCT user_id) FROM login_history WHERE success AND at > now() - interval '30 days') AS active_30d,
        (SELECT count(*) FROM sessions WHERE NOT revoked AND expires_at > now()) AS live_sessions,
        (SELECT count(*) FROM sessions WHERE NOT revoked AND expires_at > now() AND last_used_at > now() - interval '15 minutes') AS online_now,
        (SELECT count(*) FROM support_tickets WHERE status NOT IN ('resolved','closed')) AS open_tickets,
        (SELECT count(*) FROM devices d WHERE NOT d.revoked AND ${KIND} = 'windows') AS devices,
        (SELECT count(*) FROM devices d WHERE NOT d.revoked AND ${KIND} = 'web') AS browsers,
        (SELECT count(*) FROM licences WHERE NOT revoked) AS licences,
        (SELECT count(*) FROM feature_requests) AS ideas`),

    // signups per day, 90 days, with the running total
    many(`WITH d AS (SELECT generate_series((now() AT TIME ZONE $1)::date - 89, (now() AT TIME ZONE $1)::date, '1 day')::date AS day)
      SELECT d.day::text AS day, count(u.id)::int AS n,
             (SELECT count(*) FROM users x WHERE x.role = 'customer' AND (x.created_at AT TIME ZONE $1)::date <= d.day)::int AS total
        FROM d LEFT JOIN users u ON u.role = 'customer' AND (u.created_at AT TIME ZONE $1)::date = d.day
       GROUP BY d.day ORDER BY d.day`, [TZ]),

    // revenue per week, 26 weeks
    many(`WITH w AS (SELECT generate_series(date_trunc('week', now() AT TIME ZONE $1) - interval '25 weeks', date_trunc('week', now() AT TIME ZONE $1), '1 week') AS wk)
      SELECT w.wk::date::text AS day,
             coalesce(sum(o.total) FILTER (WHERE o.status = 'paid'), 0) AS paid,
             coalesce(sum(o.total) FILTER (WHERE o.status = 'refunded'), 0) AS refunded,
             count(o.id) FILTER (WHERE o.status = 'failed')::int AS failed,
             count(o.id) FILTER (WHERE o.status = 'paid')::int AS orders
        FROM w LEFT JOIN orders o ON date_trunc('week', o.created_at AT TIME ZONE $1) = w.wk
       GROUP BY w.wk ORDER BY w.wk`, [TZ]),

    // logins per day, 30 days
    many(`WITH d AS (SELECT generate_series((now() AT TIME ZONE $1)::date - 29, (now() AT TIME ZONE $1)::date, '1 day')::date AS day)
      SELECT d.day::text AS day, count(h.id) FILTER (WHERE h.success)::int AS ok, count(h.id) FILTER (WHERE NOT h.success)::int AS bad,
             count(DISTINCT h.user_id) FILTER (WHERE h.success)::int AS users
        FROM d LEFT JOIN login_history h ON (h.at AT TIME ZONE $1)::date = d.day
       GROUP BY d.day ORDER BY d.day`, [TZ]),

    // when people use it: weekday x hour, IST, 60 days (logins + session activity)
    many(`SELECT extract(isodow FROM t)::int AS dow, extract(hour FROM t)::int AS hr, count(*)::int AS n FROM (
             SELECT at AT TIME ZONE $1 AS t FROM login_history WHERE success AND at > now() - interval '60 days'
             UNION ALL SELECT last_used_at AT TIME ZONE $1 FROM sessions WHERE last_used_at > now() - interval '60 days'
             UNION ALL SELECT last_seen AT TIME ZONE $1 FROM devices WHERE last_seen > now() - interval '60 days') x
           GROUP BY 1, 2`, [TZ]),

    many(`SELECT coalesce(s.plan_code, 'none') AS k, count(*)::int AS n,
                 count(*) FILTER (WHERE eimc.access_until(s) IS NOT NULL)::int AS live
            FROM users u LEFT JOIN subscriptions s ON s.user_id = u.id AND s.is_current
           WHERE u.role = 'customer' AND u.status <> 'deleted' GROUP BY 1`),
    many(`SELECT s.status AS k, count(*)::int AS n FROM subscriptions s JOIN users u ON u.id = s.user_id
           WHERE s.is_current AND u.role = 'customer' GROUP BY 1 ORDER BY 2 DESC`),
    many(`SELECT coalesce(nullif(p.state, ''), 'Unknown') AS state, coalesce(nullif(p.city, ''), '—') AS city, count(*)::int AS n
            FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id WHERE u.role = 'customer' GROUP BY 1, 2 ORDER BY 3 DESC, 1`),
    many(`SELECT coalesce(nullif(os, ''), 'Unknown') AS k, count(*)::int AS n FROM devices d WHERE NOT revoked AND ${KIND} <> 'server' GROUP BY 1 ORDER BY 2 DESC`),
    many(`SELECT coalesce(nullif(app_version, ''), 'Unknown') AS k, count(*)::int AS n FROM devices d WHERE NOT revoked AND ${KIND} = 'windows' GROUP BY 1 ORDER BY 2 DESC LIMIT 6`),
    many(`SELECT CASE WHEN method_type = 'card' THEN coalesce(card_brand, 'card') ELSE method_type END AS k, count(*)::int AS n
            FROM payment_methods WHERE status <> 'removed' GROUP BY 1 ORDER BY 2 DESC`),
    many(`SELECT u.id, u.client_id, u.full_name, s.plan_code, s.status, s.billing_cycle, s.auto_renew, s.cancel_at_period_end,
                 eimc.access_until(s) AS access_until, coalesce(s.trial_end, s.current_period_end) AS period_end
            FROM subscriptions s JOIN users u ON u.id = s.user_id
           WHERE s.is_current AND eimc.access_until(s) BETWEEN now() AND now() + interval '10 days'
           ORDER BY eimc.access_until(s) LIMIT 12`),
    many(`SELECT u.id, u.client_id, u.full_name, s.plan_code, s.status, s.current_period_end,
                 (SELECT p.failure_reason FROM payments p WHERE p.user_id = u.id AND p.status = 'failed' ORDER BY p.paid_at DESC LIMIT 1) AS reason
            FROM subscriptions s JOIN users u ON u.id = s.user_id
           WHERE s.is_current AND s.status IN ('past_due','halted') ORDER BY s.current_period_end LIMIT 12`),
    activityFeed(40),
    many(`SELECT f.id, f.title, f.status, f.tag, f.base_votes + (SELECT count(*) FROM feature_votes v WHERE v.feature_request_id = f.id)::int AS votes
            FROM feature_requests f ORDER BY votes DESC LIMIT 6`),
    one(`SELECT
           (SELECT count(*) FROM users WHERE role = 'customer')::int AS registered,
           (SELECT count(DISTINCT user_id) FROM login_history WHERE success)::int AS logged_in,
           (SELECT count(DISTINCT user_id) FROM subscriptions WHERE billing_cycle = 'trial' OR status = 'trialing')::int AS trialed,
           (SELECT count(DISTINCT user_id) FROM orders WHERE status = 'paid' AND total > 0)::int AS paid_ever,
           (SELECT count(*) FROM subscriptions WHERE is_current AND status IN ('active','past_due') AND billing_cycle <> 'trial')::int AS paying_now`),
    many(`SELECT status AS k, count(*)::int AS n FROM support_tickets GROUP BY 1`),
  ]);
  return { k, signups, revenue, logins, heat, plans, statuses, geo, os, versions, methods, expiring, risk, feed, ideas, funnel, tickets, mail: mailMode(), email: await emailStats(), at: new Date().toISOString() };
}

/* everything that happened, newest first */
function activityFeed(limit, userId = null) {
  return many(`SELECT * FROM (
      SELECT 'join' AS kind, u.created_at AS at, u.id AS user_id, u.full_name AS who, u.client_id,
             CASE u.signup_source WHEN 'website' THEN 'Signed up on the website' ELSE 'Joined EIMC' END AS what, NULL::text AS extra
        FROM users u WHERE u.role = 'customer' AND ($2::bigint IS NULL OR u.id = $2)
      UNION ALL
      SELECT CASE WHEN h.success THEN 'login' ELSE 'fail' END, h.at, h.user_id, coalesce(u.full_name, h.login_id), u.client_id,
             CASE WHEN h.success THEN 'Signed in' ELSE 'Failed sign-in' END, coalesce(host(h.ip_address), h.location)
        FROM login_history h LEFT JOIN users u ON u.id = h.user_id WHERE ($2::bigint IS NULL OR h.user_id = $2)
      UNION ALL
      SELECT 'order', o.created_at, o.user_id, u.full_name, u.client_id,
             initcap(o.status) || ' · ' || coalesce(o.description, o.plan_code), '₹' || to_char(o.total, 'FM99,99,99,990.00')
        FROM orders o JOIN users u ON u.id = o.user_id WHERE ($2::bigint IS NULL OR o.user_id = $2)
      UNION ALL
      SELECT 'ticket', t.created_at, t.user_id, u.full_name, u.client_id, 'Ticket ' || t.ticket_no || ': ' || t.subject, t.status
        FROM support_tickets t JOIN users u ON u.id = t.user_id WHERE ($2::bigint IS NULL OR t.user_id = $2)
      UNION ALL
      SELECT CASE WHEN a.actor = 'admin' THEN 'admin' ELSE 'audit' END, a.at, a.user_id, coalesce(u.full_name, initcap(a.actor)), u.client_id, a.action,
             CASE WHEN a.details IS NULL THEN NULL ELSE left(a.details::text, 160) END
        FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
       WHERE a.action NOT IN ('seed.created','admin.login','admin.login_failed') AND ($2::bigint IS NULL OR a.user_id = $2)
    ) x ORDER BY at DESC LIMIT $1`, [limit, userId]);
}

/* ════════════════════════════════════════════════ users */
const USER_COLS = `u.id, u.client_id, u.first_name, u.last_name, u.full_name, u.email, u.phone, u.role, u.status, u.blocked_reason,
  u.email_verified, u.phone_verified, u.pending_email, u.email_verified_at, u.created_at, u.updated_at, u.last_login_at, u.signup_source, host(u.signup_ip) AS signup_ip`;

async function users() {
  return many(`SELECT ${USER_COLS}, p.city, p.state,
        s.id AS sub_id, s.plan_code, s.billing_cycle, s.status AS sub_status, s.price, s.current_period_end, s.trial_end,
        s.cancel_at_period_end, s.auto_renew, eimc.access_until(s) AS access_until,
        (SELECT coalesce(sum(total), 0) FROM orders o WHERE o.user_id = u.id AND o.status = 'paid') AS ltv,
        (SELECT count(*) FROM login_history h WHERE h.user_id = u.id AND h.success AND h.at > now() - interval '30 days')::int AS logins_30,
        (SELECT count(*) FROM login_history h WHERE h.user_id = u.id AND NOT h.success AND h.at > now() - interval '30 days')::int AS fails_30,
        (SELECT count(*) FROM devices d WHERE d.user_id = u.id AND NOT d.revoked AND ${KIND} = 'windows')::int AS pcs,
        (SELECT count(*) FROM devices d WHERE d.user_id = u.id AND NOT d.revoked AND ${KIND} = 'web')::int AS browsers,
        (SELECT count(*) FROM support_tickets t WHERE t.user_id = u.id AND t.status NOT IN ('resolved','closed'))::int AS open_tickets,
        EXISTS (SELECT 1 FROM payment_methods pm WHERE pm.user_id = u.id AND pm.status = 'expired') AS card_expired,
        (SELECT max(last_used_at) FROM sessions x WHERE x.user_id = u.id) AS last_seen,
        sec.two_factor_enabled, l.revoked AS licence_revoked, np.offers, np.product
      FROM users u
      LEFT JOIN user_profiles p ON p.user_id = u.id
      LEFT JOIN user_security sec ON sec.user_id = u.id
      LEFT JOIN subscriptions s ON s.user_id = u.id AND s.is_current
      LEFT JOIN licences l ON l.user_id = u.id
      LEFT JOIN notification_preferences np ON np.user_id = u.id
     ORDER BY u.id DESC LIMIT 5000`);
}

async function user(uid) {
  const u = await one(`SELECT ${USER_COLS} FROM users u WHERE u.id = $1`, [uid]);
  if (!u) throw new UserError('That user does not exist.', 404);
  const [profile, security, prefs, sub, history, licence, devices, sessions, logins, orders, methods, tickets, notes, feed, ideas, plans, stats, licenceEvents] = await Promise.all([
    one(`SELECT * FROM user_profiles WHERE user_id = $1`, [uid]),
    one(`SELECT two_factor_enabled, two_factor_method, password_changed_at, failed_login_count, locked_until FROM user_security WHERE user_id = $1`, [uid]),
    one(`SELECT * FROM notification_preferences WHERE user_id = $1`, [uid]),
    one(`SELECT s.*, eimc.access_until(s) AS access_until, pl.name AS plan_name, pl.price_monthly, pl.max_devices
           FROM subscriptions s JOIN plans pl ON pl.code = s.plan_code WHERE s.user_id = $1 AND s.is_current`, [uid]),
    many(`SELECT s.*, pl.name AS plan_name FROM subscriptions s JOIN plans pl ON pl.code = s.plan_code
           WHERE s.user_id = $1 ORDER BY s.is_current DESC, s.created_at DESC`, [uid]),
    one(`SELECT * FROM licences WHERE user_id = $1`, [uid]),
    many(`SELECT d.id, d.label, d.os, d.app_version, d.first_seen, d.last_seen, host(d.last_ip) AS last_ip, d.revoked, d.blocked, d.blocked_reason,
                 (SELECT count(*) FROM app_refresh_tokens t WHERE t.device_id = d.id AND NOT t.revoked AND t.expires_at > now())::int > 0 AS signed_in,
                 (SELECT count(*) FROM devices o WHERE o.device_hash = d.device_hash AND o.user_id <> d.user_id)::int AS other_accounts
            FROM devices d WHERE d.user_id = $1 ORDER BY d.blocked, d.revoked, d.last_seen DESC`, [uid]),
    many(`SELECT id, kind, device_label, host(ip_address) AS ip, user_agent, created_at, last_used_at, expires_at, revoked,
                 (NOT revoked AND expires_at > now()) AS live
            FROM sessions WHERE user_id = $1 ORDER BY live DESC, coalesce(last_used_at, created_at) DESC LIMIT 40`, [uid]),
    many(`SELECT id, login_id, success, host(ip_address) AS ip, user_agent, location, at FROM login_history WHERE user_id = $1 ORDER BY at DESC LIMIT 60`, [uid]),
    many(`SELECT o.*, i.invoice_no, i.status AS invoice_status,
                 p.status AS payment_status, p.failure_reason, p.provider_payment_id,
                 CASE pm.method_type WHEN 'card' THEN initcap(pm.card_brand) || ' •••• ' || pm.card_last4
                                     WHEN 'upi' THEN 'UPI ' || coalesce(pm.upi_vpa_masked, '') ELSE pm.method_type END AS paid_with
            FROM orders o
            LEFT JOIN invoices i ON i.order_id = o.id
            LEFT JOIN LATERAL (SELECT * FROM payments p WHERE p.order_id = o.id ORDER BY p.paid_at DESC LIMIT 1) p ON true
            LEFT JOIN payment_methods pm ON pm.id = p.payment_method_id
           WHERE o.user_id = $1 ORDER BY o.created_at DESC`, [uid]),
    many(`SELECT id, method_type, card_brand, card_last4, card_exp_month, card_exp_year, card_holder_name, card_issuer_bank, card_funding,
                 upi_vpa_masked, bank_name, provider, is_default, status, created_at
            FROM payment_methods WHERE user_id = $1 ORDER BY status = 'removed', is_default DESC, created_at DESC`, [uid]),
    many(`SELECT t.*, (SELECT count(*) FROM support_messages m WHERE m.ticket_id = t.id)::int AS messages FROM support_tickets t WHERE t.user_id = $1 ORDER BY t.created_at DESC`, [uid]),
    many(`SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 60`, [uid]),
    activityFeed(60, uid),
    many(`SELECT id, title, status, tag, created_at FROM feature_requests WHERE user_id = $1 ORDER BY created_at DESC`, [uid]),
    many(`SELECT code, name, price_monthly, max_devices, is_sellable FROM plans ORDER BY sort_order`),
    one(`SELECT (SELECT coalesce(sum(total), 0) FROM orders WHERE user_id = $1 AND status = 'paid') AS ltv,
                (SELECT coalesce(sum(total), 0) FROM orders WHERE user_id = $1 AND status = 'refunded') AS refunded,
                (SELECT count(*) FROM login_history WHERE user_id = $1 AND success)::int AS logins,
                (SELECT count(*) FROM login_history WHERE user_id = $1 AND NOT success)::int AS fails,
                (SELECT count(*) FROM login_history WHERE user_id = $1 AND success AND at > now() - interval '30 days')::int AS logins_30`, [uid]),
    many(`SELECT e.id, e.event, e.reason, e.app_version, host(e.ip) AS ip, e.at, d.label AS pc, ${KIND} AS kind
            FROM licence_events e LEFT JOIN devices d ON d.id = e.device_id WHERE e.user_id = $1 ORDER BY e.at DESC LIMIT 80`, [uid]),
  ]);
  const flags = await many(`SELECT signal, score, detail, last_at FROM eimc.abuse_flags() WHERE user_id = $1 ORDER BY last_at DESC`, [uid])
    .catch(() => []);                                     // a database without 10_abuse.sql
  const [coupons, couponTries] = await Promise.all([
    many(`SELECT r.id, r.coupon_id, r.code, c.name, r.source, r.mode, r.status, r.list_price, r.discount, r.final_price, r.final_paise,
                 r.reserved_at, r.redeemed_at, r.released_at, r.refunded_at, o.order_no
            FROM coupon_redemptions r JOIN coupons c ON c.id = r.coupon_id LEFT JOIN orders o ON o.id = r.order_id
           WHERE r.user_id = $1 ORDER BY coalesce(r.redeemed_at, r.reserved_at) DESC`, [uid]),
    many(`SELECT a.at, a.code_entered, a.coupon_id, a.result, host(a.ip) AS ip FROM coupon_attempts a WHERE a.user_id = $1 ORDER BY a.at DESC LIMIT 50`, [uid]),
  ]).catch(() => [[], []]);                               // a database without 16_coupons.sql
  const days = await many(`WITH d AS (SELECT generate_series((now() AT TIME ZONE $2)::date - 29, (now() AT TIME ZONE $2)::date, '1 day')::date AS day)
     SELECT d.day::text AS day, count(h.id)::int AS n FROM d LEFT JOIN login_history h ON h.user_id = $1 AND h.success AND (h.at AT TIME ZONE $2)::date = d.day
      GROUP BY d.day ORDER BY d.day`, [uid, TZ]);
  // email codes (DB 18): what was sent and whether it arrived; never the code itself
  const [emailCodes, emailPolicy] = await Promise.all([
    codeHistory(uid).catch(() => []),
    one(`SELECT (to_jsonb(p) ->> 'email_verify_required')::boolean AS required FROM app_policy p`),
  ]);
  const email = { codes: emailCodes, required: !!emailPolicy?.required, mail: mailMode() };
  return { user: u, profile, security, prefs, sub, history, licence, devices, sessions, logins, orders, methods, tickets, notes, feed, ideas, plans, stats, days, licenceEvents, flags, coupons, couponTries, email };
}

/* ════════════════════════════════════════════════ the other pages */
const subs = () => many(`SELECT s.id, s.user_id, u.client_id, u.full_name, u.email, s.plan_code, s.billing_cycle, s.status, s.price, s.started_at,
      s.trial_end, s.current_period_start, s.current_period_end, s.cancel_at_period_end, s.auto_renew, s.next_cycle, s.seats, s.cancel_reason,
      eimc.access_until(s) AS access_until, s.updated_at
    FROM subscriptions s JOIN users u ON u.id = s.user_id WHERE s.is_current ORDER BY eimc.access_until(s) NULLS LAST`);

const orders = () => many(`SELECT o.id, o.order_no, o.user_id, u.client_id, u.full_name, o.plan_code, o.billing_cycle, o.description, o.amount, o.discount,
      o.gst_amount, o.total, o.coupon_code, o.coupon_id, o.status, o.created_at, i.invoice_no, p.status AS payment_status, p.failure_reason,
      CASE pm.method_type WHEN 'card' THEN initcap(pm.card_brand) || ' •••• ' || pm.card_last4 WHEN 'upi' THEN 'UPI' ELSE pm.method_type END AS paid_with
    FROM orders o JOIN users u ON u.id = o.user_id
    LEFT JOIN invoices i ON i.order_id = o.id
    LEFT JOIN LATERAL (SELECT * FROM payments p WHERE p.order_id = o.id ORDER BY p.paid_at DESC LIMIT 1) p ON true
    LEFT JOIN payment_methods pm ON pm.id = p.payment_method_id
   ORDER BY o.created_at DESC LIMIT 2000`);

async function activity() {
  const [logins, sessions, audit, ips] = await Promise.all([
    many(`SELECT h.id, h.user_id, u.client_id, u.full_name, h.login_id, h.success, host(h.ip_address) AS ip, h.user_agent, h.location, h.at
            FROM login_history h LEFT JOIN users u ON u.id = h.user_id ORDER BY h.at DESC LIMIT 500`),
    many(`SELECT s.id, s.user_id, u.client_id, u.full_name, s.kind, s.device_label, host(s.ip_address) AS ip, s.created_at, s.last_used_at, s.expires_at
            FROM sessions s JOIN users u ON u.id = s.user_id WHERE NOT s.revoked AND s.expires_at > now() ORDER BY s.last_used_at DESC NULLS LAST`),
    many(`SELECT a.id, a.user_id, u.client_id, u.full_name, a.actor, a.action, a.details, a.at, aa.full_name AS admin_name, aa.admin_id
            FROM audit_log a LEFT JOIN users u ON u.id = a.user_id LEFT JOIN admin_accounts aa ON aa.id = a.admin_account_id
           ORDER BY a.at DESC LIMIT 500`),
    many(`SELECT host(ip_address) AS ip, count(*)::int AS n, count(*) FILTER (WHERE NOT success)::int AS bad,
                 count(DISTINCT user_id)::int AS users, max(at) AS last
            FROM login_history WHERE ip_address IS NOT NULL AND at > now() - interval '30 days' GROUP BY 1 ORDER BY bad DESC, n DESC LIMIT 20`),
  ]);
  return { logins, sessions, audit, ips };
}

const tickets = () => many(`SELECT t.*, u.client_id, u.full_name, u.email,
      (SELECT count(*) FROM support_messages m WHERE m.ticket_id = t.id)::int AS messages,
      (SELECT m.sender FROM support_messages m WHERE m.ticket_id = t.id ORDER BY m.created_at DESC LIMIT 1) AS last_sender,
      (SELECT left(m.body, 160) FROM support_messages m WHERE m.ticket_id = t.id ORDER BY m.created_at DESC LIMIT 1) AS last_body
    FROM support_tickets t JOIN users u ON u.id = t.user_id
   ORDER BY (t.status IN ('resolved','closed')), t.updated_at DESC`);

async function ticket(tid) {
  const t = await one(`SELECT t.*, u.client_id, u.full_name, u.email FROM support_tickets t JOIN users u ON u.id = t.user_id WHERE t.id = $1`, [tid]);
  if (!t) throw new UserError('That ticket does not exist.', 404);
  t.messages = await many(`SELECT * FROM support_messages WHERE ticket_id = $1 ORDER BY created_at`, [tid]);
  return t;
}

const ideas = () => many(`SELECT f.*, u.client_id, u.full_name,
      (SELECT count(*) FROM feature_votes v WHERE v.feature_request_id = f.id)::int AS real_votes
    FROM feature_requests f LEFT JOIN users u ON u.id = f.user_id ORDER BY f.created_at DESC`);

async function plans() {
  const [list, features, links] = await Promise.all([
    many(`SELECT p.*, (SELECT count(*) FROM subscriptions s WHERE s.plan_code = p.code AND s.is_current)::int AS subscribers,
                 (SELECT count(*) FROM subscriptions s WHERE s.plan_code = p.code AND s.is_current AND eimc.access_until(s) IS NOT NULL)::int AS live,
                 (SELECT coalesce(sum(total), 0) FROM orders o WHERE o.plan_code = p.code AND o.status = 'paid') AS revenue,
                 ((SELECT count(*) FROM subscriptions s WHERE s.plan_code = p.code)
                + (SELECT count(*) FROM orders o WHERE o.plan_code = p.code)
                + (SELECT count(*) FROM checkouts k WHERE k.plan_code = p.code))::int AS history
            FROM plans p ORDER BY p.sort_order`),
    many(`SELECT * FROM features ORDER BY code`),
    many(`SELECT * FROM plan_features`),
  ]);
  return { plans: list, features, links };
}

async function messages() {
  const [list, counts] = await Promise.all([
    many(`SELECT n.*, u.client_id, u.full_name, u.email FROM notifications n JOIN users u ON u.id = n.user_id ORDER BY n.created_at DESC LIMIT 400`),
    many(`SELECT channel AS k, count(*)::int AS n, count(*) FILTER (WHERE NOT is_read)::int AS unread FROM notifications GROUP BY 1`),
  ]);
  return { list, counts, mail: mailMode() };
}

/* ════════════════════════════════════════════════ database explorer */
export async function tableMeta() {
  const rows = await many(`SELECT c.table_name, c.column_name, c.data_type, c.udt_name, c.is_nullable = 'YES' AS nullable, c.column_default,
        c.is_generated = 'ALWAYS' AS generated, c.ordinal_position,
        EXISTS (SELECT 1 FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage k
                  ON k.constraint_name = tc.constraint_name AND k.table_schema = tc.table_schema
                 WHERE tc.table_schema = 'eimc' AND tc.table_name = c.table_name AND tc.constraint_type = 'PRIMARY KEY' AND k.column_name = c.column_name) AS pk
      FROM information_schema.columns c
      JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
     WHERE c.table_schema = 'eimc' AND t.table_type = 'BASE TABLE'
     ORDER BY c.table_name, c.ordinal_position`);
  const map = {};
  for (const r of rows) (map[r.table_name] ||= []).push(r);
  return map;
}
export const qi = s => `"${String(s).replace(/"/g, '""')}"`;

async function tables() {
  const meta = await tableMeta();
  const counts = await Promise.all(Object.keys(meta).map(t => one(`SELECT count(*)::int AS n FROM eimc.${qi(t)}`).then(r => [t, r.n])));
  const views = await many(`SELECT table_name FROM information_schema.views WHERE table_schema = 'eimc' ORDER BY 1`);
  return { tables: counts.map(([name, n]) => ({ name, rows: n, columns: meta[name] })), views: views.map(v => v.table_name) };
}

async function table(qs) {
  const meta = await tableMeta();
  const views = (await many(`SELECT table_name FROM information_schema.views WHERE table_schema = 'eimc'`)).map(v => v.table_name);
  const name = String(qs.name || '');
  let cols = meta[name];
  if (!cols && views.includes(name)) {
    cols = (await many(`SELECT column_name, data_type, udt_name FROM information_schema.columns WHERE table_schema = 'eimc' AND table_name = $1 ORDER BY ordinal_position`, [name]))
      .map(c => ({ ...c, generated: true, pk: false }));
  }
  if (!cols) throw new UserError('Unknown table.');
  const limit = Math.min(200, Math.max(1, +qs.limit || 50));
  const page = Math.max(0, +qs.page || 0);
  const sort = cols.find(c => c.column_name === qs.sort)?.column_name || (cols.find(c => c.pk) || cols[0]).column_name;
  const dir = qs.dir === 'asc' ? 'ASC' : 'DESC';
  const search = String(qs.search || '').trim().slice(0, 100);
  const where = search ? `WHERE ${cols.map(c => `${qi(c.column_name)}::text ILIKE $1`).join(' OR ')}` : '';
  const params = search ? [`%${search}%`] : [];
  const [rows, total] = await Promise.all([
    many(`SELECT * FROM eimc.${qi(name)} ${where} ORDER BY ${qi(sort)} ${dir} NULLS LAST LIMIT ${limit} OFFSET ${page * limit}`, params),
    one(`SELECT count(*)::int AS n FROM eimc.${qi(name)} ${where}`, params),
  ]);
  return { name, view: !meta[name], columns: cols, rows, total: total.n, page, limit, sort, dir: dir.toLowerCase() };
}

/* ════════════════════════════════════════════════ search (command palette) */
async function search(term) {
  const s = String(term || '').trim().slice(0, 80);
  if (!s) return { users: [], orders: [], tickets: [] };
  const like = `%${s}%`;
  const [users, ords, tks] = await Promise.all([
    many(`SELECT u.id, u.client_id, u.full_name, u.email, u.phone, u.status, s.plan_code, s.status AS sub_status
            FROM users u LEFT JOIN subscriptions s ON s.user_id = u.id AND s.is_current
           WHERE u.full_name ILIKE $1 OR u.email ILIKE $1 OR u.phone ILIKE $1 OR u.client_id ILIKE $1 OR u.id IN (SELECT user_id FROM client_id_history WHERE old_client_id LIKE $1)
           ORDER BY u.id LIMIT 8`, [like]),
    many(`SELECT o.id, o.order_no, o.user_id, o.total, o.status, u.full_name FROM orders o JOIN users u ON u.id = o.user_id
           WHERE o.order_no ILIKE $1 OR o.provider_order_id ILIKE $1 ORDER BY o.created_at DESC LIMIT 5`, [like]),
    many(`SELECT t.id, t.ticket_no, t.subject, t.status, t.user_id FROM support_tickets t
           WHERE t.ticket_no ILIKE $1 OR t.subject ILIKE $1 ORDER BY t.created_at DESC LIMIT 5`, [like]),
  ]);
  return { users, orders: ords, tickets: tks };
}

/* ════════════════════════════════════════════════ terminal: releases, cutoff, status, notices (DB 08) */
async function access() {
  const [webTesters, policy, service, releases, notices, versions, events, totals, plans] = await Promise.all([
    // DB 21; the plan's end tells whether a tester really gets in
    many(`SELECT t.user_id, t.added_at, u.full_name, u.client_id, eimc.access_until(s) AS access_until
            FROM web_testers t JOIN users u ON u.id = t.user_id LEFT JOIN subscriptions s ON s.user_id = u.id AND s.is_current
           ORDER BY t.added_at DESC`),
    one(`SELECT * FROM app_policy`),
    one(`SELECT * FROM service_status`),
    many(`SELECT * FROM app_releases ORDER BY eimc.version_key(version) DESC, released_at DESC`),
    many(`SELECT a.*, p.name AS plan_name,
                 CASE WHEN a.starts_at > now() THEN 'scheduled' WHEN a.ends_at IS NOT NULL AND a.ends_at <= now() THEN 'ended' ELSE 'live' END AS state
            FROM announcements a LEFT JOIN plans p ON p.code = a.plan_code
           ORDER BY (a.ends_at IS NULL OR a.ends_at > now()) DESC, a.starts_at DESC LIMIT 200`),
    many(`SELECT * FROM (
            SELECT coalesce(nullif(regexp_replace(d.app_version, '^[vV]', ''), ''), 'unknown') AS version,
                   count(*)::int AS pcs, count(DISTINCT d.user_id)::int AS accounts, max(d.last_seen) AS last_seen
              FROM devices d WHERE ${ACTIVE_PC} AND ${KIND} = 'windows' GROUP BY 1) v
           ORDER BY eimc.version_key(v.version) DESC`),
    many(`SELECT e.id, e.event, e.reason, e.app_version, host(e.ip) AS ip, e.at, e.user_id, u.full_name, u.client_id, d.label AS pc, ${KIND} AS kind
            FROM licence_events e LEFT JOIN users u ON u.id = e.user_id LEFT JOIN devices d ON d.id = e.device_id
           ORDER BY e.at DESC LIMIT 100`),
    one(`SELECT (SELECT count(*) FROM devices d WHERE ${ACTIVE_PC} AND ${KIND} = 'windows')::int AS pcs,
                (SELECT count(*) FROM devices d WHERE ${ACTIVE_PC} AND ${KIND} = 'web')::int AS browsers,
                (SELECT count(*) FROM devices d WHERE d.blocked)::int AS blocked,
                (SELECT count(DISTINCT t.device_id) FROM app_refresh_tokens t WHERE NOT t.revoked AND t.expires_at > now())::int AS signed_in,
                (SELECT count(*) FROM licence_events WHERE event = 'denied' AND at > now() - interval '24 hours')::int AS denied_24h,
                (SELECT count(*) FROM licence_events WHERE event IN ('activate','refresh') AND at > now() - interval '24 hours')::int AS checks_24h`),
    many(`SELECT code, name FROM plans ORDER BY sort_order`),
  ]);
  return { webTesters, policy, service, releases, notices, versions, events, totals, plans, email: await emailStats() };
}

/* email codes at a glance (DB 18): for Access and the Overview */
async function emailStats() {
  const r = await one(`SELECT
      (SELECT count(*) FROM users WHERE NOT email_verified AND role = 'customer' AND status = 'active')::int AS waiting,
      (SELECT count(*) FROM email_codes WHERE created_at > now() - interval '24 hours')::int AS sent_24h,
      (SELECT count(*) FROM email_codes WHERE created_at > now() - interval '24 hours' AND sent_ok = false)::int AS failed_24h,
      (SELECT count(*) FROM email_codes WHERE created_at > now() - interval '24 hours' AND used_at IS NOT NULL)::int AS used_24h,
      (SELECT send_error FROM email_codes WHERE sent_ok = false ORDER BY created_at DESC LIMIT 1) AS last_error`).catch(() => null);
  return { ...(r || {}), mail: mailMode(), from: process.env.MAIL_FROM || process.env.SMTP_USER || null };
}

/* who a new minimum version would lock out (Windows apps still in use, on builds older than v; it does not apply to browsers) */
async function cutoff(v) {
  if (!/^\d+(\.\d+){1,3}$/.test(String(v || ''))) throw new UserError('Use a version like 1.25.218.94');
  return one(`SELECT count(*)::int AS pcs, count(DISTINCT d.user_id)::int AS accounts,
                     count(*) FILTER (WHERE d.last_seen > now() - interval '7 days')::int AS recent
                FROM devices d WHERE ${ACTIVE_PC} AND ${KIND} = 'windows' AND eimc.version_is_older(coalesce(d.app_version, '0'), $1)`, [v]);
}

/* ════════════════════════════════════════════════ the web terminal: its server and who uses it (DB 22) */
const WEB_URL = (process.env.WEB_TERMINAL_URL ?? 'https://eimc-terminal.vercel.app').replace(/\/+$/, '');
/* is the public address answering, the whole way a customer takes; never throws */
async function webAnswers() {
  if (!WEB_URL) return { ok: null };
  const t0 = Date.now();
  try {
    const r = await fetch(`${WEB_URL}/healthz`, { signal: AbortSignal.timeout(5000), cache: 'no-store' });
    const ok = r.ok && (await r.json().catch(() => null))?.ok === true;
    return { ok, ms: Date.now() - t0, error: ok ? null : `It answered ${r.status}.` };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: e.name === 'TimeoutError' ? 'No answer within 5 s.' : 'It cannot be reached.' };
  }
}
async function web() {
  const [answers, status, policy, totals, kinds, days, recent] = await Promise.all([
    webAnswers(),
    one(`SELECT at, extract(epoch FROM now() - at)::int AS age, data FROM web_status`),
    one(`SELECT web_terminal, (SELECT count(*) FROM web_testers)::int AS testers FROM app_policy`),
    one(`SELECT count(*) FILTER (WHERE k = 'web')::int AS browsers, count(DISTINCT user_id) FILTER (WHERE k = 'web')::int AS web_users,
                count(*) FILTER (WHERE k = 'windows')::int AS pcs, count(DISTINCT user_id) FILTER (WHERE k = 'windows')::int AS pc_users,
                count(DISTINCT user_id) FILTER (WHERE k = 'web' AND last_seen > now() - interval '7 days')::int AS web_week,
                count(DISTINCT user_id) FILTER (WHERE k = 'windows' AND last_seen > now() - interval '7 days')::int AS pc_week
           FROM (SELECT d.user_id, d.last_seen, ${KIND} AS k FROM devices d WHERE ${ACTIVE_PC}) x`),
    many(`SELECT replace(d.os, ' (web)', '') AS k, count(*)::int AS n FROM devices d WHERE ${ACTIVE_PC} AND ${KIND} = 'web' GROUP BY 1 ORDER BY 2 DESC, 1`),
    many(`WITH g AS (SELECT generate_series((now() AT TIME ZONE $1)::date - 29, (now() AT TIME ZONE $1)::date, '1 day')::date AS day),
               e AS (SELECT (e.at AT TIME ZONE $1)::date AS day, e.user_id, eimc.device_kind(coalesce(d.os, e.details->>'os')) AS k
                       FROM licence_events e LEFT JOIN devices d ON d.id = e.device_id
                      WHERE e.event IN ('activate', 'refresh') AND e.at > now() - interval '31 days')
          SELECT g.day::text AS day, count(DISTINCT e.user_id) FILTER (WHERE e.k = 'web')::int AS web,
                 count(DISTINCT e.user_id) FILTER (WHERE e.k = 'windows')::int AS windows
            FROM g LEFT JOIN e ON e.day = g.day GROUP BY g.day ORDER BY g.day`, [TZ]),
    many(`SELECT d.id, d.user_id, u.full_name, u.client_id, d.label, d.os, host(d.last_ip) AS ip, d.first_seen, d.last_seen, d.revoked, d.blocked
            FROM devices d JOIN users u ON u.id = d.user_id WHERE ${KIND} = 'web' ORDER BY d.last_seen DESC LIMIT 100`),
  ]);
  return { url: WEB_URL, answers, status, policy, totals, kinds, days, recent, at: new Date().toISOString() };
}

/* the house Dhan account the relay streams from; the token itself is never sent to the browser */
async function market() {
  const [broker, policy, relayEvents] = await Promise.all([
    one(`SELECT broker, client_id, access_token_enc IS NOT NULL AS token_set, token_expires_at, updated_at, updated_by FROM house_broker`),
    one(`SELECT relay_enabled, updated_at FROM app_policy`),
    one(`SELECT count(*) FILTER (WHERE event = 'relay_connect')::int AS connects, count(*) FILTER (WHERE event = 'relay_drop')::int AS drops,
                count(DISTINCT user_id) FILTER (WHERE event = 'relay_connect')::int AS users
           FROM licence_events WHERE at > now() - interval '24 hours'`),
  ]);
  return { broker, policy, relayEvents, keyConfigured: (process.env.EIMC_BROKER_KEY || '').length >= 32, relay: await relayHealth() };
}

/* GET <RELAY_URL>/health with RELAY_ADMIN_TOKEN; never throws, so the page still loads when the relay is down */
async function relayHealth() {
  const url = (process.env.RELAY_URL || '').replace(/\/+$/, '');
  if (!url) return { configured: false };
  const t0 = Date.now();
  try {
    const r = await fetch(`${url}/health`, { headers: { authorization: `Bearer ${process.env.RELAY_ADMIN_TOKEN || ''}` }, signal: AbortSignal.timeout(3000) });
    const data = await r.json().catch(() => null);
    return { configured: true, url, ok: r.ok, status: r.status, ms: Date.now() - t0, data };
  } catch (e) {
    return { configured: true, url, ok: false, error: e.name === 'TimeoutError' ? 'No answer within 3 s' : 'Cannot reach the relay' };
  }
}

/* ════════════════════════════════════════════════ relay server: live + history (DB 11) */
/* any relay admin endpoint with RELAY_ADMIN_TOKEN; throws a readable UserError when it cannot answer */
export async function relayCall(path, { method = 'GET', body, timeout = 4000 } = {}) {
  const url = (process.env.RELAY_URL || '').replace(/\/+$/, '');
  if (!url) throw new UserError('No relay yet: set RELAY_URL and RELAY_ADMIN_TOKEN on this site.');
  const t0 = Date.now();
  let r;
  try {
    r = await fetch(`${url}${path}`, {
      method, signal: AbortSignal.timeout(timeout),
      headers: { authorization: `Bearer ${process.env.RELAY_ADMIN_TOKEN || ''}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new UserError(e.name === 'TimeoutError' ? `The relay did not answer within ${timeout / 1000} s.` : 'Cannot reach the relay server.', 502);
  }
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new UserError(data?.error === 'unauthorised' ? 'The relay refused RELAY_ADMIN_TOKEN: it must match the relay\'s .env.' : `The relay answered ${r.status}.`, 502);
  return { data, ms: Date.now() - t0, url };
}

const relayAlerts = () => many(`SELECT id, kind, level, message, started_at, last_seen_at, resolved_at, acked_at, acked_by, notified_at
    FROM relay_alerts ORDER BY (resolved_at IS NULL) DESC, started_at DESC LIMIT 40`).catch(() => []);

async function relayLive() {
  let live = null, error = null;
  try { live = await relayCall('/health?full=1'); } catch (e) { error = e.message; }
  const conns = live?.data?.conns || [];
  const uids = [...new Set(conns.map(c => String(c.user_id)))];
  const dhs = [...new Set(conns.map(c => c.dh).filter(Boolean))];
  const [people, pcs, alerts, events, policy] = await Promise.all([
    uids.length ? many(`SELECT u.id, u.full_name, u.client_id, u.email, p.city, p.state, s.plan_code, s.status AS sub_status
        FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id
        LEFT JOIN subscriptions s ON s.user_id = u.id AND s.is_current WHERE u.id = ANY($1::bigint[])`, [uids]) : [],
    dhs.length ? many(`SELECT device_hash, label, os FROM devices WHERE device_hash = ANY($1::text[])`, [dhs]) : [],
    relayAlerts(),
    many(`SELECT e.at, e.event, e.reason, e.app_version, host(e.ip) AS ip, e.details, u.id AS user_id, u.full_name, u.client_id
            FROM licence_events e LEFT JOIN users u ON u.id = e.user_id
           WHERE e.event IN ('relay_connect', 'relay_drop') OR (e.event = 'denied' AND e.reason LIKE 'RELAY%')
           ORDER BY e.at DESC LIMIT 60`),
    one(`SELECT relay_enabled, relay_deep FROM app_policy`).catch(() => one(`SELECT relay_enabled, NULL::text AS relay_deep FROM app_policy`)),
  ]);
  const P = Object.fromEntries(people.map(p => [String(p.id), p]));
  const D = Object.fromEntries(pcs.map(p => [p.device_hash, p]));
  for (const c of conns) {
    const p = P[String(c.user_id)] || {};
    const d = D[c.dh] || {};
    Object.assign(c, { name: p.full_name || `User ${c.user_id}`, client_id: p.client_id, city: p.city || p.state || null,
      sub_status: p.sub_status, plan_code: p.plan_code, pc_label: d.label || null, os: d.os || null });
    delete c.dh;
  }
  return { at: new Date().toISOString(), configured: !!process.env.RELAY_URL, error, ms: live?.ms ?? null, url: live?.url || process.env.RELAY_URL || null,
    relay: live?.data || null, alerts, events, policy };
}

const RANGES = { '24h': ['24 hours', '10 minutes'], '7d': ['7 days', '1 hour'], '30d': ['30 days', '6 hours'] };
async function relayHistory(range) {
  const [span, bin] = RANGES[range] || RANGES['24h'];
  try {
    const [series, drops, daily, days, heat, top] = await Promise.all([
      many(`SELECT date_bin($1::interval, at, TIMESTAMPTZ '2000-01-01') AS t,
                   max(customers) AS peak, avg(customers) AS customers, max(connections) AS conns, avg(instruments) AS instruments,
                   avg(msgs_out) AS msgs_out, avg(ticks_in) AS ticks_in, avg(delay_p50) AS delay_p50, max(delay_p99) AS delay_p99,
                   avg(net_p50) AS net_p50, avg(feed_lag) AS feed_lag, avg(cpu) AS cpu, max(cpu) AS cpu_max, avg(mem) AS mem,
                   avg(relay_mb) AS relay_mb, avg(net_out_kbs) AS net_out, avg(net_in_kbs) AS net_in,
                   sum(rest_req) AS rest_req, sum(dhan_calls) AS dhan_calls, sum(slow_drops) AS slow_drops
              FROM relay_stats WHERE at > now() - $2::interval GROUP BY 1 ORDER BY 1`, [bin, span]),
      many(`SELECT coalesce(reason, '—') AS reason, count(*)::int AS n FROM licence_events
             WHERE event = 'relay_drop' AND at > now() - $1::interval GROUP BY 1 ORDER BY 2 DESC`, [span]),
      many(`SELECT (at AT TIME ZONE '${TZ}')::date AS day, count(DISTINCT user_id)::int AS users, count(*)::int AS connects
              FROM licence_events WHERE event = 'relay_connect' AND at > now() - interval '30 days' GROUP BY 1`),
      many(`SELECT (at AT TIME ZONE '${TZ}')::date AS day, round(sum(customers) / 60.0, 1) AS customer_hours, max(customers) AS peak,
                   round(avg(delay_p99)::numeric, 1) AS delay_p99, round(sum(msgs_out) * 60) AS msgs, round(avg(cpu)::numeric, 1) AS cpu
              FROM relay_stats WHERE at > now() - interval '30 days' GROUP BY 1`),
      many(`SELECT extract(isodow FROM at AT TIME ZONE '${TZ}')::int AS dow, extract(hour FROM at AT TIME ZONE '${TZ}')::int AS hr,
                   round(avg(customers)::numeric, 1) AS n
              FROM relay_stats WHERE at > now() - interval '30 days' GROUP BY 1, 2`),
      many(`SELECT e.user_id, u.full_name, u.client_id, sum((e.details->>'secs')::int)::int AS secs, count(*)::int AS sessions
              FROM licence_events e JOIN users u ON u.id = e.user_id
             WHERE e.event = 'relay_drop' AND e.details ? 'secs' AND e.at > now() - $1::interval
             GROUP BY 1, 2, 3 ORDER BY 4 DESC LIMIT 10`, [span]),
    ]);
    const byDay = {};
    for (const d of daily) byDay[String(d.day).slice(0, 10)] = { day: d.day, users: d.users, connects: d.connects };
    for (const d of days) Object.assign(byDay[String(d.day).slice(0, 10)] ||= { day: d.day, users: 0, connects: 0 }, d);
    return { range, series, drops, heat, top, days: Object.values(byDay).sort((a, b) => new Date(b.day) - new Date(a.day)) };
  } catch (e) {
    if (e.code === '42P01') throw new UserError('The database needs 11_relay_monitor.sql first: DB\\setup-database.ps1 -Target neon -Migrate 11_relay_monitor.sql');
    throw e;
  }
}

/* ════════════════════════════════════════════════ abuse flags (DB 10: eimc.abuse_flags) */
// Accounts that look shared, copied or farmed. Nothing is blocked automatically: the admin looks,
// acts on the user page (sign out, block a PC, suspend), or marks the flag reviewed.
async function abuse() {
  try {
    const [flags, reviews] = await Promise.all([
      many(`SELECT f.user_id, f.signal, f.score, f.detail, f.last_at, u.full_name, u.client_id, u.email, u.status AS user_status,
                   s.plan_code, s.status AS sub_status, l.max_devices,
                   (SELECT count(*) FROM devices d WHERE d.user_id = f.user_id AND NOT d.revoked AND NOT d.blocked)::int AS pcs
              FROM eimc.abuse_flags() f JOIN users u ON u.id = f.user_id
              LEFT JOIN subscriptions s ON s.user_id = f.user_id AND s.is_current
              LEFT JOIN licences l ON l.user_id = f.user_id
             ORDER BY f.last_at DESC LIMIT 1000`),
      many(`SELECT r.user_id, r.signal, r.reviewed_at, r.reviewed_by, r.note, u.full_name, u.client_id
              FROM abuse_reviews r JOIN users u ON u.id = r.user_id ORDER BY r.reviewed_at DESC LIMIT 50`),
    ]);
    return { flags, reviews };
  } catch (e) {
    if (e.code === '42883' || e.code === '42P01') throw new UserError('The database needs 10_abuse.sql first: DB\\setup-database.ps1 -Target neon -Migrate 10_abuse.sql');
    throw e;
  }
}

// how many accounts are flagged, for the sidebar badge: recomputed at most every 5 minutes
let flagCache = { at: 0, n: 0 };
async function flagCount() {
  if (Date.now() - flagCache.at < 5 * 60e3) return flagCache.n;
  const r = await one(`SELECT count(DISTINCT user_id)::int AS n FROM eimc.abuse_flags()`).catch(() => ({ n: 0 }));
  flagCache = { at: Date.now(), n: r.n };
  return r.n;
}

/* ════════════════════════════════════════════════ pulse: the small live numbers in the top bar */
const pulse = async () => ({ ...(await pulseRow()), flags: await flagCount(), relay_alerts: await relayAlertCount(), coupons_ending: await couponsEnding() });
// coupons switched on that end within 3 days (0 on a database without 16_coupons.sql)
const couponsEnding = () => one(`SELECT count(*)::int AS n FROM coupons WHERE active AND archived_at IS NULL AND ends_at > now() AND ends_at < now() + interval '3 days'`)
  .then(r => r.n, () => 0);
const relayAlertCount = () => one(`SELECT count(*)::int AS n FROM relay_alerts WHERE resolved_at IS NULL AND acked_at IS NULL AND level <> 'info'`)
  .then(r => r.n, () => 0);
const pulseRow = () => one(`SELECT
    (SELECT count(*) FROM sessions WHERE NOT revoked AND expires_at > now() AND last_used_at > now() - interval '15 minutes')::int AS online,
    (SELECT count(*) FROM support_tickets WHERE status IN ('open','in_progress'))::int AS tickets,
    (SELECT count(*) FROM login_history WHERE NOT success AND at > now() - interval '1 hour')::int AS fails_1h,
    (SELECT count(*) FROM users WHERE role = 'customer' AND status <> 'deleted')::int AS users,
    (SELECT count(*) FROM subscriptions WHERE is_current AND status IN ('past_due','halted'))::int AS at_risk,
    (SELECT max(at) FROM (SELECT max(at) AS at FROM login_history UNION ALL SELECT max(created_at) FROM orders
                          UNION ALL SELECT max(at) FROM audit_log WHERE action NOT LIKE 'admin.login%') x) AS last_event,
    now() AS db_time`);

/* ════════════════════════════════════════════════ admin activity: operators, their sign-ins, everything they did */
async function adminActivity() {
  await q(`UPDATE admin_sessions SET ended_at = expires_at, end_reason = 'expired' WHERE ended_at IS NULL AND expires_at <= now()`);
  const [admins, sessions, activity, daily] = await Promise.all([
    many(`SELECT a.id, a.admin_id, a.full_name, a.email, a.status, a.created_at, a.created_by, a.password_changed_at, a.last_login_at,
                 host(a.last_login_ip) AS last_login_ip, ls.city AS last_city, ls.region AS last_region, ls.country AS last_country, ls.user_agent AS last_ua,
                 (SELECT max(x.at) FROM admin_activity x WHERE x.admin_account_id = a.id) AS last_action_at,
                 (SELECT count(*) FROM admin_sessions s WHERE s.admin_account_id = a.id AND s.ended_at IS NULL)::int AS open_sessions,
                 (SELECT count(*) FROM admin_sessions s WHERE s.admin_account_id = a.id)::int AS sessions_all,
                 (SELECT count(*) FROM admin_activity x WHERE x.admin_account_id = a.id AND x.kind IN ('change','sql') AND x.at > now() - interval '7 days')::int AS changes_7d,
                 (SELECT count(*) FROM admin_activity x WHERE x.admin_account_id = a.id AND x.kind IN ('change','sql'))::int AS changes_all,
                 (SELECT count(*) FROM admin_activity x WHERE x.admin_id = a.admin_id AND x.kind = 'login_failed' AND x.at > now() - interval '24 hours')::int AS fails_24h
            FROM admin_accounts a
            LEFT JOIN LATERAL (SELECT city, region, country, user_agent FROM admin_sessions s WHERE s.admin_account_id = a.id ORDER BY s.created_at DESC LIMIT 1) ls ON true
           ORDER BY a.id`),
    many(`SELECT s.id, s.admin_account_id, a.admin_id, a.full_name, s.remember, host(s.ip) AS ip, s.user_agent, s.city, s.region, s.country,
                 s.created_at, s.last_seen_at, s.expires_at, s.ended_at, s.end_reason,
                 (SELECT count(*) FROM admin_activity x WHERE x.session_id = s.id AND x.kind IN ('change','sql'))::int AS changes,
                 (SELECT count(*) FROM admin_activity x WHERE x.session_id = s.id AND x.kind = 'view')::int AS views
            FROM admin_sessions s JOIN admin_accounts a ON a.id = s.admin_account_id
           ORDER BY s.created_at DESC LIMIT 1000`),
    many(`SELECT x.id, x.at, x.admin_account_id, coalesce(a.admin_id, x.admin_id) AS admin_id, a.full_name, x.session_id, x.kind, x.action,
                 x.target_user_id, u.full_name AS target_name, u.client_id AS target_client_id, x.target, x.details, x.result, x.error, x.duration_ms,
                 host(x.ip) AS ip, x.user_agent, x.city, x.region, x.country
            FROM admin_activity x LEFT JOIN admin_accounts a ON a.id = x.admin_account_id LEFT JOIN users u ON u.id = x.target_user_id
           ORDER BY x.at DESC, x.id DESC LIMIT 5000`),
    many(`SELECT to_char(date_trunc('day', at AT TIME ZONE '${TZ}'), 'YYYY-MM-DD') AS day,
                 count(*) FILTER (WHERE kind IN ('change','sql'))::int AS changes, count(*) FILTER (WHERE kind = 'login')::int AS logins,
                 count(*) FILTER (WHERE kind = 'login_failed')::int AS fails, count(*) FILTER (WHERE kind = 'view')::int AS views
            FROM admin_activity WHERE at > now() - interval '30 days' GROUP BY 1 ORDER BY 1`),
  ]);
  return { admins, sessions, activity, daily, me: current()?.admin || null };
}


/* ════════════════════════════════════════════════ coupons */
// per coupon: what it is, its state, and every number the list and the coupon page need
const COUPON_STATS = `
  SELECT c.*, eimc.coupon_state(c) AS state, eimc.coupon_used(c.id) AS used,
         ca.full_name AS created_by_name, ua.full_name AS updated_by_name,
         (SELECT count(*) FROM coupon_users cu WHERE cu.coupon_id = c.id)::int AS allowed_users,
         a.attempts, a.attempts_ok, a.tried_users,
         r.uses, r.uses_live, r.refunded, r.holding, r.checkouts, r.discount_given, r.last_use,
         o.revenue, o.refunded_amount,
         later.after_revenue, later.renewals
    FROM coupons c
    LEFT JOIN admin_accounts ca ON ca.id = c.created_by
    LEFT JOIN admin_accounts ua ON ua.id = c.updated_by
    LEFT JOIN LATERAL (SELECT count(*)::int AS attempts, count(*) FILTER (WHERE x.result = 'OK')::int AS attempts_ok,
                              count(DISTINCT x.user_id)::int AS tried_users
                         FROM coupon_attempts x WHERE x.coupon_id = c.id) a ON true
    LEFT JOIN LATERAL (SELECT count(*) FILTER (WHERE x.status IN ('redeemed', 'refunded'))::int AS uses,
                              count(*) FILTER (WHERE x.status IN ('redeemed', 'refunded') AND x.mode = 'live')::int AS uses_live,
                              count(*) FILTER (WHERE x.status = 'refunded')::int AS refunded,
                              count(*) FILTER (WHERE x.status = 'reserved' AND x.expires_at > now())::int AS holding,
                              count(DISTINCT x.checkout_id)::int AS checkouts,
                              coalesce(sum(x.discount) FILTER (WHERE x.status = 'redeemed'), 0) AS discount_given,
                              max(x.redeemed_at) AS last_use
                         FROM coupon_redemptions x WHERE x.coupon_id = c.id) r ON true
    LEFT JOIN LATERAL (SELECT coalesce(sum(x.total) FILTER (WHERE x.status = 'paid'), 0) AS revenue,
                              coalesce(sum(x.total) FILTER (WHERE x.status = 'refunded'), 0) AS refunded_amount
                         FROM orders x WHERE x.coupon_id = c.id) o ON true
    -- what the coupon's customers paid at the full price afterwards (the point of a first-month coupon)
    LEFT JOIN LATERAL (SELECT coalesce(sum(x.total), 0) AS after_revenue, count(*)::int AS renewals
                         FROM coupon_redemptions d JOIN orders x ON x.user_id = d.user_id AND x.status = 'paid'
                          AND x.created_at > d.redeemed_at AND x.id IS DISTINCT FROM d.order_id AND x.coupon_id IS NULL
                        WHERE d.coupon_id = c.id AND d.status IN ('redeemed', 'refunded')) later ON true`;

async function coupons() {
  const [list, totals, series, results, unknown, recent, plans] = await Promise.all([
    many(`${COUPON_STATS} ORDER BY c.archived_at IS NOT NULL, c.created_at DESC`),
    one(`SELECT (SELECT count(*) FROM coupons c WHERE eimc.coupon_state(c) = 'active')::int AS active,
                (SELECT count(*) FROM coupons c WHERE c.active AND c.archived_at IS NULL AND c.ends_at > now() AND c.ends_at < now() + interval '3 days')::int AS ending,
                (SELECT count(*) FROM coupon_redemptions WHERE status IN ('redeemed', 'refunded') AND redeemed_at > now() - interval '30 days')::int AS uses_30,
                (SELECT coalesce(sum(discount), 0) FROM coupon_redemptions WHERE status = 'redeemed' AND redeemed_at > now() - interval '30 days') AS discount_30,
                (SELECT coalesce(sum(discount), 0) FROM coupon_redemptions WHERE status = 'redeemed') AS discount_all,
                (SELECT coalesce(sum(total), 0) FROM orders WHERE coupon_id IS NOT NULL AND status = 'paid') AS revenue_first,
                (SELECT count(*) FROM coupon_attempts WHERE at > now() - interval '30 days')::int AS attempts_30,
                (SELECT count(*) FROM coupon_attempts WHERE at > now() - interval '30 days' AND result = 'OK')::int AS attempts_ok_30,
                (SELECT count(DISTINCT user_id) FROM coupon_redemptions WHERE status IN ('redeemed', 'refunded'))::int AS customers`),
    many(`WITH d AS (SELECT generate_series((now() AT TIME ZONE '${TZ}')::date - 89, (now() AT TIME ZONE '${TZ}')::date, '1 day')::date AS day)
          SELECT d.day::text AS day,
                 (SELECT count(*) FROM coupon_redemptions r WHERE r.status IN ('redeemed', 'refunded') AND (r.redeemed_at AT TIME ZONE '${TZ}')::date = d.day)::int AS uses,
                 (SELECT count(*) FROM coupon_attempts a WHERE (a.at AT TIME ZONE '${TZ}')::date = d.day)::int AS attempts
            FROM d ORDER BY d.day`),
    many(`SELECT result, count(*)::int AS n FROM coupon_attempts WHERE at > now() - interval '90 days' GROUP BY result ORDER BY n DESC`),
    many(`SELECT upper(code_entered) AS code, count(*)::int AS n, count(DISTINCT user_id)::int AS users, max(at) AS last_at
            FROM coupon_attempts WHERE coupon_id IS NULL AND result <> 'RATE_LIMIT' AND at > now() - interval '90 days'
           GROUP BY 1 ORDER BY n DESC, last_at DESC LIMIT 15`),
    many(`SELECT r.id, r.coupon_id, r.code, r.user_id, u.client_id, u.full_name, r.source, r.mode, r.status, r.discount, r.final_price,
                 coalesce(r.redeemed_at, r.reserved_at) AS at, o.order_no
            FROM coupon_redemptions r JOIN users u ON u.id = r.user_id LEFT JOIN orders o ON o.id = r.order_id
           WHERE r.status IN ('redeemed', 'refunded') ORDER BY r.redeemed_at DESC LIMIT 50`),
    many(`SELECT code, name, price_monthly, is_sellable FROM plans WHERE price_monthly > 0 ORDER BY sort_order, code`),
  ]);
  return { coupons: list, totals, series, results, unknown, recent, plans };
}

async function coupon(cid) {
  const c = await one(`${COUPON_STATS} WHERE c.id = $1`, [cid]);
  if (!c) throw new UserError('That coupon was not found.', 404);
  const [allowed, uses, attempts, funnel, series, results, renewDist, history, plans] = await Promise.all([
    many(`SELECT u.id, u.client_id, u.full_name, u.email, cu.added_at FROM coupon_users cu JOIN users u ON u.id = cu.user_id
           WHERE cu.coupon_id = $1 ORDER BY u.full_name`, [cid]),
    many(`SELECT r.*, u.client_id, u.full_name, u.email, o.order_no, o.total AS order_total, o.status AS order_status,
                 s.status AS sub_status, eimc.access_until(s) AS access_until,
                 (SELECT count(*) FROM orders x WHERE x.user_id = r.user_id AND x.status = 'paid' AND x.coupon_id IS NULL
                     AND x.created_at > r.redeemed_at AND x.id IS DISTINCT FROM r.order_id)::int AS renewals,
                 (SELECT coalesce(sum(x.total), 0) FROM orders x WHERE x.user_id = r.user_id AND x.status = 'paid' AND x.coupon_id IS NULL
                     AND x.created_at > r.redeemed_at AND x.id IS DISTINCT FROM r.order_id) AS paid_after
            FROM coupon_redemptions r JOIN users u ON u.id = r.user_id
            LEFT JOIN orders o ON o.id = r.order_id
            LEFT JOIN subscriptions s ON s.user_id = r.user_id AND s.is_current
           WHERE r.coupon_id = $1 ORDER BY coalesce(r.redeemed_at, r.reserved_at) DESC LIMIT 2000`, [cid]),
    many(`SELECT a.id, a.at, a.code_entered, a.result, a.plan_code, host(a.ip) AS ip, a.user_agent, a.user_id, u.client_id, u.full_name
            FROM coupon_attempts a LEFT JOIN users u ON u.id = a.user_id WHERE a.coupon_id = $1 ORDER BY a.at DESC LIMIT 1000`, [cid]),
    one(`SELECT (SELECT count(DISTINCT user_id) FROM coupon_attempts WHERE coupon_id = $1)::int AS typed,
                (SELECT count(DISTINCT user_id) FROM coupon_attempts WHERE coupon_id = $1 AND result = 'OK')::int AS valid,
                (SELECT count(DISTINCT user_id) FROM coupon_redemptions WHERE coupon_id = $1)::int AS checkout,
                (SELECT count(DISTINCT user_id) FROM coupon_redemptions WHERE coupon_id = $1 AND status IN ('redeemed', 'refunded'))::int AS paid,
                (SELECT count(DISTINCT r.user_id) FROM coupon_redemptions r JOIN subscriptions s ON s.user_id = r.user_id AND s.is_current
                  WHERE r.coupon_id = $1 AND r.status IN ('redeemed', 'refunded') AND eimc.access_until(s) > now())::int AS active,
                (SELECT count(DISTINCT r.user_id) FROM coupon_redemptions r JOIN orders x ON x.user_id = r.user_id AND x.status = 'paid'
                    AND x.coupon_id IS NULL AND x.created_at > r.redeemed_at AND x.id IS DISTINCT FROM r.order_id
                  WHERE r.coupon_id = $1 AND r.status IN ('redeemed', 'refunded'))::int AS renewed`, [cid]),
    many(`WITH b AS (SELECT least((now() AT TIME ZONE '${TZ}')::date, greatest((c.created_at AT TIME ZONE '${TZ}')::date, (now() AT TIME ZONE '${TZ}')::date - 179)) AS a
                       FROM coupons c WHERE c.id = $1),
               d AS (SELECT generate_series((SELECT a FROM b), (now() AT TIME ZONE '${TZ}')::date, '1 day')::date AS day)
          SELECT d.day::text AS day,
                 (SELECT count(*) FROM coupon_redemptions r WHERE r.coupon_id = $1 AND r.status IN ('redeemed', 'refunded') AND (r.redeemed_at AT TIME ZONE '${TZ}')::date = d.day)::int AS uses,
                 (SELECT count(*) FROM coupon_attempts a WHERE a.coupon_id = $1 AND (a.at AT TIME ZONE '${TZ}')::date = d.day)::int AS attempts
            FROM d ORDER BY d.day`, [cid]),
    many(`SELECT result, count(*)::int AS n FROM coupon_attempts WHERE coupon_id = $1 GROUP BY result ORDER BY n DESC`, [cid]),
    many(`SELECT least(n, 6) AS months, count(*)::int AS customers FROM (
            SELECT r.user_id, (SELECT count(*) FROM orders x WHERE x.user_id = r.user_id AND x.status = 'paid' AND x.coupon_id IS NULL
                                 AND x.created_at > r.redeemed_at AND x.id IS DISTINCT FROM r.order_id)::int AS n
              FROM coupon_redemptions r WHERE r.coupon_id = $1 AND r.status IN ('redeemed', 'refunded')) t
          GROUP BY 1 ORDER BY 1`, [cid]),
    many(`SELECT x.id, x.at, x.action, x.details, x.result, x.error, coalesce(a.full_name, x.admin_id) AS admin
            FROM admin_activity x LEFT JOIN admin_accounts a ON a.id = x.admin_account_id
           WHERE x.kind = 'change' AND x.action LIKE 'coupon%'
             AND (x.target = 'coupon ' || $1::text OR x.details -> 'result' ->> 'id' = $1::text)
           ORDER BY x.at DESC LIMIT 200`, [cid]),
    many(`SELECT code, name, price_monthly, is_sellable FROM plans WHERE price_monthly > 0 ORDER BY sort_order, code`),
  ]);
  return { coupon: c, allowed, uses, attempts, funnel, series, results, renewDist, history, plans };
}

const VIEWS = {
  adminActivity: () => adminActivity(),
  overview: () => overview(),
  users: () => users(),
  user: qs => user(id(qs.id)),
  subs: () => subs(),
  orders: () => orders(),
  activity: () => activity(),
  tickets: () => tickets(),
  ticket: qs => ticket(id(qs.id)),
  ideas: () => ideas(),
  plans: () => plans(),
  messages: () => messages(),
  tables: () => tables(),
  table: qs => table(qs),
  search: qs => search(qs.q),
  pulse: () => pulse(),
  access: () => access(),
  cutoff: qs => cutoff(qs.version),
  market: () => market(),
  web: () => web(),
  relay: () => relayLive(),
  relayHistory: qs => relayHistory(qs.range),
  abuse: () => abuse(),
  coupons: () => coupons(),
  coupon: qs => coupon(id(qs.id)),
};

export default guarded(async (req, res) => {
  if (req.method !== 'GET') throw new UserError('Method not allowed.', 405);
  const qs = query(req);
  const fn = Object.hasOwn(VIEWS, qs.v) ? VIEWS[qs.v] : null;
  if (!fn) throw new UserError('Unknown view.');
  const t0 = Date.now();
  const params = Object.fromEntries(Object.entries(qs).filter(([k]) => k !== 'v' && k !== '_'));
  const who = qs.v === 'user' && /^\d{1,18}$/.test(String(qs.id)) ? String(qs.id) : null;
  let out;
  try { out = await fn(qs); } catch (e) {
    if (qs.v !== 'pulse') await logView({ action: qs.v, targetUserId: who, details: Object.keys(params).length ? redact(params) : null, error: e?.message || String(e), ms: Date.now() - t0 });
    throw e;
  }
  if (qs.v !== 'pulse') await logView({ action: qs.v, targetUserId: who, details: Object.keys(params).length ? redact(params) : null, ms: Date.now() - t0 });
  return send(res, 200, out);
});

// Test of the admin's coupon codes (DB 16_coupons.sql; pages Coupons and one coupon).
//
//   DATABASE_URL=postgres://postgres:PASSWORD@localhost:5432/eimc_admin_test node tools/test-coupons-admin.mjs
//
// SAFETY: refuses any database that is not on localhost or whose name does not contain "test".
// Make one with  C:\EIMC\DB\setup-database.ps1 -Database eimc_admin_test
// It starts its own dev server with a throwaway admin account, then creates, edits, uses,
// refunds, archives and deletes coupons, and checks the views and the admin activity record.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DB = process.env.DATABASE_URL || '';
const m = DB.match(/@(localhost|127\.0\.0\.1)(:\d+)?\/([A-Za-z0-9_]+)/);
if (!m || !/test/.test(m[3])) {
  console.error('Refusing to run: DATABASE_URL must be a LOCAL database whose name contains "test".');
  process.exit(2);
}

const rnd = n => crypto.randomBytes(n).toString('base64url');
const ADMIN = { id: '', password: rnd(18), secret: rnd(32) };
const IP = `10.79.${1 + Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
const PORT = 4100 + Math.floor(Math.random() * 800);
const BASE = `http://localhost:${PORT}`;
const server = spawn(process.execPath, [path.join(root, 'tools', 'dev-server.mjs')], {
  env: { ...process.env, EIMC_DATABASE_URL: process.env.TEST_APP_DATABASE_URL || DB, PORT: String(PORT), ADMIN_SECRET: ADMIN.secret, EIMC_BROKER_KEY: rnd(40), RELAY_URL: '' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
server.stdout.on('data', d => { log += d; });
server.stderr.on('data', d => { log += d; });
const db = new pg.Pool({ connectionString: DB, max: 2 });
const sql = async (t, p) => (await db.query(t, p)).rows;

let passed = 0, cookie = '';
const ok = (c, what) => { if (!c) throw new Error(`FAIL: ${what}`); passed++; console.log(`ok  ${what}`); };
async function req(method, url, data) {
  const r = await fetch(BASE + url, { method, headers: { 'content-type': 'application/json', 'x-forwarded-for': IP, cookie },
    body: data === undefined ? undefined : JSON.stringify(data) });
  const sc = r.headers.get('set-cookie'); if (sc && sc.startsWith('eimc_admin=')) cookie = sc.split(';')[0];
  let json = null; try { json = await r.json(); } catch { /* */ }
  return { status: r.status, json, text: JSON.stringify(json) };
}
const get = (v, p = {}) => req('GET', `/api/q?${new URLSearchParams({ v, ...p })}`);
const doA = (action, ...args) => req('POST', '/api/do', { action, args });
const inDays = n => new Date(Date.now() + n * 864e5).toISOString();
const quote = async (code, uid) => (await sql(`SELECT * FROM eimc.coupon_quote($1, $2, 'pro')`, [code, uid]))[0];
const refused = (r, re, what) => ok(r.status === 400 && re.test(r.json?.error || ''), what);

async function main() {
  for (let i = 0; i < 50; i++) { try { await fetch(BASE + '/api/auth'); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
  const made = (await sql(`INSERT INTO admin_accounts (full_name, password_hash, created_by) VALUES ('QA Coupons', crypt($1, gen_salt('bf', 4)), 'test')
                           RETURNING id, admin_id`, [ADMIN.password]))[0];
  ADMIN.id = made.admin_id; ADMIN.account = made.id;
  let r = await doA('couponCreate', { code: 'NOPE' });
  ok(r.status === 401, 'coupon changes need an admin session');
  r = await req('POST', '/api/auth', { action: 'login', id: ADMIN.id, password: ADMIN.password });
  ok(r.status === 200 && cookie, 'admin signs in');

  // customers from the demo data: one who has paid before and one who never has
  const [paid] = await sql(`SELECT u.id, u.client_id FROM users u WHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id AND o.status = 'paid') ORDER BY u.id LIMIT 1`);
  const [fresh] = await sql(`SELECT u.id, u.client_id, u.email FROM users u WHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id AND o.status = 'paid') ORDER BY u.id LIMIT 1`);
  ok(paid && fresh, `demo customers found (${paid?.client_id}, ${fresh?.client_id})`);

  // ---- create: every rule checked
  const base = { name: 'QA offer', kind: 'percent', value: 20, max_discount: 50, ends_at: inDays(30), campaign: 'qa run' };
  refused(await doA('couponCreate', { ...base, code: 'a' }), /3 to 32/, 'a too-short code is refused');
  refused(await doA('couponCreate', { ...base, code: 'BAD CODE!' }), /3 to 32/, 'a code with symbols is refused');
  refused(await doA('couponCreate', { ...base, code: 'QA20', name: '' }), /name/, 'a coupon needs a name');
  refused(await doA('couponCreate', { ...base, code: 'QA20', value: 100 }), /below 100/, '100 % off is refused');
  refused(await doA('couponCreate', { ...base, code: 'QA20', value: 0 }), /more than 0/, 'a zero discount is refused');
  refused(await doA('couponCreate', { ...base, code: 'QA20', kind: 'amount', value: 298.5, max_discount: null }), /At least ₹1/, 'an amount leaving under ₹1 is refused');
  refused(await doA('couponCreate', { ...base, code: 'QA20', ends_at: '' }), /end date/, 'a coupon needs an end');
  refused(await doA('couponCreate', { ...base, code: 'QA20', starts_at: inDays(5), ends_at: inDays(2) }), /after the start/, 'the end must be after the start');
  refused(await doA('couponCreate', { ...base, code: 'QA20', plan_codes: ['gold'] }), /Unknown paid plan/, 'an unknown plan is refused');
  refused(await doA('couponCreate', { ...base, code: 'QA20', allowed: 'EIMC00000000' }), /No customer/, 'an unknown allowed customer is refused');
  refused(await doA('couponCreate', { ...base, code: 'QA20', max_per_user: 0 }), /whole number/, 'uses per customer must be 1 or more');

  r = await doA('couponCreate', { ...base, code: ' qa20 ', plan_codes: ['pro'], max_redemptions: 5, note: 'test note' });
  ok(r.status === 200 && r.json?.code === 'QA20', 'a percent coupon with a cap is created, code upper-cased');
  const c1 = r.json.id;
  let k = (await sql(`SELECT * FROM coupons WHERE id = $1`, [c1]))[0];
  ok(k.kind === 'percent' && +k.value === 20 && +k.max_discount === 50 && k.plan_codes.join() === 'pro' && k.max_redemptions === 5 && k.max_per_user === 1
     && k.active && String(k.created_by) === String(ADMIN.account), 'saved as typed, and names the admin who made it');
  refused(await doA('couponCreate', { ...base, code: 'Qa20' }), /already taken/, 'the same code in other letters is taken');
  let q1 = await quote('qa20', fresh.id);
  ok(q1.result === 'OK' && +q1.discount === 50 && +q1.final_price === 249, 'the customer quote: 20 % of ₹299 capped at ₹50 → ₹249');

  // ---- list + one coupon views
  r = await get('coupons');
  ok(r.status === 200 && r.json.coupons.some(c => c.id == c1 && c.state === 'active' && c.used === 0), 'the list shows it active and unused');
  ok(r.json.plans.some(p => p.code === 'pro') && r.json.series.length === 90 && 'active' in r.json.totals, 'the list has plans, a 90-day series and totals');
  r = await get('coupon', { id: c1 });
  ok(r.status === 200 && r.json.coupon.code === 'QA20' && r.json.coupon.created_by_name === 'QA Coupons' && r.json.funnel.paid === 0, 'the coupon page loads');
  ok((await get('coupon', { id: 999999 })).status === 404, 'an unknown coupon is a 404');

  // ---- edit while unused: anything can change
  r = await doA('couponSave', c1, { ...base, code: 'QA20', value: 25, max_discount: 60, plan_codes: ['pro'], max_redemptions: 5 });
  ok(r.status === 200 && +(await sql(`SELECT value FROM coupons WHERE id = $1`, [c1]))[0].value === 25, 'an unused coupon can change its discount');
  let act = await sql(`SELECT * FROM admin_activity WHERE kind = 'change' AND action = 'couponSave' ORDER BY id DESC LIMIT 1`);
  ok(act[0]?.target === `coupon ${c1}` && act[0].details.changes?.value?.[0] == 20 && act[0].details.changes?.value?.[1] == 25 && act[0].admin_account_id == ADMIN.account,
     'the edit is recorded with before and after');

  // ---- WhatsApp sale typed in by hand: the coupon's discount is filled in and the use recorded
  r = await doA('createOrder', fresh.id, { plan_code: 'pro', billing_cycle: 'monthly', description: 'Pro monthly (WhatsApp)', amount: 299, discount: 0, coupon_code: 'qa20 ', status: 'paid' });
  ok(r.status === 200, 'a manual paid order with the code is created');
  const oid = r.json.id;
  let o = (await sql(`SELECT * FROM orders WHERE id = $1`, [oid]))[0];
  ok(+o.discount === 60 && o.coupon_code === 'QA20' && String(o.coupon_id) === String(c1) && +o.total === Math.round(239 * 118) / 100,
     'its discount is the coupon\'s (25 % capped at ₹60), and the order links to the coupon');
  ok(+(await sql(`SELECT subtotal FROM invoices WHERE order_id = $1`, [oid]))[0].subtotal === 239, 'the invoice subtotal is after the discount');
  let red = await sql(`SELECT * FROM coupon_redemptions WHERE order_id = $1`, [oid]);
  ok(red.length === 1 && red[0].source === 'manual' && red[0].status === 'redeemed' && +red[0].discount === 60 && String(red[0].user_id) === String(fresh.id),
     'the use is recorded once, as a manual use');
  q1 = await quote('QA20', fresh.id);
  ok(q1.result === 'USER_LIMIT', 'the same customer cannot use it again');

  // ---- once used: what it gives is fixed, the rest can change
  refused(await doA('couponSave', c1, { ...base, code: 'QA20', value: 30, max_discount: 60, plan_codes: ['pro'] }), /fixed/, 'a used coupon cannot change its discount');
  refused(await doA('couponSave', c1, { ...base, code: 'QA21', value: 25, max_discount: 60, plan_codes: ['pro'] }), /fixed/, 'or its code');
  r = await doA('couponSave', c1, { ...base, name: 'QA offer longer', code: 'QA20', value: 25, max_discount: 60, plan_codes: ['pro'], ends_at: inDays(60), max_redemptions: 10 });
  ok(r.status === 200, 'its name, end and limits can still change');
  refused(await doA('couponDelete', c1), /Archive it instead/, 'a used coupon cannot be deleted');

  // ---- views after a use
  r = await get('coupon', { id: c1 });
  ok(r.json.coupon.uses === 1 && +r.json.coupon.discount_given === 60 && +r.json.coupon.revenue === +o.total && r.json.uses.length === 1
     && r.json.uses[0].order_no === o.order_no && r.json.funnel.paid === 1, 'the coupon page counts the use, the discount and the money');
  ok(r.json.history.some(h => h.action === 'couponSave') && r.json.history.some(h => h.action === 'couponCreate'), 'the change history lists the create and the edits');
  r = await get('user', { id: fresh.id });
  ok(r.json.coupons.length === 1 && r.json.coupons[0].code === 'QA20' && r.json.coupons[0].order_no === o.order_no, 'the customer page lists the coupon used');
  r = await get('orders');
  ok(r.json.some(x => x.id == oid && x.coupon_id == c1), 'the orders list carries the coupon link');

  // ---- refund: the use becomes refunded and still counts for the customer
  r = await doA('orderStatus', oid, 'refunded');
  red = await sql(`SELECT status, refunded_at FROM coupon_redemptions WHERE order_id = $1`, [oid]);
  ok(r.status === 200 && red[0].status === 'refunded' && red[0].refunded_at, 'refunding the order marks the use refunded');
  ok((await quote('QA20', fresh.id)).result === 'USER_LIMIT', 'a refunded use still counts, so refund-and-reuse does not work');
  await doA('orderStatus', oid, 'paid');
  ok((await sql(`SELECT status FROM coupon_redemptions WHERE order_id = $1`, [oid]))[0].status === 'redeemed', 'marking it paid again restores the use');

  // ---- an order edited to drop the code drops the manual use; adding it back records it again
  await doA('orderEdit', oid, { description: o.description, amount: 299, discount: 60, gst_rate: 18, coupon_code: '' });
  ok((await sql(`SELECT count(*)::int n FROM coupon_redemptions WHERE order_id = $1`, [oid]))[0].n === 0, 'removing the code from the order removes its manual use');
  await doA('orderEdit', oid, { description: o.description, amount: 299, discount: 60, gst_rate: 18, coupon_code: 'qa20' });
  ok((await sql(`SELECT count(*)::int n FROM coupon_redemptions WHERE order_id = $1 AND status = 'redeemed'`, [oid]))[0].n === 1, 'typing it back records the use again');

  // ---- switch off / archive
  r = await doA('couponToggle', c1, false);
  ok(r.status === 200 && (await quote('QA20', paid.id)).result === 'DISABLED', 'switched off: customers are told it is no longer available');
  r = await get('coupons');
  ok(r.json.coupons.find(c => c.id == c1).state === 'disabled', 'and the list shows it disabled');
  await doA('couponToggle', c1, true);
  await doA('couponArchive', c1, true);
  ok((await get('coupons')).json.coupons.find(c => c.id == c1).state === 'archived' && (await quote('QA20', paid.id)).result !== 'OK', 'archived: listed as archived and cannot be used');
  await doA('couponArchive', c1, false);
  ok((await get('coupons')).json.coupons.find(c => c.id == c1).state === 'active', 'restored: active again');

  // ---- duplicate: a switched-off copy with the same rules and allowed customers
  r = await doA('couponDuplicate', c1, 'qa30');
  ok(r.status === 200 && r.json.code === 'QA30', 'duplicated under a new code');
  const c2 = r.json.id;
  k = (await sql(`SELECT * FROM coupons WHERE id = $1`, [c2]))[0];
  ok(!k.active && +k.value === 25 && +k.max_discount === 60 && k.plan_codes.join() === 'pro', 'the copy starts switched off with the same discount');
  refused(await doA('couponDuplicate', c1, 'qa20'), /already taken/, 'a copy needs a free code');
  r = await doA('couponSave', c2, { ...base, code: 'QA30', value: 30, max_discount: null, plan_codes: [], active: true });
  ok(r.status === 200 && (await quote('QA30', fresh.id)).discount == 89.7, 'the unused copy can get a new discount (30 % of ₹299 = ₹89.70)');

  // ---- allowed customers only
  r = await doA('couponSave', c2, { ...base, code: 'QA30', value: 30, max_discount: null, active: true, allowed: `${paid.client_id}, ${fresh.email.toUpperCase()}` });
  ok(r.status === 200 && (await sql(`SELECT count(*)::int n FROM coupon_users WHERE coupon_id = $1`, [c2]))[0].n === 2, 'allowed customers saved by client ID or email');
  const [other] = await sql(`SELECT id FROM users WHERE id NOT IN ($1, $2) ORDER BY id LIMIT 1`, [paid.id, fresh.id]);
  ok((await quote('QA30', other.id)).result === 'NOT_ELIGIBLE' && (await quote('QA30', paid.id)).result === 'OK', 'only they can use it');
  r = await get('coupon', { id: c2 });
  ok(r.json.allowed.length === 2 && r.json.coupon.allowed_users === 2, 'the coupon page lists them');
  await doA('couponSave', c2, { ...base, code: 'QA30', value: 30, max_discount: null, active: true, allowed: '' });
  ok((await quote('QA30', other.id)).result === 'OK', 'an empty list opens it to everyone again');

  // ---- new customers only
  await doA('couponSave', c2, { ...base, code: 'QA30', value: 30, max_discount: null, active: true, new_customers_only: true });
  ok((await quote('QA30', paid.id)).result === 'NEW_CUSTOMERS_ONLY', 'new-customers-only refuses someone who has paid before');

  // ---- a customer holding it at checkout blocks a delete; an unused, unheld coupon deletes
  await doA('couponSave', c2, { ...base, code: 'QA30', value: 30, max_discount: null, active: true, new_customers_only: false });
  const hold = (await sql(`SELECT * FROM eimc.coupon_reserve('QA30', $1, 'pro', 'test')`, [other.id]))[0];
  ok(hold.result === 'OK' && hold.redemption_id, 'a checkout holds the coupon');
  r = await get('coupon', { id: c2 });
  ok(r.json.coupon.holding === 1 && r.json.funnel.checkout === 1, 'the hold shows as a checkout in progress');
  refused(await doA('couponDelete', c2), /checkout open/, 'a held coupon cannot be deleted');
  await sql(`UPDATE coupon_redemptions SET status = 'released', released_at = now() WHERE id = $1`, [hold.redemption_id]);
  r = await doA('couponDelete', c2);
  ok(r.status === 200 && !(await sql(`SELECT 1 FROM coupons WHERE id = $1`, [c2])).length, 'once released, the unused coupon deletes');
  act = await sql(`SELECT * FROM admin_activity WHERE kind = 'change' AND action = 'couponDelete' ORDER BY id DESC LIMIT 1`);
  ok(act[0]?.details.removed?.code === 'QA30', 'the delete is recorded with what was removed');

  // ---- bulk single-use codes
  refused(await doA('couponGenerate', { ...base, count: 3, prefix: 'x', campaign: 'qa batch' }), /prefix/, 'a bad prefix is refused');
  refused(await doA('couponGenerate', { ...base, count: 3, prefix: 'QAB', campaign: '' }), /campaign/, 'a batch needs a campaign tag');
  refused(await doA('couponGenerate', { ...base, count: 501, prefix: 'QAB', campaign: 'qa batch' }), /1 to 500/, 'at most 500 at once');
  r = await doA('couponGenerate', { ...base, kind: 'amount', value: 100, max_discount: null, count: 5, prefix: 'qab', campaign: 'qa batch' });
  ok(r.status === 200 && r.json.codes.length === 5 && r.json.codes.every(c => /^QAB-[A-HJ-NP-Z2-9]{6}$/.test(c)), 'five readable single-use codes made');
  const batch = await sql(`SELECT * FROM coupons WHERE campaign = 'qa batch'`);
  ok(batch.length === 5 && batch.every(b => b.max_redemptions === 1 && b.max_per_user === 1 && b.kind === 'amount' && +b.value === 100), 'each is single-use with the same discount');
  ok((await quote(batch[0].code, paid.id)).final_price == 199, 'a ₹100-off code leaves ₹199');

  // ---- ending soon: the sidebar badge
  await sql(`UPDATE coupons SET ends_at = now() + interval '1 day' WHERE id = $1`, [c1]);
  r = await get('pulse');
  ok(r.status === 200 && r.json.coupons_ending >= 1, 'a coupon ending within 3 days shows on the sidebar badge');

  // ---- attempts the site logged show up
  await sql(`INSERT INTO coupon_attempts (code_entered, coupon_id, user_id, plan_code, result) VALUES ('QA20', $1, $2, 'pro', 'OK'), ('NOSUCH', NULL, $2, 'pro', 'NOT_FOUND')`, [c1, paid.id]);
  r = await get('coupons');
  ok(r.json.unknown.some(u => u.code === 'NOSUCH') && r.json.results.some(x => x.result === 'NOT_FOUND'), 'unknown codes and results are counted');
  r = await get('user', { id: paid.id });
  ok(r.json.couponTries.length === 2, 'the customer page lists the codes they typed');
  ok((await get('coupon', { id: c1 })).json.attempts.length === 1, 'the coupon page lists its attempts');

  // ---- every coupon change is in admin activity
  const kinds = (await sql(`SELECT DISTINCT action FROM admin_activity WHERE kind = 'change' AND action LIKE 'coupon%' AND admin_account_id = $1`, [ADMIN.account])).map(x => x.action).sort();
  ok(['couponArchive', 'couponCreate', 'couponDelete', 'couponDuplicate', 'couponGenerate', 'couponSave', 'couponToggle'].every(a => kinds.includes(a)), `every coupon action is recorded (${kinds.join(', ')})`);
  ok(+(await sql(`SELECT count(*) n FROM audit_log WHERE action LIKE 'admin.coupon.%'`))[0].n >= 8, 'and written to the audit log');
}

main()
  .then(() => { console.log(`\nALL ${passed} ADMIN COUPON TESTS PASSED`); process.exitCode = 0; })
  .catch(e => { console.error('\n' + (e.stack || e)); if (log.trim()) console.error('\n--- server log ---\n' + log); process.exitCode = 1; })
  .finally(async () => { server.kill(); await db.end(); });

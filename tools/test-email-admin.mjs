// Test of the admin's email-code tools (DB 18_email_verify.sql; user page, Users, Access, Abuse).
//
//   DATABASE_URL=postgres://postgres:PASSWORD@localhost:5432/eimc_email_test node tools/test-email-admin.mjs
//
// SAFETY: refuses any database that is not on localhost or whose name does not contain "test".
// Make one with  C:\EIMC\DB\setup-database.ps1 -Database eimc_email_test
// It starts its own dev server with a throwaway admin account and NO mail server (outbox mode),
// so nothing is emailed: codes are only written to the server log.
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
const IP = `10.78.${1 + Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
const PORT = 4100 + Math.floor(Math.random() * 800);
const BASE = `http://localhost:${PORT}`;
const server = spawn(process.execPath, [path.join(root, 'tools', 'dev-server.mjs')], {
  env: { ...process.env, EIMC_DATABASE_URL: process.env.TEST_APP_DATABASE_URL || DB, PORT: String(PORT), ADMIN_SECRET: ADMIN.secret, EIMC_BROKER_KEY: rnd(40), RELAY_URL: '',
         EMAIL_CODE_SECRET: rnd(32), SMTP_HOST: '', SMTP_USER: '', SMTP_PASS: '', RESEND_API_KEY: '', VERCEL: '' },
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
const tag = rnd(4).toLowerCase().replace(/[^a-z0-9]/g, 'x');
const made = [];

/* a website sign-up that has not entered its code: no subscription, a licence, unverified */
async function waitingUser(n) {
  const email = `eimc.qa.${tag}.${n}@gmail.com`;
  const u = (await sql(`INSERT INTO users (first_name, last_name, email, phone, password_hash, signup_source)
                        VALUES ('QA', 'Waiting ${n}', $1, $2, crypt('x12345678', gen_salt('bf', 4)), 'website') RETURNING id`,
    [email, `+9198${String(Date.now()).slice(-6)}${n}${Math.floor(Math.random() * 10)}`.slice(0, 13)]))[0];
  await sql(`INSERT INTO licences (user_id, licence_key, max_devices) VALUES ($1, $2, 1)`, [u.id, `EIMC-QA${n}-${rnd(3).toUpperCase().slice(0, 4)}-${tag.slice(0, 4).toUpperCase()}`]);
  made.push(u.id);
  return { id: String(u.id), email };
}
const subs = async uid => (await sql(`SELECT count(*)::int AS n FROM subscriptions WHERE user_id = $1`, [uid]))[0].n;

async function main() {
  for (let i = 0; i < 50; i++) { try { await fetch(BASE + '/api/auth'); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
  const acct = (await sql(`INSERT INTO admin_accounts (full_name, email, password_hash, created_by) VALUES ('QA Email', $2, crypt($1, gen_salt('bf', 4)), 'test')
                           RETURNING id, admin_id`, [ADMIN.password, `qa.${tag}@example.com`]))[0];
  ADMIN.id = acct.admin_id; ADMIN.account = acct.id;
  let r = await doA('emailVerify', '1');
  ok(r.status === 401, 'email tools need an admin session');
  r = await req('POST', '/api/auth', { action: 'login', id: ADMIN.id, password: ADMIN.password });
  ok(r.status === 200 && cookie, 'admin signs in');

  // ---- one waiting account: code, history, mark verified
  const a = await waitingUser(1);
  r = await get('user', { id: a.id });
  ok(r.status === 200 && r.json.user.email_verified === false && Array.isArray(r.json.email.codes) && r.json.email.codes.length === 0, 'user page shows a waiting account with no codes');
  ok(r.json.email.mail === 'outbox', 'user page knows no mail server is set');
  r = await doA('emailCodeSend', a.id);
  ok(r.status === 200 && r.json.sent === true, 'Send new code works');
  ok(log.includes(`[email code] ${a.email}:`), 'the code went to the server log, not to an inbox');
  r = await get('user', { id: a.id });
  ok(r.json.email.codes.length === 1 && r.json.email.codes[0].sent_by === `admin:${ADMIN.account}` && !('code_hash' in r.json.email.codes[0]),
    'code history lists it as sent by this admin, without the code');
  r = await doA('emailCodeSend', a.id);
  ok(r.status === 400 && /Wait \d+ seconds/.test(r.json.error), 'a second code within a minute is refused');
  r = await doA('emailVerify', a.id);
  ok(r.status === 200 && r.json.trial_started === true, 'Mark verified starts the 1-day Pro trial');
  ok(await subs(a.id) === 1, 'one subscription row');
  r = await doA('emailVerify', a.id);
  ok(r.status === 200 && r.json.trial_started === false && await subs(a.id) === 1, 'marking again starts no second trial');
  r = await doA('emailCodeSend', a.id);
  ok(r.status === 400 && /already verified/.test(r.json.error), 'no code for a verified email with no change waiting');

  // ---- the Edit form's checkbox does the same as the code
  const b = await waitingUser(2);
  const ub = (await get('user', { id: b.id })).json.user;
  r = await doA('updateUser', b.id, { first_name: ub.first_name, last_name: ub.last_name, email: ub.email, phone: ub.phone, role: ub.role,
    status: ub.status, email_verified: true, phone_verified: false });
  ok(r.status === 200 && await subs(b.id) === 1, 'ticking Email verified in Edit starts the trial too');
  r = await doA('updateUser', b.id, { first_name: ub.first_name, last_name: ub.last_name, email: ub.email, phone: ub.phone, role: ub.role,
    status: ub.status, email_verified: true, phone_verified: false });
  ok(r.status === 200 && await subs(b.id) === 1, 'saving Edit again adds nothing');
  r = await doA('updateUser', b.id, { first_name: ub.first_name, last_name: ub.last_name, email: b.email.replace('qa.', 'q.a.'), phone: ub.phone, role: ub.role,
    status: ub.status, email_verified: true, phone_verified: false });
  ok(r.status === 200, 'admin may still change an email');

  // ---- dotted copy of another account's Gmail is refused
  r = await doA('updateUser', b.id, { first_name: ub.first_name, last_name: ub.last_name, email: a.email.replace('eimc.qa.', 'eimcqa.'),
    phone: ub.phone, role: ub.role, status: ub.status, email_verified: true, phone_verified: false });
  ok(r.status === 400 && /dotted copy/.test(r.json.error), 'a dotted copy of another account\'s Gmail is refused');

  // ---- pending email change: cancel
  await sql(`UPDATE users SET pending_email = $2 WHERE id = $1`, [a.id, `eimc.qa.${tag}.new@gmail.com`]);
  r = await doA('emailPendingCancel', a.id);
  ok(r.status === 200 && (await sql(`SELECT pending_email FROM users WHERE id = $1`, [a.id]))[0].pending_email === null, 'Cancel email change clears it');

  // ---- switch and test email refuse without a mail server
  r = await doA('emailVerifySwitch', true);
  ok(r.status === 400 && /No mail server/.test(r.json.error), 'codes cannot be required while no mail server is set');
  r = await doA('mailTest', '');
  ok(r.status === 400 && /No mail server/.test(r.json.error), 'test email says what to set up');
  const was = (await sql(`SELECT email_verify_required FROM app_policy`))[0].email_verify_required;
  r = await doA('emailVerifySwitch', false);
  ok(r.status === 200 && r.json.on === false, 'the switch turns off');
  await sql(`UPDATE app_policy SET email_verify_required = $1`, [was]);

  // ---- lists and counts
  const c = await waitingUser(3);
  r = await get('users');
  const row = r.json.find(u => String(u.id) === c.id);
  ok(row && row.email_verified === false, 'Users list carries email_verified for the "Waiting for email code" chip');
  r = await get('access');
  ok(r.status === 200 && r.json.email && r.json.email.waiting >= 1 && r.json.email.mail === 'outbox', 'Access shows the email codes card data');
  r = await get('overview');
  ok(r.status === 200 && r.json.email && typeof r.json.email.sent_24h === 'number', 'Overview carries the email counts');

  // ---- code_flood abuse signal
  await sql(`INSERT INTO email_codes (user_id, email, purpose, code_hash, expires_at, ip, sent_by)
             SELECT $1, $2, 'signup', 'x', now() + interval '10 minutes', '10.0.0.9', 'customer' FROM generate_series(1, 8)`, [c.id, c.email]);
  r = await get('abuse');
  const flagged = JSON.stringify(r.json).includes('code_flood');
  ok(r.status === 200 && flagged, 'Abuse lists code_flood');
  r = await doA('abuseReview', c.id, 'code_flood', 'QA');
  ok(r.status === 200, 'code_flood can be marked reviewed');

  // ---- audit trail
  const audit = await sql(`SELECT action FROM audit_log WHERE user_id = $1 ORDER BY id`, [a.id]);
  ok(audit.some(x => x.action === 'admin.email_code.sent') && audit.some(x => x.action === 'customer.email_verified'), 'actions are in the audit log');
}

main().then(() => console.log(`\nALL ${passed} EMAIL ADMIN TESTS PASSED`), e => { console.error(e.message); console.error(log.split('\n').slice(-15).join('\n')); process.exitCode = 1; })
  .finally(async () => {
    try {
      if (made.length) await sql(`DELETE FROM users WHERE id = ANY($1::bigint[])`, [made]);
      if (ADMIN.account) await sql(`DELETE FROM admin_accounts WHERE id = $1`, [ADMIN.account]);
    } catch (e) { console.error('cleanup:', e.message); }
    await db.end(); server.kill();
  });

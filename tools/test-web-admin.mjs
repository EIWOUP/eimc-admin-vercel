// Test of the web terminal switch and its testers (DB 21_web_terminal.sql; Releases & access).
//
//   DATABASE_URL=postgres://postgres:PASSWORD@localhost:5432/eimc_web_test node tools/test-web-admin.mjs
//
// SAFETY: refuses any database that is not on localhost or whose name does not contain "test".
// Make one with  C:\EIMC\DB\setup-database.ps1 -Database eimc_web_test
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

const mail = n => `eimc.qa.${tag}.web${n}@gmail.com`;
async function main() {
  for (let i = 0; i < 80; i++) { try { await fetch(BASE + '/api/auth'); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
  const acct = (await sql(`INSERT INTO eimc.admin_accounts (full_name, email, password_hash, created_by) VALUES ('QA Web', $2, crypt($1, gen_salt('bf', 4)), 'test')
                           RETURNING id, admin_id`, [ADMIN.password, `qa.${tag}@example.com`]))[0];
  for (const n of [1, 2]) made.push((await sql(`INSERT INTO eimc.users (first_name, last_name, email, phone, password_hash, signup_source)
      VALUES ('QA', 'Web ${n}', $1, $2, crypt('x12345678', gen_salt('bf', 4)), 'website') RETURNING id, client_id`,
    [mail(n), `+91980${String(Date.now()).slice(-6)}${n}`]))[0]);
  let r = await doA('webTerminalSet', 'everyone');
  ok(r.status === 401, 'the switch needs an admin session');
  r = await req('POST', '/api/auth', { action: 'login', id: acct.admin_id, password: ADMIN.password });
  ok(r.status === 200 && cookie, 'admin signs in');
  const mode = async () => (await sql(`SELECT web_terminal AS m FROM eimc.app_policy`))[0].m;
  r = await get('access');
  ok(r.status === 200 && r.json.policy.web_terminal === 'off' && Array.isArray(r.json.webTesters), 'the page starts with Off');
  for (const v of ['testers', 'everyone', 'off']) { r = await doA('webTerminalSet', v); ok(r.status === 200 && await mode() === v, `switch to ${v}`); }
  r = await doA('webTerminalSet', 'maybe');
  ok(r.status === 400 && await mode() === 'off', 'any other word is refused');
  r = await doA('webTesterAdd', String(made[0].client_id).toLowerCase());
  ok(r.status === 200 && r.json.name === 'QA Web 1', 'add a tester by client ID, in any case');
  r = await doA('webTesterAdd', mail(2).toUpperCase());
  ok(r.status === 200, 'add a tester by email, in any case');
  r = await doA('webTesterAdd', mail(2));
  ok(r.status === 400 && /already a tester/.test(r.json.error), 'twice is refused with a clear message');
  r = await doA('webTesterAdd', 'nobody@gmail.com');
  ok(r.status === 400 && /No customer/.test(r.json.error), 'an unknown customer is refused');
  r = await doA('webTesterAdd', '');
  ok(r.status === 400, 'an empty box is refused');
  r = await get('access');
  ok(made.every(u => r.json.webTesters.some(t => String(t.user_id) === String(u.id) && t.access_until === null)), 'both are listed, marked as without a running plan');
  r = await doA('webTesterRemove', String(made[0].id));
  r = await get('access');
  ok(!r.json.webTesters.some(t => String(t.user_id) === String(made[0].id)), 'remove a tester');
  const seen = await sql(`SELECT action FROM eimc.audit_log WHERE action LIKE 'admin.web_%' ORDER BY id DESC LIMIT 10`);
  ok(['admin.web_terminal.set', 'admin.web_tester.added', 'admin.web_tester.removed'].every(a => seen.some(s => s.action === a)), 'every change is in the audit trail');
  console.log(`\n${passed} checks passed`);
}
let code = 0;
try { await main(); } catch (e) { console.error(e.message); console.error(log.slice(-600)); code = 1; }
for (const u of made) await sql(`DELETE FROM eimc.users WHERE id = $1`, [u.id]).catch(() => {});
server.kill(); await db.end(); process.exit(code);

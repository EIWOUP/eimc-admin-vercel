// Test of the web terminal switch and its testers (DB 21_web_terminal.sql; Releases & access).
//
//   DATABASE_URL=postgres://postgres:PASSWORD@localhost:5432/eimc_web_test node tools/test-web-admin.mjs
//
// SAFETY: refuses any database that is not on localhost or whose name does not contain "test".
// Make one with  C:\EIMC\DB\setup-database.ps1 -Database eimc_web_test
// It starts its own dev server with a throwaway admin account and NO mail server (outbox mode),
// so nothing is emailed: codes are only written to the server log.
import { spawn } from 'node:child_process';
import http from 'node:http';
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
// stands in for https://eimc-terminal.vercel.app
let health = { status: 200, body: '{"ok": true}' };
const front = http.createServer((q, s) => { s.statusCode = health.status; s.end(q.url === '/healthz' ? health.body : 'no'); });
await new Promise(r => front.listen(0, '127.0.0.1', r));
const server = spawn(process.execPath, [path.join(root, 'tools', 'dev-server.mjs')], {
  env: { ...process.env, EIMC_DATABASE_URL: process.env.TEST_APP_DATABASE_URL || DB, PORT: String(PORT), ADMIN_SECRET: ADMIN.secret, EIMC_BROKER_KEY: rnd(40), RELAY_URL: '', WEB_TERMINAL_URL: `http://127.0.0.1:${front.address().port}`,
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

  // ---- browsers and Windows apart (DB 22)
  const dev = (u, os, v, seen = '0 min') => sql(`INSERT INTO eimc.devices (user_id, device_hash, label, os, app_version, last_seen) VALUES ($1, $2, $3, $3, $4, now() - $5::interval) RETURNING id`,
    [u.id, crypto.randomBytes(32).toString('hex'), os, v, seen]).then(x => x[0].id);
  const before = (await get('web')).json, cut0 = (await get('cutoff', { version: '1.25.0.5' })).json, ov0 = (await get('overview')).json.k, ac0 = (await get('access')).json;
  const phone = await dev(made[0], 'iPhone (web)', '1.25.0.1'), pc = await dev(made[1], 'Windows 11', '1.25.0.1');
  await dev(made[1], 'Server', '1.25.0.1');
  await sql(`INSERT INTO eimc.licence_events (user_id, device_id, event, app_version) VALUES ($1, $2, 'activate', '1.25.0.1'), ($3, $4, 'activate', '1.25.0.1')`, [made[0].id, phone, made[1].id, pc]);
  let w = (await get('web')).json;
  ok(w.totals.browsers === before.totals.browsers + 1 && w.totals.pcs === before.totals.pcs + 1 && w.totals.web_users === before.totals.web_users + 1, 'totals: one browser and one PC more, the web server itself in neither');
  ok(w.kinds.some(k => k.k === 'iPhone') && w.recent[0].user_id == made[0].id && !w.recent.some(x => x.user_id == made[1].id), 'browser list: the phone, by its system, and no PC');
  const today = w.days.at(-1), was = before.days.at(-1);
  ok(w.days.length === 30 && today.web === was.web + 1 && today.windows === was.windows + 1, 'customers per day, by what they used');
  const us = (await get('users')).json, U = u => us.find(x => x.id == u.id);
  ok(U(made[0]).browsers === 1 && U(made[0]).pcs === 0 && U(made[1]).pcs === 1 && U(made[1]).browsers === 0, 'customers list: who uses the browser and who uses Windows');
  const cut = (await get('cutoff', { version: '1.25.0.5' })).json;
  ok(cut.pcs === cut0.pcs + 1 && cut.accounts === cut0.accounts + 1, 'minimum version: warns about the PC, not about the browser');
  const ov = (await get('overview')).json, ac = (await get('access')).json;
  ok(ov.k.devices === ov0.devices + 1 && ov.k.browsers === ov0.browsers + 1 && ov.os.some(o => o.k === 'iPhone (web)') && !ov.os.some(o => o.k === 'Server'), 'overview: both counted apart, without the web server');
  ok(ac.totals.browsers === ac0.totals.browsers + 1 && ac.versions.find(v => v.version === '1.25.0.1').pcs === (ac0.versions.find(v => v.version === '1.25.0.1')?.pcs || 0) + 1 && ac.events.some(e => e.kind === 'web'), 'releases & access: versions are the Windows app only, events say browser');
  r = await get('user', { id: String(made[0].id) });
  ok(r.json.licenceEvents[0].kind === 'web', "a customer's sign-ins say browser");

  // ---- the server's health
  ok(w.answers.ok === true && w.answers.ms >= 0 && !w.status, 'the address answers; no report yet');
  await sql(`INSERT INTO eimc.web_status (at, data) VALUES (now() - interval '10 min', '{"online": 3, "busy24h": 2}')`);
  w = (await get('web')).json;
  ok(w.status.age >= 600 && w.status.age < 700 && w.status.data.online === 3, 'a report and how old it is');
  health = { status: 502, body: 'Bad gateway' }; w = (await get('web')).json;
  ok(w.answers.ok === false && /502/.test(w.answers.error), 'an error page is not "up"');
  health = { status: 200, body: '<html>' }; w = (await get('web')).json;
  ok(w.answers.ok === false, 'nor is any other page');
  await new Promise(x => { front.close(x); front.closeAllConnections(); }); r = await get('web');
  ok(r.status === 200 && r.json.answers.ok === false && r.json.totals, 'server gone: the page still opens and says so');

  // ---- notices for one kind of terminal
  for (const p of ['web', 'windows']) { r = await doA('noticeSave', null, { title: `QA ${tag} ${p}`, body: 'x', shown_on: p }); ok(r.status === 200, `a notice for ${p} only`); }
  ok((await doA('noticeSave', null, { title: 'x', body: 'y', shown_on: 'fridge' })).status === 400, 'any other place is refused');
  cookie = ''; ok((await get('web')).status === 401, 'the page needs an admin session');
  console.log(`\n${passed} checks passed`);
}
let code = 0;
try { await main(); } catch (e) { console.error(e.message); console.error(log.slice(-600)); code = 1; }
await sql(`DELETE FROM eimc.announcements WHERE title LIKE $1`, [`QA ${tag}%`]).catch(() => {}); await sql(`DELETE FROM eimc.web_status`).catch(() => {});
for (const u of made) await sql(`DELETE FROM eimc.users WHERE id = $1`, [u.id]).catch(() => {});
server.kill(); await db.end(); process.exit(code);

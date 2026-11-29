// Create and look after EIMC-Admin operator accounts (table admin_accounts) from this PC.
// The password is never an argument: it is read from the ADMIN_NEW_PASSWORD environment variable,
// so it does not land in shell history, and it is stored only as a bcrypt hash.
//
//   DATABASE_URL=...  node tools/admin-account.mjs list
//   DATABASE_URL=...  ADMIN_NEW_PASSWORD=...  node tools/admin-account.mjs create --name "Full Name" [--id ADMIN$EIMC12345678 | --letters] [--email a@b.c]
//   DATABASE_URL=...  ADMIN_NEW_PASSWORD=...  node tools/admin-account.mjs password --id ADMIN$EIMC12345678
//   DATABASE_URL=...  node tools/admin-account.mjs status --id ADMIN$EIMC12345678 --status disabled|active
//
// Admin IDs are "ADMIN$EIMC" + 8 digits or 8 capital letters. Without --id a random one is made
// (digits, or letters with --letters). Quote IDs in the shell: the $ must not be expanded.
import pg from 'pg';

const args = process.argv.slice(2);
const cmd = args[0];
const opt = name => { const i = args.indexOf(`--${name}`); return i > 0 ? args[i + 1] : undefined; };
const flag = name => args.includes(`--${name}`);
const die = m => { console.error(m); process.exit(1); };

const raw = process.env.DATABASE_URL || '';
if (!raw) die('Set DATABASE_URL first.');
const local = /@(localhost|127\.0\.0\.1)[:/]/.test(raw);
const url = raw.replace(/([?&])(sslmode|channel_binding)=[^&]*/g, '$1').replace(/[?&]+$/, '').replace(/\?&+/, '?');
const db = new pg.Client({ connectionString: url, ssl: local ? false : { rejectUnauthorized: true } });

const ID_RE = /^ADMIN\$EIMC[A-Z0-9]{8}$/;
const normId = s => String(s || '').replace(/\s/g, '').toUpperCase();
const password = () => {
  const pw = process.env.ADMIN_NEW_PASSWORD || '';
  if (pw.length < 8) die('Put the password (8+ characters) in ADMIN_NEW_PASSWORD.');
  return pw;
};

await db.connect();
await db.query(`SET search_path = eimc, public`);
try {
  if (cmd === 'list') {
    const r = await db.query(`SELECT admin_id, full_name, status, last_login_at, created_at FROM admin_accounts ORDER BY id`);
    console.table(r.rows);
  } else if (cmd === 'create') {
    const name = String(opt('name') || '').trim();
    if (!name) die('Give --name "Full Name".');
    const pw = password();
    let adminId = opt('id') ? normId(opt('id')) : null;
    if (adminId && !ID_RE.test(adminId)) die('An admin ID is ADMIN$EIMC followed by 8 digits or capital letters.');
    if (!adminId) adminId = (await db.query(`SELECT new_admin_id($1) AS v`, [flag('letters') ? 'letters' : 'digits'])).rows[0].v;
    const r = await db.query(`INSERT INTO admin_accounts (admin_id, full_name, email, password_hash, created_by)
                              VALUES ($1, $2, $3, crypt($4, gen_salt('bf', 10)), 'tools/admin-account.mjs') RETURNING id, admin_id, full_name, status`,
      [adminId, name, opt('email') || null, pw]);
    console.log('Created:', r.rows[0]);
  } else if (cmd === 'password') {
    const adminId = normId(opt('id'));
    const r = await db.query(`UPDATE admin_accounts SET password_hash = crypt($2, gen_salt('bf', 10)), password_changed_at = now() WHERE admin_id = $1 RETURNING id`,
      [adminId, password()]);
    if (!r.rowCount) die(`No admin account ${adminId}.`);
    await db.query(`UPDATE admin_sessions SET ended_at = now(), end_reason = 'revoked' WHERE admin_account_id = $1 AND ended_at IS NULL`, [r.rows[0].id]);
    console.log(`Password changed for ${adminId}; its open sessions were ended.`);
  } else if (cmd === 'status') {
    const adminId = normId(opt('id')), status = opt('status');
    if (!['active', 'disabled'].includes(status)) die('--status active or disabled');
    const r = await db.query(`UPDATE admin_accounts SET status = $2 WHERE admin_id = $1 RETURNING id`, [adminId, status]);
    if (!r.rowCount) die(`No admin account ${adminId}.`);
    if (status === 'disabled') await db.query(`UPDATE admin_sessions SET ended_at = now(), end_reason = 'disabled' WHERE admin_account_id = $1 AND ended_at IS NULL`, [r.rows[0].id]);
    console.log(`${adminId} is now ${status}.`);
  } else {
    die('Commands: list, create, password, status (see the top of this file).');
  }
} finally { await db.end(); }

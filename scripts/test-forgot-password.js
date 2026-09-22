/**
 * End-to-end check of the forgot-password flow.
 *
 * Runs against a SCRATCH database and a server booted on its own port — never
 * production. The happy path really does change a password, so it must not be
 * pointed at the live RDS. Guarded below.
 *
 *   docker exec sv-pg psql -U startupvarsity -d postgres -c 'CREATE DATABASE erp_pwreset_test'
 *   DB_HOST=127.0.0.1 DB_PORT=5433 DB_NAME=erp_pwreset_test DB_USER=startupvarsity \
 *   DB_PASSWORD=testpw DB_SSL=false PORT=3999 EMAIL_USER= EMAIL_PASS= node backend/server.js
 *   node scripts/test-forgot-password.js
 */

const crypto = require('crypto');
const { Client } = require('pg');

const BASE = process.env.TEST_BASE || 'http://localhost:3999';
const DB = {
  host: process.env.TEST_DB_HOST || '127.0.0.1',
  port: Number(process.env.TEST_DB_PORT || 5433),
  database: process.env.TEST_DB_NAME || 'erp_pwreset_test',
  user: process.env.TEST_DB_USER || 'startupvarsity',
  password: process.env.TEST_DB_PASSWORD || 'testpw',
  ssl: false,
};

// Refuse to run anywhere that looks like the real database.
if (/rds\.amazonaws\.com|hub\.rooman/i.test(JSON.stringify(DB) + BASE)) {
  console.error('REFUSING TO RUN: this script changes passwords and must only touch a scratch DB.');
  process.exit(1);
}

const EMAIL = 'pwreset-test@example.com';
const OLD_PW = 'OldPass123';
const NEW_PW = 'BrandNew456';
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

let pass = 0, fail = 0;
function check(name, ok, detail) {
  (ok ? pass++ : fail++);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? '\n        → ' + detail : ''}`);
}

async function post(path, body) {
  const r = await fetch(BASE + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
async function get(path) {
  const r = await fetch(BASE + path);
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

(async () => {
  const db = new Client(DB);
  await db.connect();
  const q = (sql, args) => db.query(sql, args).then(r => r.rows);

  // Same pin backend/db-adapter.js applies. Without it this client's now() is the
  // container default (UTC) while the server's is IST, so a token minted here
  // would be stamped 5h30m in the past and the server would call every link
  // expired — a harness artefact that looks exactly like a product bug.
  await q("SET TIME ZONE 'Asia/Kolkata'");

  // ── fixture ────────────────────────────────────────────────────────────────
  // A database built by initDb alone is missing several `users` columns that
  // only ever got added straight to production (migrations/README.md explains
  // why). Without these the LOGIN route 500s, which has nothing to do with
  // password reset but would look like a failure of it.
  for (const col of [
    "status TEXT DEFAULT 'active'", 'must_change_password INTEGER DEFAULT 0',
    'failed_attempts INTEGER DEFAULT 0', 'locked_until TEXT', 'last_login TEXT',
    'phone TEXT', 'center_id INTEGER',
  ]) {
    await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ${col}`);
  }

  await q('DELETE FROM password_resets WHERE user_id IN (SELECT id FROM users WHERE email=$1)', [EMAIL]);
  await q('DELETE FROM users WHERE email=$1', [EMAIL]);
  const bcrypt = require('bcryptjs');
  await q(
    `INSERT INTO users (name, email, password_hash, role, status, failed_attempts)
     VALUES ($1,$2,$3,'coordinator','active',0)`,
    ['Reset Test', EMAIL, bcrypt.hashSync(OLD_PW, 10)]
  );
  const uid = (await q('SELECT id FROM users WHERE email=$1', [EMAIL]))[0].id;
  const rows = () => q('SELECT * FROM password_resets WHERE user_id=$1 ORDER BY id', [uid]);

  console.log('\n── request stage ──');

  // 1. Unknown address must look identical to a known one, and create nothing.
  const unknown = await post('/api/auth/forgot-password', { email: 'nobody-here@example.com' });
  const known = await post('/api/auth/forgot-password', { email: EMAIL });
  check('unknown email answers 200', unknown.status === 200, JSON.stringify(unknown));
  check('unknown and known responses are byte-identical (no user enumeration)',
    JSON.stringify(unknown.body) === JSON.stringify(known.body),
    `${JSON.stringify(unknown.body)} vs ${JSON.stringify(known.body)}`);
  check('malformed email rejected', (await post('/api/auth/forgot-password', { email: 'not-an-email' })).status === 400);

  let r = await rows();
  check('exactly one reset row created', r.length === 1, `got ${r.length}`);
  check('token is stored hashed, not in plaintext', r[0] && /^[a-f0-9]{64}$/.test(r[0].token_hash));
  check('requested_ip recorded', !!(r[0] && r[0].requested_ip), JSON.stringify(r[0]));

  // expires_at should be ~30 min after created_at, both in DB time.
  const gap = (await q(
    `SELECT EXTRACT(EPOCH FROM (to_timestamp(expires_at,'YYYY-MM-DD HH24:MI:SS')
                              - to_timestamp(created_at,'YYYY-MM-DD HH24:MI:SS')))/60 AS mins
     FROM password_resets WHERE id=$1`, [r[0].id]))[0].mins;
  check('link expires 30 minutes after it is issued', Math.round(Number(gap)) === 30, `${gap} minutes`);

  // 2. Re-requesting retires the previous link — no two live keys in one inbox.
  await post('/api/auth/forgot-password', { email: EMAIL });
  r = await rows();
  check('re-request retires the earlier link', r.length === 2 && r[0].used_at && !r[1].used_at,
    JSON.stringify(r.map(x => ({ id: x.id, used: !!x.used_at }))));

  // 3. Per-account cap (3 per 15 min) — the 4th sends nothing but still says 200.
  const third = await post('/api/auth/forgot-password', { email: EMAIL });
  const fourth = await post('/api/auth/forgot-password', { email: EMAIL });
  r = await rows();
  check('per-account cap stops the 4th request creating a link', r.length === 3, `${r.length} rows`);
  check('capped request is indistinguishable from a sent one',
    fourth.status === 200 && JSON.stringify(fourth.body) === JSON.stringify(third.body));

  console.log('\n── redemption stage ──');

  // A token we know the plaintext of, so the rest of the flow can be exercised.
  const mint = async (opts = {}) => {
    const tok = crypto.randomBytes(32).toString('hex');
    await q(
      `INSERT INTO password_resets (user_id, token_hash, expires_at, created_at)
       VALUES ($1,$2, to_char(now() + ($3 || ' minutes')::interval,'YYYY-MM-DD HH24:MI:SS'),
               to_char(now(),'YYYY-MM-DD HH24:MI:SS'))`,
      [uid, sha256(tok), String(opts.ttl == null ? 30 : opts.ttl)]
    );
    return tok;
  };

  check('garbage token rejected', (await get('/api/auth/reset-password/not-a-token')).status === 400);
  check('well-formed but unknown token rejected',
    (await get('/api/auth/reset-password/' + 'a'.repeat(64))).status === 400);

  const expired = await mint({ ttl: -1 });
  check('expired link rejected on validate', (await get('/api/auth/reset-password/' + expired)).status === 400);
  check('expired link rejected on submit',
    (await post('/api/auth/reset-password', { token: expired, new_password: NEW_PW })).status === 400);

  const tok = await mint();
  const valid = await get('/api/auth/reset-password/' + tok);
  check('live link validates', valid.status === 200 && valid.body.valid === true, JSON.stringify(valid));
  check('validate echoes the account it belongs to', valid.body.email === EMAIL, JSON.stringify(valid.body));

  // These assert the MESSAGE, not just the 400 — an invalid token also answers
  // 400, so a status-only check would pass even if the token were being
  // rejected before the password was ever examined.
  const rejects = async (label, pw, wants) => {
    const res = await post('/api/auth/reset-password', { token: tok, new_password: pw });
    check(label, res.status === 400 && new RegExp(wants, 'i').test(res.body.error || ''),
      `${res.status} ${JSON.stringify(res.body)}`);
  };
  await rejects('short password rejected on its length', 'Ab1', 'at least 8 characters');
  await rejects('letters-only password rejected', 'abcdefghij', 'letter and one number');
  await rejects('default password rejected', 'User@123', 'default password');
  await rejects('reusing the current password rejected', OLD_PW, 'must be different');
  check('a rejected attempt does NOT burn the link',
    (await get('/api/auth/reset-password/' + tok)).status === 200);

  // Lock the account first, so we can prove a completed reset clears the lockout.
  await q(`UPDATE users SET failed_attempts=5, locked_until=to_char(now() + interval '15 minutes','YYYY-MM-DD HH24:MI:SS'),
           must_change_password=1 WHERE id=$1`, [uid]);

  const done = await post('/api/auth/reset-password', { token: tok, new_password: NEW_PW });
  check('valid reset succeeds', done.status === 200, JSON.stringify(done));

  const u = (await q('SELECT * FROM users WHERE id=$1', [uid]))[0];
  check('new password is stored (and bcrypted)', bcrypt.compareSync(NEW_PW, u.password_hash));
  check('old password no longer matches', !bcrypt.compareSync(OLD_PW, u.password_hash));
  check('lockout cleared by the reset', Number(u.failed_attempts) === 0 && !u.locked_until,
    `failed_attempts=${u.failed_attempts} locked_until=${u.locked_until}`);
  check('forced-change flag cleared', Number(u.must_change_password) === 0, `= ${u.must_change_password}`);

  check('link is single use — second attempt rejected',
    (await post('/api/auth/reset-password', { token: tok, new_password: 'Another789' })).status === 400);
  check('used link no longer validates', (await get('/api/auth/reset-password/' + tok)).status === 400);

  const usedRow = (await q('SELECT * FROM password_resets WHERE token_hash=$1', [sha256(tok)]))[0];
  check('used link kept as an audit record, not deleted', !!usedRow && !!usedRow.used_at);

  console.log('\n── login with the new password ──');
  const goodLogin = await post('/api/auth/login', { email: EMAIL, password: NEW_PW });
  check('can sign in with the new password', goodLogin.status === 200 && !!goodLogin.body.token,
    JSON.stringify(goodLogin.body));
  const badLogin = await post('/api/auth/login', { email: EMAIL, password: OLD_PW });
  check('cannot sign in with the old password', badLogin.status === 401, JSON.stringify(badLogin.body));

  console.log('\n── inactive accounts ──');
  await q("UPDATE users SET status='inactive' WHERE id=$1", [uid]);
  await q('DELETE FROM password_resets WHERE user_id=$1', [uid]);
  const inactive = await post('/api/auth/forgot-password', { email: EMAIL });
  check('inactive account gets no link (must go through an admin)',
    inactive.status === 200 && (await rows()).length === 0);

  // cleanup
  await q('DELETE FROM password_resets WHERE user_id=$1', [uid]);
  await q('DELETE FROM users WHERE id=$1', [uid]);
  await db.end();

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS ERROR', e); process.exit(1); });

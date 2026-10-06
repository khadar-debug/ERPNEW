#!/usr/bin/env node
/**
 * The email settings have ONE source: the server environment. This checks that the
 * Settings page shows those values, that its Test button logs in with them, and that
 * nothing writes a database copy back. It also checks that GET /settings/key/:key no
 * longer hands out credentials.
 *
 * Why this exists: app_settings used to hold a second copy of the email settings. The
 * Settings page showed, saved and tested that copy, while every real send used the
 * environment. The copy kept a dead password for weeks, and the page could report a
 * working connection while every real send failed. Separately, /settings/key/:key was
 * public and returned any app_settings value verbatim, passwords included.
 *
 * Runs against a SCRATCH database and a server booted on its own port, with EMAIL_*
 * pointing at the fake SMTP server this script starts. Never production; guarded below.
 *
 *   docker run -d --rm --name erp-email-test-pg -e POSTGRES_PASSWORD=testpw \
 *     -e POSTGRES_DB=erp_email_test -p 127.0.0.1:5434:5432 postgres:16
 *   DB_HOST=127.0.0.1 DB_PORT=5434 DB_NAME=erp_email_test DB_USER=postgres DB_PASSWORD=testpw \
 *   DB_SSL=false PORT=3998 JWT_SECRET=<32+ random chars> \
 *   EMAIL_HOST=127.0.0.1 EMAIL_PORT=2526 EMAIL_USER=env-sender@example.test \
 *   EMAIL_PASS=env-pass EMAIL_FROM_NAME='Env Name' node backend/server.js
 *   node scripts/test-email-settings-source.js      # on a FRESH database: check 1 needs it
 */

const net = require('net');
const bcrypt = require('bcryptjs');
const { Client } = require('pg');

const BASE = process.env.TEST_BASE || 'http://localhost:3998';
const SMTP_PORT = Number(process.env.FAKE_SMTP_PORT || 2526);
const ENV_USER = 'env-sender@example.test', ENV_PASS = 'env-pass';
const DB = {
  host: process.env.TEST_DB_HOST || '127.0.0.1',
  port: Number(process.env.TEST_DB_PORT || 5434),
  database: process.env.TEST_DB_NAME || 'erp_email_test',
  user: process.env.TEST_DB_USER || 'postgres',
  password: process.env.TEST_DB_PASSWORD || 'testpw',
  ssl: false,
};
if (!['127.0.0.1', 'localhost'].includes(DB.host)) {
  console.error('Refusing to run: TEST_DB_HOST must be a local scratch database.');
  process.exit(2);
}

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (detail !== undefined ? '\n      ' + JSON.stringify(detail) : '')); }
}

// ── Fake SMTP server: records who logged in, accepts only the environment's account ──
const logins = [];
let rejectAll = false;
const smtp = net.createServer(sock => {
  sock.write('220 fake ESMTP\r\n');
  let buf = '', awaitingPlain = false;
  const login = b64 => {
    const [, user, pw] = Buffer.from(b64, 'base64').toString().split('\0');
    logins.push(user);
    sock.write(!rejectAll && user === ENV_USER && pw === ENV_PASS ? '235 ok\r\n' : '535 5.7.8 bad credentials\r\n');
  };
  sock.on('data', d => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (awaitingPlain) { awaitingPlain = false; login(line); }
      else if (/^(EHLO|HELO)/i.test(line)) sock.write('250-fake\r\n250 AUTH PLAIN\r\n');
      else if (/^AUTH PLAIN/i.test(line)) {
        const b64 = line.split(' ')[2];
        if (b64) login(b64); else { awaitingPlain = true; sock.write('334 \r\n'); }
      }
      else if (/^QUIT/i.test(line)) { sock.write('221 bye\r\n'); sock.end(); }
      else sock.write('250 ok\r\n');
    }
  });
  sock.on('error', () => {});
});

async function call(method, path, body, token) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch (e) {}
  return { status: res.status, body: json };
}

(async () => {
  await new Promise(r => smtp.listen(SMTP_PORT, '127.0.0.1', r));
  const pg = new Client(DB);
  await pg.connect();
  const setting = async k => {
    const r = await pg.query('SELECT value FROM app_settings WHERE key=$1', [k]);
    return r.rows[0] ? r.rows[0].value : undefined;
  };

  // 1. Startup no longer copies the environment's email settings into the database.
  const copied = await pg.query("SELECT key FROM app_settings WHERE key LIKE 'EMAIL_%'");
  check('startup does not copy EMAIL_* into app_settings', copied.rows.length === 0, copied.rows);

  // The drift that caused the outage: a stale copy in the database.
  const stale = { EMAIL_HOST: 'stale.example.test', EMAIL_PORT: '25', EMAIL_USER: 'stale-db@example.test',
    EMAIL_PASS: 'stale-db-pass', EMAIL_FROM_NAME: 'Stale Name', RAZORPAY_KEY_SECRET: 'rzp-secret-value' };
  for (const [k, v] of Object.entries(stale)) {
    await pg.query(`INSERT INTO app_settings (key,value,updated_at) VALUES ($1,$2,'2026-01-01 00:00:00')
                    ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [k, v]);
  }

  // Login writes these, but nothing in initDb creates them (the live database gained them
  // by hand), so a fresh scratch database needs them added before anyone can sign in.
  await pg.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login TEXT,
                  ADD COLUMN IF NOT EXISTS failed_attempts INTEGER DEFAULT 0,
                  ADD COLUMN IF NOT EXISTS locked_until TEXT`);
  await pg.query(`INSERT INTO users (name,email,password_hash,role) VALUES ('Email Test Admin','email-test-admin@example.test',$1,'admin')
                  ON CONFLICT (email) DO NOTHING`, [bcrypt.hashSync('Admin@12345', 10)]);
  const loginRes = await call('POST', '/api/auth/login', { email: 'email-test-admin@example.test', password: 'Admin@12345' });
  const token = loginRes.body && loginRes.body.token;
  check('admin can log in', !!token, loginRes);
  if (!token) return finish(pg);

  // 2. The Settings page shows what the ERP really sends with.
  const g = await call('GET', '/api/settings/integrations', null, token);
  const s = (g.body && g.body.settings) || {};
  check('page shows the environment user, not the stale copy', s.EMAIL_USER === ENV_USER, s.EMAIL_USER);
  check('page shows the environment host and port', s.EMAIL_HOST === '127.0.0.1' && s.EMAIL_PORT === String(SMTP_PORT), [s.EMAIL_HOST, s.EMAIL_PORT]);
  check('page shows the environment From Name', s.EMAIL_FROM_NAME === 'Env Name', s.EMAIL_FROM_NAME);
  check('password is shown as set, with no characters revealed', s.EMAIL_PASS === '••••••••', s.EMAIL_PASS);
  check('email status reflects the environment', g.body && g.body.status && g.body.status.email === true, g.body && g.body.status);
  check('response names the env-managed keys', Array.isArray(g.body && g.body.env_managed) && g.body.env_managed.includes('EMAIL_PASS'));

  // 3. Test logs in with the environment's account, the one real sends use.
  logins.length = 0;
  const t = await call('POST', '/api/settings/integrations/test/email', {}, token);
  check('test passes', t.status === 200 && t.body && t.body.success === true, t);
  check('test signed in as the environment user', logins.length === 1 && logins[0] === ENV_USER, logins);
  check('test message names the account', t.body && String(t.body.message).includes(ENV_USER), t.body);

  rejectAll = true;
  const tf = await call('POST', '/api/settings/integrations/test/email', {}, token);
  rejectAll = false;
  check('a refused login fails the test with the server reason', tf.status === 400 && /bad credentials/.test(tf.body && tf.body.error), tf);

  // 4. Saving email keys is refused, and never touches the database.
  const p1 = await call('PUT', '/api/settings/integrations', { EMAIL_USER: 'new@example.test', EMAIL_PASS: 'new-pass' }, token);
  check('PUT with only email keys is refused, saying where they live', p1.status === 400 && /\.env/.test(p1.body && p1.body.error), p1);
  check('...and the database copy is untouched', await setting('EMAIL_PASS') === 'stale-db-pass');

  const p2 = await call('PUT', '/api/settings/integrations', { WATI_API_URL: 'http://wati.example.test', EMAIL_PASS: 'mixed-pass' }, token);
  check('PUT mixing keys saves the others', p2.status === 200 && await setting('WATI_API_URL') === 'http://wati.example.test', p2);
  check('...but not the email key', await setting('EMAIL_PASS') === 'stale-db-pass');

  const p3 = await call('POST', '/api/settings/integrations', { SMS_PROVIDER: 'test-sms', EMAIL_PASS: 'post-pass' }, token);
  check('POST /integrations saves non-email keys', p3.status === 200 && await setting('SMS_PROVIDER') === 'test-sms', p3);
  check('...and skips email keys', await setting('EMAIL_PASS') === 'stale-db-pass');

  const p4 = await call('POST', '/api/settings/key/EMAIL_PASS', { value: 'key-pass' }, token);
  check('POST /key/EMAIL_PASS is refused', p4.status === 400 && await setting('EMAIL_PASS') === 'stale-db-pass', p4);

  // After all of that, the test still logs in with the environment's account.
  logins.length = 0;
  await call('POST', '/api/settings/integrations/test/email', {}, token);
  check('saving other integrations does not change the account used', logins[0] === ENV_USER, logins);

  // 5. /settings/key/:key no longer hands out credentials.
  const anon = await call('GET', '/api/settings/key/syllabus_version');
  check('GET /key/:key needs a login', anon.status === 401, anon);
  const anonSecret = await call('GET', '/api/settings/key/EMAIL_PASS');
  check('GET /key/EMAIL_PASS without login does not return the password', anonSecret.status === 401 && JSON.stringify(anonSecret.body).indexOf('stale-db-pass') < 0, anonSecret);
  const adminPlain = await call('GET', '/api/settings/key/WATI_API_URL', null, token);
  check('admin can still read a non-secret key', adminPlain.status === 200 && adminPlain.body.value === 'http://wati.example.test', adminPlain);
  for (const k of ['EMAIL_PASS', 'EMAIL_USER', 'RAZORPAY_KEY_SECRET', 'WATI_API_TOKEN', 'EXOTEL_API_KEY', 'EXTERNAL_TICKET_API_KEY']) {
    const r = await call('GET', '/api/settings/key/' + k, null, token);
    check('admin cannot read ' + k + ' through /key', r.status === 403, r);
  }

  return finish(pg);
})().catch(e => { console.error(e); process.exit(1); });

async function finish(pg) {
  await pg.end();
  smtp.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

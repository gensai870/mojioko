// ログインの確認。実行: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const JOB = 'j'.repeat(40);
Object.assign(process.env, { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 's'.repeat(32), SUPABASE_DB_URL: 'postgres://x', JOB_SHARED_SECRET: JOB, GOOGLE_DRIVE_FOLDER_ID: 'folder', GOOGLE_DRIVE_UPLOAD_FOLDER_ID: 'up', LOGIN_ALLOWED: 'ok@example.jp' });
const { server, fake, apiFiles } = require('./server');
const { isAllowed } = require('../lib/auth');

let base;
test.before(() => new Promise((r) => server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; r(); })));
test.after(() => server.close());

const call = (p, o = {}) => fetch(base + p, { redirect: 'manual', ...o });
const cookies = (res) => Object.fromEntries(res.headers.getSetCookie().map((c) => { const [k, ...v] = c.split(';')[0].split('='); return [k, v.join('=')]; }));
const jar = (o) => ({ cookie: Object.entries(o).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ') });
async function login(who = { email: 'ok@example.jp', email_verified: true }, code = 'c1') {
  fake.who = who;
  const start = await call('/api/auth/login');
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const back = await call(`/api/drive/oauth2callback?code=${code}&state=${state}`, { headers: jar(cookies(start)) });
  return { start, state, back, session: cookies(back) };
}

const DRIVE = ['status', 'auth-url', 'disconnect', 'list', 'text', 'download', 'folder-name', 'upload-text', 'update-text', 'dispatch', 'runstatus', 'cancel'];
test('ログインなしでは、どのAPIもDB・Driveに触れる前に断る', async () => {
  const paths = [...DRIVE.map((a) => `/api/drive/${a}?fileId=x&folderId=x`), '/api/drive/job-token/', '/api/drive/job%2Dtoken', '/api/drive/unknown'];
  for (const f of apiFiles) {
    if (/^(auth|cron)\/|^drive\//.test(f)) continue;
    paths.push(`/api/${f.replace(/(\/index)?\.js$/, '').replace(/\[\w+\]/, 'abc')}`); // 新しく足したAPIも、ここで自動的に対象になる
  }
  assert.ok(paths.includes('/api/chat') && paths.includes('/api/whisper') && paths.includes('/api/history') && paths.includes('/api/history/abc'));
  fake.sql.length = fake.driveCalls.length = 0;
  for (const p of paths) for (const method of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE']) {
    const r = await call(p, { method, headers: { 'x-groq-key': 'k', 'x-grok-key': 'k', 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });
    assert.ok([401, 404].includes(r.status), `${method} ${p} → ${r.status}`);
    if (r.status === 401) assert.equal(r.headers.get('x-login-required'), '1');
    else assert.match(p, /job-token\/$/); // ルートに当たらない形
  }
  assert.equal(fake.sql.length + fake.driveCalls.length, 0);
});

test('許可した人はログインでき、Drive連携のトークンは書き換わらない', async () => {
  fake.sql.length = 0;
  const { start, back, session } = await login();
  const u = new URL(start.headers.get('location'));
  assert.equal(u.searchParams.get('scope'), 'openid email');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://mojioko.vercel.app/api/drive/oauth2callback');
  assert.equal(back.status, 302);
  assert.equal(back.headers.get('location'), '/');
  assert.ok(!fake.sql.some((q) => /INSERT INTO drive_tokens/.test(q.sql)));
  assert.match(back.headers.getSetCookie().find((c) => c.startsWith('__Host-mojioko_session')), /HttpOnly; Secure; SameSite=Lax$/);
  const h = jar(session);
  assert.equal((await (await call('/api/auth/me', { headers: h })).json()).email, 'ok@example.jp');
  for (const p of ['/api/drive/status', '/api/drive/list', '/api/drive/text?fileId=x', '/api/drive/download?fileId=x', '/api/history/abc', '/api/history?uniqueTitle=1&title=t&fileName=f']) {
    assert.equal((await call(p, { headers: h })).status, 200, p);
  }
  const post = (p, b) => call(p, { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: JSON.stringify(b) });
  assert.equal((await post('/api/history', { fullText: 't', sourceType: 'drive', sourceKey: 'drive:x' })).status, 200);
  assert.equal((await post('/api/drive/upload-text', { content: 'c' })).status, 200);
  assert.equal((await post('/api/drive/update-text', { fileId: 'x', content: 'c' })).status, 200);
  assert.equal((await call('/api/history/abc', { method: 'PATCH', headers: h, body: '{"title":"t"}' })).status, 200);
  assert.equal((await post('/api/chat', {})).status, 400); // キーが無いという、いつもの答え
  const out = cookies(await call('/api/auth/logout', { method: 'POST', headers: h }));
  assert.equal(out['__Host-mojioko_session'], '');
});

test('許可していない人・確認できないアドレスは入れない', async () => {
  for (const who of [{ email: 'ng@example.jp', email_verified: true }, { email: 'ok@example.jp', email_verified: false }, { email_verified: true }]) {
    const { back, session } = await login(who);
    assert.equal(back.status, 403);
    assert.ok(!session['__Host-mojioko_session']);
  }
  const x = await login({ email: '<b>@x.jp', email_verified: true });
  assert.ok(!(await x.back.text()).includes('<b>'));
});

test('印(state)が無い・違う・使い回しの手続きは受け付けない', async () => {
  assert.equal((await call('/api/drive/oauth2callback?code=c')).status, 400);
  const a = await login();
  assert.equal((await call('/api/drive/oauth2callback?code=c&state=zzz', { headers: jar(cookies(a.start)) })).status, 400);
  const oauth = cookies(a.start)['__Host-mojioko_oauth'];
  assert.equal((await call('/api/auth/me', { headers: jar({ '__Host-mojioko_session': oauth }) })).status, 401);
  assert.equal((await login(undefined, 'bad')).back.status, 400);
});

test('偽造・改ざん・期限切れ・許可を外した人のクッキーは無効', async () => {
  const s = (await login()).session['__Host-mojioko_session'];
  const me = (v) => call('/api/auth/me', { headers: jar({ '__Host-mojioko_session': v }) }).then((r) => r.status);
  assert.equal(await me(s), 200);
  const [body, mac] = s.split('.');
  const other = Buffer.from(JSON.stringify({ email: 'ok@example.jp', exp: Date.now() + 1e9 })).toString('base64url');
  for (const v of [`${other}.${mac}`, body, `${body}.`, `${body}.${mac}.x`, 'x', `${body}.${crypto.randomBytes(32).toString('base64url')}`]) assert.equal(await me(v), 401);
  const now = Date.now;
  Date.now = () => now() + 31 * 86400e3; try { assert.equal(await me(s), 401); } finally { Date.now = now; }
  process.env.LOGIN_ALLOWED = 'someone@example.jp'; try { assert.equal(await me(s), 401); } finally { process.env.LOGIN_ALLOWED = 'ok@example.jp'; }
  Date.now = () => now() + 2 * 86400e3; // 1日以上たったら、期限を延ばす
  try { assert.ok(cookies(await call('/api/auth/me', { headers: jar({ '__Host-mojioko_session': s }) }))['__Host-mojioko_session']); } finally { Date.now = now; }
  const secret = process.env.GOOGLE_CLIENT_SECRET;
  process.env.GOOGLE_CLIENT_SECRET = ''; try { assert.equal(await me(s), 401); } finally { process.env.GOOGLE_CLIENT_SECRET = secret; }
});

test('Drive連携のつなぎ替えは、ログイン中の人だけ', async () => {
  const { session } = await login();
  const start = await call('/api/drive/auth-url', { headers: jar(session) });
  const state = new URL((await start.json()).url).searchParams.get('state');
  const p = `/api/drive/oauth2callback?code=d1&state=${state}`;
  fake.sql.length = 0;
  assert.equal((await call(p, { headers: jar(cookies(start)) })).status, 401);
  assert.ok(!fake.sql.some((q) => /INSERT INTO drive_tokens/.test(q.sql)));
  assert.equal((await call(p, { headers: jar({ ...session, ...cookies(start) }) })).status, 200);
  assert.ok(fake.sql.some((q) => /INSERT INTO drive_tokens/.test(q.sql) && q.params.includes('rt-d1')));
});

test('毎日の自動処理の口は、合言葉だけで今までどおり動く', async () => {
  const t = (h) => call('/api/drive/job-token', { method: 'POST', headers: h });
  assert.equal((await t({})).status, 401);
  assert.equal((await t({ authorization: 'Bearer wrong' })).status, 401);
  const r = await t({ authorization: `Bearer ${JOB}` });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).accessToken, 'short-lived');
  assert.equal((await call('/api/cron/keepalive')).status, 200);
});

test('許可の書き方', () => {
  const env = (v, email, hd) => { process.env.LOGIN_ALLOWED = v; try { return isAllowed(email, hd); } finally { process.env.LOGIN_ALLOWED = 'ok@example.jp'; } };
  assert.ok(env('@example.jp', 'a@example.jp', 'example.jp'));
  assert.ok(!env('@example.jp', 'a@example.jp', '')); // 組織のアカウントでないもの
  assert.ok(!env('@example.jp', 'a@evil-example.jp', 'evil-example.jp'));
  assert.ok(!env('@example.jp', 'a@example.jp.evil.com', 'example.jp'));
  assert.ok(env(`x@y.jp, sha256:${crypto.createHash('sha256').update('b@example.jp').digest('hex')}`, 'B@example.jp', ''));
  assert.ok(!env('', 'ok@example.jp', 'example.jp')); // 指定が無ければ誰も入れない
});

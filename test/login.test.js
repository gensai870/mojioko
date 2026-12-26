// ログインの確認。実行: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const JOB = 'j'.repeat(40);
const PASS = 'test-only-correct-horse';
Object.assign(process.env, { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 's'.repeat(32), SUPABASE_DB_URL: 'postgres://x', JOB_SHARED_SECRET: JOB, GOOGLE_DRIVE_FOLDER_ID: 'folder', GOOGLE_DRIVE_UPLOAD_FOLDER_ID: 'up', LOGIN_PASSWORD: PASS });
const { server, fake, apiFiles } = require('./server');

let base;
test.before(() => new Promise((r) => server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; r(); })));
test.after(() => server.close());
test.beforeEach(() => { fake.tries.clear(); fake.sql.length = fake.driveCalls.length = 0; });

const SESSION = '__Host-mojioko_session';
const call = (p, o = {}) => fetch(base + p, { redirect: 'manual', ...o });
const cookies = (res) => Object.fromEntries(res.headers.getSetCookie().map((c) => { const [k, ...v] = c.split(';')[0].split('='); return [k, v.join('=')]; }));
const jar = (o) => ({ cookie: Object.entries(o).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ') });
const tryPass = (password, ip = '203.0.113.1', headers = {}, remember = true) => call('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-vercel-forwarded-for': ip, ...headers }, body: JSON.stringify({ password, remember }) });
const login = async (remember = true) => { const r = await tryPass(PASS, undefined, {}, remember); assert.equal(r.status, 200); return cookies(r)[SESSION]; };
const me = (v) => call('/api/auth/me', { headers: jar({ [SESSION]: v }) }).then((r) => r.status);
async function withEnv(vars, fn) {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return await fn(); } finally { for (const k in old) if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; }
}

const DRIVE = ['status', 'auth-url', 'disconnect', 'list', 'text', 'download', 'folder-name', 'upload-text', 'update-text', 'dispatch', 'runstatus', 'cancel'];
async function allRefused(headers = {}) {
  const paths = [...DRIVE.map((a) => `/api/drive/${a}?fileId=x&folderId=x`), '/api/drive/job-token/', '/api/drive/job%2Dtoken', '/api/drive/unknown'];
  for (const f of apiFiles) {
    if (/^(auth|cron|drive)\//.test(f)) continue;
    paths.push(`/api/${f.replace(/(\/index)?\.js$/, '').replace(/\[\w+\]/, 'abc')}`); // 新しく足したAPIも、ここで自動的に対象になる
  }
  assert.ok(['/api/chat', '/api/whisper', '/api/history', '/api/history/abc'].every((p) => paths.includes(p)));
  for (const p of paths) for (const method of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE']) {
    const r = await call(p, { method, headers: { 'x-groq-key': 'k', 'x-grok-key': 'k', 'content-type': 'application/json', ...headers }, body: method === 'GET' ? undefined : '{}' });
    if (p.endsWith('job-token/')) { assert.ok([401, 404].includes(r.status)); continue; }
    assert.equal(r.status, 401, `${method} ${p}`);
    assert.equal(r.headers.get('x-login-required'), '1');
  }
  assert.equal(fake.sql.length + fake.driveCalls.length, 0);
}
test('ログインなしでは、どのAPIもDB・Driveに触れる前に断る', () => allRefused());

test('パスワードが未設定・空・短いときは、誰も入れない', async () => {
  const s = await login();
  for (const v of ['', '   ', '\n', 'short', 'elevenchars']) await withEnv({ LOGIN_PASSWORD: v }, async () => {
    for (const p of [v || 'x', PASS]) assert.equal((await tryPass(p)).status, 503);
    const m = await (await call('/api/auth/me')).json();
    assert.equal(m.ready, false);
    assert.match(m.reason, v.trim() ? /12文字より短い/ : /見つかりません/);
    assert.ok(!v.trim() || !JSON.stringify(m).includes(v.trim()));
    fake.sql.length = 0;
    await allRefused(jar({ [SESSION]: s }));
  });
  await withEnv({ GOOGLE_CLIENT_SECRET: '' }, async () => assert.equal((await tryPass(PASS)).status, 503));
});

test('正しいパスワードで入れて、今までの機能が動く', async () => {
  const r = await tryPass(PASS);
  assert.match(r.headers.getSetCookie()[0], /^__Host-mojioko_session=.*; Path=\/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax$/);
  const h = jar(cookies(r));
  for (const p of ['/api/auth/me', '/api/drive/status', '/api/drive/list', '/api/drive/text?fileId=x', '/api/drive/download?fileId=x', '/api/history/abc', '/api/history?uniqueTitle=1&title=t&fileName=f']) {
    assert.equal((await call(p, { headers: h })).status, 200, p);
  }
  const post = (p, b) => call(p, { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: JSON.stringify(b) });
  assert.equal((await post('/api/history', { fullText: 't', sourceType: 'drive', sourceKey: 'drive:x' })).status, 200);
  assert.equal((await post('/api/drive/upload-text', { content: 'c' })).status, 200);
  assert.equal((await post('/api/drive/update-text', { fileId: 'x', content: 'c' })).status, 200);
  assert.equal((await call('/api/history/abc', { method: 'PATCH', headers: h, body: '{"title":"t"}' })).status, 200);
  assert.equal((await post('/api/chat', {})).status, 400); // キーが無いという、いつもの答え
  assert.equal(cookies(await call('/api/auth/logout', { method: 'POST', headers: h }))[SESSION], '');
  await withEnv({ LOGIN_PASSWORD: `${PASS}\n` }, async () => assert.equal((await tryPass(PASS)).status, 200)); // 設定欄で混ざる改行
});

test('記憶しないときは、短く終わり、延長もしない', async () => {
  const r = await tryPass(PASS, undefined, {}, false);
  assert.match(r.headers.getSetCookie()[0], /; Path=\/; HttpOnly; Secure; SameSite=Lax$/); // Max-Ageなし=ブラウザを閉じるまで
  const s = cookies(r)[SESSION];
  assert.equal(await me(s), 200);
  assert.ok(!Buffer.from(s.split('.')[0], 'base64url').toString().includes(PASS));
  const now = Date.now;
  Date.now = () => now() + 11 * 3600e3;
  try { const m = await call('/api/auth/me', { headers: jar({ [SESSION]: s }) }); assert.equal(m.status, 200); assert.equal(m.headers.getSetCookie().length, 0); } finally { Date.now = now; }
  Date.now = () => now() + 13 * 3600e3; try { assert.equal(await me(s), 401); } finally { Date.now = now; }
  for (const v of [undefined, 'true', 1]) assert.ok(!(await tryPass(PASS, undefined, {}, v ?? null)).headers.getSetCookie()[0].includes('Max-Age'));
});

test('違うパスワード・形の違う送信は断る', async () => {
  for (const p of [`${PASS}x`, PASS.toUpperCase(), 'x']) {
    const r = await tryPass(p);
    assert.equal(r.status, 401);
    assert.equal(r.headers.getSetCookie().length, 0);
    assert.ok(!(await r.text()).includes(PASS));
  }
  for (const body of ['', '{', '[]', 'null', '{"password":{}}', '{"password":["a"]}', JSON.stringify({ password: 'x'.repeat(9000) })]) {
    assert.equal((await call('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body })).status, 400);
  }
  assert.equal((await call('/api/auth/login', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ password: PASS }) })).status, 400);
  assert.equal((await call('/api/auth/login?password=x')).status, 404);
});

test('間違いが続くと止める。正しいパスワードでも待つ。ほかの接続元には影響しない', async () => {
  for (let i = 0; i < 8; i++) assert.equal((await tryPass(`wrong-${i}`)).status, 401);
  const r = await tryPass(PASS);
  assert.equal(r.status, 429);
  assert.ok(Number(r.headers.get('retry-after')) > 0);
  assert.equal((await tryPass(PASS, '203.0.113.9')).status, 200);
  const now = Date.now;
  Date.now = () => now() + 16 * 60e3; try { assert.equal((await tryPass(PASS)).status, 200); } finally { Date.now = now; }
  fake.tries.clear(); // 同じIPv6回線の中でアドレスを変えても、まとめて数える
  for (let i = 0; i < 8; i++) await tryPass('wrong', `2001:db8:1:2:${i}::1`);
  assert.equal((await tryPass(PASS, '2001:0db8:1:2::abcd')).status, 429);
  assert.equal((await tryPass(PASS, '2001:db8:1:3::1')).status, 200);
  fake.tries.clear(); // 接続元を変えながらの総当たり
  const all = await Promise.all(Array.from({ length: 260 }, (_, i) => tryPass('wrong', `198.51.${i >> 8}.${i & 255}`).then((x) => x.status)));
  assert.equal(all.filter((x) => x === 401).length, 200);
  assert.ok(![...fake.tries.keys()].some((k) => k.includes('198.51')));
});

test('DBが使えないときは入れない', async () => {
  fake.dbDown = true;
  try { assert.equal((await tryPass(PASS)).status, 503); } finally { fake.dbDown = false; }
  assert.equal((await tryPass(PASS)).status, 200); // 直れば入れる
});

test('偽造・改ざん・期限切れ・パスワード変更後のクッキーは無効', async () => {
  const s = await login();
  assert.equal(await me(s), 200);
  const [body, mac] = s.split('.');
  const other = Buffer.from(JSON.stringify({ iat: Date.now(), exp: Date.now() + 1e12 })).toString('base64url');
  for (const v of [`${other}.${mac}`, body, `${body}.`, `${body}.${mac}.x`, 'x', `${body}.${crypto.randomBytes(32).toString('base64url')}`]) assert.equal(await me(v), 401);
  const now = Date.now;
  Date.now = () => now() + 31 * 86400e3; try { assert.equal(await me(s), 401); } finally { Date.now = now; }
  Date.now = () => now() + 2 * 86400e3; // 1日以上たったら、期限を延ばす
  try { assert.ok(cookies(await call('/api/auth/me', { headers: jar({ [SESSION]: s }) }))[SESSION]); } finally { Date.now = now; }
  await withEnv({ LOGIN_PASSWORD: 'another-long-password' }, async () => assert.equal(await me(s), 401));
  assert.equal(await me(s), 200);
});

test('Drive連携のつなぎ替えは、ログイン中の人が始めたものだけ', async () => {
  const session = { [SESSION]: await login() };
  const start = await call('/api/drive/auth-url', { headers: jar(session) });
  const state = new URL((await start.json()).url).searchParams.get('state');
  const oauth = cookies(start);
  const back = (q, c) => call(`/api/drive/oauth2callback?${q}`, { headers: jar(c) }).then((r) => r.status);
  const saved = () => fake.sql.some((q) => /INSERT INTO drive_tokens/.test(q.sql));
  assert.equal(await back('code=d1', {}), 401);
  assert.equal(await back(`code=d1&state=${state}`, oauth), 401);
  assert.equal(await back(`code=d1&state=${state}`, session), 400);
  assert.equal(await back('code=d1&state=zzz', { ...session, ...oauth }), 400);
  assert.equal(await me(oauth['__Host-mojioko_oauth']), 401); // 手続き用の印は、ログインには使えない
  assert.ok(!saved());
  assert.equal(await back(`code=d1&state=${state}`, { ...session, ...oauth }), 200);
  assert.ok(saved());
});

test('毎日の自動処理の口は、パスワードの設定に関係なく合言葉だけで動く', async () => {
  for (const v of [PASS, '']) await withEnv({ LOGIN_PASSWORD: v }, async () => {
    const t = (h) => call('/api/drive/job-token', { method: 'POST', headers: h });
    assert.equal((await t({})).status, 401);
    assert.equal((await t({ authorization: 'Bearer wrong' })).status, 401);
    const r = await t({ authorization: `Bearer ${JOB}` });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).accessToken, 'short-lived');
    assert.equal((await call('/api/cron/keepalive')).status, 200);
  });
});

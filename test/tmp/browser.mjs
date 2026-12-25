import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
const require = createRequire(process.env.REPO + '/');
Object.assign(process.env, { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 's'.repeat(32), SUPABASE_DB_URL: 'x', GOOGLE_DRIVE_FOLDER_ID: 'folder', GOOGLE_DRIVE_UPLOAD_FOLDER_ID: 'up', LOGIN_ALLOWED: 'ok@example.jp' });
const { server, fake } = require('./test/server.js');
await new Promise((r) => server.listen(3999, '127.0.0.1', r));
const O = 'https://mojioko.vercel.app';
const go = (to) => ({ status: 200, contentType: 'text/html', body: `<script>location.replace(${JSON.stringify(to)})</script>` }); // 横取りした応答では302の続きを横取りできないため
const ctx = await (await chromium.launch({ channel: 'chrome' })).newContext();
// 本番と同じアドレスで、手元のサーバーを開く(クッキーは https として扱われる)
await ctx.route('**/*', async (route) => {
  const r = route.request(); const u = new URL(r.url());
  if (u.hostname === 'accounts.google.com') return route.fulfill(go(`${O}/api/drive/oauth2callback?code=c1&state=${u.searchParams.get('state')}`));
  if (u.origin !== O) return route.abort();
  const res = await fetch(`http://127.0.0.1:3999${u.pathname}${u.search}`, { method: r.method(), headers: await r.allHeaders(), body: r.postDataBuffer() || undefined, redirect: 'manual' });
  const headers = Object.fromEntries(res.headers); const sc = res.headers.getSetCookie(); if (sc.length) headers['set-cookie'] = sc.join('\n');
  if (res.status === 302) return route.fulfill({ ...go(new URL(headers.location, O).href), headers: { 'content-type': 'text/html', ...(sc.length ? { 'set-cookie': sc.join('\n') } : {}) } });
  return route.fulfill({ status: res.status, headers, body: Buffer.from(await res.arrayBuffer()) });
});
ctx.setDefaultTimeout(8000);
const page = await ctx.newPage();
page.on('pageerror', (e) => { console.log('pageerror', e.message); process.exitCode = 1; });
await page.goto(O + '/');
await page.waitForSelector('.login-overlay');
await page.screenshot({ path: 'out-login.jpg', type: 'jpeg', quality: 45 });
fake.who = { email: 'ng@example.jp', email_verified: true };
await page.click('.login-btn'); await page.waitForURL('**/oauth2callback**');
console.log('NG:', await page.innerText('body')); await page.screenshot({ path: 'out-denied.jpg', type: 'jpeg', quality: 45 });
await page.click('a'); await page.waitForSelector('.login-overlay');
fake.who = { email: 'ok@example.jp', email_verified: true };
await page.click('.login-btn'); await page.waitForURL(O + '/');
await page.waitForSelector('#loginUser');
await page.waitForFunction(() => /連携済み/.test(document.querySelector('#driveStatusText').textContent));
assert.equal(await page.locator('.login-overlay').count(), 0);
await page.screenshot({ path: 'out-in.jpg', type: 'jpeg', quality: 45 });
await page.setViewportSize({ width: 375, height: 700 }); await page.screenshot({ path: 'out-in-phone.jpg', type: 'jpeg', quality: 45 }); await page.setViewportSize({ width: 1280, height: 720 });
// 途中で期限が切れた: 入力を残したまま案内 → 別タブでログイン → 戻ると消える
await page.evaluate(() => { document.querySelector('#resultText').value = '作業中'; });
await ctx.clearCookies(); await page.evaluate(() => refreshDriveStatus());
await page.waitForSelector('.login-overlay');
const [tab] = await Promise.all([ctx.waitForEvent('page'), page.click('.login-btn')]);
await tab.waitForSelector('#loginUser'); await tab.close();
await page.evaluate(() => window.dispatchEvent(new Event('focus')));
await page.waitForFunction(() => !document.querySelector('.login-overlay'));
assert.equal(await page.inputValue('#resultText'), '作業中');
// Drive連携のつなぎ直し
const [pop] = await Promise.all([ctx.waitForEvent('page'), (async () => { await page.evaluate(() => { document.querySelector('#driveConnectBtn').style.display = 'inline-block'; }); await page.click('#driveConnectBtn'); })()]);
await page.waitForTimeout(1500); assert.ok(fake.sql.some((q) => /INSERT INTO drive_tokens/.test(q.sql)));
// ログアウト
await page.click('#loginUser button'); await page.waitForSelector('.login-overlay');
console.log('browser: OK'); const { readFileSync } = await import('node:fs'); for (const f of ['login', 'denied', 'in', 'in-phone']) console.log(`IMG ${f} ${readFileSync(`out-${f}.jpg`).toString('base64')}`); process.exit();

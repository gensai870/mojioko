// 実際のChromeで、https://mojioko.vercel.app の画面(ファイルはリポジトリのもの)から補助アプリを使い、
// 音声が127.0.0.1以外に送られないことを確かめる
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const repo = process.env.REPO;
const p = spawn(path.join(repo, 'out/mojioko-mac'), [], { stdio: 'inherit' });
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'prof-')), { channel: 'chrome', acceptDownloads: true });
let failed = false;
try {
  const page = await ctx.newPage();
  console.log(await page.evaluate(() => navigator.userAgent));
  const sent = [];
  page.on('request', (r) => sent.push({ url: r.url(), method: r.method(), size: r.postDataBuffer()?.length || 0, body: r.postData() || '' }));
  page.on('pageerror', (e) => { console.log('pageerror', e.message); failed = true; });
  await ctx.route((u) => u.hostname !== '127.0.0.1', (route) => {
    const u = new URL(route.request().url());
    if (u.hostname !== 'mojioko.vercel.app') return route.abort();
    if (u.pathname.startsWith('/api/')) {
      const json = u.pathname === '/api/history' && route.request().method() === 'POST' ? { id: 'h1' } : u.searchParams.has('uniqueTitle') ? { title: u.searchParams.get('title') } : u.pathname === '/api/chat' ? { text: 'テスト' } : { configured: true, connected: true, file: { id: 'f1' } };
      return route.fulfill({ json });
    }
    const f = path.join(repo, 'public', u.pathname === '/' ? 'index.html' : u.pathname);
    return fs.existsSync(f) ? route.fulfill({ body: fs.readFileSync(f), contentType: TYPES[path.extname(f)] || 'application/octet-stream' }) : route.fulfill({ status: 404 });
  });
  await page.goto('https://mojioko.vercel.app/');
  await page.selectOption('#optEngine', 'mac');
  // 許可していないとき: 案内が出るだけで、どこにも送らない
  await page.click('#macCheckBtn');
  await page.waitForFunction(() => /接続でき/.test(document.querySelector('#macStatus').textContent), null, { timeout: 70000 });
  console.log('許可前:', await page.textContent('#macStatus'));
  const cdp = await ctx.newCDPSession(page);
  for (const name of ['loopback-network', 'local-network-access']) {
    try { await cdp.send('Browser.setPermission', { origin: 'https://mojioko.vercel.app', permission: { name }, setting: 'granted' }); console.log('granted', name); } catch (e) { console.log('cannot grant', name, e.message.split('\n')[0]); }
  }
  await page.click('#macCheckBtn');
  await page.waitForFunction(() => /接続できました/.test(document.querySelector('#macStatus').textContent), null, { timeout: 30000 });
  console.log(await page.textContent('#macStatus'));
  for (const ext of ['wav', 'm4a', 'mp3', 'ogg', 'webm']) {
    if (!fs.existsSync(path.join(repo, `audio/a.${ext}`))) continue;
    sent.length = 0;
    await page.setInputFiles('#fileInput', path.join(repo, `audio/a.${ext}`));
    await page.click('#startBtn');
    await page.waitForFunction(() => /完了しました\(結果|エラー:/.test(document.querySelector('#terminal').textContent) && !document.querySelector('#startBtn').disabled, null, { timeout: 600000 });
    console.log(`== ${ext}\n` + (await page.innerText('#terminal')));
    console.log(await page.inputValue('#resultText'));
    if (/エラー:/.test(await page.textContent('#terminal'))) failed = true;
    if (!/避難訓練/.test(await page.inputValue('#resultText'))) { console.log('認識結果が違う'); failed = true; }
    const outside = sent.filter((r) => !r.url.startsWith('http://127.0.0.1:47821/') && !r.url.startsWith('blob:') && r.method !== 'GET');
    assert.deepEqual(outside, [], 'Mac以外への送信がない');
    assert.ok(sent.every((r) => r.url.startsWith('http://127.0.0.1:47821/') || r.url.endsWith('/api/drive/status') || r.url.startsWith('blob:')), JSON.stringify(sent.map((r) => r.url)));
    if (await page.isVisible('#resultCloseBtn')) await page.click('#resultCloseBtn');
  }
  // 文章をクラウドに送る設定: 音声は送らず、文章だけ
  await page.fill('#groqKeyInput', 'gsk_test'); await page.dispatchEvent('#groqKeyInput', 'change');
  await page.check('#macSendTextCheckbox');
  sent.length = 0;
  await page.setInputFiles('#fileInput', path.join(repo, 'audio/a.wav'));
  await page.click('#startBtn');
  await page.waitForFunction(() => !document.querySelector('#startBtn').disabled && /完了しました$|エラー:/m.test(document.querySelector('#terminal').innerText), null, { timeout: 600000 });
  const cloud = sent.filter((r) => r.url.startsWith('https://') && r.method !== 'GET');
  console.log('cloud:', cloud.map((r) => `${r.method} ${r.url} ${r.size}B`));
  assert.ok(cloud.every((r) => !r.url.includes('/api/whisper') && !r.body.includes('RIFF') && r.size < 20000));
  // 補助アプリが止まっているとき: ほかのエンジンに送らず、エラーで止まる
  if (await page.isVisible('#resultCloseBtn')) await page.click('#resultCloseBtn');
  p.kill(); await new Promise((r) => setTimeout(r, 1000)); sent.length = 0;
  await page.setInputFiles('#fileInput', path.join(repo, 'audio/a.wav'));
  await page.click('#startBtn');
  await page.waitForFunction(() => /エラー: Macの補助アプリに接続できません/.test(document.querySelector('#terminal').textContent));
  assert.ok(sent.every((r) => r.url.startsWith('http://127.0.0.1') || r.method === 'GET'));
  await page.screenshot({ path: path.join(repo, 'out/mac-mode.png'), fullPage: true });
  console.log(failed ? 'browser: 一部失敗' : 'browser: OK');
} finally { await ctx.close(); p.kill(); }
process.exit(failed ? 1 : 0);

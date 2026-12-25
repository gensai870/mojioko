// 補助アプリの受け口の確認: mojiokoの画面以外からは使えないこと、一時ファイルが残らないこと
import { spawn, execSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const PORT = 47899;
const OK = 'https://mojioko.vercel.app';
const p = spawn(path.join(process.env.REPO, 'out/mojioko-mac-test'), ['--port', String(PORT)], { stdio: 'inherit' });
const call = (method, url, headers = {}, body) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port: PORT, method, path: url, headers: { Host: `127.0.0.1:${PORT}`, ...headers } }, (res) => {
    let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
  });
  r.on('error', reject); r.end(body);
});
try {
  for (let i = 0; i < 50; i++) { try { await call('GET', '/health'); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }
  assert.equal((await call('GET', '/health')).status, 403, 'Originなしは断る');
  for (const o of ['https://evil.example', 'http://mojioko.vercel.app', 'https://mojioko.vercel.app.evil.example', 'null']) {
    const r = await call('GET', '/health', { Origin: o });
    assert.equal(r.status, 403, o); assert.equal(r.headers['access-control-allow-origin'], undefined);
    assert.equal((await call('OPTIONS', '/transcribe', { Origin: o })).status, 403);
  }
  assert.equal((await call('GET', '/health', { Origin: OK, Host: `evil.example:${PORT}` })).status, 403, 'Hostの確認');
  const h = await call('GET', '/health', { Origin: OK });
  assert.equal(h.status, 200); assert.equal(h.headers['access-control-allow-origin'], OK); console.log('health', h.body);
  assert.equal((await call('OPTIONS', '/transcribe', { Origin: OK })).status, 204);
  assert.equal((await call('POST', '/transcribe', { Origin: OK }, 'x')).status, 403, '専用ヘッダーなしは断る');
  assert.equal((await call('POST', '/transcribe?ext=xyz', { Origin: OK, 'X-Mojioko-Mac': '1', 'Content-Length': 5 }, 'hello')).status, 415);
  const wav = fs.readFileSync(path.join(process.env.REPO, 'audio/a.wav'));
  const post = () => call('POST', '/transcribe?lang=ja&ext=wav', { Origin: OK, 'X-Mojioko-Mac': '1', 'Content-Length': wav.length }, wav);
  const [a, b] = await Promise.all([post(), post()]);
  console.log('transcribe', a.status, b.status, '\n' + a.body, b.body);
  assert.deepEqual([a.status, b.status].sort(), [200, 409], '同時に2件は受けない');
  const listen = execSync(`lsof -nP -a -p ${p.pid} -iTCP`).toString(); console.log(listen);
  assert.match(listen, /127\.0\.0\.1:47899 \(LISTEN\)/); assert.doesNotMatch(listen, /\*:47899/);
  assert.deepEqual(fs.readdirSync(path.join(os.tmpdir(), 'mojioko-mac')), [], '一時ファイルが残っていない');
  console.log('helper: OK');
} finally { p.kill(); }

// 試験用: api/ と public/ をVercelと同じ形で動かす。GoogleとDBは偽物に差し替えるので、外には何も送らない。
const Module = require('module');
const http = require('http');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const fake = { sql: [], driveCalls: [], tries: new Map(), dbDown: false };

class OAuth2 {
  constructor(id, secret, redirect) { Object.assign(this, { id, secret, redirect, listeners: [], credentials: {} }); }
  on(_, f) { this.listeners.push(f); }
  setCredentials(c) { this.credentials = c; }
  generateAuthUrl(o) { return `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({ ...o, scope: [].concat(o.scope).join(' '), client_id: this.id, redirect_uri: this.redirect })}`; }
  async getToken(code) { // 本物と同じく、受け取ったトークンを tokens イベントでも知らせる
    const tokens = { access_token: `at-${code}`, refresh_token: `rt-${code}` };
    this.listeners.forEach((f) => f(tokens));
    return { tokens };
  }
  async getAccessToken() { return { token: 'short-lived' }; }
}
const files = new Proxy({}, { get: (_, m) => async (params, opts) => { fake.driveCalls.push(m); if (opts?.responseType) return { data: new ArrayBuffer(4) }; return { data: m === 'list' ? { files: [] } : { id: 'f1', name: 'x', mimeType: 'text/plain' } }; } });
const stubs = {
  googleapis: { google: { auth: { OAuth2 }, drive: () => ({ files }) } },
  pg: { Pool: class { async query(sql, params) {
    if (fake.dbDown) throw new Error('db down');
    fake.sql.push({ sql, params });
    if (/INSERT INTO login_attempts/.test(sql)) { // 本物のSQLと同じ数え方
      const b = fake.tries.get(params[0]);
      const v = b && b.reset > Date.now() ? { ...b, tries: b.tries + 1 } : { tries: 1, reset: Date.now() + 15 * 60e3 };
      fake.tries.set(params[0], v);
      return { rows: [{ tries: v.tries, wait: Math.ceil((v.reset - Date.now()) / 1000) }] };
    }
    if (/DELETE FROM login_attempts/.test(sql)) { fake.tries.delete(params[0]); return { rows: [] }; }
    if (/SELECT refresh_token/.test(sql)) return { rows: [{ refresh_token: 'r', access_token: 'a', expiry_date: String(Date.now() + 3600e3) }] };
    if (/SELECT \* FROM history/.test(sql)) return { rows: [{ id: params[0], full_text: 'x' }] };
    return { rows: [] };
  } } },
};
const load = Module._load;
Module._load = function (name, ...rest) { return stubs[name] || load.call(this, name, ...rest); };

const apiFiles = fs.readdirSync(path.join(root, 'api'), { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => f.split(path.sep).join('/'));
function route(pathname) {
  const p = pathname.replace(/^\/api\//, '');
  const exact = apiFiles.find((f) => f === `${p}.js` || f === `${p}/index.js`);
  return exact || apiFiles.find((f) => new RegExp(`^${f.replace(/\.js$/, '').replace(/\[\w+\]/g, '[^/]+')}$`).test(p));
}
const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (o) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); return res; };
  res.send = (b) => { res.end(b); return res; };
  if (pathname.startsWith('/api/')) {
    const f = route(pathname);
    if (!f) return res.status(404).end();
    return require(path.join(root, 'api', f))(req, res);
  }
  const file = path.join(root, 'public', pathname === '/' ? 'index.html' : path.normalize(pathname));
  if (!fs.existsSync(file)) return res.status(404).end();
  res.setHeader('Content-Type', { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(file)] || 'application/octet-stream');
  res.end(fs.readFileSync(file));
});
module.exports = { server, fake, apiFiles };

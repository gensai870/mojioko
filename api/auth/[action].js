// ログイン: POST /api/auth/login(パスワードを確かめる)、GET /api/auth/me(ログイン中か)、POST /api/auth/logout
const auth = require('../../lib/auth');

const MAX_BODY = 4096;
async function readLogin(req) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return null;
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY) return null;
  }
  try {
    const { password, remember } = JSON.parse(body);
    return typeof password === 'string' && password ? { password, remember: remember === true } : null;
  } catch (_) { return null; }
}

module.exports = async function handler(req, res) {
  const action = new URL(req.url, 'http://x').pathname.split('/').pop();
  const fail = (status, message) => res.status(status).json({ error: { message } });
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (action === 'me' && req.method === 'GET') {
      const session = auth.currentSession(req);
      if (!session) return res.status(401).json({ loggedIn: false, ready: auth.isReady(), reason: auth.notReadyReason() });
      auth.renewIfOld(res, session);
      return res.json({ loggedIn: true });
    }
    if (action === 'login' && req.method === 'POST') {
      if (!auth.isReady()) return fail(503, auth.notReadyReason());
      const input = await readLogin(req);
      if (!input) return fail(400, 'パスワードを入力してください');
      const r = await auth.tryLogin(req, input.password);
      if (r.ok) { auth.setSession(res, input.remember); return res.json({ ok: true }); }
      if (r.wait) { res.setHeader('Retry-After', String(r.wait)); return fail(429, `間違いが続いたため、いまは試せません。約${Math.ceil(r.wait / 60)}分後にもう一度お試しください`); }
      return fail(401, 'パスワードが違います');
    }
    if (action === 'logout' && req.method === 'POST') {
      auth.clearSession(res);
      return res.json({ ok: true });
    }
    return fail(404, 'NOT_FOUND');
  } catch (e) {
    console.error('auth error:', e.message);
    if (!res.headersSent) fail(503, 'いまログインを確かめられません。少し待ってからお試しください');
  }
};

module.exports.config = { api: { bodyParser: false } };

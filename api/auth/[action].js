// ログイン: /api/auth/login(Googleへ移動)、/api/auth/me(ログイン中か)、/api/auth/logout。
// Googleから戻る先は、登録済みの /api/drive/oauth2callback を共用する。
const auth = require('../../lib/auth');
const { loginUrl, isConfigured } = require('../../lib/googleDrive');

module.exports = async function handler(req, res) {
  const action = new URL(req.url, 'http://x').pathname.split('/').pop();
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (action === 'me' && req.method === 'GET') {
      const user = auth.currentUser(req);
      if (!user) return res.status(401).json({ loggedIn: false });
      auth.renewIfOld(res, user);
      return res.json({ loggedIn: true, email: user.email });
    }
    if (action === 'login' && req.method === 'GET') {
      if (!isConfigured()) return res.status(503).send('Googleログインが未設定です');
      res.setHeader('Location', loginUrl(auth.startOAuth(res, 'login')));
      return res.status(302).end();
    }
    if (action === 'logout' && req.method === 'POST') {
      auth.clearSession(res);
      return res.json({ ok: true });
    }
    return res.status(404).json({ error: { message: 'NOT_FOUND' } });
  } catch (e) {
    console.error('auth error:', e.message);
    if (!res.headersSent) res.status(500).json({ error: { message: 'ログインの処理に失敗しました' } });
  }
};

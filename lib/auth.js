// ログイン(Googleアカウント)。許可した人だけがAPIを使えるようにする。
// - Google CloudのOAuthクライアントと、登録済みのリダイレクトURI(/api/drive/oauth2callback)をDrive連携と共用するので、追加の設定はいらない。
// - ログイン状態は署名つきのクッキーだけで持つ。署名の鍵は GOOGLE_CLIENT_SECRET から作る(新しい秘密の値はいらない)。
// - 許可する人は、環境変数 LOGIN_ALLOWED(カンマ区切り)。無ければ DEFAULT_ALLOWED。どちらも空なら誰も入れない。
//     "@example.jp"        … その組織のGoogle Workspaceのアカウント全員
//     "name@example.jp"    … その人だけ
//     "sha256:<16進64桁>"  … その人だけ(公開リポジトリにアドレスを書かないための形。小文字のアドレスのSHA-256)
const crypto = require('crypto');

const DEFAULT_ALLOWED = '';

const SESSION_COOKIE = '__Host-mojioko_session';
const STATE_COOKIE = '__Host-mojioko_oauth';
const SESSION_DAYS = 30;
const RENEW_AFTER_MS = 24 * 60 * 60 * 1000;
const STATE_MINUTES = 10;

function signingKey() {
  const secret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
  if (secret.length < 16) return null; // 鍵が無いときは誰も入れない
  return Buffer.from(crypto.hkdfSync('sha256', secret, 'mojioko', 'login-cookie-v1', 32));
}

// kind を署名に含め、途中確認用のクッキーをログイン用として使い回せないようにする
function sign(kind, data) {
  const key = signingKey();
  if (!key) throw new Error('GOOGLE_CLIENT_SECRET が設定されていません');
  const body = Buffer.from(JSON.stringify(data)).toString('base64url');
  return `${body}.${crypto.createHmac('sha256', key).update(`${kind}.${body}`).digest('base64url')}`;
}
function verify(kind, value) {
  const key = signingKey();
  if (!key || typeof value !== 'string') return null;
  const [body, mac, extra] = value.split('.');
  if (!body || !mac || extra !== undefined) return null;
  const expected = crypto.createHmac('sha256', key).update(`${kind}.${body}`).digest();
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString());
    return data && Number(data.exp) > Date.now() ? data : null;
  } catch (_) { return null; }
}

function readCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
function addCookie(res, name, value, maxAgeSec) {
  const prev = res.getHeader('Set-Cookie');
  const cookie = `${name}=${value}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; Secure; SameSite=Lax`;
  res.setHeader('Set-Cookie', [...(prev ? [].concat(prev) : []), cookie]);
}

function allowedEntries() {
  return ((process.env.LOGIN_ALLOWED || '').trim() || DEFAULT_ALLOWED).toLowerCase().split(/[\s,]+/).filter(Boolean);
}
// hd: Google Workspaceの組織のドメイン(Googleが付ける値)。組織全員の許可は、アドレスの見た目ではなくこれで判断する
function isAllowed(email, hd) {
  const e = String(email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/.test(e)) return false;
  const hash = `sha256:${crypto.createHash('sha256').update(e).digest('hex')}`;
  return allowedEntries().some((a) => (a.startsWith('@') ? !!hd && a === `@${String(hd).toLowerCase()}` && e.endsWith(a) : a === e || a === hash));
}

function setSession(res, { email, hd }) {
  const now = Date.now();
  addCookie(res, SESSION_COOKIE, sign('session', { email, hd: hd || '', iat: now, exp: now + SESSION_DAYS * 86400000 }), SESSION_DAYS * 86400);
}
function clearSession(res) { addCookie(res, SESSION_COOKIE, '', 0); }

// ログイン中の人。許可は毎回確かめるので、許可を外せばすぐ使えなくなる
function currentUser(req) {
  const s = verify('session', readCookie(req, SESSION_COOKIE));
  return s && isAllowed(s.email, s.hd) ? s : null;
}
function renewIfOld(res, user) {
  if (Date.now() - Number(user.iat) > RENEW_AFTER_MS) setSession(res, user);
}

// APIの入口で呼ぶ。ログインしていなければ401を返し、false
function requireLogin(req, res) {
  const user = currentUser(req);
  if (user) {
    res.setHeader('Cache-Control', 'private, no-store');
    return true;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Login-Required', '1'); // Groqなどのキー不正(401)と見分けるための印
  res.status(401).json({ error: { message: 'ログインが必要です。ページを再読み込みして、ログインしてください' } });
  return false;
}

// Googleへ行く前に印(state)を付け、同じブラウザで始めた手続きだけを受け付ける。purpose: 'login' / 'drive'
function startOAuth(res, purpose) {
  const state = crypto.randomBytes(24).toString('base64url');
  addCookie(res, STATE_COOKIE, sign('oauth', { state, purpose, exp: Date.now() + STATE_MINUTES * 60000 }), STATE_MINUTES * 60);
  return state;
}
function finishOAuth(req, res, state) {
  const s = verify('oauth', readCookie(req, STATE_COOKIE));
  addCookie(res, STATE_COOKIE, '', 0);
  return s && typeof state === 'string' && s.state === state ? s.purpose : null;
}

module.exports = { requireLogin, currentUser, renewIfOld, isAllowed, setSession, clearSession, startOAuth, finishOAuth };

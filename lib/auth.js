// ログイン(共通のパスワード)。パスワードを知っている人だけがAPIを使えるようにする。
// - パスワードはVercelの環境変数 LOGIN_PASSWORD(12文字以上)。未設定・短すぎるときは誰も入れない。コードや記録には書かない。
// - ログイン状態は署名つきのクッキーだけで持つ。署名の鍵は GOOGLE_CLIENT_SECRET と LOGIN_PASSWORD から作るので、
//   パスワードを変えると、それまでのログインはすべて無効になる。
const crypto = require('crypto');
const { query, ensureSchema } = require('./db');

const SESSION_COOKIE = '__Host-mojioko_session';
const STATE_COOKIE = '__Host-mojioko_oauth';
const SESSION_DAYS = 30; // 「記憶する」を選んだとき
const SHORT_SESSION_HOURS = 12; // 選ばないとき。ブラウザを閉じるか、この時間がたつと終わる
const RENEW_AFTER_MS = 24 * 60 * 60 * 1000;
const STATE_MINUTES = 10;
const MIN_PASSWORD_LENGTH = 12;
// 15分ごとの試行回数の上限。同じ接続元 / 全体(接続元を変えながらの総当たり対策)
const WINDOW = '15 minutes';
const MAX_PER_CLIENT = 8;
const MAX_TOTAL = 200;

const normalize = (s) => String(s || '').normalize('NFC').trim(); // Vercelの入力欄では末尾に改行が混ざりやすい
function password() {
  const p = normalize(process.env.LOGIN_PASSWORD);
  return p.length >= MIN_PASSWORD_LENGTH ? p : null;
}
function signingKey() {
  const secret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
  const pass = password();
  if (secret.length < 16 || !pass) return null;
  return Buffer.from(crypto.hkdfSync('sha256', secret, `mojioko:${pass}`, 'login-cookie-v2', 32));
}
const isReady = () => !!signingKey();
// 使えない理由。画面に出して、設定の間違いに気づけるようにする(この状態では誰も入れないので、知られても困らない)
function notReadyReason() {
  if (isReady()) return null;
  const n = normalize(process.env.LOGIN_PASSWORD).length;
  if (!n) return 'パスワードがまだ設定されていないため、誰もログインできません(LOGIN_PASSWORDが見つかりません)';
  if (n < MIN_PASSWORD_LENGTH) return `設定されたパスワードが${MIN_PASSWORD_LENGTH}文字より短いため、誰もログインできません`;
  return 'サーバーの設定が足りないため、誰もログインできません';
}
const hmac = (key, text) => crypto.createHmac('sha256', key).update(text).digest();

// kind を署名に含め、途中確認用のクッキーをログイン用として使い回せないようにする
function sign(kind, data) {
  const key = signingKey();
  if (!key) throw new Error('ログインが未設定です');
  const body = Buffer.from(JSON.stringify(data)).toString('base64url');
  return `${body}.${hmac(key, `${kind}.${body}`).toString('base64url')}`;
}
function verify(kind, value) {
  const key = signingKey();
  if (!key || typeof value !== 'string') return null;
  const [body, mac, extra] = value.split('.');
  if (!body || !mac || extra !== undefined) return null;
  const expected = hmac(key, `${kind}.${body}`);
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
  const life = maxAgeSec === null ? '' : ` Max-Age=${maxAgeSec};`; // nullなら、ブラウザを閉じるまで
  const cookie = `${name}=${value}; Path=/;${life} HttpOnly; Secure; SameSite=Lax`;
  res.setHeader('Set-Cookie', [...(prev ? [].concat(prev) : []), cookie]);
}

// パスワードそのものは、ブラウザにもクッキーにも残さない。「記憶する」は、ログインした状態を長く保つことで実現する
function setSession(res, remember) {
  const now = Date.now();
  const life = remember ? SESSION_DAYS * 86400000 : SHORT_SESSION_HOURS * 3600000;
  addCookie(res, SESSION_COOKIE, sign('session', { iat: now, exp: now + life, remember: !!remember }), remember ? life / 1000 : null);
}
function clearSession(res) { addCookie(res, SESSION_COOKIE, '', 0); }
const currentSession = (req) => verify('session', readCookie(req, SESSION_COOKIE));
function renewIfOld(res, session) {
  // 記憶しない場合は延ばさない(rememberの印が無いのは、チェック欄ができる前のログイン)
  if (session.remember !== false && Date.now() - Number(session.iat) > RENEW_AFTER_MS) setSession(res, true);
}

// APIの入口で呼ぶ。ログインしていなければ401を返し、false
function requireLogin(req, res) {
  if (currentSession(req)) {
    res.setHeader('Cache-Control', 'private, no-store');
    return true;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Login-Required', '1'); // Groqなどのキー不正(401)と見分けるための印
  res.status(401).json({ error: { message: 'ログインが必要です。ページを再読み込みして、ログインしてください' } });
  return false;
}

// 接続元。x-vercel-forwarded-for はVercelが付け直すので、送る側では偽れない。IPv6は回線ごと(/64)にまとめる
function clientKey(req) {
  const ip = String(req.headers['x-vercel-forwarded-for'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim().toLowerCase();
  let unit = ip;
  if (ip.includes(':') && !ip.includes('.')) {
    const [head, tail] = ip.split('::');
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    const full = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
    unit = full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':');
  }
  return `c:${hmac(signingKey(), `client.${unit}`).toString('hex').slice(0, 32)}`; // アドレスそのものは残さない
}
// 1回数えて、上限を超えていれば待つ秒数を返す。同時に大量に送られても数え漏れないよう、DBの1文で行う
async function countTry(bucket, max) {
  const r = await query(
    `INSERT INTO login_attempts (bucket, tries, reset_at) VALUES ($1, 1, now() + interval '${WINDOW}')
     ON CONFLICT (bucket) DO UPDATE SET
       tries = CASE WHEN login_attempts.reset_at <= now() THEN 1 ELSE login_attempts.tries + 1 END,
       reset_at = CASE WHEN login_attempts.reset_at <= now() THEN EXCLUDED.reset_at ELSE login_attempts.reset_at END
     RETURNING tries, GREATEST(1, CEIL(EXTRACT(EPOCH FROM reset_at - now())))::int AS wait`,
    [bucket]
  );
  const { tries, wait } = r.rows[0];
  return Number(tries) > max ? Number(wait) : 0;
}

// 結果: { ok } / { ok: false, wait }(試しすぎ) / { ok: false }(違う)。DBが使えないときは例外(=入れない)
async function tryLogin(req, given) {
  const expected = password();
  if (!expected || !isReady()) return { ok: false };
  await ensureSchema();
  const me = clientKey(req);
  // 数えるのを先にして、上限を超えた分はパスワードを確かめない
  const wait = (await countTry(me, MAX_PER_CLIENT)) || (await countTry('all', MAX_TOTAL));
  if (wait) return { ok: false, wait };
  const key = signingKey();
  if (!crypto.timingSafeEqual(hmac(key, normalize(given)), hmac(key, expected))) return { ok: false };
  await query(`DELETE FROM login_attempts WHERE bucket = $1 OR reset_at <= now()`, [me]).catch(() => {});
  return { ok: true };
}

// Googleへ行く前に印(state)を付け、同じブラウザで始めたDrive連携だけを受け付ける
function startOAuth(res) {
  const state = crypto.randomBytes(24).toString('base64url');
  addCookie(res, STATE_COOKIE, sign('oauth', { state, exp: Date.now() + STATE_MINUTES * 60000 }), STATE_MINUTES * 60);
  return state;
}
function finishOAuth(req, res, state) {
  const s = verify('oauth', readCookie(req, STATE_COOKIE));
  addCookie(res, STATE_COOKIE, '', 0);
  return !!s && typeof state === 'string' && s.state === state;
}

module.exports = { requireLogin, currentSession, renewIfOld, isReady, notReadyReason, tryLogin, setSession, clearSession, startOAuth, finishOAuth };

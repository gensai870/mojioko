// ログイン画面。APIはサーバー側で守っているので、ここは案内だけを受け持つ。
// ほかのスクリプトより先に読み込み、APIが「ログインが必要」と答えたら、入力中の内容を消さずに案内を重ねて出す。
(() => {
  const nativeFetch = window.fetch.bind(window);
  let box = null;
  let wasLoggedIn = false;

  async function check() {
    const res = await nativeFetch('/api/auth/me', { cache: 'no-store' });
    if (res.status === 401) return false;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { email } = await res.json();
    wasLoggedIn = true;
    if (email) showUser(email);
    return true;
  }

  function showUser(email) {
    let el = document.getElementById('loginUser');
    if (!el) {
      el = document.createElement('div');
      el.id = 'loginUser';
      el.className = 'login-user';
      const name = document.createElement('span');
      const out = document.createElement('button');
      out.type = 'button';
      out.className = 'btn btn-sm';
      out.textContent = 'ログアウト';
      out.addEventListener('click', async () => {
        await nativeFetch('/api/auth/logout', { method: 'POST' });
        location.reload();
      });
      el.append(name, out);
      document.querySelector('.app-header').append(el);
    }
    el.firstChild.textContent = email;
  }

  function showLogin() {
    if (box) return;
    box = document.createElement('div');
    box.className = 'login-overlay';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-label', 'ログイン');
    const card = document.createElement('div');
    card.className = 'card login-box';
    const h = document.createElement('h2');
    h.textContent = 'ログイン';
    const p = document.createElement('p');
    p.className = 'help-text';
    p.textContent = wasLoggedIn
      ? 'ログインの期限が切れました。別のタブでログインして、この画面に戻ってください。作業中の内容は残ります。'
      : '許可されたGoogleアカウントでログインしてください。';
    const a = document.createElement('a');
    a.className = 'btn btn-primary login-btn';
    a.href = '/api/auth/login';
    a.textContent = 'Googleでログイン';
    if (wasLoggedIn) a.target = '_blank'; // 途中で切れたときは、この画面の内容を残す
    card.append(h, p, a);
    box.append(card);
    document.body.append(box);
    a.focus();
  }

  window.fetch = async (...args) => {
    const res = await nativeFetch(...args);
    if (res.status === 401 && res.headers.get('X-Login-Required')) showLogin();
    return res;
  };

  async function recheck() {
    if (!box || !wasLoggedIn) return;
    if (await check().catch(() => false)) { box.remove(); box = null; }
  }
  window.addEventListener('focus', recheck);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) recheck(); });

  check().then((ok) => { if (!ok) showLogin(); }).catch(() => { /* 通信の失敗。APIを使うときに改めて確かめる */ });
})();

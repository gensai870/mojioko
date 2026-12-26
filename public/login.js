// ログイン画面。APIはサーバー側で守っているので、ここは案内だけを受け持つ。
// ほかのスクリプトより先に読み込み、APIが「ログインが必要」と答えたら、作業中の内容を消さずに重ねて出す。
(() => {
  const nativeFetch = window.fetch.bind(window);
  const el = (tag, props = {}, ...children) => { const e = Object.assign(document.createElement(tag), props); e.append(...children); return e; };
  let box = null;
  let wasLoggedIn = false;
  const REMEMBER_KEY = 'mojioko:rememberLogin'; // チェックの有無だけを覚える(パスワードは残さない)

  function showLogout() {
    if (document.getElementById('logoutBtn')) return;
    const out = el('button', { id: 'logoutBtn', type: 'button', className: 'btn btn-sm', textContent: 'ログアウト' });
    out.addEventListener('click', async () => {
      await nativeFetch('/api/auth/logout', { method: 'POST' });
      location.reload();
    });
    document.querySelector('.app-header').append(out);
  }

  function showLogin(ready = true, reason = '') {
    if (box) return;
    const message = el('p', { className: 'help-text login-message' });
    message.setAttribute('role', 'alert');
    const input = el('input', { type: 'password', id: 'loginPassword', name: 'password', autocomplete: 'current-password', required: true });
    const user = el('input', { type: 'text', name: 'username', autocomplete: 'username', value: 'mojioko', hidden: true }); // パスワード管理アプリ用
    const reveal = el('button', { type: 'button', id: 'loginReveal', className: 'btn btn-sm', textContent: '表示' });
    const setReveal = (show) => {
      input.type = show ? 'text' : 'password';
      reveal.textContent = show ? '隠す' : '表示';
      reveal.setAttribute('aria-label', show ? 'パスワードを隠す' : 'パスワードを表示');
    };
    setReveal(false);
    Object.assign(input, { autocapitalize: 'none', spellcheck: false }); // 表示中に、スマホが大文字や変換候補に直さないように
    input.setAttribute('autocorrect', 'off');
    reveal.addEventListener('click', () => { setReveal(input.type === 'password'); input.focus(); });
    const remember = el('input', { type: 'checkbox', id: 'loginRemember', checked: localStorage.getItem(REMEMBER_KEY) === '1' });
    const button = el('button', { type: 'submit', className: 'btn btn-primary login-btn', textContent: 'ログイン' });
    const form = el('form', { className: 'card login-box' },
      el('h2', { textContent: 'ログイン' }),
      el('label', { htmlFor: 'loginPassword', textContent: wasLoggedIn ? 'ログインの期限が切れました。もう一度パスワードを入れてください(作業中の内容は残っています)' : 'パスワード' }),
      user, el('div', { className: 'key-row' }, input, reveal),
      el('label', { className: 'checkbox-row', htmlFor: 'loginRemember' }, remember, '記憶する(次回から入力なしで入れます)'),
      message, button);
    if (!ready) {
      message.textContent = reason || 'パスワードがまだ設定されていないため、誰もログインできません';
      input.disabled = reveal.disabled = remember.disabled = button.disabled = true;
    }
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      button.disabled = true;
      message.textContent = '';
      setReveal(false); // 表示したまま送ると、ブラウザのパスワード保存が働かない
      try {
        const res = await nativeFetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: input.value, remember: remember.checked }) });
        if (res.ok) {
          localStorage.setItem(REMEMBER_KEY, remember.checked ? '1' : '0');
          if (!wasLoggedIn) return location.reload();
          box.remove();
          box = null;
          return;
        }
        const data = await res.json().catch(() => ({}));
        message.textContent = data.error?.message || `ログインできませんでした(HTTP ${res.status})`;
        input.select();
      } catch (_) {
        message.textContent = '通信できませんでした。もう一度お試しください';
      }
      button.disabled = false;
    });
    box = el('div', { className: 'login-overlay' }, form);
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-label', 'ログイン');
    document.body.append(box);
    if (ready) input.focus();
  }

  window.fetch = async (...args) => {
    const res = await nativeFetch(...args);
    // 開いた直後の案内は、下の確認にまかせる(未設定かどうかも分かるため)
    if (res.status === 401 && res.headers.get('X-Login-Required') && wasLoggedIn) showLogin();
    return res;
  };

  nativeFetch('/api/auth/me', { cache: 'no-store' }).then(async (res) => {
    if (res.ok) { wasLoggedIn = true; showLogout(); return; }
    const data = await res.json().catch(() => ({}));
    showLogin(data.ready !== false, data.reason);
  }).catch(() => showLogin());
})();

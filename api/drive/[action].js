// Vercel Hobbyプランはデプロイあたり最大12関数までのため、
// 元は9本あったapi/drive/*.jsをこの1本の動的ルートに統合した。
// URLパス(/api/drive/status, /api/drive/list等)はすべて変更していないので、
// フロントエンドのfetch先やGoogle Cloud ConsoleのリダイレクトURI登録はそのまま使える。
const crypto = require('crypto');
const drive = require('../../lib/googleDrive');
const auth = require('../../lib/auth');
const { query, ensureSchema } = require('../../lib/db');

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  return JSON.parse(Buffer.concat(chunks).toString());
}

async function handleStatus(req, res) {
  res.json({
    configured: drive.isConfigured(),
    connected: await drive.isConnected(),
    defaultFolderId: (process.env.GOOGLE_DRIVE_FOLDER_ID || '').trim(),
    uploadFolderId: (process.env.GOOGLE_DRIVE_UPLOAD_FOLDER_ID || '').trim(),
  });
}

async function handleAuthUrl(req, res) {
  const client = await drive.getOAuth2Client();
  res.json({ url: drive.getAuthUrl(client, auth.startOAuth(res, 'drive')) });
}

function messagePage(text) {
  const safe = String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Mojioko-Gensai</title><link rel="stylesheet" href="/style.css"></head><body><main><div class="card login-box"><p>${safe}</p><p><a class="btn" href="/">戻る</a></p></div></main></body></html>`;
}

async function handleOauth2Callback(req, res, url) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  // Googleから戻る先は、ログインとDrive連携で共用。このブラウザで始めた手続き以外は受け付けない
  const purpose = auth.finishOAuth(req, res, url.searchParams.get('state'));
  const code = url.searchParams.get('code');
  if (!purpose || !code) return res.status(400).send(messagePage('手続きを完了できませんでした。もう一度お試しください。'));
  if (purpose === 'login') {
    let who;
    try { who = await drive.verifyLoginCode(code); } catch (e) {
      console.error('login failed:', e.message);
      return res.status(400).send(messagePage('ログインを確認できませんでした。もう一度お試しください。'));
    }
    if (!who.verified || !auth.isAllowed(who.email, who.hd)) {
      return res.status(403).send(messagePage(`${who.email || 'このアカウント'} は許可されていません。許可されたGoogleアカウントでログインしてください。`));
    }
    auth.setSession(res, who);
    res.setHeader('Location', '/');
    return res.status(302).end();
  }
  // Drive連携のつなぎ替えは、ログイン中の人だけ
  if (purpose !== 'drive' || !auth.currentUser(req)) return res.status(401).send(messagePage('先にログインしてください。'));
  await drive.exchangeCodeForTokens(code);
  res.status(200).send('<html><body>Google Driveと連携しました。このタブは閉じて構いません。<script>window.close();</script></body></html>');
}

async function handleDisconnect(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: { message: 'METHOD_NOT_ALLOWED' } });
  await drive.disconnect();
  res.json({ ok: true });
}

async function handleList(req, res, url) {
  const folderId = url.searchParams.get('folderId') || (process.env.GOOGLE_DRIVE_FOLDER_ID || '').trim();
  if (!folderId) return res.status(400).json({ error: { message: 'フォルダIDが指定されていません' } });
  const files = await drive.listFilesInFolder(folderId);
  if (!files.length) return res.json({ files });

  await ensureSchema();
  const sourceKeys = files.map((f) => `drive:${f.id}`);
  const historyRes = await query(
    `SELECT DISTINCT ON (source_key) source_key, id, title, summary, summary_drive_saved, length(full_text) AS text_len
     FROM history WHERE source_key = ANY($1)
     ORDER BY source_key, processed_at DESC`,
    [sourceKeys]
  );
  const historyBySourceKey = new Map(historyRes.rows.map((r) => [r.source_key, r]));
  // 文字起こしのテキストファイルからも、元の履歴をたどれるようにする(要約の表示・作り直しに使う)
  const textRes = await query(
    `SELECT DISTINCT ON (drive_text_file_id) drive_text_file_id, id, title, summary, summary_drive_saved, length(full_text) AS text_len
     FROM history WHERE drive_text_file_id = ANY($1)
     ORDER BY drive_text_file_id, processed_at DESC`,
    [files.map((f) => f.id)]
  );
  const historyByTextFile = new Map(textRes.rows.map((r) => [r.drive_text_file_id, r]));

  const processedRes = await query(`SELECT file_id FROM drive_processed WHERE file_id = ANY($1)`, [files.map((f) => f.id)]);
  const processedSet = new Set(processedRes.rows.map((r) => r.file_id));

  const enriched = files.map((f) => {
    const history = historyBySourceKey.get(`drive:${f.id}`) || historyByTextFile.get(f.id);
    return {
      ...f,
      processed: processedSet.has(f.id),
      historyId: history ? history.id : null,
      title: history ? history.title || null : null,
      summarized: !!(history && history.summary),
      summarySavedToDrive: !!(history && history.summary_drive_saved),
      // 文字数(ヘッダー・タイムスタンプ込み)がこれ未満の文字起こしは、要約するには短すぎてモデルが聞き返してしまうため要約不可とする
      tooShortToSummarize: !!(history && history.text_len < 300),
    };
  });
  res.json({ files: enriched });
}

async function handleText(req, res, url) {
  const fileId = url.searchParams.get('fileId');
  if (!fileId) return res.status(400).json({ error: { message: 'fileIdが指定されていません' } });
  const content = await drive.getTextFileContent(fileId);
  res.json({ content });
}

async function handleDownload(req, res, url) {
  const fileId = url.searchParams.get('fileId');
  if (!fileId) return res.status(400).json({ error: { message: 'fileIdが指定されていません' } });
  const meta = await drive.getFileMetadata(fileId);
  const buffer = await drive.getFileBuffer(fileId);
  res.setHeader('Content-Type', meta.mimeType || 'application/octet-stream');
  res.setHeader('X-File-Name', encodeURIComponent(meta.name || 'audio'));
  res.status(200).send(buffer);
}

async function handleFolderName(req, res, url) {
  const folderId = (url.searchParams.get('folderId') || '').trim();
  if (!folderId) return res.json({ name: null });
  try {
    const meta = await drive.getFileMetadata(folderId);
    res.json({ name: meta.name });
  } catch (e) {
    res.json({ name: null, error: e.message });
  }
}

async function handleUploadText(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: { message: 'METHOD_NOT_ALLOWED' } });
  const body = await readJsonBody(req);
  const { fileName, content, folderId, target, historyId } = body;
  if (!content) return res.status(400).json({ error: { message: '保存する内容がありません' } });
  const targetFolderId = folderId || (process.env.GOOGLE_DRIVE_UPLOAD_FOLDER_ID || '').trim();
  if (!targetFolderId) return res.status(400).json({ error: { message: '保存先フォルダIDが設定されていません' } });
  const file = await drive.uploadTextFile(targetFolderId, fileName || 'output.txt', content);
  if (target === 'summary' && historyId) {
    await ensureSchema();
    await query(`UPDATE history SET summary_drive_saved = 1 WHERE id = $1`, [historyId]);
  }
  res.json({ ok: true, file });
}

async function handleUpdateText(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: { message: 'METHOD_NOT_ALLOWED' } });
  const { fileId, fileName, content } = await readJsonBody(req);
  if (!fileId) return res.status(400).json({ error: { message: 'fileIdが指定されていません' } });
  if (!fileName && content === undefined) return res.status(400).json({ error: { message: '更新項目がありません' } });
  const file = await drive.updateTextFile(fileId, { name: fileName, content });
  res.json({ ok: true, file });
}

// バックグラウンド一括処理: GitHub Actions(auto-process.yml)を起動する。
// 実行はクラウド側で進むため、ブラウザのタブを閉じても・スマホで画面を切り替えても止まらない。
async function handleDispatch(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: { message: 'METHOD_NOT_ALLOWED' } });
  const token = (process.env.GITHUB_DISPATCH_TOKEN || '').trim();
  if (!token) return res.status(400).json({ error: { message: 'バックグラウンド処理が未設定です(Vercelの環境変数 GITHUB_DISPATCH_TOKEN が必要です)' } });
  const repo = (process.env.GITHUB_REPO || 'gensai870/mojioko').trim();
  const { fileIds, all } = await readJsonBody(req);
  const ids = Array.isArray(fileIds) ? fileIds.filter((x) => typeof x === 'string' && /^[A-Za-z0-9_-]{10,}$/.test(x)) : [];
  // all:true は「未処理の音声をすべて」(定期実行と同じ対象・件数上限)をいますぐ起動する
  if (!ids.length && all !== true) return res.status(400).json({ error: { message: '対象のファイルが指定されていません' } });
  if (ids.length > 200) return res.status(400).json({ error: { message: '一度に指定できるのは200件までです' } });
  const startedAt = new Date().toISOString();
  const ghRes = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/auto-process.yml/dispatches`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
    body: JSON.stringify({ ref: 'main', inputs: ids.length ? { file_ids: ids.join(',') } : {} }),
  });
  if (ghRes.status !== 204) {
    const t = await ghRes.text().catch(() => '');
    return res.status(502).json({ error: { message: `GitHub Actionsの起動に失敗しました(HTTP ${ghRes.status}): ${t.slice(0, 200)}` } });
  }
  res.json({ ok: true, count: ids.length, all: !ids.length, startedAt, actionsUrl: `https://github.com/${repo}/actions/workflows/auto-process.yml` });
}

// バックグラウンド処理の進み具合: 起動した実行(GitHub Actions)の状態と、途中までのログ(自動処理スクリプトの出力)を返す。
// since: dispatchが返した startedAt、offset: すでに受け取った行数。画面側はこれを数秒おきに呼んで、ログ欄に追記していく。
async function handleRunStatus(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: { message: 'METHOD_NOT_ALLOWED' } });
  const token = (process.env.GITHUB_DISPATCH_TOKEN || '').trim();
  if (!token) return res.status(400).json({ error: { message: '進み具合の取得が未設定です(Vercelの環境変数 GITHUB_DISPATCH_TOKEN が必要です)' } });
  const repo = (process.env.GITHUB_REPO || 'gensai870/mojioko').trim();
  const params = new URL(req.url, 'http://localhost').searchParams;
  const since = Date.parse(params.get('since') || '');
  const offset = Math.max(0, parseInt(params.get('offset') || '0', 10) || 0);
  if (!since) return res.status(400).json({ error: { message: 'sinceが指定されていません' } });
  const gh = (path) => fetch(`https://api.github.com/repos/${repo}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
  });
  const runsRes = await gh('/actions/workflows/auto-process.yml/runs?event=workflow_dispatch&per_page=10');
  if (!runsRes.ok) return res.status(502).json({ error: { message: `実行状況の取得に失敗しました(HTTP ${runsRes.status})` } });
  const runs = (await runsRes.json()).workflow_runs || [];
  // 押した時刻以降の実行のうち、キャンセルされていない最初のもの(待機中に後から起動された実行へ置き換えられた場合は、そちらに引き継ぐ)。無ければ最新
  const candidates = runs
    .filter((r) => Date.parse(r.created_at) >= since - 5 * 1000)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  const mine = candidates.find((r) => r.conclusion !== 'cancelled') || candidates[candidates.length - 1];
  res.setHeader('Cache-Control', 'no-store');
  if (!mine) return res.json({ found: false });
  const out = { found: true, runId: mine.id, status: mine.status, conclusion: mine.conclusion || null, runUrl: mine.html_url, lines: [], total: offset };
  if (mine.status === 'in_progress' || mine.status === 'completed') {
    // 進み具合は自動処理がDBに書いたものを読む(GitHub Actionsのログは実行が終わるまで取れない)
    try {
      await ensureSchema();
      const rows = (await query('SELECT seq, line FROM job_log WHERE run_id = $1 AND seq >= $2 ORDER BY seq', [mine.id, offset])).rows;
      if (rows.length) {
        out.lines = rows.map((r) => r.line);
        out.total = rows[rows.length - 1].seq + 1;
        return res.json(out);
      }
      if (mine.status === 'in_progress') return res.json(out); // まだ最初の行が書かれていない
    } catch (_) { /* DBが読めないときは、終了後にGitHubのログから取る */ }
    const jobsRes = await gh(`/actions/runs/${mine.id}/jobs`);
    const job = jobsRes.ok ? ((await jobsRes.json()).jobs || [])[0] : null;
    const logRes = job ? await gh(`/actions/jobs/${job.id}/logs`) : null; // 保存先へのリダイレクトは自動で辿る(認証ヘッダーは外部には送られない)
    if (logRes && logRes.ok) {
      const raw = (await logRes.text()).split(/\r?\n/).map((l) => l.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, ''));
      const startIdx = raw.findIndex((l) => l.includes('node scripts/auto-process.js'));
      const groupEnd = startIdx >= 0 ? raw.findIndex((l, k) => k > startIdx && l.startsWith('##[endgroup]')) : -1;
      if (groupEnd >= 0) {
        const body = [];
        for (let k = groupEnd + 1; k < raw.length; k++) {
          const l = raw[k];
          if (l.startsWith('##[group]') || l.startsWith('Post job cleanup')) break; // 自動処理の出力はここまで(以降は後片付けのステップ)
          if (l.startsWith('##[error]')) body.push(`⚠ ${l.slice(9)}`);
          else if (l.startsWith('##[warning]')) body.push(`⚠ ${l.slice(11)}`);
          else if (l.trim() && !l.startsWith('##[')) body.push(l.replace(/\u001b\[[0-9;]*m/g, ''));
        }
        out.total = body.length;
        out.lines = body.slice(offset);
      }
    }
  }
  res.json(out);
}

// 実行中・順番待ちのクラウド処理(GitHub Actions)をすべて止める。作業中のファイルは未処理に戻り、保存済みの分は残る。
async function handleCancel(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: { message: 'METHOD_NOT_ALLOWED' } });
  const token = (process.env.GITHUB_DISPATCH_TOKEN || '').trim();
  if (!token) return res.status(400).json({ error: { message: '停止が未設定です(Vercelの環境変数 GITHUB_DISPATCH_TOKEN が必要です)' } });
  const repo = (process.env.GITHUB_REPO || 'gensai870/mojioko').trim();
  const gh = (path, init = {}) => fetch(`https://api.github.com/repos/${repo}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
  });
  const active = [];
  for (const st of ['in_progress', 'queued', 'pending', 'waiting']) {
    const r = await gh(`/actions/workflows/auto-process.yml/runs?status=${st}&per_page=20`);
    if (!r.ok) return res.status(502).json({ error: { message: `実行状況の取得に失敗しました(HTTP ${r.status})` } });
    for (const run of (await r.json()).workflow_runs || []) if (!active.some((a) => a.id === run.id)) active.push(run);
  }
  // 順番待ちを先に止める(実行中を止めた瞬間に、待っていた実行が始まってしまわないように)
  active.sort((a, b) => (a.status === 'in_progress') - (b.status === 'in_progress'));
  const results = [];
  for (const run of active) {
    const r = await gh(`/actions/runs/${run.id}/cancel`, { method: 'POST' });
    results.push({ runId: run.id, status: run.status, ok: r.status === 202 });
  }
  const stopped = results.filter((x) => x.ok).length;
  if (results.length && !stopped) return res.status(502).json({ error: { message: 'GitHub Actionsの停止に失敗しました(権限を確認してください)' } });
  res.json({ ok: true, found: results.length, stopped, runs: results });
}

// 自動処理(GitHub Actions)にだけ、Driveの短時間有効なアクセストークンを渡す。
// GoogleのクライアントIDとシークレットをGitHubに置かずに済むようにするための入口。
// JOB_SHARED_SECRET(Vercelの環境変数)と同じ値をBearerで送ってきたときだけ応答する。未設定なら無効。
async function handleJobToken(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: { message: 'METHOD_NOT_ALLOWED' } });
  const secret = (process.env.JOB_SHARED_SECRET || '').trim();
  if (secret.length < 32) return res.status(404).json({ error: { message: 'NOT_FOUND' } });
  const given = Buffer.from((req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim());
  const expected = Buffer.from(secret);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return res.status(401).json({ error: { message: 'UNAUTHORIZED' } });
  }
  const client = await drive.getOAuth2Client();
  let { token } = await client.getAccessToken();
  let expiry = client.credentials.expiry_date;
  if (!token || (expiry && expiry - Date.now() < 10 * 60 * 1000)) {
    // 期限が近いときは作り直して、受け取った側がすぐ期限切れにならないようにする
    const r = await client.refreshAccessToken();
    token = r.credentials.access_token;
    expiry = r.credentials.expiry_date;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ accessToken: token, expiryDate: expiry || Date.now() + 30 * 60 * 1000 });
}

const HANDLERS = {
  status: handleStatus,
  'auth-url': handleAuthUrl,
  oauth2callback: handleOauth2Callback,
  disconnect: handleDisconnect,
  list: handleList,
  text: handleText,
  download: handleDownload,
  'folder-name': handleFolderName,
  'upload-text': handleUploadText,
  'update-text': handleUpdateText,
  dispatch: handleDispatch,
  runstatus: handleRunStatus,
  cancel: handleCancel,
  'job-token': handleJobToken,
};

// ログインなしで受け付けるのはこの2つだけ(oauth2callbackはstate、job-tokenは合言葉で、それぞれの中で確かめる)
const WITHOUT_LOGIN = new Set(['oauth2callback', 'job-token']);

module.exports = async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const action = url.pathname.split('/').pop();
  if (!WITHOUT_LOGIN.has(action) && !auth.requireLogin(req, res)) return;
  const fn = HANDLERS[action];
  if (!fn) return res.status(404).json({ error: { message: `不明なアクション: ${action}` } });
  try {
    await fn(req, res, url);
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: { message: e.message } });
  }
};

module.exports.config = { api: { bodyParser: false } };

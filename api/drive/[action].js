// Vercel Hobbyプランはデプロイあたり最大12関数までのため、
// 元は9本あったapi/drive/*.jsをこの1本の動的ルートに統合した。
// URLパス(/api/drive/status, /api/drive/list等)はすべて変更していないので、
// フロントエンドのfetch先やGoogle Cloud ConsoleのリダイレクトURI登録はそのまま使える。
const crypto = require('crypto');
const drive = require('../../lib/googleDrive');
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
  res.json({ url: drive.getAuthUrl(client) });
}

async function handleOauth2Callback(req, res, url) {
  const code = url.searchParams.get('code');
  if (!code) return res.status(400).send('認証コードがありません');
  await drive.exchangeCodeForTokens(code);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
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

  const processedRes = await query(`SELECT file_id FROM drive_processed WHERE file_id = ANY($1)`, [files.map((f) => f.id)]);
  const processedSet = new Set(processedRes.rows.map((r) => r.file_id));

  const enriched = files.map((f) => {
    const history = historyBySourceKey.get(`drive:${f.id}`);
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
  const ghRes = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/auto-process.yml/dispatches`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
    body: JSON.stringify({ ref: 'main', inputs: ids.length ? { file_ids: ids.join(',') } : {} }),
  });
  if (ghRes.status !== 204) {
    const t = await ghRes.text().catch(() => '');
    return res.status(502).json({ error: { message: `GitHub Actionsの起動に失敗しました(HTTP ${ghRes.status}): ${t.slice(0, 200)}` } });
  }
  res.json({ ok: true, count: ids.length, all: !ids.length, actionsUrl: `https://github.com/${repo}/actions/workflows/auto-process.yml` });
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
  'job-token': handleJobToken,
};

module.exports = async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const action = url.pathname.split('/').pop();
  const fn = HANDLERS[action];
  if (!fn) return res.status(404).json({ error: { message: `不明なアクション: ${action}` } });
  try {
    await fn(req, res, url);
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: { message: e.message } });
  }
};

module.exports.config = { api: { bodyParser: false } };

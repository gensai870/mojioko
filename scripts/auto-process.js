// 自動処理(GitHub Actionsで実行): Driveの音声のうち文字起こし済みでないものを
// 「文字起こし → タイトル → Driveに保存 → 要約 → 要約もDriveに保存」まで処理する。
//   - 定期実行(1日2回): 未処理の音声(0.5MB以下の保留ファイルと、AUTO_SINCEより前の録音は除く)
//   - Web画面からの手動起動: FILE_IDS に指定されたファイルだけ(処理済みでも再処理。開始日は無視)
// 環境変数: AUTO_SOURCE_FOLDER_ID(対象フォルダ。無ければ GOOGLE_DRIVE_FOLDER_ID)、AUTO_SINCE(YYYY-MM-DD)、MAX_FILES_PER_RUN
const { processDriveFile, retryMissingSummaries, AUDIO_EXT, HOLD_MAX_BYTES } = require('../lib/grokJob');
const { recordingDate } = require('../lib/recordingName');

// 対象の選び方(単体で試験できるよう関数に分けている)
function selectTargets(all, processedIds, { requested = [], since = '', max = 30 } = {}) {
  let targets;
  let held = []; // 短い(0.5MB以下)ため保留にした未処理の音声
  if (requested.length) {
    const byId = new Map(all.map((f) => [f.id, f]));
    targets = requested.map((id) => byId.get(id)).filter((f) => f && AUDIO_EXT.test(f.name));
  } else {
    // 同じ録音の二重保存(日時・サイズ・分割番号が同じで、ファイル名末尾のIDだけが違う。IDの形式が変わった時期に起きた)を飛ばす。
    // すでに片方が処理済みなら、もう片方は対象外。どちらも未処理なら、名前順で先のほうだけを対象にする。
    const dupKey = (f) => {
      const m = f.name.match(/^(\d{4}-\d{2}-\d{2} \d{2}_\d{2}_\d{2})/);
      return m ? `${m[1]}|${f.size}|${(f.name.match(/_part\d+/) || [''])[0]}` : null;
    };
    const groups = new Map();
    for (const f of all) {
      const k = dupKey(f);
      if (k) groups.set(k, [...(groups.get(k) || []), f]);
    }
    const isDuplicate = (f) => {
      const k = dupKey(f);
      const g = k ? groups.get(k) : null;
      if (!g || g.length < 2) return false;
      if (g.some((x) => x.id !== f.id && processedIds.has(x.id))) return true;
      return [...g].sort((a, b) => a.name.localeCompare(b.name, 'ja'))[0].id !== f.id;
    };
    const pending = all.filter((f) => {
      if (!AUDIO_EXT.test(f.name) || processedIds.has(f.id) || isDuplicate(f)) return false;
      if (since) {
        const d = recordingDate(f);
        if (d && d < since) return false; // 開始日より前は対象外
      }
      return true;
    });
    targets = pending.filter((f) => Number(f.size) > HOLD_MAX_BYTES);
    held = pending.filter((f) => Number(f.size) > 0 && Number(f.size) <= HOLD_MAX_BYTES);
  }
  targets.sort((a, b) => a.name.localeCompare(b.name, 'ja')); // 古い順
  return { targets: targets.slice(0, max), total: targets.length, held };
}

async function main() {
  const drive = require('../lib/googleDrive');
  const { query, ensureSchema } = require('../lib/db');
  const folderId = (process.env.AUTO_SOURCE_FOLDER_ID || process.env.GOOGLE_DRIVE_FOLDER_ID || '').trim();
  const uploadFolderId = (process.env.GOOGLE_DRIVE_UPLOAD_FOLDER_ID || '').trim();
  if (!folderId || !uploadFolderId) throw new Error('AUTO_SOURCE_FOLDER_ID / GOOGLE_DRIVE_UPLOAD_FOLDER_ID が必要です');
  if (!(await drive.isConnected())) throw new Error('Google Driveが連携されていません(Webで「Driveと連携」をしてください)');

  const requested = (process.env.FILE_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const since = (process.env.AUTO_SINCE || '').trim();
  const max = Number(process.env.MAX_FILES_PER_RUN) > 0 ? Number(process.env.MAX_FILES_PER_RUN) : 30; // 想定外の費用を防ぐ上限
  await ensureSchema();
  // 進み具合をDB(job_log)にも書く。GitHub Actionsのログは実行が終わるまで読めないため、画面にはこちらを表示する(失敗しても処理は止めない)
  const runId = Number(process.env.GITHUB_RUN_ID) || 0;
  let seq = 0;
  let chain = Promise.resolve();
  const say = (m, isErr) => {
    (isErr ? console.error : console.log)(m);
    if (!runId) return;
    const n = seq++;
    const text = String(m).slice(0, 1000);
    chain = chain.then(() => query('INSERT INTO job_log (run_id, seq, line) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [runId, n, text])).catch(() => {});
  };
  if (runId) await query('DELETE FROM job_log WHERE created_at < now() - interval \'7 days\'').catch(() => {});
  const all = await drive.listFilesInFolder(folderId);
  const processed = requested.length ? new Set() : new Set((await query(`SELECT file_id FROM drive_processed`)).rows.map((r) => r.file_id));
  const { targets, total, held } = selectTargets(all, processed, { requested, since, max });
  say(requested.length
    ? `手動指定: ${requested.length}件中、フォルダ内の音声が見つかったのは${total}件`
    : `定期実行: 開始日${since || '(指定なし)'}以降で未処理の音声は${total}件`);
  if (held.length) say(`短い録音(0.5MB以下)のため保留: ${held.length}件。必要なものは画面の「バックグラウンドで処理」で文字起こしできます`);
  if (total > targets.length) say(`1回の上限(${max}件)のため、残り${total - targets.length}件は次回に回します`);

  let ok = 0;
  let stoppedBy = null;
  const failed = [];
  for (let i = 0; i < targets.length; i++) {
    const f = targets[i];
    const log = (m) => say(`[${i + 1}/${targets.length}] ${m}`);
    try {
      const r = await processDriveFile(f, uploadFolderId, log);
      ok++;
      if (r && r.stopped) { stoppedBy = r.stopped; break; } // 文字起こしは保存済み。Groqの制限のため、ここで止める
    } catch (e) {
      if (e.rateLimitStop) { stoppedBy = e; break; } // このファイルは未処理のまま(失敗扱いにしない)。次回に回る
      failed.push(f.name);
      say(`[${i + 1}/${targets.length}] 失敗: ${f.name}: ${e.message}`, true);
      if (e.fatal) { say('キー不正または残高不足のため、以降の処理を中止します', true); break; }
    }
  }
  // 前にGroqの制限で要約だけ作れなかった分を作り直す(新しい録音の処理が終わってから。定期実行のときだけ)
  if (!stoppedBy && !requested.length) {
    try { await retryMissingSummaries(uploadFolderId, say); } catch (e) { say(`要約の作り直しに失敗: ${e.message}`, true); }
  }
  if (stoppedBy) {
    const done = ok + failed.length;
    const remaining = targets.length - done;
    const msg = `Groqの制限のため、途中で止めました(${stoppedBy.message.replace('Groqの制限のため中断: ', '')})。未処理${remaining}件は次回の実行に回ります` +
      (stoppedBy.resumeInMs ? `(解除まで約${Math.ceil(stoppedBy.resumeInMs / 60000)}分)` : '');
    say(msg);
    console.log(`::warning::${msg}`);
  }
  say(`終了: 成功${ok}件、失敗${failed.length}件${failed.length ? `(${failed.join('、')})` : ''}`);
  await chain; // DBへの書き込みを待ってから終わる
  process.exitCode = failed.length ? 1 : 0;
}

module.exports = { selectTargets };
if (require.main === module) {
  main().catch((e) => { console.error(`エラー: ${e.message}`); process.exitCode = 1; }).finally(() => process.exit());
}

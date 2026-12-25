// 一時的な比較用(mainには入れない)。結果は非公開のDriveにだけ保存し、ログには件数とトークン数しか出さない。
const { google } = require('googleapis');
const drive = require('../lib/googleDrive');
const core = require('../public/summaryCore.js');
const p = require('../lib/promptTemplates');
const { _test } = require('../lib/grokJob');
const usage = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opt) => {
  const res = await realFetch(url, opt);
  if (String(url).includes('api.groq.com')) {
    const d = await res.clone().json().catch(() => null);
    if (d && d.usage) usage.push({ in: d.usage.prompt_tokens, out: d.usage.completion_tokens, think: d.usage.completion_tokens_details?.reasoning_tokens, finish: d.choices[0].finish_reason, chars: (d.choices[0].message.content || '').length });
    else { usage.push({ http: res.status }); console.log('HTTP', res.status, JSON.stringify(d).replace(/org_\w+/g, 'org_x').slice(0, 500), JSON.stringify(Object.fromEntries([...res.headers].filter(([k]) => /ratelimit|retry/.test(k))))); }
  }
  return res;
};
(async () => {
  const auth = await drive.getOAuth2Client();
  const g = google.drive({ version: 'v3', auth });
  const parent = process.env.GOOGLE_DRIVE_UPLOAD_FOLDER_ID.trim();
  const name = '要約テンプレート比較_テスト';
  const q = await g.files.list({ q: `'${parent}' in parents and name = '${name}' and trashed = false`, fields: 'files(id)', supportsAllDrives: true, includeItemsFromAllDrives: true });
  const folder = q.data.files[0]?.id || (await g.files.create({ requestBody: { name, parents: [parent], mimeType: 'application/vnd.google-apps.folder' }, fields: 'id', supportsAllDrives: true })).data.id;
  const jobs = JSON.parse(process.env.COMPARE_JOBS);
  for (const [label, id, templates] of jobs) {
    const meta = await drive.getFileMetadata(id);
    const text = core.plainText(await drive.getTextFileContent(id));
    let store = null;
    for (const t of templates) {
      const from = usage.length;
      const sys = { 'summarize-chunk': p.CHUNK_PROMPT, 'summarize-condense': p.CONDENSE_PROMPT };
      const t0 = Date.now();
      try {
        const s = await core.summarize({
          text, meta: { fileName: meta.name }, template: t, engine: 'groq',
          cache: { load: async () => store, save: async (v) => { store = v; } },
          chat: (r) => _test.groqChatFull([{ role: 'system', content: sys[r.type] || p.summaryPrompt(r.template) }, { role: 'user', content: r.content }], r.maxTokens, 0.3, r.effort, p.GROQ_SUMMARY_MODEL),
        });
        await drive.uploadTextFile(folder, `${process.env.RUN_TAG}_${label}_${t}.txt`, s);
        console.log(label, t, 'ok', s.length, `${Math.round((Date.now() - t0) / 1000)}s`, JSON.stringify(usage.slice(from)));
      } catch (e) { console.log(label, t, 'NG', e.message.slice(0, 120), JSON.stringify(usage.slice(from))); }
    }
    if (store) await drive.uploadTextFile(folder, `${process.env.RUN_TAG}_${label}_notes.txt`, store.notes.join('\n\n=====\n\n'));
  }
  // このスクリプトが作ったファイルだけを片付ける(途中の版はゴミ箱へ、残すものは読める名前へ)
  const label = { r5_meeting_meeting: '12-10会議_新(会議メモ)', r5_meeting_deep: '12-10会議_新(じっくり整理)', r5_failed_standard: '12-03訪問_新(標準)', r6_lecture_auto: '12-18研修_新(内容に合わせる)' };
  const made = await g.files.list({ q: `'${folder}' in parents and trashed = false`, fields: 'files(id,name)', pageSize: 100, supportsAllDrives: true, includeItemsFromAllDrives: true });
  for (const f of made.data.files) {
    if (!/^r[1-6](-\w+)?_(meeting|lecture|failed)_\w+\.txt$/.test(f.name)) continue;
    const to = label[f.name.replace(/\.txt$/, '')];
    await g.files.update({ fileId: f.id, supportsAllDrives: true, requestBody: to ? { name: `${to}.txt` } : { trashed: true } });
    console.log(f.name, to ? 'renamed' : 'trashed');
  }
  process.exit(0);
})().catch((e) => { console.error(e.message.slice(0, 200)); process.exit(1); });

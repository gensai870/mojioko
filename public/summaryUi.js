// 要約の画面: 型(テンプレート)の選択、文字起こし済みファイルの要約と作り直し、前の要約の表示。
// app.js の関数($、toast、fetchHistory、postChatWithRetry、setDriveRowStatus など)を使うので、app.js より後に読み込む。
const SUMMARY_TEMPLATE_STORAGE = 'mojioko:summaryTemplate';
const defaultSummaryTemplate = () => $('#optSummaryTemplate').value;

{
  const sel = $('#optSummaryTemplate');
  SummaryCore.TEMPLATES.forEach((t) => sel.add(new Option(t.label, t.id)));
  const saved = localStorage.getItem(SUMMARY_TEMPLATE_STORAGE);
  if (SummaryCore.TEMPLATES.some((t) => t.id === saved)) sel.value = saved;
  const note = () => { $('#summaryTemplateNote').textContent = SummaryCore.TEMPLATES.find((t) => t.id === sel.value).description; };
  sel.addEventListener('change', () => { localStorage.setItem(SUMMARY_TEMPLATE_STORAGE, sel.value); note(); });
  note();
}

// 型を選ぶ画面を出す。選んだ型のidを返す(やめたときはnull)
function chooseSummaryTemplate(fileName, current) {
  const dlg = $('#templateDialog');
  $('#templateDialogFile').textContent = fileName || '';
  const list = $('#templateDialogList');
  list.innerHTML = '';
  SummaryCore.TEMPLATES.forEach((t) => {
    const label = document.createElement('label');
    label.className = 'template-option';
    const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'summaryTemplate', value: t.id });
    input.checked = t.id === (current || defaultSummaryTemplate());
    const text = document.createElement('span');
    const name = document.createElement('b');
    name.textContent = t.label;
    const desc = document.createElement('small');
    desc.textContent = t.description;
    text.append(name, desc);
    label.append(input, text);
    list.appendChild(label);
  });
  dlg.returnValue = '';
  dlg.showModal();
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok' ? list.querySelector('input:checked').value : null), { once: true });
  });
}

// 選択中のエンジンで要約を作る(手順は summaryCore.js。長い録音は、抜き出した要点を履歴に保存しながら進める)
function createSummary(text, { fileName, template, historyId, notes, status }) {
  const engine = summaryEngine();
  return SummaryCore.summarize({
    text: SummaryCore.plainText(text),
    meta: { fileName },
    template,
    engine,
    status,
    chat: ({ type, content, maxTokens, template: t, effort }) => postChatWithRetry(type, content, maxTokens, { template: t, effort }),
    cache: historyId ? {
      load: async () => { try { return JSON.parse(notes || 'null'); } catch (_) { return null; } },
      save: (v) => patchHistory(historyId, { summary_notes: JSON.stringify(v) }).catch(() => {}), // 保存できなくても、要約は続ける
    } : null,
  });
}
// app.js に chatEngine があれば(Mac内だけのモード)、それに従う
function summaryEngine() { return (typeof chatEngine === 'function' ? chatEngine : currentEngine)(); }

async function patchHistory(historyId, body) {
  const res = await fetch(`/api/history/${encodeURIComponent(historyId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error('履歴への保存に失敗しました');
}

// ---- 結果画面 ----
let resultCtx = null; // いま結果画面に出しているもの { historyId, driveFileId, fileName, text, summaries }
let summarizing = false;

function setResultContext(ctx, show = 'text') {
  resultCtx = ctx;
  $('#summaryRow').style.display = ctx ? 'flex' : 'none';
  $('#summaryStatus').textContent = '';
  if (!ctx) return;
  renderSummaryVersions(show);
}
function renderSummaryVersions(show) {
  const sel = $('#resultViewSelect');
  sel.innerHTML = '';
  sel.add(new Option('文字起こし', 'text'));
  resultCtx.summaries.forEach((s, i) => {
    const when = s.created_at ? ` ${new Date(s.created_at).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` : '';
    sel.add(new Option(`要約: ${SummaryCore.templateLabel(s.template)}${when}`, String(i)));
  });
  sel.value = show === 'summary' && resultCtx.summaries.length ? '0' : 'text';
  sel.style.display = resultCtx.summaries.length ? '' : 'none';
  $('#resummarizeBtn').textContent = resultCtx.summaries.length ? '別の型で要約' : '要約を作る';
  showSelectedResult();
}
function showSelectedResult() {
  const v = $('#resultViewSelect').value;
  $('#resultText').value = v === 'text' ? resultCtx.text : resultCtx.summaries[Number(v)].content;
}
$('#resultViewSelect').addEventListener('change', showSelectedResult);
$('#resummarizeBtn').addEventListener('click', async () => {
  if (!resultCtx) return;
  const template = await chooseSummaryTemplate(resultCtx.fileName);
  if (template) runSummary({ ...resultCtx }, template);
});

function contextFromHistory(row, driveFileId) {
  return { historyId: row.id, driveFileId, fileName: row.file_name || '', text: row.full_text, notes: row.summary_notes, summaries: row.summaries || [] };
}

// 要約を作って、履歴に残し、結果画面に出す。前の要約は消さない
async function runSummary(ctx, template) {
  if (summarizing) { toast('ほかの要約を作成中です。終わってからお試しください'); return; }
  summarizing = true;
  const status = (m, isError) => {
    if (ctx.driveFileId) setDriveRowStatus(ctx.driveFileId, m, isError);
    if (resultCtx && resultCtx.text === ctx.text) $('#summaryStatus').textContent = m;
    else if (!ctx.driveFileId) toast(m);
  };
  try {
    status(`「${SummaryCore.templateLabel(template)}」の型で要約しています…`);
    const summary = await createSummary(ctx.text, { ...ctx, template, status });
    if (ctx.historyId) await patchHistory(ctx.historyId, { summary, summary_template: template });
    ctx.summaries = [{ template, content: summary, created_at: new Date().toISOString() }, ...ctx.summaries];
    if (ctx.historyId) ctx.notes = (await fetchHistory(ctx.historyId)).summary_notes;
    setResultContext(ctx, 'summary');
    $('#resultCard').style.display = 'flex';
    status('要約が完了しました');
    toast('要約が完了しました');
    if ($('#driveFileList').children.length) $('#driveListBtn').click();
  } catch (e) {
    status(`エラー: ${e.message}`, true);
    toast(e.message);
  } finally {
    summarizing = false;
  }
}

// Driveの一覧の「要約に進む」: 型を選んでから要約する
async function summarizeHistory(historyId, fileName, driveFileId) {
  const template = await chooseSummaryTemplate(fileName);
  if (!template) return;
  try {
    const row = await fetchHistory(historyId);
    await runSummary(contextFromHistory(row, driveFileId), template);
  } catch (e) {
    setDriveRowStatus(driveFileId, `エラー: ${e.message}`, true);
    toast(e.message);
  }
}

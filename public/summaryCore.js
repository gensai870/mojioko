// 要約の手順(画面と自動処理の両方で使う)。
// 長い文字起こしは「部分ごとに要点を抜き出す → 選んだ型で1回でまとめる」。抜き出した要点は保存でき、別の型で作り直すときに使い回す。
// 実際のAIへの送信(chat)、保存(cache)、進み具合の表示(status)は、呼び出す側が渡す。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SummaryCore = factory();
})(typeof self !== 'undefined' ? self : this, () => {
  const TEMPLATES = [
    { id: 'standard', label: '標準', description: '今までの形式。全体の要約、トピックごとの要点、アクション項目の表。' },
    { id: 'auto', label: '内容に合わせる', description: '会議・講演・相談などの種類を見分けて、構成を自動で変えます。' },
    { id: 'deep', label: 'じっくり整理(推論)', description: '話のつながりを考えてから、重要な順にまとめます。食い違いや推測も分けて示します。' },
    { id: 'meeting', label: '会議メモ', description: 'キーワード、日時・場所・参加者、議題ごとの結論、次の手配のチェックリスト。' },
  ];
  const templateLabel = (id) => (TEMPLATES.find((t) => t.id === id) || TEMPLATES[0]).label;

  // Groq(openai/gpt-oss-120b)は1分8,000トークンまでで、入力と出力上限の合計がこれを超えると送れない。
  // 日本語の文字起こしは1文字あたり約0.8トークン(実測0.73〜0.79)。
  const GROQ_CHUNK_CHARS = 5500; // 抜き出し1回に渡す文字数
  const GROQ_NOTES_CHARS = 5200; // まとめに渡す要点の合計文字数
  const CHUNK_TOKENS = 1900;
  const FINAL_TOKENS = 3000;
  const REASONING_FINAL_TOKENS = 5000; // 「じっくり整理」は、考える分も出力の上限に数えられるので多めに取る
  const GROQ_REQUEST_TOKENS = 7800;
  const PROMPT_TOKENS = 1450; // 指示文の分(実測の最大は約1,270)と、本文の後に付ける確認の分
  const GROK_FINAL_TOKENS = 5000;
  const CACHE_VERSION = 1;
  const MAX_CHARS = 400000;

  // 保存済みの文字起こし(先頭の【ファイル】などと、各行の時刻)から、本文だけを取り出す。時刻がない形式はそのまま使う
  function plainText(fullText) {
    const lines = String(fullText || '').replace(/\r/g, '').split('\n');
    const timed = lines.filter((l) => /^\[\d+:\d{2}/.test(l));
    const body = timed.length ? timed.map((l) => l.replace(/^\[[\d:.]+\]\s*/, '')) : lines.filter((l) => !/^【(ファイル|日時|タイトル)】/.test(l));
    return body.map((l) => l.trim()).filter(Boolean).join('\n').slice(0, MAX_CHARS);
  }

  // 短い行をつないで、余分な改行(トークン)を減らす。話者ラベルの行は、行頭に残す
  function joinShortLines(text) {
    const out = [];
    for (const line of text.split('\n')) {
      const last = out[out.length - 1];
      if (last !== undefined && last.length + line.length < 120 && !/^話者\d+[:：]/.test(line)) out[out.length - 1] = `${last} ${line}`;
      else out.push(line);
    }
    return out.join('\n');
  }

  function splitText(text, size) {
    const lines = [];
    for (let l of text.split('\n')) {
      while (l.length > size) { lines.push(l.slice(0, size)); l = l.slice(size); }
      lines.push(l);
    }
    // 最後だけ極端に短くならないよう、必要な数に均等に分ける
    const total = lines.reduce((n, l) => n + l.length + 1, 0);
    const target = Math.min(size, Math.ceil(total / Math.ceil(total / size)) + 100);
    const out = [];
    let cur = '';
    for (const l of lines) {
      if (cur && cur.length + l.length + 1 > target) { out.push(cur); cur = l; } else cur = cur ? `${cur}\n${l}` : l;
    }
    if (cur) out.push(cur);
    return out;
  }

  function recordingInfo(meta, text) {
    const m = String((meta && meta.fileName) || '').match(/(\d{4})-(\d{2})-(\d{2})(?:[ T_]+(\d{2})[_:](\d{2}))?/);
    const when = m ? `${m[1]}年${Number(m[2])}月${Number(m[3])}日${m[4] ? ` ${m[4]}:${m[5]}` : ''}` : '不明';
    return `【録音情報】\n日時: ${when}\n話者の区別: ${/^話者\d+[:：]/m.test(text) ? 'あり' : 'なし(発言者は書かない)'}`;
  }

  // 「**出力**」のような余計な1行目や、全体を囲むコードブロックを取り除く
  function cleanOutput(raw) {
    let t = String(raw || '').trim().replace(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/i, '$1').trim();
    t = t.replace(/^(?:[*#\s【]*(?:出力|要約|会議メモ)[】*\s:：]*\n+)+(?=\S)/, '');
    // 語られていない担当・期限の「(担当: —、期限: 不明)」は、読みにくいだけなので消す
    const none = '(?:[-—–ー]+|不明|未定|なし)';
    t = t.replace(new RegExp(`担当\\s*[:：]\\s*${none}\\s*[、,]\\s*(?=期限\\s*[:：])`, 'g'), '')
      .replace(new RegExp(`[、,]\\s*期限\\s*[:：]\\s*${none}\\s*(?=[)）])`, 'g'), '')
      .replace(new RegExp(`\\s*[(（]\\s*(?:担当|期限)\\s*[:：]\\s*${none}\\s*[)）]`, 'g'), '')
      .replace(/[ \t]+$/gm, '').replace(/\n-{3,}\s*$/, '');
    return t.trim();
  }

  // ---- 数字の照合 ----
  // 要約に出てくる数字が、元の文字起こし(または録音の日時)にあるかを機械的に調べる。なければ、要約の最後に「要確認」として並べる。
  const KANJI = { 〇: 0, 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  function kanjiToNumber(s) {
    if (!/[十百千万]/.test(s)) return [...s].map((c) => KANJI[c]).join('');
    let total = 0, section = 0, digit = 0;
    for (const c of s) {
      if (c in KANJI) digit = digit * 10 + KANJI[c];
      else if (c === '万') { total += (section + digit || 1) * 10000; section = 0; digit = 0; }
      else { section += (digit || 1) * { 十: 10, 百: 100, 千: 1000 }[c]; digit = 0; }
    }
    return String(total + section + digit);
  }
  function numbersIn(text) {
    const t = String(text).normalize('NFKC').replace(/(\d),(?=\d{3})/g, '$1');
    const found = new Set();
    // 「1万3000」「3千」「130万」は、数字のまま(1と3000)でも、まとめた値(13000)でも一致とみなす
    for (const m of t.matchAll(/(\d+(?:\.\d+)?)(万|千|百)(\d+)?/g)) {
      const unit = { 万: 10000, 千: 1000, 百: 100 }[m[2]];
      found.add(String(Number(m[1]) * unit + Number(m[3] || 0)));
    }
    for (const m of t.matchAll(/\d+(?:\.\d+)?/g)) found.add(String(Number(m[0])));
    for (const m of t.matchAll(/[〇零一二三四五六七八九十百千万]+/g)) if (/[〇零一二三四五六七八九十百千]/.test(m[0])) found.add(String(Number(kanjiToNumber(m[0]))));
    return found;
  }
  function unverifiedNumbers(summary, sourceText, info) {
    const known = numbersIn(`${sourceText}\n${info || ''}`);
    const out = [];
    // 「10日」としか語られていないのに「1月10日」と書くような、月や年の補いを見つける
    const src = `${sourceText}\n${info || ''}`.normalize('NFKC').replace(/\s/g, '');
    const digits = src.replace(/[〇零一二三四五六七八九十]+(?=[月日年])/g, (k) => kanjiToNumber(k));
    for (const m of String(summary).normalize('NFKC').matchAll(/(?:(\d{4})年\s*)?(\d{1,2})月(?:\s*(\d{1,2})日)?/g)) {
      const [, y, mo, d] = m;
      const dayOk = !d || new RegExp(`(?<!\\d)0?${Number(mo)}月の?0?${Number(d)}日`).test(digits);
      const yearOk = !y || digits.includes(`${y}年${Number(mo)}月`) || (digits.split(`${y}年`).length > (String(info || '').includes(`${y}年`) ? 2 : 1));
      if ((!dayOk || !yearOk) && !out.includes(m[0])) out.push(m[0]);
    }
    for (const line of String(summary).split('\n')) {
      const body = line.normalize('NFKC').replace(/(\d),(?=\d{3})/g, '$1').replace(/^\s*(?:#+\s*)?(?:[-*]\s+)?(?:\d+[.)]\s+)?/, '').replace(/(^|[\s:：。])\d+[.)]\s+/g, '$1').replace(/話者\d+/g, '');
      for (const m of body.matchAll(/(\d+(?:\.\d+)?)(万|千|百)?(\d+)?([^\d\s、。,.()|*:~〜\-]{0,3})/g)) {
        const parts = [m[1], m[3]].filter(Boolean).map((n) => String(Number(n)));
        const whole = m[2] ? String(Number(m[1]) * { 万: 10000, 千: 1000, 百: 100 }[m[2]] + Number(m[3] || 0)) : null;
        if ((whole && known.has(whole)) || parts.every((n) => known.has(n))) continue;
        const label = m[0].trim();
        if (!out.some((x) => x.includes(label))) out.push(label);
      }
    }
    return out;
  }

  // 要約に書かれた担当・期限が、元の文字起こしに出てくるかを調べる(AIが、もっともらしい部署名や期限を作ることがあるため)
  function unverifiedAssignments(summary, sourceText, info) {
    const norm = (t) => String(t).normalize('NFKC').replace(/[\s「」『』*]/g, '');
    const source = norm(`${sourceText}\n${info || ''}`);
    const known = numbersIn(`${sourceText}\n${info || ''}`);
    const blank = /^(?:[-—ー–]*|なし|不明|未定|記載なし|語られていない|要確認|〇〇)$/;
    const found = [];
    const add = (kind, value) => {
      for (const raw of value.split(/[、,・/]|と(?=話者)/)) {
        const v = norm(raw).replace(/\((?:要確認|推定)\)/g, '').replace(/^\d{4}年(?=\D)/, '');
        if (blank.test(v)) continue;
        const core = v.replace(/(?:さん|くん|君|氏|先生|様|側|の担当者?)$/, '').replace(/(?:以内|まで(?:に)?|ごろ|頃|以降|以後|中|予定|を目途に?)+$/, '');
        if (kind === '期限' && /^(?:\d+年)?\d+月(?:\d+日)?|^\d+日/.test(core) && [...numbersIn(core)].every((n) => known.has(n))) continue;
        if (core && source.includes(core)) continue;
        const label = `${kind}「${raw.trim()}」`;
        if (!found.includes(label)) found.push(label);
      }
    };
    let cols = null;
    for (const line of String(summary).split('\n')) {
      if (/^\s*\|/.test(line)) {
        const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
        if (cells.includes('担当') || cells.includes('期限')) cols = { 担当: cells.indexOf('担当'), 期限: cells.indexOf('期限') };
        else if (cols && !/^[\s:|-]+$/.test(line)) for (const k of ['担当', '期限']) if (cols[k] >= 0 && cells[cols[k]]) add(k, cells[cols[k]]);
      } else {
        cols = null;
        for (const m of line.matchAll(/(担当|期限)\s*[:：]\s*([^、,。()()|]+)/g)) add(m[1], m[2]);
      }
    }
    return found;
  }

  /**
   * 要約を作る。
   * chat({ type: 'summarize'|'summarize-chunk'|'summarize-condense', content, maxTokens, template, effort }) → { text, finish }
   */
  async function summarize({ text, meta = {}, template = 'standard', engine, chat, cache, status = () => {} }) {
    const source = joinShortLines(text);
    const info = recordingInfo(meta, source);

    const finalize = async (body, heading, maxTokens) => {
      // 長さの指示は、指示文だけだと守られにくいので、本文の後にも書く
      const content = `${info}\n\n【${heading}】\n${body}\n\n【書く前の確認】\n- 全体で2,500字以内。小見出し(###)は多くても6つにまとめ、大事でない話題は省く。\n- 一度書いた内容を、別の見出しで繰り返さない。\n- 因果関係や、賛成・反対の向きを取り違えない。意味がはっきりしないことは書かない。`;
      let r = await chat({ type: 'summarize', template, content, maxTokens, effort: template === 'deep' ? 'medium' : 'low' });
      // 考える分で出力の上限を使い切ると、空や途中で切れた要約になる。考える量を減らして、1回だけやり直す
      if (template === 'deep' && (!cleanOutput(r.text) || r.finish === 'length')) r = await chat({ type: 'summarize', template, content, maxTokens, effort: 'low' });
      const summary = cleanOutput(r.text);
      if (!summary) throw new Error('要約が空で返ってきました。もう一度お試しください');
      const unknown = [...unverifiedNumbers(summary, source, info), ...unverifiedAssignments(summary, source, info)];
      return [
        summary,
        r.finish === 'length' ? '(長さの上限に達したため、ここで途切れています)' : '',
        unknown.length ? `※要確認: 次の内容は、元の文字起こしで見つかりませんでした。\n${unknown.map((n) => `- ${n}`).join('\n')}` : '',
      ].filter(Boolean).join('\n\n');
    };

    // Grokは長文をそのまま1回で読める。Groqも、短ければ分けない
    if (engine === 'grok') return finalize(source, '文字起こし', GROK_FINAL_TOKENS);
    // 出力の上限は、入力の長さに合わせて、1回に送れるトークン数に収まる範囲で決める
    const finalTokens = (body) => Math.min(template === 'deep' ? REASONING_FINAL_TOKENS : FINAL_TOKENS, GROQ_REQUEST_TOKENS - PROMPT_TOKENS - Math.ceil((body.length + info.length + 30) * 0.8));
    if (source.length <= GROQ_NOTES_CHARS) return finalize(source, '文字起こし', finalTokens(source));

    // 1) 部分ごとに要点を抜き出す(途中まで保存してあれば、続きから)
    const parts = splitText(source, GROQ_CHUNK_CHARS);
    const key = `${CACHE_VERSION}:${GROQ_CHUNK_CHARS}:${source.length}:${parts.length}`;
    const saved = cache ? await cache.load() : null;
    const notes = saved && saved.key === key && Array.isArray(saved.notes) ? saved.notes.slice(0, parts.length) : [];
    const goal = Math.max(500, Math.min(1800, Math.floor((GROQ_NOTES_CHARS / parts.length) * 0.9)));
    const extract = async (part, label, chars, depth = 0) => {
      const r = await chat({ type: 'summarize-chunk', content: `(${label})この部分の要点を、${chars}字以内で抜き出してください。\n\n${part}`, maxTokens: CHUNK_TOKENS, effort: 'low' });
      const t = cleanOutput(r.text);
      if (t.length >= 40 && r.finish !== 'length') return t;
      if (depth < 1 && part.length > 1500) {
        // 空や途中切れのまま進めると、その部分が要約から丸ごと抜ける。半分に分けてやり直す
        const halves = splitText(part, Math.ceil(part.length / 2) + 100);
        const res = [];
        for (const h of halves) res.push(await extract(h, label, Math.ceil(chars / halves.length), depth + 1));
        return res.join('\n');
      }
      return t || '- (この部分は、要点を抜き出せませんでした)';
    };
    for (let i = notes.length; i < parts.length; i++) {
      status(`要点を抜き出しています ${i + 1}/${parts.length}`);
      notes.push(await extract(parts[i], `全${parts.length}部分のうち${i + 1}番目`, goal));
      if (cache) await cache.save({ key, notes });
    }
    if (notes.length === parts.length && saved && saved.key === key && saved.notes.length === parts.length) status('前回抜き出した要点を使います');

    // 2) まとめて渡せる長さを超えるときだけ、必要な分だけ短くする
    let level = notes;
    for (let round = 0; round < 3; round++) {
      const total = level.join('\n\n').length;
      if (total <= GROQ_NOTES_CHARS) break;
      status('要点が多いため、重複をまとめています');
      const groups = splitText(level.join('\n\n'), GROQ_CHUNK_CHARS);
      const next = [];
      for (const g of groups) {
        const chars = Math.floor(((GROQ_NOTES_CHARS * 0.9) * g.length) / total);
        const r = await chat({ type: 'summarize-condense', content: `${chars}字以内にしてください。\n\n${g}`, maxTokens: Math.min(3000, Math.ceil(chars * 0.9) + 700), effort: 'low' });
        next.push(cleanOutput(r.text) || g.slice(0, chars));
      }
      level = next;
    }

    status(`「${templateLabel(template)}」の型でまとめています`);
    const body = level.join('\n\n').slice(0, GROQ_NOTES_CHARS + 300);
    return finalize(body, '録音の要点(話された順)', finalTokens(body));
  }

  return { TEMPLATES, templateLabel, plainText, summarize, _test: { splitText, joinShortLines, cleanOutput, numbersIn, unverifiedNumbers, unverifiedAssignments, recordingInfo, GROQ_CHUNK_CHARS, GROQ_NOTES_CHARS, CHUNK_TOKENS, FINAL_TOKENS } };
});

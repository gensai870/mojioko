// 「Mac内だけで処理」モード。Macに入れた補助アプリ(mac/MojiokoMac.swift)に、同じMacの中(127.0.0.1)だけで音声を渡す。
// 音声は、このモードではどのサーバーにも送らない。うまくいかないときも、GroqやGrokには自動で切り替えない。
const MAC_HELPER_URL = 'http://127.0.0.1:47821';
const MAC_SEND_TEXT_STORAGE = 'mojioko:macSendText';

class MacHelperError extends Error {}

async function macHelperHealth() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000); // 初回はブラウザの許可の確認が出るため、長めに待つ
  try {
    const res = await fetch(`${MAC_HELPER_URL}/health`, { signal: ctrl.signal, cache: 'no-store' });
    const data = await res.json();
    if (data.app !== 'mojioko-mac') throw new Error('not mojioko-mac');
    return data;
  } finally { clearTimeout(timer); }
}

// 補助アプリがそのまま読めない形式を、ブラウザの中で16kHzモノラルのWAV 1本に変換する
async function toMono16kWav(file, onProgress) {
  const chunks = await splitAudioFile(file, 120, onProgress);
  const parts = [];
  let total = 0; // これまでのサンプル数
  let ac = null;
  try {
    for (let i = 0; i < chunks.length; i++) {
      let blob = chunks[i].blob;
      if (blob.type !== 'audio/wav') {
        ac = ac || new (window.AudioContext || window.webkitAudioContext)();
        blob = (await renderMono16kWav(await ac.decodeAudioData(await blob.arrayBuffer()), 0)).blob;
      }
      // 区切りごとのわずかな長さの違いで時刻がずれないように、次の区切りの開始位置に合わせる
      const next = chunks[i + 1];
      let samples = (blob.size - 44) / 2;
      const want = next ? Math.max(0, Math.round(next.offset * TARGET_RATE) - total) : samples;
      parts.push(blob.slice(44, 44 + Math.min(samples, want) * 2));
      if (want > samples) parts.push(new Uint8Array((want - samples) * 2));
      total += want;
    }
  } finally { if (ac) ac.close(); }
  if (!total) throw new Error('音声を読み取れませんでした');
  const head = new DataView(await pcmToWavBlob(new Float32Array(0), TARGET_RATE).arrayBuffer());
  head.setUint32(4, 36 + total * 2, true);
  head.setUint32(40, total * 2, true);
  return new Blob([head, ...parts], { type: 'audio/wav' });
}

async function macPost(body, ext, language) {
  try {
    return await fetch(`${MAC_HELPER_URL}/transcribe?${new URLSearchParams({ lang: language === 'en' ? 'en' : 'ja', ext })}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Mojioko-Mac': '1' },
      body,
    });
  } catch (_) {
    throw new MacHelperError('Macの補助アプリに接続できません。①の案内を確認してください(音声はどこにも送っていません)');
  }
}

// 文字起こしして、セグメントの配列を返す
async function transcribeOnMac({ file, language }, { onStatus, onProgress }) {
  const ext = ((file.name || '').match(/\.([A-Za-z0-9]{1,5})$/) || [])[1] || '';
  let res = await macPost(file, ext, language);
  if (res.status === 415) {
    onStatus('この形式はMacの音声認識でそのまま読めないため、ブラウザの中で変換しています…');
    res = await macPost(await toMono16kWav(file), 'wav', language);
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new MacHelperError(data.error || `補助アプリのエラー(HTTP ${res.status})`);
  }

  const segments = [];
  let finished = false;
  let modelNoted = -1;
  const handle = (line) => {
    if (!line.trim()) return;
    const ev = JSON.parse(line);
    if (ev.type === 'model') {
      const pct = Math.floor((ev.progress || 0) * 10) * 10;
      if (pct > modelNoted) { modelNoted = pct; onStatus(`初回だけ、macOSが言語モデルをAppleからダウンロードしています… ${pct}%`); }
    } else if (ev.type === 'start') {
      onStatus(`Macの中で文字起こし中…(録音の長さ ${secToHhmmss(ev.duration)})`);
    } else if (ev.type === 'segment') {
      segments.push({ start: ev.start, end: ev.end, text: ev.text });
      onProgress(ev.progress || 0);
    } else if (ev.type === 'error') {
      throw new MacHelperError(ev.message);
    } else if (ev.type === 'done') finished = true;
  };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    let r;
    try { r = await reader.read(); } catch (_) { throw new MacHelperError('補助アプリとの接続が途中で切れました'); }
    buf += r.done ? decoder.decode() : decoder.decode(r.value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    lines.forEach(handle);
    if (r.done) break;
  }
  if (!finished) throw new MacHelperError('補助アプリとの接続が途中で切れました'); // 途中までの結果を完成品として扱わない
  if (!segments.length) throw new MacHelperError('音声から言葉を聞き取れませんでした');
  return segments;
}

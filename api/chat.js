// Groqチャット補完のステートレスプロキシ(要約・note記事・SNS投稿生成)。
// ローカル版のgroqChat.js相当だが、429時にサーバー側でsleepして待つことはしない
// (Vercel関数のタイムアウトに引っかかるため)。429はそのままクライアントへ返し、待って再送するのはブラウザ側。
const { TITLE_PROMPT, summaryPrompt, CHUNK_PROMPT, CONDENSE_PROMPT, groqReasoning, GROQ_SUMMARY_MODEL, shouldSwitchModel, PROPOSE_PROMPT, GENERATE_PROMPT, SOCIAL_PROMPTS } = require('../lib/promptTemplates');

const { requireLogin } = require('../lib/auth');

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_CHAT_MODEL = process.env.GROQ_CHAT_MODEL || 'openai/gpt-oss-120b';
// x-grok-key ヘッダーがあればGrok(xAI)へ転送する。1Mトークンの文脈に対応するため、長文でも分割せず1回で要約できる。
const GROK_CHAT_URL = 'https://api.x.ai/v1/chat/completions';
const GROK_CHAT_MODEL = process.env.GROK_CHAT_MODEL || 'grok-4.20-0309-non-reasoning';

function buildMessages(promptType, content, template) {
  switch (promptType) {
    case 'title':
      return [{ role: 'system', content: TITLE_PROMPT }, { role: 'user', content }];
    case 'summarize':
      return [{ role: 'system', content: summaryPrompt(template) }, { role: 'user', content }];
    case 'summarize-chunk':
      return [{ role: 'system', content: CHUNK_PROMPT }, { role: 'user', content }];
    case 'summarize-condense':
      return [{ role: 'system', content: CONDENSE_PROMPT }, { role: 'user', content }];
    case 'article-propose':
      return [{ role: 'system', content: PROPOSE_PROMPT }, { role: 'user', content: `【要約】\n${content}` }];
    case 'article-generate':
      return [{ role: 'system', content: GENERATE_PROMPT }, { role: 'user', content }];
    case 'social-x':
      return [{ role: 'system', content: SOCIAL_PROMPTS.x }, { role: 'user', content }];
    case 'social-instagram':
      return [{ role: 'system', content: SOCIAL_PROMPTS.instagram }, { role: 'user', content }];
    default:
      return null;
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-groq-key, x-grok-key');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!requireLogin(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ error: { message: 'METHOD_NOT_ALLOWED' } });

  const grokKey = req.headers['x-grok-key'];
  const apiKey = grokKey || req.headers['x-groq-key'];
  if (!apiKey) return res.status(400).json({ error: { message: 'APIキーが指定されていません' } });

  const chunks = [];
  for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString());
  } catch (e) {
    return res.status(400).json({ error: { message: 'INVALID_JSON' } });
  }

  const { promptType, content, maxTokens, template, effort } = body;
  const messages = buildMessages(promptType, content, template);
  const isSummary = /^summarize/.test(promptType);
  const models = grokKey ? [GROK_CHAT_MODEL] : isSummary ? [...new Set([GROQ_SUMMARY_MODEL, GROQ_CHAT_MODEL])] : [GROQ_CHAT_MODEL];
  if (!messages) return res.status(400).json({ error: { message: `不明なpromptType: ${promptType}` } });

  try {
    const send = (model) => fetch(grokKey ? GROK_CHAT_URL : GROQ_CHAT_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, ...(grokKey ? {} : groqReasoning(model, effort || (isSummary ? 'low' : ''))), temperature: isSummary ? 0.3 : 0.7, max_tokens: maxTokens || (promptType === 'summarize' ? 3500 : promptType === 'summarize-chunk' ? 1200 : 2000) }),
    });

    let groqRes = await send(models[0]);
    // 要約用のモデルが使えないとき(1日の上限、提供終了など)は、今までのモデルで作る
    if (models[1] && !groqRes.ok && shouldSwitchModel(groqRes.status, await groqRes.clone().text())) groqRes = await send(models[1]);

    for (const key of ['x-ratelimit-limit-tokens', 'x-ratelimit-remaining-tokens', 'x-ratelimit-reset-tokens']) {
      const v = groqRes.headers.get(key);
      if (v) res.setHeader(key, v);
    }

    const data = await groqRes.json();
    if (!groqRes.ok) return res.status(groqRes.status).json(data);

    const text = data.choices?.[0]?.message?.content || '';
    return res.status(200).json({ text, finish: data.choices?.[0]?.finish_reason || '' });
  } catch (e) {
    return res.status(502).json({ error: { message: `プロキシエラー: ${e.message}` } });
  }
};

module.exports.config = { api: { bodyParser: false } };

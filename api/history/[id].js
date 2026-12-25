const { query, ensureSchema } = require('../../lib/db');

const { requireLogin } = require('../../lib/auth');

module.exports = async function handler(req, res) {
  if (!requireLogin(req, res)) return;
  const url = new URL(req.url, 'http://x');
  const id = decodeURIComponent(url.pathname.split('/').pop());

  try {
    await ensureSchema();

    if (req.method === 'GET') {
      const r = await query(`SELECT * FROM history WHERE id = $1`, [id]);
      if (!r.rows.length) return res.status(404).json({ error: { message: 'NOT_FOUND' } });
      const row = r.rows[0];
      const v = await query(`SELECT template, content, created_at FROM summary_versions WHERE history_id = $1 ORDER BY id DESC`, [id]);
      row.summaries = v.rows.length ? v.rows : row.summary ? [{ template: row.summary_template || 'standard', content: row.summary, created_at: null }] : [];
      return res.json(row);
    }

    if (req.method === 'PATCH') {
      const chunks = [];
      for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString());
      } catch (e) {
        return res.status(400).json({ error: { message: 'INVALID_JSON' } });
      }

      // 要約を作り直すときは、前の要約を消さずに summary_versions に残す
      if (typeof body.summary === 'string' && body.summary) {
        await query(
          `INSERT INTO summary_versions (history_id, template, content, created_at)
           SELECT id, COALESCE(summary_template, 'standard'), summary, processed_at FROM history
           WHERE id = $1 AND summary <> '' AND NOT EXISTS (SELECT 1 FROM summary_versions WHERE history_id = $1)`,
          [id]
        );
        body.summary_template = body.summary_template || 'standard';
        body.summary_drive_saved = body.summary_drive_saved || 0; // 新しい要約は、まだDriveに保存していない
        await query(`INSERT INTO summary_versions (history_id, template, content) VALUES ($1, $2, $3)`, [id, body.summary_template, body.summary]);
      }

      const allowed = ['summary', 'summary_template', 'summary_notes', 'article', 'genre', 'summary_drive_saved', 'drive_saved', 'title', 'drive_text_file_id', 'full_text'];
      const sets = [];
      const values = [];
      for (const key of allowed) {
        if (body[key] === undefined) continue;
        values.push(body[key]);
        sets.push(`${key} = $${values.length}`);
      }
      if (!sets.length) return res.status(400).json({ error: { message: '更新項目がありません' } });
      values.push(id);
      await query(`UPDATE history SET ${sets.join(', ')} WHERE id = $${values.length}`, values);
      return res.json({ ok: true });
    }

    return res.status(405).json({ error: { message: 'METHOD_NOT_ALLOWED' } });
  } catch (e) {
    res.status(500).json({ error: { message: e.message } });
  }
};

module.exports.config = { api: { bodyParser: false } };

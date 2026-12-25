// Supabase(Postgres)接続。
// クライアント駆動方式(ブラウザが分割・進捗管理)のため、ローカル版にあった
// jobs/job_segments(サーバー常駐ジョブ管理用)テーブルはここでは不要。
// 履歴・設定・テンプレート・使用量カウンタ・Drive連携の永続化のみを担う。
const { Pool } = require('pg');

let pool;
function getPool() {
  if (!pool) {
    const connectionString = process.env.SUPABASE_DB_URL;
    if (!connectionString) throw new Error('SUPABASE_DB_URL が設定されていません');
    pool = new Pool({ connectionString, ssl: { rejectUnauthorized: false } });
  }
  return pool;
}

async function query(sql, params) {
  return getPool().query(sql, params);
}

let initPromise = null;
async function ensureSchema() {
  if (!initPromise) {
    initPromise = query(`
      CREATE TABLE IF NOT EXISTS history (
        id TEXT PRIMARY KEY,
        file_name TEXT,
        source_type TEXT,
        source_key TEXT,
        processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        output_format TEXT,
        mode TEXT,
        full_text TEXT,
        translated_text TEXT,
        drive_saved INTEGER DEFAULT 0,
        summary TEXT,
        article TEXT,
        genre TEXT,
        summary_drive_saved INTEGER DEFAULT 0
      );
      -- タイトル(AI自動生成+手動編集)と、Driveに保存した文字起こしテキストのファイルID
      ALTER TABLE history ADD COLUMN IF NOT EXISTS title TEXT;
      ALTER TABLE history ADD COLUMN IF NOT EXISTS drive_text_file_id TEXT;

      -- 要約の型(public/summaryCore.js の TEMPLATES の id)と、長い録音から抜き出した要点(別の型で作り直すときに使い回す。JSON)
      ALTER TABLE history ADD COLUMN IF NOT EXISTS summary_template TEXT;
      ALTER TABLE history ADD COLUMN IF NOT EXISTS summary_notes TEXT;
      -- 作り直す前の要約も残す(history.summary には、いちばん新しいものが入る)
      CREATE TABLE IF NOT EXISTS summary_versions (
        id BIGSERIAL PRIMARY KEY,
        history_id TEXT NOT NULL,
        template TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS summary_versions_history ON summary_versions (history_id);

      CREATE TABLE IF NOT EXISTS usage_counters (
        bucket TEXT PRIMARY KEY,
        seconds DOUBLE PRECISION NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS drive_processed (
        file_id TEXT PRIMARY KEY,
        file_name TEXT,
        processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS custom_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'カスタム',
        prompt TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT
      );

      -- 自動処理(GitHub Actions)の進み具合。画面が数秒おきに読んで、ログ欄に表示する
      CREATE TABLE IF NOT EXISTS job_log (
        run_id BIGINT NOT NULL,
        seq INTEGER NOT NULL,
        line TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (run_id, seq)
      );

      -- Groqの制限で要約だけ作れなかった文字起こし。次回の定期実行で要約を作り直す
      CREATE TABLE IF NOT EXISTS job_deferred_summaries (
        history_id TEXT PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS drive_tokens (
        id TEXT PRIMARY KEY DEFAULT 'shared',
        refresh_token TEXT,
        access_token TEXT,
        expiry_date BIGINT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      -- ログインの試行回数(総当たり対策)。接続元はハッシュにして入れる
      CREATE TABLE IF NOT EXISTS login_attempts (
        bucket TEXT PRIMARY KEY,
        tries INTEGER NOT NULL,
        reset_at TIMESTAMPTZ NOT NULL
      );
    `);
    initPromise.catch(() => { initPromise = null; }); // 一時的な接続の失敗を覚え込まず、次の呼び出しでやり直す
  }
  return initPromise;
}

module.exports = { query, ensureSchema };

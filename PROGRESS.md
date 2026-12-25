# mojioko Web版(試験) 進捗まとめ

このファイルは `mojioko-web`(Vercel試験版)専用の記録です。ローカル版(`ローカルソフト/`)のCLAUDE.mdとは別管理。

## 背景・方針

- チームメンバー(特にWindows)がローカル版のセットアップ(Nodeバージョン不一致、Xcode Command Line Tools、`better-sqlite3`のビルド失敗)で繰り返しつまずいたため、**Vercelで試験的に使えるWeb版**を作成。
- 位置づけは**一時的な試験運用**。将来的に本番運用が固まったら常時起動サーバー(Render/Railway/VPS等)に移行する前提。
- リポジトリ: https://github.com/gensai870/mojioko
- デプロイ先: https://mojioko.vercel.app (Vercelプロジェクト `mojioko`, プロジェクトID `prj_dpyS714iAojlKjuQVIaEnOW6Z0Wd`)

## アーキテクチャ上の主な決定

1. **ジョブ制御はブラウザが行う(サーバーは常駐しない)**。Vercelサーバーレス関数の実行時間制限に対応するため、音声はブラウザ側で分割し、1セグメントずつステートレスなプロキシへ送る。既存オンライン版(`index.html`)の実装パターンを踏襲。
2. **Groq APIキーは各自がブラウザに入力し`localStorage`に保存**。サーバーには一切保存しない。チームのGroqレート制限を個人ごとに分散させる、ローカル版の設計思想を維持。
3. **429レート制限の待機・リトライもクライアント側**(`parseRetryAfterMs`をブラウザJSに移植)。サーバー関数は待たずに即座に応答する。
4. **永続化はSupabase(Postgres)**。当初Turso(libSQL)を検討したが、ユーザー希望によりSupabaseへ変更。`pg`ライブラリで生SQLを実行し、SQLite方言との差分(`?`→`$1`、`datetime('now')`→`now()`)のみ書き換え。ジョブキュー用テーブル(`jobs`/`job_segments`)はクライアント駆動方式のため不要と判断し除外。
5. **Google Drive連携は共有の単一接続**(ローカル版と同じ単一テナント前提)。OAuthトークンはSupabaseの`drive_tokens`テーブルに保存(旧`data/tokens.json`相当)。

## 実装済み

### Stage 1: 文字起こしコア機能
- `api/whisper.js`: Groq Whisperへのステートレスプロキシ。`x-groq-key`ヘッダーで受け取ったキーを転送。
- `public/audioSplit.js`: オンライン版から移植した音声分割エンジン(WAV/MP3/OGGストリーミング分割 + フォールバック)。16kHzモノWAVに変換。
- `public/app.js`: Groqキー管理、429リトライ、分割アップロードループ、出力整形(`formatters.js`移植)。
- `public/index.html` / `style.css`: フロントUI。

### DB基盤
- `lib/db.js`: Supabase(Postgres)接続 + スキーマ初期化。`history`, `usage_counters`, `drive_processed`, `custom_templates`, `settings`, `drive_tokens` テーブル。
- 環境変数 `SUPABASE_DB_URL` (Vercelに設定済み)。

### Stage 5: Google Drive連携
- `lib/googleDrive.js`: OAuth2クライアント、トークンのSupabase読み書き、フォルダ一覧、テキスト/バイナリ読み込み、アップロード。
- `api/drive/*.js`: status, auth-url, oauth2callback, disconnect, list, text, download, upload-text, folder-name。
- フロントに「Driveと連携」「フォルダID(履歴チップで複数切り替え可)」「一覧を取得」を追加。
- 音声ファイルは「文字起こしに使う」ボタンでDriveから取得→そのまま通常の文字起こしフローに投入可能。
- テキストファイル(既存の文字起こし結果)は「読み込む」ボタンで結果欄に読み込み可能。
- 環境変数 `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_DRIVE_FOLDER_ID`, `GOOGLE_DRIVE_UPLOAD_FOLDER_ID` (Vercelに設定済み)。ローカル版と同じGoogle Cloudプロジェクトを再利用し、リダイレクトURI `https://mojioko.vercel.app/api/drive/oauth2callback` を追加登録済み。
- **注意点**: Vercelの環境変数UIは値の末尾に改行が混入しやすく、`client_id`の完全一致検証で`invalid_client`エラーになったため、`lib/googleDrive.js`側で環境変数読み込み時に必ず`.trim()`する対策済み。

### 使用量メーター
- ヘッダーに「1時間 残り Xm」「1日 残り Xm」のミニバー、Groq/Driveの接続状態を示すドット表示を追加。
- ローカル版はチーム共有の単一Groqキーだったためサーバー側で集計していたが、Web版は各自のキーを使うため**ブラウザごと(localStorage)に追跡**する設計に変更。
- 1時間の残りはGroqのWhisperレスポンスヘッダー(`x-ratelimit-*-audio-seconds`)の実測値を優先使用。1日はGroq側に実測手段がないため、ローカル版同様UTC日境界によるこのアプリ独自の目安推定。

### レイアウト調整
- 進捗ログ・開始ボタンのカードを「④ Google Driveから読み込む」の直前に移動。

## 未実装(今後の作業)

- **Stage 3: 要約・note記事・SNS投稿生成**(`api/chat.js`)。ローカル版の`groqChat.js`・`summaryTemplates.js`・各種プロンプトを移植する必要あり。
- **Drive一覧のバッジ/アクションメニュー**: ローカル版と同じ「✓済」「要約済」等のステータスバッジ、「再文字起こし」「要約に進む」「その他▾(要約をドライブに保存/note記事を提案/X用投稿を生成/Insta用投稿を生成)」の導線をDriveファイル一覧に追加する(ユーザー依頼、着手中)。
- **Stage 4: 履歴CRUD**(`api/history.js`)。
- 設定タブ。
- TPM(要約用チャットモデルのトークン/分)メーター — Stage 3実装後に追加予定。ローカル版と同じ考え方(Groqレスポンスヘッダーの実測値)。

## 既知の制約(試験版としての割り切り)

- バッチ処理はブラウザタブを開いたままにする必要がある(サーバー側常駐ワーカーが無いため)。
- OSネイティブ通知は無し。
- 非常に長い録音はセグメント数分のHTTP往復が発生し、ローカル版より体感速度が落ちる可能性がある(ただしタイムアウトでは失敗しなくなる)。

## 検証状況

- 文字起こし: 本番URLで実ファイルを使い動作確認済み。
- Drive連携: OAuth接続・フォルダ一覧・音声ダウンロード→文字起こし投入まで実際に動作確認済み(30MBの`.ogg`ファイルで確認)。
- 使用量メーター・レイアウト変更: pushしてデプロイ済み(このMD作成時点でデプロイ確認中)。

## Grok文字起こし・自動要約・バックグラウンド処理(2026-11)

- 文字起こしはGrok Voice Transcribe 2.0に固定(話者分離つき、録音全体を分割せず1回で送信)。ブラウザからxAIへ直接送る。
- 文字起こし後に、Grokでタイトルを自動作成 → 要約を自動作成。出力ファイル名は「日付_タイトル.txt」「日付_タイトル_要約.txt」(同じ日に同じタイトルなら `_2`, `_3`)。
- 結果画面の「タイトルを変更」で、履歴・Driveのテキスト/要約ファイルの名前と内容をまとめて更新できる。
- 複数ファイルの一括文字起こし(ブラウザで順次処理)と、「バックグラウンドで処理」(GitHub Actionsで処理。タブを閉じても止まらない)。
- 自動処理: `.github/workflows/auto-process.yml` が1日2回(JST 07:30 / 19:30)、Driveの未処理の音声(0.5MB超)を「文字起こし → タイトル → 要約 → Driveに保存」まで処理する。1回あたり最大30件(`MAX_FILES_PER_RUN`)。
  - 処理本体: `scripts/auto-process.js` / `lib/grokJob.js`。要約のプロンプトは `lib/promptTemplates.js` を共通で使用。

### バックグラウンド処理の設定(1回だけ)

1. GitHubリポジトリ(gensai870/mojioko)の Settings → Secrets and variables → Actions に、次のRepository secretsを登録する。
   - `XAI_API_KEY`(Grokの新しいAPIキー。自動処理専用に作り、ブラウザ用とは別にするのがおすすめ)
   - `SUPABASE_DB_URL`、`GOOGLE_DRIVE_FOLDER_ID`、`GOOGLE_DRIVE_UPLOAD_FOLDER_ID`(Vercelの環境変数と同じ値)
   - `JOB_SHARED_SECRET`(自分で作る合言葉。`openssl rand -hex 32` の出力。**Vercelの環境変数 `JOB_SHARED_SECRET` にも同じ値**を登録して再デプロイ)。GoogleのクライアントID/シークレットはGitHubに置かない(Vercelの `api/drive/job-token` が、短時間有効なDriveのアクセストークンを渡す)
2. Webの「バックグラウンドで処理」ボタン用に、GitHubのFine-grained personal access tokenを作る(対象: このリポジトリのみ、権限: Actions → Read and write)。それをVercelの環境変数 `GITHUB_DISPATCH_TOKEN` に登録して再デプロイする。
3. Secretsが未設定の間は、定期実行は警告を出してスキップするだけで失敗扱いにはならない。

## Mac内だけの文字起こし(2026-12)

- ①のエンジンで「Mac内だけで処理」を選ぶと、macOS標準の音声認識(SpeechAnalyzer / SpeechTranscriber、macOS 26以降。使えないMacではDictationTranscriber)で文字起こしする。音声はどのサーバーにも送らない。失敗してもGroq/Grokには切り替えない。
- 仕組み: ブラウザからは音声認識を直接呼べないため、Macに補助アプリ(`mac/MojiokoMac.swift`)を常駐させ、画面(`public/macLocal.js`)から `http://127.0.0.1:47821` に音声を渡す。補助アプリは127.0.0.1だけで待ち受け、Originが `https://mojioko.vercel.app` のリクエストだけを受ける。
- Safariはhttpsの画面から127.0.0.1への通信を止めるため使えない(WebKit bug 171934)。Chrome / Edgeを使う。
- 文章の扱い: 既定では文章もサーバーに送らない(タイトル・要約・履歴・Drive保存なし)。チェックを入れると、文章だけをクラウドに送ってそれらを使う。
- Driveの録音: `/api/drive/download` は音声がVercelを通るため、このモードでは使わない。Googleから直接Macにダウンロードして②で選ぶ。
- 制限: 話者の区別なし。固有名詞リスト(keyterms)はSpeechTranscriberが未対応。GitHub Actionsの自動処理では使えない。
- 配布: `public/mac/install.sh`(配布ファイルのSHA-256を固定)と `public/mac/mojioko-mac.tar.gz`。補助アプリを変えてmain以外のブランチにpushすると、`.github/workflows/mac-helper.yml` がビルド・試験し、通れば配布ファイルとSHA-256を同じブランチに書き戻す。

## 要約の型(テンプレート)(2026-12-26)

- 型は4つ: `standard`(標準。今までの形式)、`auto`(内容に合わせる)、`deep`(じっくり整理)、`meeting`(会議メモ)。名前と説明は `public/summaryCore.js`、指示文は `lib/promptTemplates.js`。
- 要約の手順は `public/summaryCore.js` に1つだけ置き、画面(`public/summaryUi.js`)と自動処理(`lib/grokJob.js`)の両方から使う。
- Groq(gpt-oss)は1分8,000トークンまでで、「考える」分も出力の上限に数えられる。部分ごとの上限が小さいと、空や途中で切れた答えが返る。空のときは半分に分けてやり直す。
- 抜き出した要点は `history.summary_notes` に残す。別の型で作り直すときと、1日の上限で止まった続きに使う。
- 作り直す前の要約は `summary_versions` に残る。Driveには新しいファイルとして保存し、前のファイルは上書きしない。
- 自動処理の型は、`.github/workflows/auto-process.yml` の `SUMMARY_TEMPLATE` で決める(未設定なら標準)。
- Groqでの要約は `qwen/qwen3.8-27b` を使い、使えないとき(1日の上限、提供終了など)は `openai/gpt-oss-120b` に切り替える。qwenには「出力は1分1,000トークンまで」の制限があり、長い録音は数分かかる。
- 要約に出てくる数字・担当・期限が元の文字起こしにないときは、最後に「※要確認」として並べる(gpt-oss-20bで、語られていない部署名や期限が作られたため)。

## ログイン(2026-12)

- Googleアカウントでログインし、許可した人だけがAPIを使える(`lib/auth.js`)。すべてのAPIはサーバー側で断り、画面(`public/login.js`)は案内だけを受け持つ。画面のファイルそのもの(`public/`)は誰でも開ける。
- 許可する人: `lib/auth.js` の `DEFAULT_ALLOWED`、またはVercelの環境変数 `LOGIN_ALLOWED`(こちらが優先。変えたら再デプロイ)。`@組織のドメイン` / メールアドレス / `sha256:…` をカンマ区切り。空なら誰も入れない。
- Google Cloudの設定は追加不要。Drive連携と同じOAuthクライアントと戻り先(`/api/drive/oauth2callback`)を共用し、`state` でログインとDrive連携を見分ける。ログインのトークンはDrive連携のトークンとは別で、保存しない。
- ログイン状態は署名つきクッキー(30日。使っていれば自動で延びる)。鍵は `GOOGLE_CLIENT_SECRET` から作るので、これを変えると全員ログインし直しになる。
- ログインなしで受け付けるのは、`/api/drive/job-token`(自動処理用。`JOB_SHARED_SECRET` で確認)、`/api/drive/oauth2callback`(`state` で確認)、`/api/cron/keepalive`(DBの休止防止だけ)、`/api/auth/*`。
- 新しいAPIを足すときは、入口で `requireLogin(req, res)` を呼ぶ。`npm test` が、呼び忘れたAPIを見つける。

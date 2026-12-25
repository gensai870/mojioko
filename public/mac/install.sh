#!/bin/bash
# mojioko-mac(Mac内だけで文字起こしする補助アプリ)のインストーラー。管理者パスワードは不要。
#   入れる: curl -fsSL https://mojioko.vercel.app/mac/install.sh | bash
#   消す:   curl -fsSL https://mojioko.vercel.app/mac/install.sh | bash -s -- --uninstall
set -euo pipefail

SHA256="161e342af769f5034df6e218b5fb279f4e4ddbe4e3bf6223ef8ca0ff63918b47"
BASE_URL="${MOJIOKO_BASE_URL:-https://mojioko.vercel.app/mac}"
LABEL="app.mojioko.mac"
DIR="$HOME/Library/Application Support/mojioko-mac"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
PORT=47821

main() {
  [ "$(uname -s)" = "Darwin" ] || { echo "Mac専用です"; exit 1; }

  if [ "${1:-}" = "--uninstall" ]; then
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$PLIST" "$HOME/Library/Application Support/mojioko-mac/mojioko-mac"
    rmdir "$HOME/Library/Application Support/mojioko-mac" 2>/dev/null || true
    echo "mojioko-mac を削除しました"
    exit 0
  fi

  local os; os="$(sw_vers -productVersion)"
  [ "${os%%.*}" -ge 26 ] || { echo "macOS 26以降が必要です(このMacは $os)"; exit 1; }
  # Intelの試験機では日本語の言語モデルが入らなかったため、Appleシリコンだけにしている
  [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = "1" ] || { echo "Appleシリコン(M1以降)のMacが必要です"; exit 1; }

  local tmp; tmp="$(mktemp -d)"
  trap 'rm -rf "${tmp:?}"' EXIT
  echo "ダウンロードしています…"
  curl -fsSL "$BASE_URL/mojioko-mac.tar.gz" -o "$tmp/m.tar.gz"
  echo "$SHA256  $tmp/m.tar.gz" | shasum -a 256 -c - >/dev/null || { echo "ダウンロードしたファイルが正しくありません。中止しました"; exit 1; }
  tar -xzf "$tmp/m.tar.gz" -C "$tmp"

  mkdir -p "$DIR" "$HOME/Library/LaunchAgents"
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  install -m 755 "$tmp/mojioko-mac" "$DIR/mojioko-mac"

  local extra=""
  if [ -n "${MOJIOKO_EXTRA_ORIGIN:-}" ]; then   # 試験用の画面(プレビュー)も許可したいときだけ
    [[ "$MOJIOKO_EXTRA_ORIGIN" =~ ^https?://[A-Za-z0-9.:-]+$ ]] || { echo "MOJIOKO_EXTRA_ORIGIN が正しくありません"; exit 1; }
    extra="<string>--allow-origin</string><string>$MOJIOKO_EXTRA_ORIGIN</string>"
  fi
  cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$DIR/mojioko-mac</string>$extra</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Interactive</string>
</dict></plist>
PL
  # 直前に止めた分の片付けが終わるまで、少し待ってやり直す
  local ok=""
  for _ in 1 2 3 4 5; do
    if launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null; then ok=1; break; fi
    sleep 1
  done
  [ -n "$ok" ] || { echo "起動の登録に失敗しました"; exit 1; }

  for _ in $(seq 1 20); do
    if curl -fs -H "Origin: https://mojioko.vercel.app" "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
      echo "入りました。mojiokoの画面に戻り、「接続を確認」を押してください。"
      exit 0
    fi
    sleep 0.5
  done
  echo "補助アプリが起動しませんでした"; exit 1
}
main "$@"

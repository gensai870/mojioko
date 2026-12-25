// 録音ファイル名の日付を読む。Plaudが自動で付ける名前には2種類ある。
//   - 「2026-12-18 13_58_54__xxxx.mp3」(年月日と時刻)
//   - 「12-18 防災研修：…__xxxx.mp3」(月日とタイトル。2026年12月下旬から届くようになった)
// 後者には年がないため、Driveの更新日時(Plaudから取り込んだ日時)以前でいちばん近い年とみなす。
const JST_MS = 9 * 60 * 60 * 1000;

function jstDate(iso) {
  const t = Date.parse(iso || '');
  return Number.isNaN(t) ? null : new Date(t + JST_MS).toISOString().slice(0, 10);
}

// 「12-18 …」を「2026-12-18 …」にする。それ以外の名前はそのまま返す
function withYear(name, modifiedTime) {
  const m = String(name || '').match(/^(\d{2})-(\d{2})(?=[ _])/);
  const saved = jstDate(modifiedTime);
  if (!m || !saved || Number(m[1]) < 1 || Number(m[1]) > 12 || Number(m[2]) < 1 || Number(m[2]) > 31) return name;
  const year = Number(saved.slice(0, 4));
  const y = `${m[1]}-${m[2]}` > saved.slice(5) ? year - 1 : year;
  return `${y}-${name}`;
}

// 録音日(YYYY-MM-DD)。名前から読めないときは取り込んだ日で代用する(黙って対象外にしないため)
function recordingDate(file) {
  const m = withYear(file.name, file.modifiedTime).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : jstDate(file.modifiedTime);
}

module.exports = { withYear, recordingDate };

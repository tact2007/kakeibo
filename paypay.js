// PayPay アプリの「取引履歴のダウンロード」で出る CSV を読む。画面には触らない(テストしやすいように)。
// 列(2025/2〜の公式形式): 取引日,出金金額（円）,入金金額（円）,海外出金金額,通貨,変換レート（円）,利用国,
//                         取引内容,取引先,取引方法,支払い区分,利用者,取引番号
// 値の例: 2025/02/11 19:24:02 / "9,500" / - (空) / 支払い / ポイント、残高の獲得 / 受け取った金額 / 返金 …
// 列は見出しの文字で探す(英語表示の CSV にも対応)。

const COLS = {
  date: ['取引日', 'Date & Time'],
  out: ['出金金額（円）', '出金金額(円)', 'Amount Outgoing (Yen)'],
  in: ['入金金額（円）', '入金金額(円)', 'Amount Incoming (Yen)'],
  type: ['取引内容', 'Transaction Type'],
  shop: ['取引先', 'Business Name'],
  method: ['取引方法', 'Method'],
  id: ['取引番号', 'Transaction ID'],
};
// 取引内容 → 記録の種類。ここに無いもの(投資・取消・期限切れ・出金など)は飛ばす
//   expense 支出 / charge PayPay へのチャージ(お金の移動) / refund 返金・受け取り(支出から差し引く) / point ポイント獲得(記録のみ)
const KINDS = [
  ['expense', /^(支払い|請求書払い|送った金額|Payment|Bill Payment|Sent)$/i],
  ['charge', /^(チャージ|Top-?up|Add Money)$/i],
  ['refund', /^(返金|受け取った金額|Refund|Received)$/i],
  ['point', /ポイント.*獲得|Points?.*(Earned|Received)/i],
];
const kindOfType = t => (KINDS.find(([, re]) => re.test(t)) || [])[0];
// チャージ元(取引方法) → アプリの支払い方法 id
export const chargeSource = m => /クレジット|カード|card/i.test(m) ? 'card' : /現金|ATM|セブン銀行|ローソン銀行/i.test(m) ? 'cash' : 'bank';

// バイト列 → 文字列。UTF-8(BOM付き)が基本。化けたら Shift_JIS で読み直す
export function decode(buf) {
  const u8 = new Uint8Array(buf);
  let t = new TextDecoder('utf-8').decode(u8);
  if (t.includes('\uFFFD')) { try { t = new TextDecoder('shift_jis').decode(u8); } catch {} }
  return t.replace(/^\uFEFF/, '');
}

// RFC4180 風の CSV(ダブルクォート・改行入りの値に対応)
export function parseCsv(text) {
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cur); rows.push(row); row = []; cur = '';
    } else cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.some(v => v.trim() !== ''));
}

const yenNum = s => { const v = String(s ?? '').replace(/[,，\s円¥]/g, ''); return /^\d+$/.test(v) ? +v : 0; };
const blank = s => { const v = String(s ?? '').trim(); return v === '-' || v === '－' ? '' : v; };
// 「2025/02/11 19:24:02」→ 端末の時刻(日本時間のまま)
function toTs(s) {
  const m = String(s).trim().match(/^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return NaN;
  return new Date(+m[1], m[2] - 1, +m[3], +(m[4] || 12), +(m[5] || 0), +(m[6] || 0)).getTime();
}

// CSV 全体 → { items: 取り込み候補, skipped: {取引内容: 件数} }
// items: { key, kind, ts, amount, shop, type, method }   key は重複判定用(同じ明細なら同じ値)
export function parsePayPay(text) {
  const rows = parseCsv(text);
  if (!rows.length) throw new Error('CSV が空です');
  const head = rows[0].map(h => h.trim().replace(/^\uFEFF/, ''));
  const idx = {};
  for (const [k, names] of Object.entries(COLS)) idx[k] = head.findIndex(h => names.includes(h));
  if (idx.date < 0 || idx.out < 0 || idx.type < 0) throw new Error('PayPay の取引履歴 CSV ではないようです(「取引日」「出金金額（円）」「取引内容」の列がありません)');
  const get = (r, k) => idx[k] >= 0 ? (r[idx[k]] ?? '').trim() : '';
  const items = [], skipped = {}, seen = new Map();
  for (const r of rows.slice(1)) {
    const type = get(r, 'type'), kind = kindOfType(type), ts = toTs(get(r, 'date'));
    const amount = kind === 'expense' ? yenNum(get(r, 'out')) : kind ? (yenNum(get(r, 'in')) || yenNum(get(r, 'out'))) : 0;
    if (!kind || !amount || !Number.isFinite(ts)) { const k = type || '(不明)'; skipped[k] = (skipped[k] || 0) + 1; continue; }
    const shop = blank(get(r, 'shop')), method = blank(get(r, 'method')), id = blank(get(r, 'id'));
    // 取引番号は支払いとポイント付与で同じことがあるので、内容・方法・金額も合わせて鍵にする
    let key = 'paypay:' + (id ? [id, type, method, amount] : [get(r, 'date'), type, shop, method, amount]).join('|');
    const n = (seen.get(key) || 0) + 1; seen.set(key, n);
    if (n > 1) key += '#' + n;   // 同じ CSV 内のまったく同じ行(分割払いなど)は別物として扱う
    items.push({ key, kind, ts, amount, shop, type, method });
  }
  return { items: items.sort((a, b) => b.ts - a.ts), skipped };
}

// ---- カテゴリの推測 ----
// 店名の書き方を揃える(全角半角・大文字小文字・「 - ○○店」)
export const shopKey = s => String(s || '').normalize('NFKC').toLowerCase().split(/\s+-\s+/)[0].replace(/\s+/g, '').trim();

const RULES = [
  ['transport', /suica|pasmo|icoca|jr|鉄道|電鉄|メトロ|地下鉄|バス|タクシー|taxi|^go$|goタクシー|s\.ride|uber|駐車|パーキング|nexco|高速|ガソリン|eneos|出光|コスモ石油|シェル|航空|全日空|日本航空|peach|新幹線|えきねっと|ドコモ・バイクシェア|luup|チャリ/],
  ['misc', /セブン|ローソン|ファミリーマート|ファミマ|ミニストップ|デイリーヤマザキ|ヤマザキショップ|ポプラ|セイコーマート|コンビニ|newdays|自販機|自動販売機|スターバックス|starbucks|ドトール|タリーズ|コメダ|サンマルク|エクセルシオール|カフェ|cafe|coffee|珈琲|コーヒー|ミスタードーナツ|ミスド|サーティワン|ゴンチャ|クレープ|タピオカ|amazon|アマゾン|楽天|yahoo|メルカリ|app store|apple|google|steam|playstation|nintendo|任天堂|本屋|書店|ブックオフ|bookoff|ツタヤ|tsutaya|ゲーム|カラオケ|まねきねこ|ビッグエコー|映画|シネマ|ムビチケ/],
  ['daily', /マツモトキヨシ|マツキヨ|ウエルシア|ツルハ|スギ薬局|サンドラッグ|ココカラ|ドラッグ|薬局|ダイソー|daiso|セリア|キャンドゥ|ワッツ|3coins|スリーコインズ|ニトリ|無印|muji|ロフト|ハンズ|ホームセンター|カインズ|コーナン|ドン・キホーテ|ドンキ|ユニクロ|gu$|しまむら|クリーニング|ヨドバシ|ビックカメラ|ケーズデンキ|ヤマダ電機|エディオン/],
  ['food', /マクドナルド|マック|モスバーガー|ケンタッキー|バーガー|吉野家|すき家|松屋|なか卯|富士そば|てんや|サイゼリヤ|ガスト|すかいらーく|バーミヤン|ジョナサン|デニーズ|ココス|大戸屋|やよい軒|ココ壱|coco壱|ゆで太郎|丸亀|はなまる|日高屋|幸楽苑|王将|リンガーハット|天下一品|一蘭|ラーメン|らーめん|麺|そば|うどん|寿司|すし|鮨|スシロー|くら寿司|はま寿司|かっぱ寿司|焼肉|牛角|定食|食堂|弁当|オリジン|ほっともっと|キッチン|レストラン|ダイニング|ピザ|pizza|カレー|中華|飯店|とんかつ|かつや|天丼|丼|ウーバーイーツ|uber ?eats|出前館|menu|wolt|スーパー|イオン|aeon|西友|イトーヨーカドー|ライフ|サミット|マルエツ|オーケー|成城石井|業務スーパー|まいばすけっと|ベルク|ヤオコー|コープ|生協|肉|魚|青果/],
  ['social', /居酒屋|鳥貴族|串|酒場|バー$|bar$|ビール|ワイン|飲み|和民|磯丸|白木屋|魚民|笑笑|塚田農場|プレゼント|ギフト|花屋|フラワー/],
];

// learned: { 店名の鍵: カテゴリid } 前に手で直した分を優先
export function guessCat(item, learned = {}, catIds = []) {
  const ok = id => !catIds.length || catIds.includes(id);
  const k = shopKey(item.shop);
  if (k && learned[k] && ok(learned[k])) return learned[k];
  if (/送った金額|受け取った金額|sent|received/i.test(item.type)) return ok('social') ? 'social' : 'other';   // 友だちへの送金は割り勘が多い
  for (const [id, re] of RULES) if (re.test(k) && ok(id)) return id;
  return ok('misc') ? 'misc' : (catIds[0] || 'other');
}

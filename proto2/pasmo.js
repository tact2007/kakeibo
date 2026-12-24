// モバイルPASMO/Suica の「残額履歴」(会員メニューサイトからコピーした文字)や、ICカードリーダー系アプリの CSV を読む。
// 画面には触らない(テストしやすいように)。iPhone のブラウザは交通系ICを直接読めないため、文字で受け取る。
// 1行の形(例): 12/23 入 新宿 出 渋谷 ¥3,456 -178   /  12/22 ｶｰﾄﾞ モバイル ¥3,634 +3,000
// セルごとに改行されていても、日付から次の日付までを1件として読む。
import { parseCsv } from './paypay.js';

const norm = s => String(s ?? '').normalize('NFKC').replace(/[−–―]/g, '-').replace(/\\/g, '¥').replace(/\r/g, '');
const DATE = /(?:(\d{4})[\/年.-])?(\d{1,2})[\/月](\d{1,2})日?(?!\d)/;
const MONEY = /^(¥)?([+-])?(¥)?(\d{1,3}(?:,\d{3})+|\d+)円?$/;
const CHARGE = /^(現金|カード|オート|入金|チャージ|モバイル)/;
const SHOP = /物販|物現|買物|買い物|支払/;
const BUS = /バス/;

function toDay(m, now) {   // 年が無い履歴は、先の日付なら去年とみなす(履歴は26週間以内)
  const mo = +m[2], d = +m[3]; if (mo < 1 || mo > 12 || d < 1 || d > 31) return NaN;
  let y = m[1] ? +m[1] : now.getFullYear();
  if (!m[1] && new Date(y, mo - 1, d) > now) y--;
  return new Date(y, mo - 1, d, 12).getTime();
}
const num = s => { const v = norm(s).replace(/[,¥円\s]/g, ''); return /^[+-]?\d+$/.test(v) ? +v : null; };

// CSV(見出しに日付と残高がある)
function fromCsv(text, now) {
  const rows = parseCsv(text), h = rows.findIndex(r => r.some(c => /日付|日時|利用日|月日|年月日/.test(c)) && r.some(c => /残高|残額/.test(c)));
  if (h < 0 || rows[h].length < 3) return null;   // 見出しが1列だけならタブ・空白区切りの文字として読む
  const head = rows[h], di = head.findIndex(c => /日付|日時|利用日|月日|年月日/.test(c)), bi = head.findIndex(c => /残高|残額/.test(c));
  const out = [];
  for (const r of rows.slice(h + 1)) {
    const m = (r[di] || '').match(DATE), bal = num(r[bi]); if (!m || bal === null) continue;
    const ts = toDay(m, now); if (!Number.isFinite(ts)) continue;
    // 金額の列は符号の付け方がアプリごとに違うので使わず、残高の差から出す
    out.push({ ts, bal, diff: null, words: r.filter((c, i) => i !== di && i !== bi && c.trim() && num(c) === null).map(c => c.trim()) });
  }
  return out;
}
function fromText(text, now) {
  const re = new RegExp(`(?<![\\d/])${DATE.source}`, 'g'), ms = [...text.matchAll(re)], out = [];
  ms.forEach((m, i) => {
    const ts = toDay(m, now); if (!Number.isFinite(ts)) return;
    const tk = text.slice(m.index + m[0].length, ms[i + 1]?.index).split(/\s+/).filter(Boolean);
    let bal = null, diff = null, end = -1; const words = [];
    tk.forEach((t, j) => {
      const x = t.match(MONEY); if (!x) { words.push([j, t]); return; }
      const v = +x[4].replace(/,/g, '');
      if (x[2] && diff === null) { diff = x[2] === '-' ? -v : v; end = j; }
      else if (!x[2] && bal === null) { bal = v; end = j; }
    });
    if (bal !== null) out.push({ ts, bal, diff, words: words.filter(([j]) => j < end).map(([, t]) => t) });   // 表のあとの説明文は捨てる
  });
  return out;
}

// → { items: 取り込み候補(新しい順), last: { ts, bal } 履歴でいちばん新しい残高, gaps: 残高がつながらない箇所の数, zero: 0円で飛ばした数 }
export function parseIc(raw, now = new Date()) {
  const text = norm(raw);
  let rows = fromCsv(text, now) || fromText(text, now);
  if (!rows.length) throw new Error('日付と残高のある行が見つかりません');
  // 古い順にそろえる。日付で決まらなければ、残高のつながりで向きを決める
  const fits = a => a.reduce((n, r, i) => n + (i && r.diff !== null && a[i - 1].bal + r.diff === r.bal ? 1 : 0), 0);
  const rev = [...rows].reverse(), d = rows[rows.length - 1].ts - rows[0].ts;
  if (d < 0 || (d === 0 && fits(rev) > fits(rows))) rows = rev;
  let gaps = 0, zero = 0; const items = [], seen = new Map();
  rows.forEach((r, i) => {
    const step = i ? r.bal - rows[i - 1].bal : null;
    if (r.diff !== null && step !== null && step !== r.diff) gaps++;
    const diff = r.diff ?? step;
    if (diff === null) return;      // いちばん古い行で金額が分からない(繰越など)
    if (!diff) { zero++; return; }
    const w = r.words, all = w.join(' ');
    const st = w.filter(t => !/^\*?(入|出|定|精|購|繰)$/.test(t));   // 駅名・店名など
    const kind = diff > 0 ? 'charge' : 'expense';
    const type = kind === 'charge' ? 'チャージ' : SHOP.test(all) ? '買い物' : BUS.test(all) ? 'バス' : '電車';
    const method = CHARGE.test(w[0] || '') ? w[0] : '';
    const shop = kind === 'charge' ? '' : type === '電車' ? st.slice(0, 2).join('→') : st.join(' ');
    const day = new Date(r.ts), ymd = `${day.getFullYear()}-${day.getMonth() + 1}-${day.getDate()}`;
    let key = `ic:${ymd}|${diff}|${r.bal}`;
    const n = (seen.get(key) || 0) + 1; seen.set(key, n); if (n > 1) key += '#' + n;
    items.push({ key, kind, ts: r.ts + i * 1000, amount: Math.abs(diff), shop, type, method });
  });
  const e = rows[rows.length - 1];
  return { items: items.reverse(), last: { ts: e.ts, bal: e.bal }, gaps, zero };
}

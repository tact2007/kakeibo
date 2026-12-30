// 交通系IC(PASMO・Suica など)の利用履歴の CSV を読み、記録済みの分と突き合わせる。
// 画面には触らない(テストしやすいように)。
import { parseCsv } from './paypay.js';

const norm = s => String(s ?? '').normalize('NFKC').replace(/[−–―]/g, '-').replace(/\\/g, '¥');
const DATE = /(?:(\d{4})[\/年.-])?(\d{1,2})[\/月.-](\d{1,2})日?(?!\d)/;
const TIME = /(?:^|\s|T)(\d{1,2}):(\d{2})(?::(\d{2}))?/;
const CHARGE = /チャージ|入金|オート|charge/i;
const SHOP = /物販|物現|買物|買い物|購入|店舗|支払/;
const BUS = /バス|bus/i;
const NOISE = /^(\*?(入|出|定|精|購|繰)|電車|鉄道|列車|改札|自動改札機?|利用|支払い?|運賃|物販|物現|バス等?|-+)$/;

// 列は見出しの文字で探す(アプリごとに名前が違うため)。本人が使っているアプリの形(12/28 に実物で確認):
//   Card Name,ID,Date,Company Name,Title,Value,In Value,Out Value,Balance Value,In Station,Out Station,Memo
//   Title = 運賃 / バス / 支払 / チャージ、Value = ¥178 / +¥1,000。時刻は無い。ID は行の番号
const IS = {
  bal: h => /残高|残額|balance/i.test(h),
  time: h => /^(利用|取引)?(時刻|時間)$/.test(h),
  date: h => /日付|日時|利用日|取引日|月日|^date/i.test(h),
  amt: h => /^value$/i.test(h) || /入出金|差額|増減|^(利用|取引|支払)?金?額|^利用額|金額|amount/i.test(h) && !/^(入金|出金|チャージ|支払)/.test(h),
  in: h => /^in value$/i.test(h) || /^(入金|チャージ)(額|金額|\(.*\))?$/.test(h),
  out: h => /^out value$/i.test(h) || /^(出金|支払|支払い|引去)(額|金額|\(.*\))?$/.test(h),
};
const PLACE = h => /^(in|out) station$/i.test(h) || /駅|店|場所|乗車|降車|入場|出場|内容|摘要/.test(h) && !/線|会社|事業者|コード|時/.test(h);
const SKIP = h => /^(card name|title|id)$/i.test(h) || /カード名|種別|区分/.test(h);   // 店名・駅名としては使わない列
const num = s => { const v = norm(s).replace(/[,¥円\s]/g, ''); return /^[+-]?\d+$/.test(v) ? { v: +v, sign: /^[+-]/.test(v) ? v[0] : '' } : null; };

function toTs(date, time, now) {
  const c = date.trim().match(/^(\d{4})(\d{2})(\d{2})$/), m = c || date.match(DATE); if (!m) return null;
  const mo = +m[2], d = +m[3]; if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  let y = m[1] ? +m[1] : now.getFullYear();
  if (!m[1] && new Date(y, mo - 1, d) > now) y--;   // 年が無い履歴は、先の日付なら去年とみなす
  const t = (time || date).match(TIME);
  return { ts: new Date(y, mo - 1, d, t ? +t[1] : 12, t ? +t[2] : 0, t ? +(t[3] || 0) : 0).getTime(), noTime: !t };
}
const ymd = ts => { const d = new Date(ts); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };

// CSV → { items: 明細(新しい順), last: { ts, bal } いちばん新しい残高(残高の列が無ければ null), gaps: 残高がつながらない所 [前の日時, 後の日時], zero: 0円, bad: 読めない行 }
// items: { key, kind: 'expense'|'charge', ts, noTime, amount, shop, type, method }
export function parseIcCsv(text, now = new Date()) {
  const table = parseCsv(String(text).replace(/^\uFEFF/, '')).map(r => r.map(c => norm(c).trim()));
  let col, h = table.findIndex(r => {
    const f = k => r.findIndex(IS[k]), c = { bal: f('bal'), date: f('date'), time: f('time'), in: f('in'), out: f('out'), amt: r.findIndex(x => IS.amt(x) && !IS.bal(x)) };
    if (c.date < 0 || (c.bal < 0 && c.amt < 0 && c.out < 0)) return false;
    col = c; return true;
  });
  if (h < 0) throw new Error('交通系ICの履歴 CSV ではないようです(「利用日」と、「残高」か「金額」の列が見つかりません)');
  const head = table[h], used = new Set(Object.values(col)), places = head.map((x, i) => i).filter(i => !used.has(i) && PLACE(head[i]));
  let rows = [], bad = 0;
  for (const r of table.slice(h + 1)) {
    const t = toTs(r[col.date] || '', col.time >= 0 ? r[col.time] : '', now), bal = col.bal >= 0 ? num(r[col.bal]) : null;
    const all = r.filter((c, i) => c && !used.has(i) && !num(c)).join(' ');
    let amt = null, sign = 0;
    const i = num(r[col.in]), o = num(r[col.out]), a = num(r[col.amt]);
    if (i?.v) { amt = Math.abs(i.v); sign = 1; } else if (o?.v) { amt = Math.abs(o.v); sign = -1; }
    else if (a) { amt = Math.abs(a.v); sign = a.sign === '-' ? -1 : a.sign === '+' || CHARGE.test(all) ? 1 : -1; }
    if (!t || (col.bal >= 0 ? !bal : amt === null)) { bad++; continue; }
    rows.push({ ...t, bal: bal ? bal.v : null, amt, sign, all, words: r.filter((c, i) => c && !used.has(i) && !SKIP(head[i]) && !num(c)), place: places.map(p => r[p]).filter(c => c && !num(c)) });
  }
  if (!rows.length) throw new Error('読み取れる明細がありません');
  // 古い順にそろえる。日付で決まらなければ(1日分だけなど)、残高のつながりとチャージの文字で向きを決める
  const fits = a => a.reduce((n, r, i) => {
    if (!i || r.bal === null) return n;
    const step = r.bal - a[i - 1].bal;
    return n + (r.amt && Math.abs(step) === r.amt ? 2 : 0) + ((step > 0) === CHARGE.test(r.all) ? 1 : 0);
  }, 0);
  const rev = [...rows].reverse(), d = rows[rows.length - 1].ts - rows[0].ts;
  if (d < 0 || (d === 0 && fits(rev) > fits(rows))) rows = rev;
  const gaps = []; let zero = 0; const items = [], seen = new Map();   // 駅でのチャージは券売機とみて現金に
  rows.forEach((r, i) => {
    const step = i && r.bal !== null ? r.bal - rows[i - 1].bal : null;
    if (step === 0 && r.amt) return;   // 同じ行が続けて2回入っている
    let diff;
    if (!r.amt) diff = step ?? 0;      // 金額の列が無い・空なら残高の差から
    else if (step !== null && Math.abs(step) === r.amt) diff = step;
    else { diff = r.sign * r.amt; if (step !== null) gaps.push([rows[i - 1].ts, r.ts]); }
    if (!diff) { zero++; return; }
    const kind = diff > 0 ? 'charge' : 'expense';
    const type = kind === 'charge' ? 'チャージ' : SHOP.test(r.all) ? '買い物' : BUS.test(r.all) ? 'バス' : '電車';
    const st = (r.place.length ? r.place : r.words).filter(w => !NOISE.test(w));
    const shop = kind === 'charge' ? '' : type === '電車' ? st.slice(0, 2).join('→') : st.join(' ');
    let key = r.bal === null ? `icn:${ymd(r.ts)}|${diff}|${shop}` : `ic:${ymd(r.ts)}|${diff}|${r.bal}`;
    const n = (seen.get(key) || 0) + 1; seen.set(key, n); if (n > 1) key += '#' + n;
    items.push({ key, kind, ts: r.ts + (r.noTime ? i * 1000 : 0), noTime: r.noTime, amount: Math.abs(diff), shop, type, method: /オート|カード|モバイル/.test(r.words.join(' ')) ? '' : /現金|入金/.test(r.all) || r.place.length ? '現金' : '' });
  });
  const e = rows[rows.length - 1];
  return { items: items.reverse(), last: e.bal === null ? null : { ts: e.ts, bal: e.bal }, gaps, zero, bad };
}

// 合計がちょうど target になる行の組み合わせ(無ければ null)
function exactSet(rows, target) {
  const dp = new Map([[0, []]]);
  for (const r of rows) for (const [s, set] of [...dp]) {
    const n = s + r.left; if (n > target || dp.has(n)) continue;
    dp.set(n, [...set, r]); if (n === target) return dp.get(n);
  }
  return null;
}

// 明細と、同じ支払い方法の記録を突き合わせる。種類(使用・チャージ)と日付ごとに、必ず
//   追加する額 = max(0, その日の CSV の合計 − その日の入力済みの合計)  になる。
//  1. 同じ明細を取り込み済み(src が同じ。消した記録も含む)→ その分は済み
//  2. 同じ日・同じ金額の記録 → 1件ずつ対応させる
//  3. 残った記録の合計を、残った明細から差し引く。ちょうど消える組み合わせ → 同じカテゴリの明細 → ほかの明細 の順。端数は「差額」になる
// records: { id, ts, amount, kind, cat, deleted, src, srcPart } のうち、この支払い方法のもの(kind は 'expense'|'charge')と、src を持つもの
//   srcPart = { full: 明細の額, add: 取り込んだ額 }  差額だけを取り込んだ記録に付く。残り(full−add)は手入力の分とみなす
// 戻り値: { rows: [{ ...item, full, amount, state: 'new'|'diff'|'covered' }], done: 取り込み済みの件数, days: { 'kind|日付': { csv, rec, over } } }
export function reconcile(items, records, catFor = () => '') {
  const bySrc = new Map(), inFile = new Set(items.map(i => i.key)), types = new Set(items.map(i => i.key.split(':')[0]));
  for (const x of records) if (x.src && inFile.has(x.src)) bySrc.set(x.src, [...(bySrc.get(x.src) || []), x]);
  const days = {}, day = (k, ts) => days[k + '|' + ymd(ts)] ||= { csv: 0, rec: 0, over: 0, rows: [], pool: [], used: 0 };
  let done = 0;
  for (const it of items) {
    const g = day(it.kind, it.ts), had = bySrc.get(it.key); g.csv += it.amount;
    const left = had ? Math.max(0, it.amount - had.reduce((s, x) => s + (x.srcPart ? x.srcPart.add : it.amount), 0)) : it.amount;
    const r = { ...it, full: it.amount, left, had: !!had, cat: catFor(it) };
    if (!left) done++; else g.rows.push(r);
  }
  for (const x of records) {
    const g = days[x.kind + '|' + ymd(x.ts)];
    if (g && !x.deleted && x.mine !== false) g.rec += x.amount;
    if (!g || x.mine === false || inFile.has(x.src)) continue;
    const t = /^icn?:/.test(x.src || '') ? x.src.split(':')[0] : '';
    // 前に取り込んだ、この CSV の範囲の外の明細(同じ日の別の利用)。手入力のうちそれに使った分も除く
    if (t && types.has(t)) { if (x.srcPart) g.used += x.srcPart.full - x.srcPart.add; continue; }
    if (!x.deleted || t) g.pool.push({ amount: x.amount, cat: x.cat });
  }
  const rows = [];
  for (const g of Object.values(days)) {
    let open = g.rows, pool = g.pool;
    if (g.used) {
      const i = pool.findIndex(x => x.amount === g.used);
      if (i >= 0) pool.splice(i, 1);
      else for (const x of pool) { const v = Math.min(x.amount, g.used); x.amount -= v; g.used -= v; }
    }
    pool = pool.filter(x => {   // 2. 同じ金額(できればカテゴリも同じもの)
      const same = open.filter(r => r.left === x.amount), r = same.find(r => r.cat === x.cat) || same[0];
      if (!r) return true;
      r.left = 0; r.exact = true; open = open.filter(o => o !== r); return false;
    });
    const eat = (list, m) => {   // m 円分を list から差し引き、引ききれなかった額を返す
      list = list.filter(r => r.left);
      const set = m && exactSet(list, m);
      if (set) { set.forEach(r => { r.left = 0; }); return 0; }
      for (const r of [...list].sort((a, b) => b.left - a.left)) if (r.left <= m) { m -= r.left; r.left = 0; }
      const r = list.filter(r => r.left).sort((a, b) => a.left - b.left)[0];
      if (m && r) { r.left -= m; m = 0; }
      return m;
    };
    let m = pool.reduce((s, x) => s + x.amount, 0);
    const all = m && exactSet(open, m);
    if (all) { all.forEach(r => { r.left = 0; }); m = 0; }
    else if (m) {
      m = 0;
      for (const c of new Set(pool.map(x => x.cat))) m += eat(open.filter(r => r.cat === c), pool.filter(x => x.cat === c).reduce((s, x) => s + x.amount, 0));
      m = eat(open, m);
    }
    g.over = m;   // CSV より入力の方が多い額
    for (const r of g.rows) {
      const { left, had, ...it } = r;
      if (!left && had) { done++; continue; }   // 前に差額を取り込み、残りは今も入力済み
      rows.push({ ...it, amount: left || r.full, state: !left ? 'covered' : left < r.full ? 'diff' : 'new' });
    }
    delete g.rows; delete g.pool; delete g.used;
  }
  return { rows: rows.sort((a, b) => b.ts - a.ts), done, days };
}

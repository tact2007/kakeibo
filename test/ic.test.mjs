// 交通系IC の CSV の読み取りと重複対策。実行: node test/ic.test.mjs
// CSV は見本(公開リポジトリなので実際の履歴は置かない)。先頭の1つが、本人が使っているアプリの列と同じ形
import assert from 'node:assert';
import { parseIcCsv, reconcile } from '../ic.js';
const now = new Date(2026, 11, 30, 20), at = (d, h = 9) => new Date(2026, 11, d, h).getTime();
const brief = r => r.items.map(i => [new Date(i.ts).getDate(), i.kind, i.amount, i.type, i.shop].join('|'));
const WANT = ['23|expense|178|電車|新宿→渋谷', '23|expense|366|買い物|売店', '22|expense|230|バス|東急バス', '21|charge|3000|チャージ|'];
// ---- 読み取り ----
const A = `利用日,種別,入場駅,出場駅,入出金額,残高
2026/12/23,電車,新宿,渋谷,-178,"3,456"
2026/12/23,物販,売店,,-366,"3,634"
2026/12/22,バス,東急バス,,-230,"4,000"
2026/12/21,現金チャージ,,,"+3,000","4,230"
2026/12/20,繰越,,,,"1,230"`;
const a = parseIcCsv(A, now);
assert.deepEqual(brief(a), WANT); assert.deepEqual([a.last.bal, a.gaps.length, a.items[3].method], [3456, 0, '現金']);
const L = A.split('\n'), flip = [L[0], ...L.slice(1).reverse()].join('\r\n');
assert.deepEqual(brief(parseIcCsv(flip, now)), WANT);                                    // 古い順
assert.deepEqual(brief(parseIcCsv(A.replace(/[+-](\d)/g, '$1').replace('入出金額', '金額'), now)), WANT);   // 符号なし
assert.deepEqual(brief(parseIcCsv(A.replace(/(-\d+|"\+3,000"),/g, ','), now)), WANT);   // 金額が空 → 残高の差
assert.deepEqual(parseIcCsv(flip, now).items.map(i => i.key), a.items.map(i => i.key));
const b = parseIcCsv('月日,時刻,内容,入金,出金\n12/23,08:10,電車 新宿 渋谷,,178\n12/21,09:00,チャージ,3000,\n', now);   // 残高なし・入金/出金の列
assert.deepEqual(b.items.map(i => [i.kind, i.amount, new Date(i.ts).getHours(), i.noTime]), [['expense', 178, 8, false], ['charge', 3000, 9, false]]); assert.equal(b.last, null);
assert.equal(parseIcCsv(L.filter((_, i) => i !== 2).join('\n'), now).gaps.length, 1);           // 抜けた行に気づく
assert.equal(parseIcCsv([L[0], L[1], L[1], L[2]].join('\n'), now).items.length, 2);      // 同じ行が2回
assert.deepEqual(brief(parseIcCsv('利用日,残高\n2026/12/23,800\n2026/12/23,1000\n2026/12/23,1300', now)), ['23|expense|200|電車|', '23|expense|300|電車|']);   // 1日分だけでも向きが分かる
assert.throws(() => parseIcCsv('取引日,取引先\n2026/12/23,x', now)); assert.throws(() => parseIcCsv('こんにちは', now));
const R = `Card Name,ID,Date,Company Name,Title,Value,In Value,Out Value,Balance Value,In Station,Out Station,Memo
交通系カード,6,2026/12/23,,支払,¥160,,160,640,,,
交通系カード,5,2026/12/23,見本鉄道,運賃,¥200,,200,800,新宿,渋谷,
交通系カード,4,2026/12/22,,チャージ,"+¥1,000",1000,,1000,新宿,,
交通系カード,3,2026/12/22,見本バス,バス,¥230,,230,0,,,
交通系カード,2,2026/11/30,見本鉄道,運賃,¥150,,150,300,渋谷,新宿,
交通系カード,1,2026/11/30,,支払,¥100,,100,450,,,`;
const r0 = parseIcCsv(R, now);
assert.deepEqual(brief(r0), ['23|expense|160|買い物|', '23|expense|200|電車|新宿→渋谷', '22|charge|1000|チャージ|', '22|expense|230|バス|見本バス', '30|expense|150|電車|渋谷→新宿', '30|expense|100|買い物|']);
assert.equal(r0.items[2].method, '現金'); assert.equal(r0.last.bal, 640);
assert.deepEqual(r0.gaps.map(g => g.map(t => new Date(t).getDate())), [[30, 22]]);      // 履歴の抜けをまたいでも金額は CSV のまま(残高の差 300 にしない)
// ---- 突き合わせ ----
let n = 0;
const it = (d, amount, o = {}) => ({ key: `ic:2026-12-${d}|${-amount}|${o.bal ?? ++n + 5000}`, kind: 'expense', ts: at(d), amount, shop: '', type: '電車', ...o });
const rec = (d, amount, o = {}) => ({ id: 'm' + ++n, ts: at(d, 20), amount, kind: 'expense', cat: 'transport', ...o });
const cat = i => i.type === '買い物' ? 'misc' : 'transport';
const go = (items, recs) => reconcile(items, recs, cat);
const add = r => r.rows.filter(x => x.state !== 'covered').map(x => x.amount);
const toRec = r => r.rows.filter(x => x.state !== 'covered').map(x => rec(23, x.amount, { src: x.key, ...(x.state === 'diff' ? { srcPart: { full: x.full, add: x.amount } } : {}) }));
{ // 本人の例: 200円入力済み、CSV は300円 → 差額100円
  const one = [it(23, 300)], m = rec(23, 200), r = go(one, [m]);
  assert.deepEqual([add(r), r.rows[0].state, r.rows[0].full], [[100], 'diff', 300]);
  const s = toRec(r);
  assert.deepEqual(go(one, [m, ...s]).rows, []);                                         // もう一度取り込んでも増えない
  assert.deepEqual(go(one, [m, { ...s[0], deleted: true }]).rows, []);                    // 差額を消したら、また出さない
  assert.deepEqual(add(go(one, s)), [200]);                                              // 手入力の方を消したら、その分だけ
  assert.deepEqual(add(go([...one, it(23, 150)], [m, ...s])), [150]);                    // 同じ日の新しい利用だけ
  assert.deepEqual(add(go([it(23, 150)], [m, ...s])), [150]);                            // 前の明細が CSV の範囲から外れていても
  assert.deepEqual(add(go(one, [{ ...m, ts: at(22) }])), [300]);                         // 別の日とは比べない
}
assert.deepEqual(add(go([it(23, 200), it(23, 100)], [rec(23, 200)])), [100]);            // 同じ金額は1件ずつ対応
assert.deepEqual(add(go([it(23, 178), it(23, 178)], [rec(23, 178)])), [178]);
assert.deepEqual(add(go([it(23, 178), it(23, 178)], [rec(23, 356)])), []);               // 往復をまとめて入力
assert.deepEqual(add(go([it(23, 300)], [rec(23, 500)])), []); assert.equal(go([it(23, 300)], [rec(23, 500)]).days['expense|2026-12-23'].over, 200);
{ const r = go([it(23, 300), it(23, 300, { type: '買い物' })], [rec(23, 200, { cat: 'misc' })]);   // 差し引くのは同じカテゴリの明細から
  assert.deepEqual(r.rows.map(x => [x.type, x.amount, x.state]).sort(), [['電車', 300, 'new'], ['買い物', 100, 'diff']].sort()); }
{ const k = it(23, 178); assert.deepEqual(go([k], [rec(23, 178, { src: k.key, deleted: true })]).rows, []);   // 消した記録はまた出さない
  assert.deepEqual(go([k], [rec(23, 200, { src: k.key, mine: false, ts: at(20) })]).rows, []); }   // 日付や支払い方法を直した後でも
assert.deepEqual(add(go([it(23, 3000, { kind: 'charge' })], [rec(23, 3000)])), [3000]);   // 使用とチャージは別々に比べる
assert.deepEqual(add(go([it(23, 178)], [rec(23, 178, { src: 'icn:2026-12-23|-178|x' })])), []);   // 別の形式の CSV で取り込み済み
// 総当たり: いつも 追加 = max(0, CSV − 入力済み)、保存後の再取り込みは 0 件
for (let t = 0; t < 3000; t++) {
  const rnd = k => Math.floor(Math.random() * k), I = Array.from({ length: 1 + rnd(6) }, () => it(23, 10 * (1 + rnd(40)), rnd(3) ? {} : { type: '買い物' }));
  const M = Array.from({ length: rnd(4) }, () => rec(23, 10 * (1 + rnd(50)), { cat: rnd(2) ? 'misc' : 'transport' })), S = l => l.reduce((s, x) => s + x.amount, 0);
  const cut = rnd(I.length + 1), r1 = go(I.slice(0, cut), M), M1 = [...M, ...toRec(r1)], r2 = go(I, M1);
  assert.equal(S(M1), Math.max(S(M), S(I.slice(0, cut))));
  const M2 = [...M1, ...toRec(r2)];
  assert.equal(S(M2), Math.max(S(M1), S(I)));
  assert.equal(add(go(I, M2)).length, 0);
}
console.log('PASS ic');

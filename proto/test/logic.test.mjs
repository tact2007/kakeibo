// node proto/test/logic.test.mjs  — 仕様書 第4節・第6節の数値を確認する
import assert from 'node:assert/strict';
import { calc, level, pct } from '../logic.js';

const S = {
  payments: [{ id: 'cash', name: '現金' }, { id: 'card', name: 'カード' }, { id: 'ic', name: 'PASMO', transit: true }, { id: 'paypay', name: 'PayPay', transit: true }],
  walletStart: {}, budgets: { total: 2000, food: 800 },
};
const C = calc(S);
const t0 = Date.UTC(2026, 11, 5);
let es = [
  { id: 'a', ts: t0, amount: 580, kind: 'expense', cat: 'food', pay: 'cash' },
  { id: 'b', ts: t0 + 1, amount: 1000, kind: 'charge', cat: 'charge', pay: 'card', to: 'ic' },
  { id: 'c', ts: t0 + 2, amount: 300, kind: 'expense', cat: 'food', pay: 'ic' },
];
let ok = 0;
const check = (name, fn) => { fn(); ok++; console.log('ok -', name); };

check('買い物ベース: 合計880・食費100%・月予算残り1,120・食費80円超過', () => {
  const t = C.totals(es, 'buy');
  assert.equal(t.all, 880);
  assert.equal(pct(t.parts.food, t.all), 100);
  assert.equal(S.budgets.total - t.all, 1120);
  assert.equal(t.buyByCat.food - S.budgets.food, 80);
  assert.equal(level(t.buyByCat.food, S.budgets.food), 'x');
});
check('チャージ時計上: 合計1,580・チャージ63%・食費37%・残り420・参考300', () => {
  const t = C.totals(es, 'charge');
  assert.equal(t.all, 1580);
  assert.equal(pct(t.parts.charge, t.all), 63);
  assert.equal(pct(t.parts.food, t.all), 37);
  assert.equal(S.budgets.total - t.all, 420);
  assert.equal(t.ref, 300);
  assert.equal(t.buyByCat.food, 880);   // カテゴリ予算は購入額で固定
  assert.equal(Object.values(t.parts).reduce((a, b) => a + b, 0), t.all);   // 内訳の合計が月合計と一致
});
check('残高: 最終PASMO 700円', () => assert.equal(C.balances(es).ic, 700));
check('300円を取り消すと残高1,000・食費580・超過なし', () => {
  const e2 = es.filter(e => e.id !== 'c');
  assert.equal(C.balances(e2).ic, 1000);
  assert.equal(C.totals(e2, 'buy').buyByCat.food, 580);
  assert.equal(level(580, 800), '');
});
check('300→200に修正: 残高800・食費780・チャージ時計上1,580', () => {
  const e3 = es.map(e => e.id === 'c' ? { ...e, amount: 200 } : e);
  assert.equal(C.balances(e3).ic, 800);
  assert.equal(C.totals(e3, 'buy').buyByCat.food, 780);
  assert.equal(C.totals(e3, 'charge').all, 1580);
});
check('過去月の月末残高は、その月末までの記録だけで計算', () => {
  assert.equal(C.balances(es, t0 - 86400000).ic, 0);
  assert.equal(C.balances(es).ic, 700);
});
check('予算の段階 80%/100%/超過', () => {
  assert.equal(level(640, 800), 'w'); assert.equal(level(800, 800), 'f'); assert.equal(level(801, 800), 'x'); assert.equal(level(100, 0), '');
});
check('返金: カード返金は両方から差し引き、残高ありの返金はチャージ時計上では参考側', () => {
  const r = [...es, { id: 'r', ts: t0 + 3, amount: 100, kind: 'refund', cat: 'food', pay: 'card' }, { id: 'r2', ts: t0 + 4, amount: 50, kind: 'refund', cat: 'food', pay: 'ic' }];
  assert.equal(C.totals(r, 'buy').all, 730);
  assert.equal(C.totals(r, 'charge').all, 1480);
  assert.equal(C.totals(r, 'charge').ref, 250);
  assert.equal(C.balances(r).ic, 750);
});
console.log(`\n${ok} 件すべて合格`);

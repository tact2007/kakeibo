import { Store, uid } from './store.js';
import { CHANGELOG } from './changelog.js';
import { decode, parsePayPay, guessCat, shopKey, chargeSource } from './paypay.js';
import { parseIcCsv, reconcile } from './ic.js';

const $ = id => document.getElementById(id);
const yen = n => (n < 0 ? '−¥' : '¥') + Math.abs(Math.round(n)).toLocaleString('ja-JP');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const MAX_DIGITS = 7;

const DEFAULTS = {
  v: 1,
  categories: [
    { id: 'food', name: '食費', color: '#ff8a4c' },
    { id: 'misc', name: '雑費', color: '#b892ff' },
    { id: 'transport', name: '交通費', color: '#4aa8ff' },
    { id: 'social', name: '交際費', color: '#ff6b9a' },
    { id: 'daily', name: '日用品', color: '#3dd6b5' },
    { id: 'other', name: 'その他', color: '#c3cad6' },
  ],
  payments: [
    { id: 'cash', name: '現金' },
    { id: 'card', name: 'カード' },
    { id: 'ic', name: 'PASMO', transit: true },
    { id: 'paypay', name: 'PayPay' },
    { id: 'emoney', name: 'その他電子' },
  ],
  budgets: {},          // { total: 80000, food: 30000, ... }
  geo: true,
  walletStart: {},      // 支払い方法ごとの、記録を始めた時点の残高(設定の「今の残高」から逆算)
  walletAt: {},         // 残高を最後に合わせた時刻(交通系IC の CSV の残高が、それより古ければ上書きしない)
  lastPay: {},          // カテゴリごとの前回の支払い方法
  shopCat: {},          // PayPay 取り込みで手で直した 店名→カテゴリ(次から自動で使う)
};

const store = await new Store().init();
let S = { ...DEFAULTS, ...(await store.getSettings() || {}) };
// 前の版の設定を読み替える(チャージを「その他」に移した版)
if (!S.v2) {
  if (S.icStart && !S.walletStart?.ic) S.walletStart = { ...(S.walletStart || {}), ic: S.icStart };
  for (const p of S.payments) {
    if (p.id === 'paypay' && p.transit === undefined) p.transit = true;
    if (p.id === 'ic' && p.name === '交通系IC') p.name = 'PASMO';
  }
  S.v2 = true;
}
if (!S.v3) {   // PayPay の残高管理はいったん保留(交通系だけ)
  for (const p of S.payments) if (p.id === 'paypay') p.transit = false;
  S.v3 = true;
}
if (!S.v4) {   // 12/19 本人指示: PayPay も PASMO と同じ「残高」あり(チャージで支出に数え、PayPay 残高での支払いは残高から引くだけ)
  for (const p of S.payments) if (p.id === 'paypay') p.transit = true;
  S.v4 = true;
}
const saveS = () => store.saveSettings(S).catch(() => toast('設定を保存できませんでした', true));
// 他の端末で記録・変更されたら画面を更新(入力中は邪魔しない)
store.onChange = async () => {
  const cs = await store.getSettings();   // 他の端末から届いた分
  if (cs) S = { ...DEFAULTS, ...cs };
  const on = document.querySelector('.view.on')?.id;
  if (on === 'v-home') renderHome();
  else if (on === 'v-review' && $('sheet').hidden) renderReview();
};

// ---- 状態 ----
const draft = { cat: null, digits: '', dayOffset: 0, geo: null };
let arranging = false, noClickUntil = 0, pressT = null, pressAt = null, drag = null;   // 入力画面のマスの並び替え用
let monthRef = new Date(); monthRef.setDate(1);
let monthEntries = [];

const monthRange = d => {
  const a = new Date(d.getFullYear(), d.getMonth(), 1);
  const b = new Date(d.getFullYear(), d.getMonth() + 1, 1);
  return [a.getTime(), b.getTime()];
};
const CHARGE = { id: 'charge', name: 'チャージ', color: '#9ad8ff' };
const catOf = id => id === 'charge' ? CHARGE : id === 'point' ? POINT : S.categories.find(c => c.id === id) || { id, name: '(削除済み)', color: '#888' };
const BANK = { id: 'bank', name: '銀行口座' };   // PayPay へのチャージ元(取り込み時)
const POINT = { id: 'point', name: 'ポイント獲得', color: '#ffd84d' };
const payOf = id => S.payments.find(p => p.id === id) || (id === 'bank' ? BANK : { id, name: '(削除済み)' });
const visibleCats = () => S.categories.filter(c => !c.hidden && !c.deleted);   // deleted: 設定で削除(過去の記録の名前を残すため消さずに印だけ)

// ---- 予定(試験中・初期はオフ。設定の「予定」でこの端末だけオンにできる) ----
// 今日より先の日付で入れた支出は「予定」として実績とは別に保存する(store の allPlans。entries には入れない)。
// 予定は今日の額・月の合計・予算・残高に入れず、「予定を含む見通し」として別に出す。
// 日付が来ても自動で実績にはしない。本人が「支払い済みにする」で確定すると、同じ id の実績を1件だけ作る。
const plansOn = () => { try { return localStorage.getItem('kb.plans') === '1'; } catch { return false; } };
const activePlans = async () => plansOn() ? store.listPlans() : [];
const tomorrow0 = () => day0(Date.now()) + 86400000;
// 予定日より前 = 予定、当日 = 本日予定、過ぎた = 未確認(前月以前は old)
const planState = e => { const d = day0(e.ts), t = day0(Date.now()); return d > t ? 'plan' : d === t ? 'today' : d >= monthRange(new Date())[0] ? 'late' : 'old'; };
const PLAN_LABEL = { plan: '予定', today: '本日予定', late: '未確認', old: '未確認' };

async function loadThisMonth() {
  const [a, b] = monthRange(new Date());
  return store.listEntries(a, b);
}
// エントリの種別 kind:
//   'charge'  交通系ICへのチャージ。ここで支出に数える(pay はチャージ代の払い方、to はチャージ先)
//   'expense' 支出。ただし交通系IC(「残高」ありの支払い方法)で払った分はチャージで計上済みなので、
//             今月の支出合計には入れず、残高から引く。カテゴリ別の使用額とカテゴリ予算には入れる
//   'refund'  返金・受け取り(PayPay 取り込み)。そのカテゴリから差し引く。pay が「残高」ありなら残高に戻し、
//             なし(カード等)なら今月の支出からも差し引く
//   'point'   ポイント獲得(PayPay 取り込み)。残高に足すだけで支出は変えない
//   チャージ先が「残高」なしの支払い方法なら、チャージはお金の移動として記録だけ(支払いの方で数える)
const kindOf = e => ['charge', 'refund', 'point'].includes(e.kind) ? e.kind : 'expense';
const chargeTo = e => e.to || 'ic';
const isWallet = id => !!payOf(id).transit;          // 設定の「残高」スイッチ
const wallets = () => S.payments.filter(p => p.transit);
const usesWallet = e => kindOf(e) === 'expense' && isWallet(e.pay);
// 残高 = 開始残高 + チャージ − その支払い方法での支払い
const walletNet = (es, id) => es.reduce((s, e) => {
  const k = kindOf(e);
  if (k === 'charge') return s + (chargeTo(e) === id ? e.amount : 0);
  if (e.pay !== id) return s;
  return s + (k === 'expense' ? -e.amount : e.amount);   // 返金・受け取り・ポイントは残高に足す
}, 0);
// 今月の支出合計への寄与
const counted = e => {
  const k = kindOf(e);
  if (k === 'point') return 0;
  if (k === 'charge') return isWallet(chargeTo(e)) ? e.amount : 0;
  if (k === 'refund') return isWallet(e.pay) ? 0 : -e.amount;
  return isWallet(e.pay) ? 0 : e.amount;
};
const balances = async () => {
  const all = await store.listEntries(0, Number.MAX_SAFE_INTEGER);
  return Object.fromEntries(wallets().map(w => [w.id, (S.walletStart?.[w.id] || 0) + walletNet(all, w.id)]));
};
function totals(entries) {
  // all: 今月の支出 = 普通の支払い + チャージ(交通系ICでの支払いは入れない)
  // byCat: カテゴリ別の使用額(IC払いも含む)。walletUse/walletByCat: IC払いの額。chargeBy: チャージ先ごと
  const byCat = {}, byPay = {}, chargeBy = {}, walletUse = {}, walletByCat = {}; let all = 0;
  for (const e of entries) {
    const k = kindOf(e);
    if (k === 'point') continue;
    if (k === 'refund') {
      byCat[e.cat] = (byCat[e.cat] || 0) - e.amount;
      if (isWallet(e.pay)) { walletByCat[e.cat] = (walletByCat[e.cat] || 0) - e.amount; continue; }
      byPay[e.pay] = (byPay[e.pay] || 0) - e.amount;
      all -= e.amount; continue;
    }
    if (k === 'charge' && !isWallet(chargeTo(e))) { chargeBy[chargeTo(e)] = (chargeBy[chargeTo(e)] || 0) + e.amount; continue; }
    if (k === 'charge') {
      chargeBy[chargeTo(e)] = (chargeBy[chargeTo(e)] || 0) + e.amount;
      byCat.charge = (byCat.charge || 0) + e.amount;
      byPay[e.pay] = (byPay[e.pay] || 0) + e.amount;
      all += e.amount; continue;
    }
    byCat[e.cat] = (byCat[e.cat] || 0) + e.amount;
    if (isWallet(e.pay)) {
      walletUse[e.pay] = (walletUse[e.pay] || 0) + e.amount;
      walletByCat[e.cat] = (walletByCat[e.cat] || 0) + e.amount; continue;
    }
    byPay[e.pay] = (byPay[e.pay] || 0) + e.amount;
    all += e.amount;
  }
  return { byCat, byPay, chargeBy, walletUse, walletByCat, all };
}
const level = (spent, budget) => !budget ? '' : spent > budget ? 'x' : spent >= budget * 0.8 ? 'w' : '';

// ---- 画面切替 ----
function show(v) {
  document.querySelectorAll('.view').forEach(el => el.classList.toggle('on', el.id === 'v-' + v));
  document.body.classList.toggle('focus', v === 'amount' || v === 'pay' || v === 'import');
  document.body.classList.toggle('nohd', v === 'review');   // 振り返りでは入力画面の金額ヘッダを出さない(数字の重複をなくす)
  if (document.body.classList.contains('focus')) $('toast').className = '';   // 入力中はお知らせを閉じる
  document.querySelectorAll('#tabs button').forEach(b =>
    b.classList.toggle('on', b.dataset.v === v || (b.dataset.v === 'home' && (v === 'amount' || v === 'pay'))));
  if (arranging && v !== 'home') { arranging = false; document.body.classList.remove('arrange'); $('arr-done').hidden = true; }
  if (v === 'home') renderHome();
  if (v === 'review') renderReview();
  if (v === 'set') { renderSettings(); refreshSum(); }   // 振り返りで修正した直後でも上の金額を最新に
}
$('tabs').addEventListener('click', e => { const v = e.target.closest('button')?.dataset.v; if (v) show(v); });

// ---- ヘッダ(今月の合計) ----
function renderSum(t) {
  const today0 = new Date(); today0.setHours(0, 0, 0, 0);
  const todayEs = monthEntriesNow.filter(e => e.ts >= today0.getTime() && e.ts < today0.getTime() + 86400000);   // 今日 = 0時以上、翌日0時未満
  const todaySum = todayEs.reduce((s, e) => s + counted(e), 0);

  const b = S.budgets.total;
  const pct = b ? Math.min(100, t.all / b * 100) : 0;
  const col = level(t.all, b) === 'x' ? 'var(--bad)' : level(t.all, b) === 'w' ? 'var(--warn)' : 'var(--ok)';
  // PASMO・PayPay の残高で払った額(チャージで計上済みなので合計には入れず、下に小さく出す)
  const walletSum = es => es.reduce((s, e) => s + (usesWallet(e) ? e.amount : 0), 0);
  $('sum').innerHTML =
    `<div class="tot"><div><span>今月</span><b>${yen(t.all)}</b>${b ? `<span>/ ${yen(b)}</span>` : ''}</div><small class="wal">残高利用 ${yen(walletSum(monthEntriesNow))}</small></div>` +
    `<div class="tot r"><div><span>今日</span><b style="font-size:17px">${yen(todaySum)}</b></div><small class="wal">残高利用 ${yen(walletSum(todayEs))}</small></div>` +
    (b ? `<div class="meter"><i style="width:${pct}%;background:${col}"></i></div>` : '') +
    syncBadge();
}
// 保存先の表示。ふだんは控えめに、同期に失敗したときだけ目立たせる
function syncBadge() {
  const st = store.sync.state;
  if (st === 'error') return `<button id="sync" class="sync x">未送信 ${store.pending}件 ・ 押して送り直す</button>`;
  if (st === 'sending' && store.pending) return `<span class="sync q">送信中 ${store.pending}件</span>`;
  if (st === 'ok') return `<span class="sync q">同期済み</span>`;
  if (st === 'login') return `<button id="sync" class="sync q" data-go="set">端末に保存（同期オフ）</button>`;
  return `<span class="sync q">端末に保存</span>`;
}
$('sum').addEventListener('click', e => {
  if (e.target.id !== 'sync') return;
  if (e.target.dataset.go) return show(e.target.dataset.go);
  store.retry(); toast('送り直しています');
});
store.onStatus = () => {
  if (monthEntriesNow) renderSum(totals(monthEntriesNow));
  if ($('v-set').classList.contains('on')) renderSync();
};

async function refreshSum() { monthEntriesNow = await loadThisMonth(); renderSum(totals(monthEntriesNow)); }
// ---- 1. カテゴリ ----
let monthEntriesNow = [];
// ---- 入力画面のマスの並び(レイアウト) ----
// S.layout = [[id], [id], ['charge', 'other'], ...] マス目(セル)の並び。セルには普通のマス1つか、
// 半分の高さのマス(チャージ・その他)を1〜2個(上下に重ねる)入れる。
// 行の中のマスがすべて「半分のマス1つだけ」なら、その行は半分の高さにして下に余白を作らない。
const HALF = new Set(['charge', 'other']);
function homeLayout() {
  const ids = [...visibleCats().map(c => c.id), ...(wallets().length ? ['charge'] : [])];
  const ok = new Set(ids), used = new Set();
  let cells = (S.layout || []).map(cell => cell.filter(id => ok.has(id) && !used.has(id) && used.add(id))).filter(c => c.length);
  if (!S.layout) {   // 初めて: カテゴリの順に並べ、チャージはその他の上に重ねる(今までの見た目)
    cells = ids.filter(id => id !== 'charge').map(id => id === 'other' && ok.has('charge') ? ['charge', 'other'] : [id]);
    if (ok.has('charge') && !ok.has('other')) cells.push(['charge']);
    return cells;
  }
  for (const id of ids) if (!used.has(id)) cells.push([id]);   // 新しく足したカテゴリは最後に
  return cells;
}
function gridRows(cells, cols) {
  // 行ごとの重み(普通=2, 半分=1)
  const rows = [];
  for (let i = 0; i < cells.length; i += cols) {
    const row = cells.slice(i, i + cols).filter(c => c && c.length);
    rows.push(row.length && row.every(c => c.length === 1 && HALF.has(c[0])) ? 1 : 2);
  }
  return rows;
}
async function renderHome() {
  monthEntriesNow = await loadThisMonth();
  const t = totals(monthEntriesNow);
  renderSum(t);
  const tile = c => {
    const sp = t.byCat[c.id] || 0, b = S.budgets[c.id], lv = level(sp, b);
    const flag = lv === 'x' ? `<span class="flag x">オーバー</span>` : lv === 'w' ? `<span class="flag w">あと${yen(b - sp)}</span>` : '';
    const del = c.id === 'charge' ? '' : `<span class="xdel" data-del="${esc(c.id)}" aria-label="${esc(c.name)}を削除">−</span>`;
    return `<button class="cat${HALF.has(c.id) ? ' half' : ''}" data-id="${esc(c.id)}" style="--c:${esc(c.color)}">${del}${flag}<b>${esc(c.name)}</b><small>今月 ${yen(sp)}${b ? ' / ' + yen(b) : ''}</small></button>`;
  };
  const cells = homeLayout();
  const cols = cells.length > 8 ? 3 : 2;
  // 並び替え中は、最後の行の空きにも置けるよう空のマス目を出す
  const shown = arranging ? [...cells, ...Array((cols - cells.length % cols) % cols + (cells.length % cols ? 0 : cols)).fill([])] : cells;
  $('cats').innerHTML = shown.map((cell, i) => `<div class="cell${cell.length ? '' : ' ph'}${cell.length === 2 ? ' stack' : ''}" data-cell="${i}">${cell.map(id => tile(id === 'charge' ? { ...CHARGE, name: 'チャージ' } : catOf(id))).join('')}</div>`).join('');
  // 行の高さ(半分の行は半分)と、全体の量に合わせた文字の大きさ。下の残高が押し出されないようにする
  const rows = gridRows(shown, cols), weight = rows.reduce((a, b) => a + b, 0) / 2;
  $('cats').style.gridTemplateColumns = `repeat(${cols},minmax(0,1fr))`;
  $('cats').style.gridTemplateRows = rows.map(w => `minmax(0,${w}fr)`).join(' ');
  $('cats').dataset.dense = weight <= 3.5 && cols === 2 ? '0' : weight <= 4.5 && cols === 2 ? '1' : '2';
  const due = (await activePlans()).filter(e => e.ts < tomorrow0());
  const dueT = due.filter(e => planState(e) === 'today'), nLate = due.length - dueT.length;
  $('plan-bar').hidden = !due.length;
  $('plan-bar').innerHTML = [dueT.length ? `本日予定 ${dueT.length}件 ${yen(dueT.reduce((x, e) => x + e.amount, 0))}` : '', nLate ? `未確認 ${nLate}件` : ''].filter(Boolean).join(' ・ ') + ' ›';
  const bal = await balances();
  $('icbal').innerHTML = wallets().map(w => `${esc(w.name)} <b class="${bal[w.id] < 0 ? 'neg' : ''}">${yen(bal[w.id])}</b>`).join(' ・ ');
}
$('plan-bar').onclick = () => { setDay(Date.now()); chartMode = 'day'; rView = false; show('review'); setTimeout(() => $('r-plans')?.scrollIntoView({ block: 'center' }), 300); };
$('v-home').addEventListener('click', e => {
  const b = e.target.closest('.cat'); if (!b || arranging || Date.now() < noClickUntil) return;
  startEntry(b.dataset.id);
});

// ---- マスの並び替え(iOS のホーム画面のように、2秒長押しで揺れて、ドラッグで動かす) ----
// 指を離した場所で決める: 普通のマスの上→その位置へ移動 / 半分のマス同士→上下に重ねる / 空きのマス目→そこへ
function setArrange(on) {
  arranging = on;
  document.body.classList.toggle('arrange', on);
  $('arr-done').hidden = !on;
  renderHome();
}
async function saveLayout(cells) {
  S.layout = cells.filter(c => c.length);
  // カテゴリの並び(設定・予算の順)もマスの順に合わせる
  const order = S.layout.flat().filter(id => id !== 'charge');
  const pos = id => { const i = order.indexOf(id); return i < 0 ? Infinity : i; };
  S.categories = S.categories.map((c, i) => [c, i]).sort((a, b) => (pos(a[0].id) - pos(b[0].id)) || (a[1] - b[1])).map(x => x[0]);
  await saveS();
}
function dropAt(dragId, x, y) {
  const cells = homeLayout().map(c => [...c]);
  const el = document.elementFromPoint(x, y);
  const cellEl = el?.closest('#cats .cell'), tileEl = el?.closest('#cats .cat');
  if (!cellEl) return null;
  const from = cells.findIndex(c => c.includes(dragId));
  const ti = +cellEl.dataset.cell, targetId = tileEl?.dataset.id;
  if (targetId === dragId) return null;
  const src = cells[from];
  const take = () => { src.splice(src.indexOf(dragId), 1); };
  if (!targetId) {   // 空きのマス目へ
    take(); cells.push([dragId]);
  } else if (HALF.has(dragId) && HALF.has(targetId) && cells[ti].length === 1) {   // 半分のマス同士は重ねる
    take(); cells[ti].push(dragId);
  } else if (ti === from) {   // 重なっている相手と上下を入れ替え
    src.reverse();
  } else {   // その位置へ移動
    take();
    const tgt = cells[ti];
    cells.splice(cells.indexOf(tgt) + (from < ti ? 1 : 0), 0, [dragId]);
  }
  return cells.filter(c => c.length);
}
$('arr-done').onclick = () => setArrange(false);
$('cats').addEventListener('pointerdown', e => {
  const tileEl = e.target.closest('#cats .cat');
  const x = e.target.closest('[data-del]');
  if (arranging && x) {   // 揺れている間の「−」でその場で削除
    e.preventDefault();
    const c = S.categories.find(c => c.id === x.dataset.del);
    if (c) deleteCat(c, renderHome);
    return;
  }
  if (!tileEl) return;
  if (arranging) {   // 揺れている間は掴んで動かす
    e.preventDefault();
    drag = { el: tileEl, id: e.pointerId, cat: tileEl.dataset.id, x0: e.clientX, y0: e.clientY };
    tileEl.classList.add('drag'); tileEl.setPointerCapture(e.pointerId);
    return;
  }
  pressAt = { x: e.clientX, y: e.clientY };
  clearTimeout(pressT);
  pressT = setTimeout(() => { pressT = null; noClickUntil = Date.now() + 800; setArrange(true); }, 2000);
});
$('cats').addEventListener('pointermove', e => {
  if (pressT && pressAt && Math.hypot(e.clientX - pressAt.x, e.clientY - pressAt.y) > 12) { clearTimeout(pressT); pressT = null; }
  if (!drag || e.pointerId !== drag.id) return;
  drag.el.style.transform = `translate(${e.clientX - drag.x0}px,${e.clientY - drag.y0}px) scale(1.06)`;
  // 指の下のマスを目立たせる(掴んでいるマス自体は判定から外す)
  drag.el.style.pointerEvents = 'none';
  const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('#cats .cell');
  document.querySelectorAll('#cats .cell.over').forEach(c => c !== over && c.classList.remove('over'));
  over?.classList.add('over');
});
const endPress = async e => {
  clearTimeout(pressT); pressT = null;
  if (!drag || e.pointerId !== drag.id) return;
  const d = drag; drag = null; noClickUntil = Date.now() + 300;
  d.el.style.pointerEvents = 'none';
  const cells = e.type === 'pointerup' ? dropAt(d.cat, e.clientX, e.clientY) : null;
  if (cells) await saveLayout(cells);
  renderHome();
};
['pointerup', 'pointercancel'].forEach(t => $('cats').addEventListener(t, endPress));
$('cats').addEventListener('contextmenu', e => e.preventDefault());

function startEntry(catId) {
  const c = catOf(catId), isCharge = c.id === 'charge';
  Object.assign(draft, { cat: c.id, charge: isCharge, to: null, digits: '', dayOffset: 0, geo: null });
  $('memo').value = '';
  $('a-cat').textContent = c.name;
  $('a-cat').style.setProperty('--c', c.color);
  renderAmount(); renderDay();
  show('amount');
  if (S.geo && navigator.geolocation) {   // 金額を打っている間に位置を取りにいく
    try {
      navigator.geolocation.getCurrentPosition(
        p => { draft.geo = { lat: +p.coords.latitude.toFixed(5), lng: +p.coords.longitude.toFixed(5), acc: Math.round(p.coords.accuracy) }; },
        () => {}, { enableHighAccuracy: false, timeout: 8000, maximumAge: 120000 });
    } catch {}
  }
}

// ---- 2. テンキー ----
const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '00', '0', '⌫'];
$('pad').innerHTML = KEYS.map(k => `<button data-k="${k}" class="${k === '⌫' || k === '00' ? 'fn' : ''}" aria-label="${k === '⌫' ? '1文字消す' : k}">${k}</button>`).join('');
function press(k) {
  if (k === '⌫') draft.digits = draft.digits.slice(0, -1);
  else if (k === 'C') draft.digits = '';
  else {
    const n = (draft.digits + k).replace(/^0+/, '');
    if (n.length <= MAX_DIGITS) draft.digits = n;
  }
  renderAmount();
}
function renderAmount() {
  const n = +draft.digits || 0;
  $('a-val').textContent = yen(n);
  $('a-next').disabled = n <= 0;
}
// pointerdown で即反応(iOS のクリック遅延を避ける)
let holdT;
$('pad').addEventListener('pointerdown', e => {
  const b = e.target.closest('button'); if (!b) return;
  e.preventDefault();
  b.classList.add('hit'); setTimeout(() => b.classList.remove('hit'), 90);
  press(b.dataset.k);
  if (b.dataset.k === '⌫') holdT = setTimeout(() => press('C'), 500); // 長押しで全消し
});
['pointerup', 'pointercancel', 'pointerleave'].forEach(t => $('pad').addEventListener(t, () => clearTimeout(holdT)));
document.addEventListener('keydown', e => {
  if (!$('v-amount').classList.contains('on')) return;
  if (/^\d$/.test(e.key)) press(e.key);
  else if (e.key === 'Backspace') press('⌫');
  else if (e.key === 'Enter' && !$('a-next').disabled) goPay();
});
$('a-back').onclick = () => show('home');
// 記録する日: 押すたびに 今日 → 昨日 → 以前(カレンダーで選ぶ。今日より先は選べない)。カレンダーで選んだ後に押すと今日に戻る
const dayDate = n => { const d = new Date(); d.setDate(d.getDate() - n); return `${d.getMonth() + 1}/${d.getDate()}`; };
const dayLabel = n => { if (n === 0) return '今日'; if (n === 1) return '昨日'; const d = new Date(); d.setDate(d.getDate() - n); return `${d.getMonth() + 1}/${d.getDate()}`; };
function renderDay() { $('a-day').textContent = dayLabel(draft.dayOffset); $('a-day').classList.toggle('past', draft.dayOffset !== 0); }
$('a-day').onclick = () => {
  if (draft.dayOffset === 0) { draft.dayOffset = 1; renderDay(); }
  else if (draft.dayOffset === 1) openDayPick();
  else { draft.dayOffset = 0; renderDay(); }
};
let pickRef = null;
function openDayPick() {
  const t0 = new Date(); t0.setHours(0, 0, 0, 0);
  if (!pickRef) { pickRef = new Date(t0); pickRef.setDate(1); }
  const y = pickRef.getFullYear(), m = pickRef.getMonth(), first = new Date(y, m, 1).getDay(), days = new Date(y, m + 1, 0).getDate();
  const sel = new Date(t0); sel.setDate(sel.getDate() - draft.dayOffset);
  const sh = $('sheet');
  const fut = plansOn();   // 予定がオンのときだけ先の日付を選べる(予定として登録)
  sh.innerHTML = `<div class="in dpick"><h4>いつの記録？${fut ? ' <small>先の日付は予定として登録</small>' : ''}</h4>
    <div class="picks"><button data-off="0" class="${draft.dayOffset === 0 ? 'on' : ''}">今日</button><button data-off="1" class="${draft.dayOffset === 1 ? 'on' : ''}">昨日</button></div>
    <div class="cal-h"><button class="ghost" data-pm="-1" aria-label="前の月">‹</button><b>${y}年${m + 1}月</b><button class="ghost" data-pm="1" aria-label="次の月" ${!fut && y === t0.getFullYear() && m === t0.getMonth() ? 'disabled' : ''}>›</button></div>
    <div class="cal-g">${[...'日月火水木金土'].map((w, i) => `<span class="cal-w${i === 0 ? ' sun' : i === 6 ? ' sat' : ''}">${w}</span>`).join('')}${'<span></span>'.repeat(first)}${[...Array(days)].map((_, i) => {
      const d = new Date(y, m, i + 1), off = Math.round((t0 - d) / 86400000);
      return `<button class="cal-d${d.getTime() === sel.getTime() ? ' on' : ''}${off === 0 ? ' today' : ''}" data-off="${off}" ${off < 0 && !fut ? 'disabled' : ''} aria-label="${m + 1}月${i + 1}日"><b>${i + 1}</b></button>`; }).join('')}</div>
    <button class="sub" id="dp-close">閉じる</button></div>`;
  sh.hidden = false;
  sh.onclick = e => {
    if (e.target === sh || e.target.id === 'dp-close') { sh.hidden = true; return; }
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    if (b.dataset.pm) { pickRef.setMonth(pickRef.getMonth() + +b.dataset.pm); openDayPick(); return; }
    if (b.dataset.off !== undefined) { draft.dayOffset = +b.dataset.off; renderDay(); sh.hidden = true; pickRef = null; }
  };
}
$('a-next').onclick = goPay;

// ---- 3. 支払い方法 ----
function goPay() {
  const c = catOf(draft.cat);
  $('p-sum').textContent = `${draft.dayOffset ? dayDate(draft.dayOffset) + (draft.dayOffset < 0 ? ' 予定・' : ' ') : ''}${c.name}  ${yen(+draft.digits)}`;
  $('p-sum').style.setProperty('--c', c.color);
  const last = S.lastPay[draft.cat];
  // チャージは、チャージ代を何で払ったかを選ぶ(交通系IC自身は出さない)
  // 「その他」だけ、何に使ったかを書く欄を出す(空でも保存できる)
  $('memo-box').hidden = draft.cat !== 'other';
  // チャージ先が複数(PASMO・PayPay)なら上で選ぶ。前回のチャージ先を初期値に
  if (draft.charge && !wallets().some(w => w.id === draft.to)) draft.to = wallets().some(w => w.id === S.lastChargeTo) ? S.lastChargeTo : wallets()[0]?.id || 'ic';
  $('to-box').hidden = !draft.charge || wallets().length < 2;
  $('to-box').innerHTML = wallets().map(w => `<button data-to="${esc(w.id)}" class="${w.id === draft.to ? 'on' : ''}">${esc(w.name)}</button>`).join('');
  const fut = draft.dayOffset < 0;
  $('ask').textContent = draft.charge ? `${payOf(draft.to).name}へのチャージを何で払${fut ? 'う予定' : 'った'}？` : fut ? '何で払う予定？' : '何で払った？';
  $('pays').innerHTML = (draft.charge ? S.payments.filter(p => !p.transit) : S.payments).map(p =>
    `<button class="pay${p.id === last ? ' last' : ''}" data-id="${esc(p.id)}">${esc(p.name)}${p.id === last ? '<small>前回</small>' : ''}</button>`).join('');
  show('pay');
}
$('p-back').onclick = () => show('amount');
$('to-box').addEventListener('click', e => { const b = e.target.closest('[data-to]'); if (b) { draft.to = b.dataset.to; goPay(); } });
$('memo').addEventListener('keydown', e => { if (e.key === 'Enter') e.target.blur(); });   // 完了でキーボードを閉じて払い方を押せるように
let busy = false;   // 連打で二重に記録しない
$('pays').addEventListener('click', async e => {
  const b = e.target.closest('.pay'); if (!b || busy) return;
  busy = true;
  try { await savePay(b); } finally { busy = false; }
});
async function savePay(b) {
  if (draft.dayOffset < 0 && !plansOn()) { toast('今日より先の日付には記録できません', true); return; }
  const dPre = draft.dayOffset ? dayDate(draft.dayOffset) + ' ' : '';   // 今日以外は通知にも日付を出す
  const now = new Date();
  if (draft.dayOffset) now.setDate(now.getDate() - draft.dayOffset);
  const pay = b.dataset.id;
  const kind = draft.charge ? 'charge' : 'expense';
  const memo = draft.cat === 'other' ? $('memo').value.trim() : '';
  if (draft.dayOffset < 0) {   // 予定: 実績には入れないので予算の警告も出さない
    const pl = await saving(store.addPlan({ ts: now.getTime(), amount: +draft.digits, kind, pay, ...(draft.charge ? { to: draft.to } : {}), cat: draft.cat, ...(memo ? { memo } : {}) }));
    if (!pl) return;
    S.lastPay[draft.cat] = pay; if (draft.charge) S.lastChargeTo = draft.to; saveS();
    await renderHome(); show('home');
    toast(`${dayDate(draft.dayOffset)}の予定を登録（${memo || (draft.charge ? payOf(draft.to).name + 'へチャージ' : catOf(draft.cat).name)} ${yen(pl.amount)}）`, false, async () => { await saving(store.cancelPlan(pl.id)); renderHome(); });
    return;
  }
  const entry = await saving(store.addEntry({
    ts: now.getTime(), amount: +draft.digits, kind, pay, ...(draft.charge ? { to: draft.to } : {}),
    cat: draft.cat,
    ...(draft.geo ? { geo: draft.geo } : {}),
    ...(memo ? { memo } : {}),
  }));
  if (!entry) return;
  S.lastPay[draft.cat] = b.dataset.id; if (draft.charge) S.lastChargeTo = draft.to; saveS();
  await renderHome();
  show('home');
  // 予算チェック
  const t = totals(monthEntriesNow), c = catOf(entry.cat);
  const cb = S.budgets[entry.cat], tb = S.budgets.total;
  let msg = `${dPre}${memo || c.name} ${yen(entry.amount)} を記録`, bad = false;
  if (kind === 'charge') msg = `${dPre}${payOf(entry.to).name}に ${yen(entry.amount)} チャージ ・ 残高 ${yen((await balances())[entry.to] ?? 0)}`;
  else if (isWallet(pay)) msg = `${dPre}${c.name} ${yen(entry.amount)} を記録 ・ ${payOf(pay).name}残高 ${yen((await balances())[pay])}`;
  if (entry.ts >= monthRange(new Date())[0]) {
    if (cb && t.byCat[entry.cat] > cb) { msg += `。${c.name}が予算オーバー（+${yen(t.byCat[entry.cat] - cb)}）`; bad = true; }
    else if (tb && !isWallet(pay) && t.all > tb) { msg += `。今月の予算オーバー（+${yen(t.all - tb)}）`; bad = true; }
  }
  // 同じカテゴリ・金額の本日予定/未確認があれば、その予定と紐付けられるようにする(保存前の確認は増やさない)
  const dup = (await activePlans()).find(x => x.ts < tomorrow0() && x.cat === entry.cat && x.amount === entry.amount && kindOf(x) === kind);
  let linked = false;
  if (dup) msg += `。${dayDate(Math.round((day0(Date.now()) - day0(dup.ts)) / 86400000))}の予定と同じかも`;
  toast(msg, bad, async () => { if (linked) await saving(store.undoConfirm(dup.id)); await saving(store.deleteEntry(entry)); renderHome(); },
    dup ? { label: '予定と紐付ける', fn: async () => { if (await saving(store.linkPlan(dup.id, entry.id))) { linked = true; renderHome(); toast(`${dayDate(Math.round((day0(Date.now()) - day0(dup.ts)) / 86400000))}の予定を支払い済みにしました（この記録と紐付け）`, false, async () => { await saving(store.undoConfirm(dup.id)); renderHome(); }); } } } : null);
}

// 保存の失敗(圏外など)を知らせる
async function saving(p) {
  try { return await p; } catch (err) { toast('保存できませんでした。電波を確認してもう一度', true); return null; }
}

// ---- トースト(取り消し付き) ----
let toastT;
function toast(msg, bad, undo, act) {
  const el = $('toast');
  el.className = 'on' + (bad ? ' x' : '') + (act ? ' wide' : '');
  el.innerHTML = `<span>${esc(msg)}</span>${act ? `<button class="act">${esc(act.label)}</button>` : ''}${undo ? '<button class="und">取り消す</button>' : ''}`;
  if (undo) el.querySelector('.und').onclick = async () => { el.className = ''; await undo(); toast('取り消しました'); };
  if (act) el.querySelector('.act').onclick = () => { el.className = ''; act.fn(); };
  clearTimeout(toastT); toastT = setTimeout(() => el.className = '', bad ? 6000 : 4000);
}

// ---- 振り返り ----
// 数え方(表示の切り替え)。初期は「買い物額」
//   use    買い物額: 買い物に使った額。PASMO・PayPay の残高払いを含み、チャージは数えない
//   spend  支出額: お金が出ていった額。チャージした時に数え、残高払いは数えない(入力画面の「今月」と同じ)
// 月の合計・グラフ・カレンダー・カテゴリ別・割合・明細の合計は、どれも同じ rc() で数える(内訳の合計 = 月の合計)。
//   月予算は数え方を切り替えても変えず、支出額(チャージ時に計上)で判定する。
//   カテゴリ予算は、残高払いも含めた買い物額で判定する(予算欄を分けて表示)。
let rBasis = (() => { try { return localStorage.getItem('kb.rBasis') || 'use'; } catch { return 'use'; } })();
const useAmt = e => kindOf(e) === 'expense' ? e.amount : kindOf(e) === 'refund' ? -e.amount : 0;
const rc = e => rBasis === 'use' ? useAmt(e) : counted(e);
const R_LABEL = { use: '買い物額', spend: '支出額' };
const R_NOTE = { use: '残高払いを含む', spend: 'チャージ時に計上' };
const rKey = e => kindOf(e) === 'charge' ? 'charge' : e.cat;   // 内訳の行
const sumRc = es => es.reduce((s, e) => s + rc(e), 0);
const countLab = es => { const n = es.filter(e => rc(e)).length; return n === es.length ? `${n}件` : `全${es.length}件・対象${n}件`; };
function breakdown(es) { const m = {}; for (const e of es) { const v = rc(e); if (v) m[rKey(e)] = (m[rKey(e)] || 0) + v; } return m; }
const pctOf = (v, tot) => tot > 0 && v > 0 ? Math.round(v / tot * 100) + '%' : '';
const WD = '日月火水木金土';

const day0 = d => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x.getTime(); };
// chartMode: 'day' は選んだ日、'month' は選んだ月を見る(上の日付・グラフ・明細がそろって切り替わる)
let selDay = day0(Date.now()), calRef = null, chartMode = 'day', rView = false;   // rView: 明細をすべて見る画面
const setDay = ts => { selDay = day0(ts); const d = new Date(selDay); monthRef = new Date(d.getFullYear(), d.getMonth(), 1); };
const fmtDay = ts => { const d = new Date(ts); return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日（${WD[d.getDay()]}）`; };
const fmtMon = d => `${d.getFullYear()}年${d.getMonth() + 1}月`;
const lastDay = (y, m) => new Date(y, m + 1, 0).getDate();
const toMonth = (y, m) => new Date(y, m, Math.min(new Date(selDay).getDate(), lastDay(y, m)));
function shift(n) {
  const d = new Date(selDay);
  if (chartMode === 'month') { const t = new Date(d.getFullYear(), d.getMonth() + n, 1); setDay(toMonth(t.getFullYear(), t.getMonth())); }
  else { d.setDate(d.getDate() + n); setDay(d); }
  renderReview();
}
$('r-head').addEventListener('click', e => {
  const b = e.target.closest('[data-rb]'); if (!b || b.dataset.rb === rBasis) return;
  rBasis = b.dataset.rb; try { localStorage.setItem('kb.rBasis', rBasis); } catch {}
  renderReview();
});
$('m-prev').onclick = () => shift(-1);
$('m-next').onclick = () => shift(1);
$('m-now').onclick = () => { setDay(Date.now()); $('cal').hidden = true; renderReview(); };
$('m-title').onclick = () => { if ($('cal').hidden) { calRef = new Date(new Date(selDay).getFullYear(), new Date(selDay).getMonth(), 1); renderCal(); } $('cal').hidden = !$('cal').hidden; $('m-title').setAttribute('aria-expanded', !$('cal').hidden); };
// カレンダー(日ごとの額つき。数え方は上の切り替えと同じ)
async function renderCal() {
  const y = calRef.getFullYear(), m = calRef.getMonth(), [a, b] = monthRange(calRef);
  const sums = {}, pl = {};
  for (const e of await store.listEntries(a, b)) { const d = new Date(e.ts).getDate(); sums[d] = (sums[d] || 0) + rc(e); }
  for (const e of await activePlans()) if (e.ts >= a && e.ts < b) { const d = new Date(e.ts).getDate(); pl[d] = (pl[d] || 0) + e.amount; }
  const first = new Date(y, m, 1).getDay(), days = lastDay(y, m), today = day0(Date.now());
  const short = v => Math.abs(v) >= 10000 ? (v / 10000).toFixed(Math.abs(v) >= 100000 ? 0 : 1) + '万' : v.toLocaleString('ja-JP');
  $('cal').innerHTML = `<div class="cal-h"><button class="ghost" data-cm="-1" aria-label="前の月">‹</button><b>${y}年${m + 1}月</b><button class="ghost" data-cm="1" aria-label="次の月">›</button></div>
    <div class="cal-g">${[...WD].map((w, i) => `<span class="cal-w${i === 0 ? ' sun' : i === 6 ? ' sat' : ''}">${w}</span>`).join('')}${'<span></span>'.repeat(first)}${[...Array(days)].map((_, i) => {
      const ts = new Date(y, m, i + 1).getTime(), v = sums[i + 1] || 0, p = pl[i + 1] || 0;
      return `<button class="cal-d${ts === selDay && chartMode === 'day' ? ' on' : ''}${ts === today ? ' today' : ''}" data-cd="${ts}" aria-label="${m + 1}月${i + 1}日 ${yen(v)}${p ? ` 予定 ${yen(p)}` : ''}"><b>${i + 1}</b><small>${v ? short(v) : ''}</small>${p ? `<small class="pl">予${short(p)}</small>` : ''}</button>`; }).join('')}</div>
    <button class="sub" data-ct="1">今日</button>`;
}
$('cal').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.cm) { calRef.setMonth(calRef.getMonth() + +b.dataset.cm); renderCal(); return; }
  const ts = b.dataset.ct ? Date.now() : b.dataset.cd ? +b.dataset.cd : null;
  if (ts !== null) { setDay(ts); chartMode = 'day'; $('cal').hidden = true; $('m-title').setAttribute('aria-expanded', false); renderReview(); }
});

let selEntries = [];   // 振り返りに出している明細(選んだ日 or 月)
async function renderReview() {
  const [a, b] = monthRange(monthRef), isMon = chartMode === 'month';
  monthEntries = (await store.listEntries(a, b)).sort((x, y) => y.ts - x.ts);
  const allPlans = await activePlans(), monthPlans = allPlans.filter(e => e.ts >= a && e.ts < b);
  const sd = new Date(selDay), mo = monthRef.getMonth() + 1, today = day0(Date.now());
  $('r-main').hidden = rView; $('r-day').hidden = !rView; $('d-back').hidden = !rView;
  $('m-title').textContent = isMon ? fmtMon(monthRef) : fmtDay(selDay);
  $('m-prev').setAttribute('aria-label', isMon ? '前の月' : '前の日'); $('m-next').setAttribute('aria-label', isMon ? '次の月' : '次の日');
  $('m-now').hidden = isMon ? (today >= a && today < b) : selDay === today;
  $('m-now').textContent = isMon ? '今月に戻る' : '今日に戻る';
  if (!$('cal').hidden) renderCal();

  const t = totals(monthEntries);           // t.all = 支出額(月予算に使う)、t.byCat = 買い物額(カテゴリ予算に使う)
  // 見ている範囲: 日ごとのときは選んだ日、月ごとのときは選んだ月。上の合計・カテゴリ別・明細はこの範囲で数える
  selEntries = isMon ? monthEntries : monthEntries.filter(e => day0(e.ts) === selDay);
  const tot = sumRc(selEntries), selLab = isMon ? `${mo}月` : `${mo}月${sd.getDate()}日`;
  const now = new Date(), isNow = now.getTime() >= a && now.getTime() < b;
  const days = lastDay(monthRef.getFullYear(), monthRef.getMonth());
  const tb = S.budgets.total;

  // 1) 数え方・選んだ範囲の合計・月予算(支出額で固定。日ごとのときは1行だけ)
  let bud = '';
  if (tb && !isMon) {
    const left = tb - t.all, lv = level(t.all, tb);
    bud = `<div class="mbud one ${lv}"><span>${mo}月予算の残り（${isNow ? '現在' : '月末'}）${rBasis === 'use' ? ' <em>支出額基準</em>' : ''}</span><b>${left >= 0 ? yen(left) : yen(-left) + ' 超過'}</b></div>`;
  } else if (tb) {
    const left = tb - t.all, lv = level(t.all, tb);
    const perDay = isNow && left > 0 ? ` ・ 残り${days - now.getDate() + 1}日で 1日 ${yen(left / (days - now.getDate() + 1))}` : '';
    bud = `<div class="mbud ${lv}"><div class="bl"><span>${mo}月の予算の残り${rBasis === 'use' ? ' <em>支出額基準</em>' : ''}</span><b>${left >= 0 ? yen(left) : yen(-left) + ' 超過'}</b></div>
      ${meter(t.all, tb, lv)}<div class="bm">支出額 ${yen(t.all)} ／ 予算 ${yen(tb)}${perDay}</div></div>`;
  }
  // 予定を含む見通し(月ごとのときだけ。予定は上の合計・予算には入れない)
  const pSpend = monthPlans.reduce((x, e) => x + counted(e), 0);
  if (isMon && monthPlans.length) {
    const left2 = tb - t.all - pSpend;
    bud += `<div class="outlook"><b>予定 ${monthPlans.length}件 ${yen(monthPlans.reduce((x, e) => x + e.amount, 0))}</b>` +
      (tb ? `<div>予定を含むと 月予算 ${left2 >= 0 ? `残り ${yen(left2)}` : `${yen(-left2)} 超過見込み`}</div>` : '') + '</div>';
  }
  $('r-head').innerHTML = `<div class="bseg" role="radiogroup" aria-label="数え方">${Object.entries(R_LABEL).map(([k, v]) => `<button role="radio" aria-checked="${k === rBasis}" data-rb="${k}" class="${k === rBasis ? 'on' : ''}">${v}<small>${R_NOTE[k]}</small></button>`).join('')}</div>
    <div class="mtot"><span>${selLab}の${R_LABEL[rBasis]}</span><b>${yen(tot)}</b><small>${countLab(selEntries)}</small></div>${bud}`;

  // 2) グラフ(日ごと / 月ごと)。グラフ全体で指に近い日を選ぶ。横になぞると選び直し、離すと確定
  const daySum = Array(days).fill(0), dayPlan = Array(days).fill(0);
  for (const e of monthEntries) daySum[new Date(e.ts).getDate() - 1] += rc(e);
  for (const e of monthPlans) dayPlan[new Date(e.ts).getDate() - 1] += e.amount;
  const all = await store.listEntries(0, Number.MAX_SAFE_INTEGER);
  const months = [...Array(6)].map((_, i) => new Date(monthRef.getFullYear(), monthRef.getMonth() - 5 + i, 1));
  const mSum = months.map(m => { const [x, y] = monthRange(m); return all.reduce((s, e) => s + (e.ts >= x && e.ts < y ? rc(e) : 0), 0); });
  const seg = `<div class="cseg" role="tablist">${[['day', '日ごと'], ['month', '月ごと']].map(([k, v]) => `<button role="tab" data-cmode="${k}" aria-selected="${chartMode === k}" class="${chartMode === k ? 'on' : ''}">${v}</button>`).join('')}</div>`;
  const bar = (v, max) => max > 0 && v > 0 ? Math.max(4, v / max * 100) : 0;
  const useBud = tb && rBasis === 'spend';   // 予算の線は支出額のときだけ(買い物額と比べると意味がずれる)
  if (!isMon) {
    const sel = sd.getDate(), target = useBud ? tb / days : 0, used = daySum.filter(v => v > 0).length;
    const avg = used ? daySum.reduce((x, v) => x + v, 0) / used : 0;
    const line = target || avg, max = Math.max(...daySum, ...dayPlan, line);
    $('r-chart').innerHTML = `${seg}<div class="ctop"><span id="c-cur"><b>${mo}月${sel}日</b> ${yen(daySum[sel - 1])}</span><span class="cl">${target ? '月初の目安' : '平均(使った日)'} ${yen(line)}</span></div>
      <div class="cpick" data-n="${days}" data-sel="${sel - 1}">
      <div class="cbars days">${line ? `<div class="cline" style="bottom:${line / max * 100}%"></div>` : ''}${daySum.map((v, i) => `<button class="cb${i + 1 === sel ? ' sel' : ''}${line && v > line ? ' hi' : ''}" data-i="${i}" data-lab="${mo}月${i + 1}日" data-v="${yen(v)}${dayPlan[i] ? `（予定 ${yen(dayPlan[i])}）` : ''}" aria-label="${mo}月${i + 1}日 ${yen(v)}${dayPlan[i] ? ` 予定 ${yen(dayPlan[i])}` : ''}">${dayPlan[i] ? `<s class="pl" style="height:${bar(dayPlan[i], max)}%"></s>` : ''}<i style="height:${bar(v, max)}%"></i></button>`).join('')}</div>
      <div class="cax">${[1, 10, 20, days].map(d => `<span style="left:${(d - 0.5) / days * 100}%">${d}</span>`).join('')}</div></div>`;
  } else {
    const mb = useBud ? tb : 0, max = Math.max(...mSum, mb);
    $('r-chart').innerHTML = `${seg}<div class="ctop"><span id="c-cur"><b>${mo}月</b> ${yen(mSum[5])}</span>${mb ? `<span class="cl">月の予算 ${yen(mb)}</span>` : ''}</div>
      <div class="cpick" data-n="6" data-sel="5">
      <div class="cbars months">${mb ? `<div class="cline" style="bottom:${mb / max * 100}%"></div>` : ''}${months.map((m, i) => `<button class="cb${i === 5 ? ' sel' : ''}${mb && mSum[i] > mb ? ' hi' : ''}" data-i="${i}" data-mon="${m.getFullYear()}-${m.getMonth()}" data-lab="${m.getMonth() + 1}月" data-v="${yen(mSum[i])}" aria-label="${m.getFullYear()}年${m.getMonth() + 1}月 ${yen(mSum[i])}"><i style="height:${bar(mSum[i], max)}%"></i></button>`).join('')}</div>
      <div class="cax m">${months.map((m, i) => `<span class="${i === 5 ? 'on' : ''}">${m.getMonth() + 1}月<small>${mSum[i] ? yen(mSum[i]) : '—'}</small></span>`).join('')}</div></div>`;
  }

  // 3) 選んだ日(月ごとのときは選んだ月)の合計と明細。多いときは直近5件と「すべて見る」
  const N = 5;
  $('r-sel').innerHTML = `<h3>${selLab}の明細 <small>タップで修正</small></h3>` +
    (selEntries.length ? entList(selEntries.slice(0, N), isMon) : `<div class="empty sm">${isMon ? 'この月' : 'この日'}の記録はありません</div>`) +
    (selEntries.length > N ? `<button class="sub" id="sel-all">すべて見る（${selEntries.length}件）›</button>` : '');

  // 3b) 予定の一覧。今日(今月)を見ているときは、本日予定と今月の未確認を先頭に、前月以前の未確認は畳んで出す
  const viewNow = isMon ? today >= a && today < b : selDay === today;
  const selPlans = isMon ? monthPlans : monthPlans.filter(e => day0(e.ts) === selDay);
  const due = viewNow ? allPlans.filter(e => e.ts < tomorrow0() && e.ts >= monthRange(new Date())[0]) : [];
  const old = viewNow ? allPlans.filter(e => planState(e) === 'old') : [];
  const ids = new Set(due.map(e => e.id));
  const showPlans = [...due.sort((x, y) => (planState(x) === 'today' ? 0 : 1) - (planState(y) === 'today' ? 0 : 1) || x.ts - y.ts), ...selPlans.filter(e => !ids.has(e.id))];
  $('r-plans').hidden = !showPlans.length && !old.length;
  $('r-plans').innerHTML = `<h3>予定 <small>合計・予算・残高には入りません。タップで確定・変更・取消</small></h3>` +
    (showPlans.length ? `<div class="elist">${showPlans.map(planButton).join('')}</div>` : '') +
    (old.length ? `<details class="grp oldp"><summary><span class="gt"><b>前月以前の未確認 ${old.length}件</b><span class="gd">支払い済みか取消かを決めてください</span></span></summary><div class="elist">${old.map(planButton).join('')}</div></details>` : '');
  // 3c) 今日より先の日付の実績(CSV・バックアップから入ったもの)。原本はそのままで、確認できるよう別に出す
  const fut = monthEntries.filter(e => e.ts >= tomorrow0());
  $('r-fut').hidden = !fut.length;
  $('r-fut').innerHTML = `<h3>今日より先の日付の記録 <small>実績として数えています。日付を確認してください</small></h3><div class="elist">${fut.map(entButton).join('')}</div>`;

  // 4) カテゴリ別(選んだ範囲・選んだ数え方。合計は上の合計と同じ)
  $('r-ch').innerHTML = `${selLab}のカテゴリ別`;
  $('r-cats').innerHTML = catRows(selEntries, totals(selEntries), tot) || `<div class="empty sm">${isMon ? 'この月' : 'この日'}の記録はありません</div>`;

  // 5) カテゴリ予算(残高払いも含めた買い物額で判定)
  const bc = S.categories.filter(c => S.budgets[c.id] && (!c.deleted));
  $('r-budw').hidden = !bc.length || !isMon;   // カテゴリ予算は月の話なので月ごとのときだけ
  $('r-bh').innerHTML = `${mo}月のカテゴリ予算 <small>買い物額基準</small>`;
  $('r-bud').innerHTML = bc.map(c => {
    const sp = t.byCat[c.id] || 0, bd = S.budgets[c.id], lv = level(sp, bd), wal = t.walletByCat[c.id] || 0;
    const parts = wal ? ` ・ 現金・カード等 ${yen(sp - wal)} ＋ 残高払い ${yen(wal)}` : '';
    const pc = monthPlans.filter(e => e.cat === c.id && kindOf(e) === 'expense').reduce((x, e) => x + e.amount, 0);
    const look = pc ? `<div class="meta pl">予定 ${yen(pc)} を含むと ${sp + pc > bd ? `${yen(sp + pc - bd)} 超過見込み` : `残り ${yen(bd - sp - pc)}`}</div>` : '';
    return `<div class="r" style="--c:${esc(c.color)}"><span class="dot"></span><span class="nm">${esc(c.name)}</span><span class="am">${yen(sp)}<small> ／ ${yen(bd)}</small></span>${meter(sp, bd, lv)}` +
      `<div class="meta">${lv === 'x' ? `<span class="xv">${yen(sp - bd)} 超過</span>` : `残り ${yen(bd - sp)}`}${parts}</div>${look}</div>`;
  }).join('');

  // 6) くわしく: 残高・支払い方法(お金の動きなので数え方の切り替えに関係なく同じ)
  const bal = await balances();
  $('r-ic').innerHTML = wallets().map(w => { const pn = walletNet(allPlans, w.id); return '' +
    `<div class="r" style="--c:var(--mute)"><span class="dot"></span><span class="nm">${esc(w.name)}</span><span class="am">${yen(bal[w.id])}</span>` +
    (pn ? `<div class="meta pl">予定をすべて払うと ${yen(bal[w.id] + pn)}</div>` : '') +
    `<div class="meta">この月 チャージ ${yen(t.chargeBy[w.id] || 0)}（支出額に計上） ・ 支払い ${yen(t.walletUse[w.id] || 0)}（残高から引くだけ）</div></div>`; }).join('') ||
    '<div class="empty">設定の支払い方法で「残高」をオンにすると出ます</div>';
  const byPay = {};   // 見ている範囲(日/月)を、選んだ数え方で。チャージは支払い元(カードなど)に数える
  for (const e of selEntries) { const v = rc(e); if (v) byPay[e.pay] = (byPay[e.pay] || 0) + v; }
  const pays = Object.entries(byPay).filter(([, v]) => v).sort((x, y) => y[1] - x[1]);
  $('r-pays').innerHTML = pays.map(([id, v]) =>
    `<div class="r" style="--c:var(--mute)"><span class="dot"></span><span class="nm">${esc(payOf(id).name)}</span><span class="am">${yen(v)}</span>${meter(Math.max(0, v), tot)}</div>`
  ).join('') || `<div class="empty sm">${isMon ? 'この月' : 'この日'}の記録はありません</div>`;
  $('r-pays-sum').textContent = pays.length ? `${selLab} ${pays.length}種類` : '';
  $('r-ic-sum').textContent = wallets().map(w => `${w.name} ${yen(bal[w.id])}`).join(' ・ ');
  if (rView) renderDetail();
}
// カテゴリ別の行。合計(tot)に対する割合。tot が 0 以下なら割合は出さない
function catRows(es, t, tot) {
  const rows = Object.entries(breakdown(es)).sort((x, y) => y[1] - x[1]);
  const max = Math.max(0, ...rows.map(r => r[1]));
  return rows.map(([id, v]) => {
    const c = id === 'charge' ? CHARGE : catOf(id), w = id === 'charge' ? 0 : (t.walletByCat[id] || 0);
    const note = w > 0 ? (rBasis === 'use' ? ` ・ うち残高払い ${yen(w)}` : ` ・ 残高払い ${yen(w)} はチャージに含む`) : '';
    return `<div class="r" style="--c:${esc(c.color)}"><span class="dot"></span><span class="nm">${esc(c.name)}</span><span class="am">${yen(v)}</span>${meter(Math.max(0, v), tot > 0 ? tot : max)}<div class="meta">${pctOf(v, tot) || '—'}${note}</div></div>`;
  }).join('');
}
// 明細の一覧。月のときは日ごとにまとめる。取引の間は細い線で区切る
function entList(es, byDay) {
  if (!byDay) return `<div class="elist">${es.map(entButton).join('')}</div>`;
  const groups = new Map();
  for (const e of es) { const d = new Date(e.ts), k = `${d.getMonth() + 1}/${d.getDate()}（${WD[d.getDay()]}）`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(e); }
  return [...groups].map(([k, g]) => `<div class="day-h"><span>${k}</span><span>${yen(sumRc(g))}</span></div><div class="elist">${g.map(entButton).join('')}</div>`).join('');
}
// 明細の1行(タップで修正)。選んだ数え方で数えない記録には「集計外」
function entButton(e) {
  const k = kindOf(e), c = catOf(e.cat), d = new Date(e.ts);
  const tag = k === 'charge' ? ` → ${payOf(chargeTo(e)).name}` : usesWallet(e) ? ' ・ 残高払い' :
    k === 'refund' ? (isWallet(e.pay) ? ' ・ 返金・受け取り（残高に戻る）' : ' ・ 返金（差し引き）') : k === 'point' ? ' ・ 残高に加算' : '';
  const nm = k === 'charge' && !isWallet(chargeTo(e)) ? `${payOf(chargeTo(e)).name}チャージ` : c.name;
  const amt = k === 'refund' ? '−' + yen(e.amount) : k === 'point' ? '+' + yen(e.amount) : yen(e.amount);
  const hm = e.noTime ? '時刻なし' : `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  const out = rc(e) ? '' : '<em class="out">集計外</em>';
  return `<button class="ent" data-id="${esc(e.id)}" style="--c:${esc(c.color)}"><span class="dot"></span><span>${esc(nm)}${out}<small>${hm} ・ ${esc(payOf(e.pay).name)}${tag}${e.geo ? ' ・ 📍' : ''}${e.memo ? ' ・ ' + esc(e.memo) : ''}</small></span><b class="${rc(e) ? '' : 'off'}${k === 'refund' ? ' plus' : ''}">${amt}</b></button>`;
}
// ---- 明細をすべて見る(選んだ日、または月)。戻るは左上 ----
$('d-back').onclick = () => { rView = false; renderReview(); $('v-review').scrollTop = 0; };
let dayEntries = [];
function renderDetail() {
  const isMon = chartMode === 'month', sd = new Date(selDay);
  dayEntries = selEntries;
  const tot = sumRc(dayEntries), t = totals(dayEntries);
  const label = isMon ? `${monthRef.getMonth() + 1}月` : `${sd.getMonth() + 1}月${sd.getDate()}日`;
  const list = dayEntries.length ? entList(dayEntries, isMon) : '';
  $('r-day').innerHTML = `
    <div class="mtot"><span>${label}の${R_LABEL[rBasis]}</span><b>${yen(tot)}</b><small>${countLab(dayEntries)}</small></div>
    <h3>内訳</h3><div class="card rows">${catRows(dayEntries, t, tot) || '<div class="empty sm">記録はありません</div>'}</div>
    <h3>明細 <small>タップで修正</small></h3>
    <div id="d-list">${list || '<div class="empty sm">記録はありません</div>'}</div>`;
}

// グラフの指での選択。棒は細いので、グラフ全体で受けて指に最も近い日(月)を選ぶ。
// 横になぞっている間は表示だけ更新し、指を離したら確定。縦のスクロールが始まったら元に戻す。
let pick = null;
const pickIdx = (el, x) => { const r = el.querySelector('.cbars').getBoundingClientRect(), n = +el.dataset.n; return Math.max(0, Math.min(n - 1, Math.floor((x - r.left) / r.width * n))); };
function preview(el, i) {
  let cur = null;
  el.querySelectorAll('.cb').forEach(b => { const on = +b.dataset.i === i; b.classList.toggle('sel', on); if (on) cur = b; });
  if (cur && $('c-cur')) $('c-cur').innerHTML = `<b>${esc(cur.dataset.lab)}</b> ${esc(cur.dataset.v)}`;
}
function commitPick(el, i) {
  if (chartMode === 'month') { const [y, m] = el.querySelector(`.cb[data-i="${i}"]`).dataset.mon.split('-').map(Number); setDay(toMonth(y, m)); }
  else setDay(new Date(monthRef.getFullYear(), monthRef.getMonth(), i + 1));
  renderReview();
}
$('r-chart').addEventListener('pointerdown', e => {
  const el = e.target.closest('.cpick'); if (!el || (e.pointerType === 'mouse' && e.button)) return;
  pick = { el, id: e.pointerId, x0: e.clientX, y0: e.clientY, h: false, i: pickIdx(el, e.clientX) };
  preview(el, pick.i);
});
$('r-chart').addEventListener('pointermove', e => {
  if (!pick || e.pointerId !== pick.id) return;
  const dx = Math.abs(e.clientX - pick.x0), dy = Math.abs(e.clientY - pick.y0);
  if (!pick.h) {
    if (dy > 10 && dy > dx) { preview(pick.el, +pick.el.dataset.sel); pick = null; return; }   // 縦スクロール: 選択は変えない
    if (dx > 6) pick.h = true;
  }
  if (pick.h || e.pointerType === 'mouse') { pick.i = pickIdx(pick.el, e.clientX); preview(pick.el, pick.i); }
});
$('r-chart').addEventListener('pointerup', e => {
  if (!pick || e.pointerId !== pick.id) return;
  const p = pick; pick = null; commitPick(p.el, pickIdx(p.el, e.clientX));
});
$('r-chart').addEventListener('pointercancel', () => { if (pick) { preview(pick.el, +pick.el.dataset.sel); pick = null; } });
$('r-main').addEventListener('click', e => {
  const cm = e.target.closest('[data-cmode]');
  if (cm) { chartMode = cm.dataset.cmode; $('cal').hidden = true; renderReview(); return; }
  const cb = e.target.closest('.cb');   // キーボード(Enter)で棒を押したとき。指・マウスは上の pointer で処理
  if (cb && e.detail === 0) { commitPick(cb.closest('.cpick'), +cb.dataset.i); return; }
  if (e.target.closest('#sel-all')) { rView = true; renderReview(); $('v-review').scrollTop = 0; return; }
  const pb = e.target.closest('[data-plan]'); if (pb) { openPlan(pb.dataset.plan); return; }
  const b = e.target.closest('.ent'); if (b) openEdit(monthEntries.find(x => x.id === b.dataset.id));
});
$('r-day').addEventListener('click', e => {
  const b = e.target.closest('.ent'); if (b) openEdit(dayEntries.find(x => x.id === b.dataset.id));
});
function meter(v, max, lv = '') {
  const pct = max ? Math.min(100, v / max * 100) : 0;
  return `<div class="meter ${lv}"><i style="width:${pct}%"></i></div>`;
}

// ---- 予定の1行とシート ----
const md = ts => { const d = new Date(ts); return `${d.getMonth() + 1}/${d.getDate()}`; };
const ymd = x => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
function planButton(e) {
  const isCh = kindOf(e) === 'charge', c = isCh ? CHARGE : catOf(e.cat), d = new Date(e.ts), st = planState(e);
  const nm = isCh ? `${payOf(chargeTo(e)).name}へチャージ` : c.name;
  return `<button class="ent plan ${st}" data-plan="${esc(e.id)}" style="--c:${esc(c.color)}"><span class="dot"></span><span>${esc(nm)}<em class="out plan ${st}">${PLAN_LABEL[st]}</em><small>${d.getMonth() + 1}/${d.getDate()}（${WD[d.getDay()]}） ・ ${esc(payOf(e.pay).name)}${e.memo ? ' ・ ' + esc(e.memo) : ''}</small></span><b class="off">${yen(e.amount)}</b></button>`;
}
// 確定(支払い済みにする。支払日は 予定日/今日/別の日 から選ぶ)・入力済みの記録と紐付け・金額/支払い方法/日付(延期)の変更・取消
let confirming = false;
async function openPlan(id) {
  const p = (await store.allPlans()).find(x => x.id === id);
  if (!p || p.status !== 'plan') { toast('この予定はもうありません（ほかの端末で確定・取消済みかも）'); renderReview(); return; }
  const st = planState(p), isCh = kindOf(p) === 'charge', ed = { ...p }, pd = new Date(p.ts), t0 = day0(Date.now());
  // 紐付け候補: 同じ種類・カテゴリ(チャージ先)・金額で、予定日の前後7日以内の実績。ほかの予定と紐付け済みは除く
  const linked = new Set((await store.allPlans()).filter(x => x.status === 'done' && x.entryId).map(x => x.entryId));
  const cands = st === 'plan' ? [] : (await store.listEntries(day0(p.ts) - 7 * 86400000, tomorrow0()))
    .filter(e => !linked.has(e.id) && kindOf(e) === kindOf(p) && e.amount === p.amount && (isCh ? chargeTo(e) === chargeTo(p) : e.cat === p.cat)).sort((x, y) => y.ts - x.ts).slice(0, 3);
  let payDay = st === 'today' ? 'today' : 'plan';
  const sh = $('sheet');
  sh.innerHTML = `<div class="in">
    <h4>${PLAN_LABEL[st]} ・ ${pd.getMonth() + 1}/${pd.getDate()}（${WD[pd.getDay()]}） ${esc(isCh ? payOf(chargeTo(p)).name + 'へチャージ' : catOf(p.cat).name)}</h4>
    ${st === 'plan' ? '<p class="note" style="margin:0 0 8px">予定日になると「支払い済みにする」が押せます。</p>' : `
    <div class="picks" id="p-when">${st === 'today' ? '' : `<button data-w="plan">予定日 ${md(p.ts)}</button>`}<button data-w="today">今日 ${md(Date.now())}</button><button data-w="other">別の日</button></div>
    <input id="p-when-d" type="date" max="${ymd(new Date())}" value="${ymd(pd)}" style="font-size:17px" hidden>
    <button class="next pdone" id="p-done"></button>
    ${cands.length ? `<h4>入力済みの記録と紐付ける <small>新しい記録は作りません</small></h4><div class="elist" id="p-link">${cands.map(e => `<button class="ent" data-link="${esc(e.id)}"><span class="dot"></span><span>${md(e.ts)} ${esc(payOf(e.pay).name)}<small>この記録を支払い済みの分にする</small></span><b>${yen(e.amount)}</b></button>`).join('')}</div>` : ''}`}
    <h4>金額</h4><input id="p-amt" inputmode="numeric" value="${p.amount}">
    <h4>${isCh ? 'チャージ代の払い方' : '支払い方法'}</h4><div class="picks" id="p-pay">${(isCh ? S.payments.filter(x => !x.transit) : S.payments).map(x => `<button data-id="${esc(x.id)}" class="${x.id === p.pay ? 'on' : ''}">${esc(x.name)}</button>`).join('')}</div>
    <h4>予定日 <small>延期するときはここを変える</small></h4><input id="p-date" type="date" min="${ymd(new Date())}" value="${ymd(pd)}" style="font-size:17px">
    <div class="acts"><button class="cn" id="p-cancel">キャンセル</button><button class="ok" id="p-ok">保存</button></div>
    <button class="rmx" id="p-del">予定を取り消す</button></div>`;
  sh.hidden = false;
  sh.onclick = e => { if (e.target === sh) sh.hidden = true; };
  const amtOf = () => parseInt(($('p-amt').value || '').replace(/[^\d]/g, ''), 10);
  // 支払日(確定前に日付を見せる)
  const whenTs = () => {
    if (payDay === 'today') return Date.now();
    if (payDay === 'plan') return p.ts;
    const [y, m, dd] = ($('p-when-d').value || ymd(pd)).split('-').map(Number), d = new Date(p.ts); d.setFullYear(y, m - 1, dd); return d.getTime();
  };
  const paint = () => {
    if (!$('p-done')) return;
    $('p-when').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.w === payDay));
    $('p-when-d').hidden = payDay !== 'other';
    $('p-done').textContent = `${md(whenTs())} に支払い済みにする（${yen(amtOf() || p.amount)}）`;
  };
  if ($('p-when')) { $('p-when').onclick = e => { const b = e.target.closest('[data-w]'); if (b) { payDay = b.dataset.w; paint(); } }; $('p-when-d').onchange = paint; $('p-amt').oninput = paint; paint(); }
  $('p-pay').onclick = e => { const b = e.target.closest('button'); if (!b) return; ed.pay = b.dataset.id; $('p-pay').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b)); };
  $('p-cancel').onclick = () => { sh.hidden = true; };
  const after = () => { sh.hidden = true; renderReview(); renderHome(); };
  $('p-ok').onclick = async () => {
    const amt = amtOf(); if (!(amt > 0)) return $('p-amt').focus();
    const [y, m, dd] = ($('p-date').value || ymd(pd)).split('-').map(Number), nd = new Date(p.ts); nd.setFullYear(y, m - 1, dd);
    if (day0(nd.getTime()) < t0 && day0(nd.getTime()) !== day0(p.ts)) { toast('予定日は今日以降にしてください', true); return; }
    const r = await saving(store.updatePlan({ id: p.id, pay: ed.pay, amount: amt, ts: nd.getTime() }));
    if (r === false) { toast('ほかの端末で確定・取消済みのため変更できませんでした', true); after(); return; }
    if (!r) return;
    after(); toast(day0(nd.getTime()) !== day0(p.ts) ? `${m}/${dd}に延期しました` : '予定を変更しました');
  };
  $('p-del').onclick = async () => {
    const r = await saving(store.cancelPlan(p.id));
    if (r === false) { toast('もう確定・取消済みです'); after(); return; }
    if (!r) return;
    after(); toast(`${md(p.ts)}の予定を取り消しました`, false, async () => { await saving(store.restorePlan(p.id)); renderReview(); renderHome(); });
  };
  const done = async (fn, msg) => {
    if (confirming) return; confirming = true;   // 連打で二重に確定しない(store 側でも確定済みなら何もしない)
    try {
      const r = await saving(fn());
      if (r === false) { toast('もう確定済みです'); after(); return; }
      if (!r) return;
      after(); toast(msg, false, async () => { await saving(store.undoConfirm(p.id)); renderReview(); renderHome(); });
    } finally { confirming = false; }
  };
  if ($('p-done')) $('p-done').onclick = () => {
    const ts = whenTs(), amt = amtOf() || p.amount;
    if (day0(ts) > t0) { toast('今日より先の日付では確定できません', true); return; }
    done(() => store.confirmPlan(p.id, { ts, amount: amt, pay: ed.pay }), `${md(ts)} ${isCh ? 'チャージ' : catOf(p.cat).name} ${yen(amt)} を支払い済みにしました`);
  };
  if ($('p-link')) $('p-link').onclick = e => { const b = e.target.closest('[data-link]'); if (b) done(() => store.linkPlan(p.id, b.dataset.link), `${md(p.ts)}の予定を、入力済みの記録と紐付けました`); };
}

// ---- 修正シート ----
function openEdit(en) {
  if (!en) return;
  const ed = { ...en }, isCh = kindOf(en) === 'charge', noCat = isCh || kindOf(en) === 'point';
  const d = new Date(en.ts);
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const sh = $('sheet');
  const geoLink = en.geo ? `<p class="note"><a href="https://maps.apple.com/?ll=${en.geo.lat},${en.geo.lng}&q=${encodeURIComponent('支払い場所')}" target="_blank" rel="noopener">📍 地図で見る</a></p>` : '';
  sh.innerHTML = `<div class="in">
    <h4>金額</h4><input id="e-amt" inputmode="numeric" value="${en.amount}">
    <div ${noCat ? 'hidden' : ''}><h4>カテゴリ</h4><div class="picks" id="e-cat">${S.categories.filter(c => !c.deleted || c.id === en.cat).map(c => `<button data-id="${esc(c.id)}" class="${c.id === en.cat ? 'on' : ''}">${esc(c.name)}</button>`).join('')}</div></div>
    <h4>${isCh ? 'チャージ代の払い方' : '支払い方法'}</h4><div class="picks" id="e-pay">${(isCh ? [...S.payments.filter(p => !p.transit && p.id !== chargeTo(en)), ...(en.pay === 'bank' ? [BANK] : [])] : S.payments).map(p => `<button data-id="${esc(p.id)}" class="${p.id === ed.pay ? 'on' : ''}">${esc(p.name)}</button>`).join('')}</div>
    <h4>日時</h4><input id="e-ts" type="datetime-local" value="${local}" style="font-size:17px">
    <h4>メモ</h4><input id="e-memo" value="${esc(en.memo || '')}" placeholder="なくてOK" style="font-size:17px">
    ${geoLink}
    <div class="acts"><button class="cn" id="e-cancel">キャンセル</button><button class="ok" id="e-ok">保存</button></div>
    <button class="rmx" id="e-del">この記録を削除</button>
  </div>`;
  sh.hidden = false;
  const pick = (id, key) => $(id).onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    ed[key] = b.dataset.id;
    $(id).querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  };
  pick('e-cat', 'cat'); pick('e-pay', 'pay');
  sh.onclick = e => { if (e.target === sh) sh.hidden = true; };
  $('e-cancel').onclick = () => { sh.hidden = true; };
  $('e-del').onclick = async () => {
    if (!(await saving(store.deleteEntry(en)))) return; sh.hidden = true; renderReview();
    toast(`${yen(en.amount)} を削除`, false, async () => { await saving(store.restoreEntry(en)); renderReview(); });
  };
  $('e-ok').onclick = async () => {
    const amt = parseInt(($('e-amt').value || '').replace(/[^\d]/g, ''), 10);
    if (!(amt > 0)) { $('e-amt').focus(); return; }
    const ts = $('e-ts').value ? new Date($('e-ts').value).getTime() : en.ts;
    const eod = new Date(); eod.setHours(23, 59, 59, 999);
    if (ts > eod.getTime() && ts !== en.ts) { toast('今日より先の日付には変えられません', true); return; }
    const upd = isCh ? { ...ed, kind: 'charge', cat: 'charge', to: chargeTo(ed) } : { ...ed, kind: kindOf(en) };
    if (!(await saving(store.updateEntry({ ...upd, amount: amt, ts, memo: $('e-memo').value.trim() })))) return;
    sh.hidden = true; renderReview(); toast('修正しました');
  };
}

// ---- 設定 ----
const numIn = v => v ? String(v) : '';
const parseYen = s => { const n = parseInt(String(s).replace(/[^\d]/g, ''), 10); return n > 0 ? n : undefined; };

function renderSettings() {
  $('b-total').value = numIn(S.budgets.total);
  $('b-cats').innerHTML = visibleCats().map(c =>
    `<label class="row"><span>${esc(c.name)}</span><input data-b="${esc(c.id)}" inputmode="numeric" placeholder="なし" value="${numIn(S.budgets[c.id])}"></label>`).join('');
  $('c-edit').innerHTML = S.categories.map((c, i) => c.deleted ? '' :
    `<div class="row"><button class="more" data-cm="${i}" aria-label="${esc(c.name)}のメニュー">⋮</button><input type="color" data-ci="${i}" value="${esc(c.color)}" aria-label="色"><input class="nm" data-cn="${i}" value="${esc(c.name)}" aria-label="名前">` +
    `<input type="checkbox" class="sw" data-ch="${i}" ${c.hidden ? '' : 'checked'} aria-label="表示"></div>`).join('') +
    `<p class="note">右のスイッチで入力画面に出すかを切り替え。消しても過去の記録は残ります。</p>`;
  $('pm-edit').innerHTML = `<p class="note pmhint">↑↓で並べ替え。よく使うものは下へ</p>` + S.payments.map((p, i) =>
    `<div class="row pmrow"><span class="mvs"><button class="mv" data-pu="${i}" aria-label="${esc(p.name)}を上へ" ${i ? '' : 'disabled'}>↑</button><button class="mv" data-pdn="${i}" aria-label="${esc(p.name)}を下へ" ${i < S.payments.length - 1 ? '' : 'disabled'}>↓</button></span><input class="nm" data-pn="${i}" value="${esc(p.name)}" aria-label="名前"><label class="mini"><input type="checkbox" class="sw" data-pt="${i}" ${p.transit ? 'checked' : ''} aria-label="残高のある支払い方法">残高</label><button class="del" data-pd="${i}" aria-label="削除">✕</button></div>`).join('') +
    `<p class="note">「残高」をオンにした支払い方法(PASMO・PayPay など)は、チャージした時に支出に数え、払った時は残高から引くだけにします(二重に数えない)。</p>`;
  $('s-geo').checked = !!S.geo;
  balances().then(b => {
    $('s-bal').innerHTML = wallets().map(w => `<label class="row"><span>${esc(w.name)}の今の残高</span><input data-wb="${esc(w.id)}" inputmode="numeric" value="${b[w.id]}"></label>`).join('');
  });
  $('x-info').textContent = `保存先: ${store.kind}${store.persisted ? '（消えにくい設定済み）' : ''}`;
  renderSync();
}
$('v-set').addEventListener('change', async e => {
  const t = e.target, d = t.dataset;
  if (t.id === 'b-total') S.budgets.total = parseYen(t.value);
  else if (d.b) S.budgets[d.b] = parseYen(t.value);
  else if (d.ci) S.categories[d.ci].color = t.value;
  else if (d.cn) S.categories[d.cn].name = t.value.trim() || S.categories[d.cn].name;
  else if (d.ch) S.categories[d.ch].hidden = !t.checked;
  else if (d.pn) S.payments[d.pn].name = t.value.trim() || S.payments[d.pn].name;
  else if (t.id === 's-geo') S.geo = t.checked;
  else if (d.wb) {   // 今の残高を入れると、開始残高を逆算して合わせる
    const v = parseInt(String(t.value).replace(/[^\d-]/g, ''), 10) || 0;
    S.walletStart = { ...(S.walletStart || {}), [d.wb]: v - walletNet(await store.listEntries(0, Number.MAX_SAFE_INTEGER), d.wb) };
    S.walletAt = { ...(S.walletAt || {}), [d.wb]: Date.now() };
    await saveS(); toast(`${payOf(d.wb).name}の残高を ${yen(v)} に合わせました`); return;
  }
  else if (d.pt) S.payments[d.pt].transit = t.checked;
  else return;
  await saveS();
  if (d.ch || d.pt) renderSettings();
  if (t.id === 'b-total' || d.b) { t.value = numIn(t.id === 'b-total' ? S.budgets.total : S.budgets[d.b]); toast('予算を保存しました'); }
});
$('v-set').addEventListener('click', async e => {
  const d = e.target.dataset;
  if (d.pu !== undefined || d.pdn !== undefined) {   // 支払い方法の並び替え(支払い画面の並び)
    const i = +(d.pu ?? d.pdn), j = d.pu !== undefined ? i - 1 : i + 1;
    if (j < 0 || j >= S.payments.length) return;
    [S.payments[i], S.payments[j]] = [S.payments[j], S.payments[i]];
    await saveS(); renderSettings();
    document.querySelector(`[data-${d.pu !== undefined ? 'pu' : 'pdn'}="${j}"]`)?.focus();
    return;
  }
  if (d.pd !== undefined) {
    if (S.payments.length <= 1) return;
    const [rm] = S.payments.splice(+d.pd, 1); await saveS(); renderSettings();
    toast(`${rm.name} を外しました`, false, async () => { S.payments.splice(+d.pd, 0, rm); await saveS(); renderSettings(); });
  }
});
// カテゴリを削除(印を付けるだけ。過去の記録の名前は残る)。取り消し可
async function deleteCat(c, after) {
  if (visibleCats().length <= 1 && !c.hidden) { toast('カテゴリは1つ以上残してください', true); return; }
  const budget = S.budgets[c.id];
  c.deleted = true; delete S.budgets[c.id];
  await saveS(); after();
  toast(`${c.name} を削除しました(過去の記録は残ります)`, false, async () => {
    c.deleted = false; if (budget) S.budgets[c.id] = budget; await saveS(); after();
  });
}
// カテゴリの ⋮ メニュー(削除)
$('c-edit').addEventListener('click', e => {
  const b = e.target.closest('[data-cm]'); if (!b) return;
  const i = +b.dataset.cm, c = S.categories[i], sh = $('sheet');
  sh.innerHTML = `<div class="in"><h4>${esc(c.name)}</h4>
    <p class="note" style="margin:0 0 6px">名前と色はこの行でそのまま変えられます。並び替えは入力画面のマスを2秒長押し。</p>
    <button class="sub danger" id="cm-del">このカテゴリを削除</button>
    <button class="sub" id="cm-close">キャンセル</button></div>`;
  sh.hidden = false;
  sh.onclick = ev => { if (ev.target === sh) sh.hidden = true; };
  $('cm-close').onclick = () => { sh.hidden = true; };
  $('cm-del').onclick = () => { sh.hidden = true; deleteCat(c, renderSettings); };
});
$('c-add').onclick = async () => {
  const palette = ['#ffd84d', '#7ee081', '#ff9f9f', '#8fd3ff', '#e0a4ff'];
  S.categories.push({ id: uid(), name: '新しいカテゴリ', color: palette[S.categories.length % palette.length] });
  await saveS(); renderSettings();
  const ins = document.querySelectorAll('[data-cn]'); ins[ins.length - 1].select();
};
$('pm-add').onclick = async () => {
  S.payments.push({ id: uid(), name: '新しい支払い' }); await saveS(); renderSettings();
  const ins = document.querySelectorAll('[data-pn]'); ins[ins.length - 1].select();
};

// バックアップ
// ---- 同期(ログイン) ----
function renderSync() {
  const sy = store.sync, st = sy.state;
  const msg = { off: 'まだ設定されていません（この端末だけに保存中）', login: 'ログインすると、ほかの端末と同期します', ok: '同期済み', sending: `送信中 ${store.pending}件`, error: `つながりません。あとで自動で送り直します（未送信 ${store.pending}件）` }[st];
  $('sy-state').textContent = (sy.user ? sy.user.email + ' ・ ' : '') + msg;
  $('sy-form').hidden = st !== 'login';
  $('sy-out').hidden = !sy.user;
  $('sy-now').hidden = !sy.user;
  renderPlanSet();
}
// 予定(試験中)の設定。この端末だけのスイッチ。同期は Supabase の plans 表(README)を使う
async function renderPlanSet() {
  const on = plansOn(), sy = store.sync;
  $('s-plans').checked = on;
  const n = (await store.allPlans()).filter(p => p.status === 'plan').length;
  $('pl-state').textContent = !on ? (n ? `オフ（予定 ${n}件は消さずに残しています）` : 'オフ') :
    !sy.user ? `オン ・ この端末だけに保存（予定 ${n}件）` :
    sy.planErr === 'notable' ? 'オン ・ 予定を同期できません: Supabase に plans 表がありません（README の SQL を実行）' :
    sy.planErr ? `オン ・ 予定の同期に失敗: ${sy.planErr}` : `オン ・ 予定 ${n}件 ・ ${sy.planOutbox.length ? `未送信 ${sy.planOutbox.length}件` : '同期済み'}`;
}
$('s-plans').onchange = async e => {
  try { localStorage.setItem('kb.plans', e.target.checked ? '1' : '0'); } catch {}
  if (e.target.checked) { try { localStorage.setItem('kb.planOutbox', JSON.stringify((await store.allPlans()).map(p => p.id))); } catch {} await store.refresh(); }
  renderPlanSet(); renderHome();
  toast(e.target.checked ? '予定をオンにしました（この端末だけ）' : '予定をオフにしました（予定は消さずに残します）');
};
store.sync.onPlanConflict = p => toast(`${md(p.ts)}の予定は別の端末で支払い済みでした。こちらの変更は反映していません`, true);
async function auth(kind) {
  const email = $('sy-email').value.trim(), pw = $('sy-pw').value;
  if (!email || pw.length < 6) return toast('メールと6文字以上のパスワードを入れてください', true);
  try {
    if (kind === 'up') {
      const inNow = await store.sync.signUp(email, pw);
      if (!inNow) { toast('確認メールのリンクを押してから、ログインしてください'); return; }
    } else await store.sync.signIn(email, pw);
    $('sy-pw').value = '';
    S = { ...DEFAULTS, ...(await store.getSettings() || {}) };
    renderSettings(); toast('ログインしました。同期します');
  } catch (err) { toast('できませんでした: ' + (err.message || err), true); }
}
$('sy-in').onclick = () => auth('in');
$('sy-up').onclick = () => auth('up');
$('sy-out').onclick = async () => { await store.sync.signOut(); renderSync(); toast('ログアウトしました（この端末の記録は残ります）'); };
$('sy-now').onclick = async () => { await store.refresh(); renderSync(); toast(store.sync.failed ? 'つながりませんでした' : '同期しました', store.sync.failed); };

$('x-copy').onclick = async () => {
  try { await navigator.clipboard.writeText(JSON.stringify(await store.exportAll())); toast('コピーしました。メモ等に貼って保管'); }
  catch { toast('コピーできませんでした', true); }
};
$('x-dl').onclick = async () => {
  const blob = new Blob([JSON.stringify(await store.exportAll(), null, 1)], { type: 'application/json' });
  const d = new Date(), name = `kakeibo-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.json`;
  const file = new File([blob], name, { type: 'application/json' });
  try { if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file] }); return; } } catch (err) { if (err.name === 'AbortError') return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
};
$('x-in').onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const n = await store.importAll(JSON.parse(await f.text()));
    S = { ...DEFAULTS, ...(await store.getSettings() || {}) };
    renderSettings(); renderHome(); toast(`${n}件を読み込みました${store.lastImportPlans ? `（予定 ${store.lastImportPlans}件）` : ''}`);
  } catch (err) { toast('読み込めませんでした: ' + err.message, true); }
  e.target.value = '';
};

// ---- バージョンと更新履歴 ----
const fmtDate = d => { const m = d.match(/^(\d{4})-(\d{2})-(\d{2})(?: (\d{1,2}:\d{2}))?/); return m ? `${m[1]}年${+m[2]}月${+m[3]}日${m[4] ? ' ' + m[4] : ''}` : d; };
const relBlock = r => `<div class="rel"><h4>ver ${esc(r.v)} <small>${esc(fmtDate(r.date))}</small></h4><ul>${r.items.map(i => `<li>${esc(i)}</li>`).join('')}</ul></div>`;
$('ver').innerHTML = `<span>バージョン</span><b>ver ${esc(CHANGELOG[0].v)}</b><small>${esc(fmtDate(CHANGELOG[0].date).replace(/^\d+年/, ''))} 更新 ›</small>`;
function openRelease(all) {
  const sh = $('sheet');
  sh.innerHTML = `<div class="in">${all ? '<h4>これまでの更新</h4>' + CHANGELOG.map(relBlock).join('') :
    relBlock(CHANGELOG[0]) + '<button class="sub" id="rel-all">これまでの更新 ›</button>'}
    <button class="sub" id="rel-close">閉じる</button></div>`;
  sh.hidden = false;
  sh.onclick = e => { if (e.target === sh) sh.hidden = true; };
  $('rel-close').onclick = () => { sh.hidden = true; };
  if (!all) $('rel-all').onclick = () => openRelease(true);
}
$('ver').onclick = () => openRelease(false);

// ---- 明細(CSV)の取り込み。PayPay と交通系IC で同じ確認画面を使う ----
// 流れ: ファイルを選ぶ → 一覧(推測カテゴリ付き)をざっと見る → 1タップで保存。
// 重複: 取り込んだ記録は src に明細の鍵を持つ。同じ鍵があれば(消した記録も含め)出さない。
//       手で入れた PayPay 払いと同じ日・同じ金額のものは「入力済みかも」としてチェックを外しておく。
let imp = null;   // { name, rows: [{...item, cat, on, why, open}], skipDup, skipped, ic?: 交通系IC の { pid, last, gaps, days, ... } }
const dayKey = ts => { const d = new Date(ts); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
function paypayId() {
  let p = S.payments.find(p => p.id === 'paypay') || S.payments.find(p => /paypay/i.test(p.name));
  if (!p) { p = { id: 'paypay', name: 'PayPay' }; S.payments.push(p); }
  return p.id;
}
$('i-file').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try {
    const { items, skipped } = parsePayPay(decode(await f.arrayBuffer()));
    const all = await store.allEntries();
    const done = new Set(all.filter(x => x.src).map(x => x.src));
    const pid = paypayId();
    // 手入力の PayPay 払い・PayPay へのチャージ(種類+日付+金額)。1件の手入力は1件の明細とだけ対応させる
    const manual = new Map();
    for (const x of all) {
      if (x.deleted || x.src) continue;
      const k = kindOf(x);
      if ((k === 'expense' && x.pay === pid) || (k === 'charge' && chargeTo(x) === pid)) {
        const mk = k + '|' + dayKey(x.ts) + '|' + x.amount; manual.set(mk, (manual.get(mk) || 0) + 1);
      }
    }
    // 取引方法 → 支払い方法。クレジット(PayPayカード)はカード、ほかは PayPay 残高
    const payFor = m => /クレジット|カード|card/i.test(m) && S.payments.some(p => p.id === 'card') ? 'card' : pid;
    const chargeFrom = m => { const id = chargeSource(m); return S.payments.some(p => p.id === id) ? id : 'bank'; };
    const ids = visibleCats().map(c => c.id);
    let skipDup = 0;
    const rows = [];
    for (const it of items) {
      if (done.has(it.key)) { skipDup++; continue; }
      const mk = it.kind + '|' + dayKey(it.ts) + '|' + it.amount, m = manual.get(mk) || 0;
      if (m) manual.set(mk, m - 1);
      const cat = it.kind === 'charge' ? 'charge' : it.kind === 'point' ? 'point' : guessCat(it, S.shopCat || {}, ids);
      const pay = it.kind === 'charge' ? chargeFrom(it.method) : it.kind === 'point' ? pid : payFor(it.method);
      const fut = it.ts >= tomorrow0();   // 今日より先の日付は自動で実績にしない(確認してから)
      rows.push({ ...it, cat, pay, ...(it.kind === 'charge' ? { to: pid } : {}), on: !m && !fut, why: fut ? '今日より先の日付です。確かめてから取り込んでください' : m ? '同じ日・同じ金額を手で入力済みかも' : '' });
    }
    openImport({ name: 'PayPay', color: '#ff4d6d', ink: '#fff', rows, skipDup, skipped });
  } catch (err) { toast('読み込めませんでした: ' + (err.message || err), true); }
};
function openImport(o) {
  imp = o;
  $('i-name').textContent = `${o.name} 取り込み`; $('i-name').style.setProperty('--c', o.color); $('i-name').style.color = o.ink || '';
  renderImport(); show('import'); $('i-list').scrollTop = 0;
}
// 交通系IC の CSV。電車・バスは交通費、買い物は雑費(どちらも残高払い)。
// 手で入れた分とは日付ごとに合計を比べ、足りない額だけを入れる(突き合わせは ic.js の reconcile)
$('ic-file').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try {
    const { items, last, gaps, zero, bad } = parseIcCsv(decode(await f.arrayBuffer()));
    let p = S.payments.find(p => p.id === 'ic') || S.payments.find(p => /pasmo|suica|交通系/i.test(p.name));
    if (!p) { p = { id: 'ic', name: 'PASMO', transit: true }; S.payments.push(p); }
    const ids = visibleCats().map(c => c.id), pick = id => ids.includes(id) ? id : ids[0] || 'other';
    const catFor = it => it.kind === 'charge' ? 'charge' : pick(it.type === '買い物' ? 'misc' : 'transport');
    const mine = x => { const k = kindOf(x); return (k === 'expense' && x.pay === p.id) || (k === 'charge' && chargeTo(x) === p.id); };
    const recs = (await store.allEntries()).map(x => ({ ...x, kind: kindOf(x), mine: mine(x) })).filter(x => x.mine || x.src);
    const { rows, done, days } = reconcile(items, recs, catFor);
    const has = id => S.payments.some(p => p.id === id) ? id : 'bank';
    const skipped = { ...(zero ? { '0円の行': zero } : {}), ...(bad ? { '読めない行': bad } : {}) };
    openImport({
      name: p.name, color: CHARGE.color, skipDup: done, skipped, ic: { pid: p.id, last, gaps, days },
      rows: rows.map(r => {
        const fut = r.ts >= tomorrow0(), w = r.kind === 'charge' ? 'チャージ' : '利用';
        return { ...r, pay: r.kind === 'charge' ? has(r.method ? 'cash' : 'card') : p.id, ...(r.kind === 'charge' ? { to: p.id } : {}), on: r.state !== 'covered' && !fut,
          why: fut ? '今日より先の日付です。確かめてから取り込んでください' : r.state === 'diff' ? `差額だけ記録（明細 ${yen(r.full)} − 入力済み ${yen(r.full - r.amount)}）` :
            r.state === 'covered' ? r.exact ? '同じ日・同じ金額を入力済み' : `この日に入力済みの${w}に含まれます` : '' };
      }),
    });
  } catch (err) { toast('読み込めませんでした: ' + (err.message || err), true); }
};
const icDay = r => imp.ic.days[r.kind + '|' + dayKey(r.ts)];
const mdOf = ts => { const d = new Date(ts); return `${d.getMonth() + 1}/${d.getDate()}`; };
// CSV の残高に合わせるか。CSV の最後の日より後に手で合わせていたら、そちらを優先する
const dayEnd = ts => day0(ts) + 86400000 - 1;
const alignIc = ic => !!ic?.last && isWallet(ic.pid) && !((S.walletAt?.[ic.pid] || 0) > dayEnd(ic.last.ts));
function icInfo(ic) {
  const over = Object.entries(ic.days).filter(([, g]) => g.over).map(([k, g]) => { const [, m, d] = k.split('|')[1].split('-'); return `${m}/${d} ${k.startsWith('charge') ? 'チャージ' : '利用'} ${yen(g.over)}`; });
  return (ic.last && isWallet(ic.pid) ? `<br>CSV の残高 <b>${yen(ic.last.bal)}</b>（${mdOf(ic.last.ts)}）${alignIc(ic) ? 'に合わせます' : '。後で合わせた今の残高はそのままにします'}` : '') +
    (ic.gaps.length ? `<br><span class="gapw">履歴の抜け: ${ic.gaps.slice(0, 3).map(([a, b]) => `${mdOf(a)}〜${mdOf(b)}`).join('、')}${ic.gaps.length > 3 ? ` ほか${ic.gaps.length - 3}か所` : ''}</span>` : '') +
    (over.length ? `<br><span class="gapw">CSV より入力が多い日: ${over.slice(0, 3).join('、')}${over.length > 3 ? ` ほか${over.length - 3}件` : ''}</span>` : '');
}
// 日付の見出し。CSV と入力済みの合計を並べる
function icDayHead(r) {
  const u = imp.ic.days['expense|' + dayKey(r.ts)], d = new Date(r.ts);
  return `<div class="day-h iday"><span>${mdOf(r.ts)}（${WD[d.getDay()]}）</span><span>${u ? `利用 CSV ${yen(u.csv)} ・ 入力済み ${yen(u.rec)}` : ''}</span></div>`;
}
function renderImport() {
  const on = imp.rows.filter(r => r.on);
  const sum = on.reduce((s, r) => s + counted(r), 0);   // 今月の支出合計に足される額
  const sk = Object.entries(imp.skipped).map(([k, n]) => `${k} ${n}件`).join('・');
  $('i-info').innerHTML = (imp.rows.length ? `カテゴリはタップで変更。外す行はタップ。` : '新しい明細はありません。') +
    (imp.skipDup ? `<br>取り込み済み ${imp.skipDup}件は出していません` : '') + (sk ? `<br>飛ばした: ${esc(sk)}` : '') + (imp.ic ? icInfo(imp.ic) : '');
  $('i-list').innerHTML = imp.rows.map((r, i) => {
    const d = new Date(r.ts), c = catOf(r.cat), fixed = r.kind === 'charge' || r.kind === 'point';
    const wal = isWallet(r.pay), pn = payOf(r.kind === 'charge' ? r.to : r.pay).name;
    const label = {
      expense: wal ? `${pn}残高払い（支出はチャージで計上）` : `${pn}払い`,
      charge: `${payOf(r.pay).name}から${counted(r) ? '（支出に計上）' : '（支出に数えない）'}`,
      refund: wal ? `${pn}残高に戻る` : '支出から差し引き',
      point: `${pn}残高に加算`,
    }[r.kind];
    const amt = r.kind === 'refund' ? '−' + yen(r.amount) : r.kind === 'expense' ? yen(r.amount) : '+' + yen(r.amount);
    const when = `${d.getMonth() + 1}/${d.getDate()}（${'日月火水木金土'[d.getDay()]}） ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
    const sub = imp.ic ? [r.noTime ? '' : when.split(' ')[1], r.shop ? r.type : ''].filter(Boolean).join(' ・ ') : when + (r.type !== '支払い' ? ' ・ ' + esc(r.type) : '');
    const head = imp.ic && (!i || dayKey(imp.rows[i - 1].ts) !== dayKey(r.ts)) ? icDayHead(r) : '';
    return `${head}<div class="irow${r.on ? '' : ' off'}" data-i="${i}">
      <span class="ck">${r.on ? '✓' : ''}</span><span class="nm">${esc(r.shop || r.type)}<small>${sub}</small></span><b class="${r.kind === 'expense' ? (wal ? 'k-charge' : '') : 'k-' + r.kind}">${amt}</b>
      ${r.why ? `<span class="why">${esc(r.why)}</span>` : ''}
      ${fixed ? `<span class="kl">${label}</span>` : `<button class="cc" data-cc="${i}" style="--c:${esc(c.color)}">${esc(c.name)}</button><span class="kl">${label}</span>`}
      ${r.open ? `<div class="picks">${visibleCats().map(x => `<button data-pick="${esc(x.id)}" data-i="${i}" class="${x.id === r.cat ? 'on' : ''}">${esc(x.name)}</button>`).join('')}</div>` : ''}
    </div>`;
  }).join('');
  $('i-save').textContent = on.length ? `${on.length}件を保存（支出 ${sum < 0 ? '−' : ''}${yen(Math.abs(sum))}）` : alignIc(imp.ic) ? '残高だけ合わせる' : '閉じる';
}
$('i-list').addEventListener('click', e => {
  const t = e.target, row = t.closest('.irow'); if (!row) return;
  const r = imp.rows[+row.dataset.i];
  if (t.dataset.pick) { if (r.cat !== t.dataset.pick) { r.cat = t.dataset.pick; r.changed = true; } r.open = false; r.on = true; }
  else if (t.closest('.cc')) { imp.rows.forEach(x => { if (x !== r) x.open = false; }); r.open = !r.open; }
  else r.on = !r.on;
  renderImport();
});
$('i-back').onclick = () => { imp = null; show('set'); };
// 交通系IC: CSV のいちばん新しい残高になるよう、開始残高を決め直す
async function alignWallet(ic, saved) {
  const { pid, last } = ic, end = dayEnd(last.ts), start = (id, v) => { S.walletStart = { ...(S.walletStart || {}), [id]: v }; };
  if (!alignIc(ic)) {   // 後で手で合わせた残高が正しいので、取り込みで動いた分を打ち消す
    const at = S.walletAt[pid]; return start(pid, (S.walletStart?.[pid] || 0) - walletNet(saved.filter(e => e.ts <= at), pid));
  }
  // 最後の日に CSV より多く入力してある分は、CSV を書き出した後の利用とみて、残高から引いた(足した)ままにする
  const over = k => ic.days[k + '|' + dayKey(last.ts)]?.over || 0;
  const es = await store.listEntries(0, end + 1);
  start(pid, last.bal - walletNet(es, pid) + over('charge') - over('expense'));
  S.walletAt = { ...(S.walletAt || {}), [pid]: end };
}
let importing = false;   // 連打で二重に保存しない
$('i-save').onclick = async () => {
  if (importing || !imp) return;
  const on = imp.rows.filter(r => r.on);
  const { ic, name } = imp, keep = { walletStart: S.walletStart, walletAt: S.walletAt };
  if (!on.length && !alignIc(ic)) { imp = null; show('set'); return; }
  importing = true;
  try {
    const saved = await saving(store.addEntries(on.map(r => ({
      ts: r.ts, amount: r.amount, kind: r.kind, cat: r.cat, pay: r.pay, memo: r.shop, src: r.key,
      ...(r.kind === 'charge' ? { to: r.to } : {}), ...(r.noTime ? { noTime: true } : {}),
      ...(r.state === 'diff' ? { srcPart: { full: r.full, add: r.amount } } : {}),   // 差額だけ入れた明細
    }))));
    if (!saved) return;
    if (ic?.last && isWallet(ic.pid)) await alignWallet(ic, saved);
    // 手で直した店のカテゴリを覚えて、次回の推測に使う
    S.shopCat = { ...(S.shopCat || {}) };
    for (const r of on) if (!ic && r.changed && shopKey(r.shop)) S.shopCat[shopKey(r.shop)] = r.cat;
    await saveS();
    imp = null;
    await renderHome();   // 上の「今月」の合計も更新
    if (saved.length) setDay(Math.max(...saved.map(x => x.ts)));
    show('review');
    toast(saved.length ? `${name} の明細 ${saved.length}件を取り込みました` : `${name} の残高を ${yen(ic.last.bal)} に合わせました`, false, async () => {
      for (const x of saved) await saving(store.deleteEntry({ ...x, src: null }));   // 取り消した分は次にまた取り込めるように
      if (ic) { Object.assign(S, keep); await saveS(); }
      renderReview();
    });
  } finally { importing = false; }
};

// ---- 起動 ----
// ?c=food や #food でそのカテゴリのテンキーから開く(ショートカット用)
const q = new URLSearchParams(location.search).get('c') || location.hash.slice(1);
await renderHome();
route(q);
// ウィジェットのリンク(…#food)で開いたとき、そのカテゴリのテンキーへ
function route(h) {
  if (h === 'review' || h === 'set') show(h);
  else if (h && (h === 'charge' || S.categories.find(c => c.id === h && !c.deleted))) startEntry(h);
};
addEventListener('hashchange', () => route(location.hash.slice(1)));
document.addEventListener('visibilitychange', () => { if (!document.hidden && $('v-home').classList.contains('on')) renderHome(); });

window.__kbReady = true;   // 起動できた(index.html の失敗表示を止める)。Service Worker の登録は index.html で行う

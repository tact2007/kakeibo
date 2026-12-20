import { Store, uid } from './store.js';
import { CHANGELOG } from './changelog.js';
import { decode, parsePayPay, guessCat, shopKey, chargeSource } from './paypay.js';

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
  if (document.body.classList.contains('focus')) $('toast').className = '';   // 入力中はお知らせを閉じる
  document.querySelectorAll('#tabs button').forEach(b =>
    b.classList.toggle('on', b.dataset.v === v || (b.dataset.v === 'home' && (v === 'amount' || v === 'pay'))));
  if (arranging && v !== 'home') { arranging = false; document.body.classList.remove('arrange'); $('arr-done').hidden = true; }
  if (v === 'home') renderHome();
  if (v === 'review') renderReview();
  if (v === 'set') renderSettings();
}
$('tabs').addEventListener('click', e => { const v = e.target.closest('button')?.dataset.v; if (v) show(v); });

// ---- ヘッダ(今月の合計) ----
function renderSum(t) {
  const today0 = new Date(); today0.setHours(0, 0, 0, 0);
  const todayEs = monthEntriesNow.filter(e => e.ts >= today0.getTime());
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
function syncBadge() {
  const st = store.sync.state;
  if (st === 'error' || (st === 'sending' && store.pending)) return `<button id="sync" class="sync${st === 'error' ? ' x' : ''}">${st === 'error' ? '未送信' : '送信中'} ${store.pending}件</button>`;
  if (st === 'login') return `<button id="sync" class="sync" data-go="set">同期オフ（設定でログイン）</button>`;
  return '';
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
  const bal = await balances();
  $('icbal').innerHTML = wallets().map(w => `${esc(w.name)} <b class="${bal[w.id] < 0 ? 'neg' : ''}">${yen(bal[w.id])}</b>`).join(' ・ ');
}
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
const DAYS = ['今日', '昨日', 'おととい'];
function renderDay() { $('a-day').textContent = DAYS[draft.dayOffset]; $('a-day').classList.toggle('past', draft.dayOffset > 0); }
$('a-day').onclick = () => { draft.dayOffset = (draft.dayOffset + 1) % DAYS.length; renderDay(); };
$('a-next').onclick = goPay;

// ---- 3. 支払い方法 ----
function goPay() {
  const c = catOf(draft.cat);
  $('p-sum').textContent = `${c.name}  ${yen(+draft.digits)}`;
  $('p-sum').style.setProperty('--c', c.color);
  const last = S.lastPay[draft.cat];
  // チャージは、チャージ代を何で払ったかを選ぶ(交通系IC自身は出さない)
  // 「その他」だけ、何に使ったかを書く欄を出す(空でも保存できる)
  $('memo-box').hidden = draft.cat !== 'other';
  // チャージ先が複数(PASMO・PayPay)なら上で選ぶ。前回のチャージ先を初期値に
  if (draft.charge && !wallets().some(w => w.id === draft.to)) draft.to = wallets().some(w => w.id === S.lastChargeTo) ? S.lastChargeTo : wallets()[0]?.id || 'ic';
  $('to-box').hidden = !draft.charge || wallets().length < 2;
  $('to-box').innerHTML = wallets().map(w => `<button data-to="${esc(w.id)}" class="${w.id === draft.to ? 'on' : ''}">${esc(w.name)}</button>`).join('');
  $('ask').textContent = draft.charge ? `${payOf(draft.to).name}へのチャージを何で払った？` : '何で払った？';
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
  const now = new Date();
  if (draft.dayOffset) now.setDate(now.getDate() - draft.dayOffset);
  const pay = b.dataset.id;
  const kind = draft.charge ? 'charge' : 'expense';
  const memo = draft.cat === 'other' ? $('memo').value.trim() : '';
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
  let msg = `${memo || c.name} ${yen(entry.amount)} を記録`, bad = false;
  if (kind === 'charge') msg = `${payOf(entry.to).name}に ${yen(entry.amount)} チャージ ・ 残高 ${yen((await balances())[entry.to] ?? 0)}`;
  else if (isWallet(pay)) msg = `${c.name} ${yen(entry.amount)} を記録 ・ ${payOf(pay).name}残高 ${yen((await balances())[pay])}`;
  if (entry.ts >= monthRange(new Date())[0]) {
    if (cb && t.byCat[entry.cat] > cb) { msg += `。${c.name}が予算オーバー（+${yen(t.byCat[entry.cat] - cb)}）`; bad = true; }
    else if (tb && !isWallet(pay) && t.all > tb) { msg += `。今月の予算オーバー（+${yen(t.all - tb)}）`; bad = true; }
  }
  toast(msg, bad, async () => { await saving(store.deleteEntry(entry)); renderHome(); });
}

// 保存の失敗(圏外など)を知らせる
async function saving(p) {
  try { return await p; } catch (err) { toast('保存できませんでした。電波を確認してもう一度', true); return null; }
}

// ---- トースト(取り消し付き) ----
let toastT;
function toast(msg, bad, undo) {
  const el = $('toast');
  el.className = 'on' + (bad ? ' x' : '');
  el.innerHTML = `<span>${esc(msg)}</span>${undo ? '<button>取り消す</button>' : ''}`;
  if (undo) el.querySelector('button').onclick = async () => { el.className = ''; await undo(); toast('取り消しました'); };
  clearTimeout(toastT); toastT = setTimeout(() => el.className = '', bad ? 6000 : 4000);
}

// ---- 振り返り ----
// 振り返りの数え方(切り替え)。初期は「使用金額」
//   use    使用金額: 買い物に使った額。PASMO・PayPay の残高で払った分も含め、チャージは数えない
//   spend  実際の支出: お金が出ていった額。チャージした時に数え、残高払いは数えない(入力画面の「今月」と同じ)
let rBasis = (() => { try { return localStorage.getItem('kb.rBasis') || 'use'; } catch { return 'use'; } })();
const useAmt = e => kindOf(e) === 'expense' ? e.amount : kindOf(e) === 'refund' ? -e.amount : 0;
const rc = e => rBasis === 'use' ? useAmt(e) : counted(e);
const R_LABEL = { use: '使用金額', spend: '実際の支出' };
const R_NOTE = { use: '買い物に使った額。PASMO・PayPay の残高で払った分も含め、チャージは数えません。', spend: 'お金が出ていった額。チャージした時に数え、残高で払った分は数えません(入力画面の「今月」と同じ)。' };
$('r-basis').addEventListener('click', e => {
  const b = e.target.closest('[data-rb]'); if (!b || b.dataset.rb === rBasis) return;
  rBasis = b.dataset.rb; try { localStorage.setItem('kb.rBasis', rBasis); } catch {}
  renderReview();
});
// 上の日付(初期は今日)。‹ › で1日ずつ、日付を押すとカレンダーで選べる。表示する月は選んだ日の月
const day0 = d => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x.getTime(); };
let selDay = day0(Date.now()), calRef = null, chartMode = 'day';
const setDay = ts => { selDay = day0(ts); const d = new Date(selDay); monthRef = new Date(d.getFullYear(), d.getMonth(), 1); if (rDay) rDay = selDay; };
const fmtDay = ts => { const d = new Date(ts); return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日（${'日月火水木金土'[d.getDay()]}）`; };
const shiftDay = n => { const d = new Date(selDay); d.setDate(d.getDate() + n); setDay(d); renderReview(); };
$('m-prev').onclick = () => shiftDay(-1);
$('m-next').onclick = () => shiftDay(1);
$('m-now').onclick = () => { setDay(Date.now()); $('cal').hidden = true; renderReview(); };
$('m-title').onclick = () => { if ($('cal').hidden) { calRef = new Date(new Date(selDay).getFullYear(), new Date(selDay).getMonth(), 1); renderCal(); } $('cal').hidden = !$('cal').hidden; $('m-title').setAttribute('aria-expanded', !$('cal').hidden); };
// カレンダー(日ごとの使った額つき)
async function renderCal() {
  const y = calRef.getFullYear(), m = calRef.getMonth(), [a, b] = monthRange(calRef);
  const sums = {};
  for (const e of await store.listEntries(a, b)) { const d = new Date(e.ts).getDate(); sums[d] = (sums[d] || 0) + rc(e); }
  const first = new Date(y, m, 1).getDay(), days = new Date(y, m + 1, 0).getDate(), today = day0(Date.now());
  const short = v => v >= 10000 ? (v / 10000).toFixed(v >= 100000 ? 0 : 1) + '万' : v.toLocaleString('ja-JP');
  $('cal').innerHTML = `<div class="cal-h"><button class="ghost" data-cm="-1" aria-label="前の月">‹</button><b>${y}年${m + 1}月</b><button class="ghost" data-cm="1" aria-label="次の月">›</button></div>
    <div class="cal-g">${[...'日月火水木金土'].map((w, i) => `<span class="cal-w${i === 0 ? ' sun' : i === 6 ? ' sat' : ''}">${w}</span>`).join('')}${'<span></span>'.repeat(first)}${[...Array(days)].map((_, i) => {
      const ts = new Date(y, m, i + 1).getTime(), v = sums[i + 1] || 0;
      return `<button class="cal-d${ts === selDay ? ' on' : ''}${ts === today ? ' today' : ''}" data-cd="${ts}" aria-label="${m + 1}月${i + 1}日 ${yen(v)}"><b>${i + 1}</b><small>${v ? short(v) : ''}</small></button>`; }).join('')}</div>
    <button class="sub" data-ct="1">今日</button>`;
}
$('cal').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.cm) { calRef.setMonth(calRef.getMonth() + +b.dataset.cm); renderCal(); return; }
  const ts = b.dataset.ct ? Date.now() : b.dataset.cd ? +b.dataset.cd : null;
  if (ts !== null) { setDay(ts); $('cal').hidden = true; $('m-title').setAttribute('aria-expanded', false); renderReview(); }
});
let rDay = null;   // 日の詳細を開いているときの、その日0時の時刻
async function renderReview() {
  const [a, b] = monthRange(monthRef);
  monthEntries = (await store.listEntries(a, b)).sort((x, y) => y.ts - x.ts);
  $('r-main').hidden = !!rDay; $('r-day').hidden = !rDay;
  const t = totals(monthEntries);
  const tot = monthEntries.reduce((s, e) => s + rc(e), 0);   // 選んだ数え方での月の合計
  $('r-basis').innerHTML = `<div class="bseg" role="radiogroup" aria-label="数え方">${Object.entries(R_LABEL).map(([k, v]) => `<button role="radio" aria-checked="${k === rBasis}" data-rb="${k}" class="${k === rBasis ? 'on' : ''}">${v}</button>`).join('')}</div><p class="note bnote">${R_NOTE[rBasis]}</p>`;
  $('d-back').hidden = !rDay;
  if (rDay) { const d = new Date(rDay); $('d-back').textContent = `‹ ${d.getMonth() + 1}月の振り返りに戻る`; }
  $('m-title').textContent = fmtDay(selDay);
  $('r-mh').textContent = `${monthRef.getFullYear()}年${monthRef.getMonth() + 1}月の合計`;
  $('m-now').hidden = selDay === day0(Date.now());

  // 経過日数から月末見込み(今月のみ)
  const now = new Date(), isNow = now.getTime() >= a && now.getTime() < b;
  const days = new Date(monthRef.getFullYear(), monthRef.getMonth() + 1, 0).getDate();
  const tb = S.budgets.total;
  const over = visibleCats().filter(c => level(t.byCat[c.id] || 0, S.budgets[c.id]) === 'x');
  const warn = visibleCats().filter(c => level(t.byCat[c.id] || 0, S.budgets[c.id]) === 'w');
  $('r-alert').innerHTML =
    (tb && tot > tb ? `<div class="alert">全体で ${yen(tot - tb)} オーバーしています</div>` : '') +
    over.map(c => `<div class="alert">${esc(c.name)}が ${yen(t.byCat[c.id] - S.budgets[c.id])} オーバー</div>`).join('') +
    warn.map(c => `<div class="alert w">${esc(c.name)}はあと ${yen(S.budgets[c.id] - t.byCat[c.id])}</div>`).join('');

  let sub = `${monthEntries.length}件`;
  if (tb) sub += tb >= tot ? ` ・ 残り ${yen(tb - tot)}` : ` ・ 予算 ${yen(tb)}`;
  if (isNow && tb && tb > tot) {
    const left = days - now.getDate() + 1;
    sub += ` ・ 1日あたり ${yen((tb - tot) / left)} 使えます`;
  }
  $('r-total').innerHTML = `<div class="note" style="margin:0">${R_LABEL[rBasis]}</div><div class="big">${yen(tot)}</div><div class="note">${sub}</div>` +
    (tb ? `<div class="rows"><div class="r" style="--c:var(--ok);border:0;padding-bottom:0">${meter(tot, tb, level(tot, tb))}</div></div>` : '');

  const cats = [...S.categories, ...(t.byCat.charge && rBasis === 'spend' ? [CHARGE] : [])].filter(c => (!c.hidden && !c.deleted) || t.byCat[c.id]);
  Object.keys(t.byCat).forEach(id => { if (!cats.find(c => c.id === id) && !(id === 'charge' && rBasis === 'use')) cats.push(catOf(id)); });
  cats.sort((x, y) => (t.byCat[y.id] || 0) - (t.byCat[x.id] || 0));
  const catSum = cats.reduce((a, c) => a + (t.byCat[c.id] || 0), 0);
  $('r-cats').innerHTML = cats.map(c => {
    const sp = t.byCat[c.id] || 0, bd = S.budgets[c.id], lv = level(sp, bd);
    const icPart = t.walletByCat[c.id] > 0 ? ` ・ うち残高払い ${yen(t.walletByCat[c.id])}` : '';
    const meta = bd ? (lv === 'x' ? `<div class="meta x">予算 ${yen(bd)} ・ ${yen(sp - bd)} オーバー${icPart}</div>` : `<div class="meta">予算 ${yen(bd)} ・ 残り ${yen(bd - sp)}${icPart}</div>`) :
      `<div class="meta">${catSum ? Math.round(sp / catSum * 100) : 0}%${icPart}</div>`;
    return `<div class="r" style="--c:${esc(c.color)}"><span class="dot"></span><span class="nm">${esc(c.name)}</span><span class="am">${yen(sp)}</span>${meter(sp, bd || catSum, lv)}${meta}</div>`;
  }).join('') || '<div class="empty">まだ記録がありません</div>';

  const bal = await balances();
  $('r-ic').innerHTML = wallets().map(w =>
    `<div class="r" style="--c:var(--mute)"><span class="dot"></span><span class="nm">${esc(w.name)}</span><span class="am">${yen(bal[w.id])}</span>` +
    `<div class="meta">この月 チャージ ${yen(t.chargeBy[w.id] || 0)}（支出に計上） ・ 支払い ${yen(t.walletUse[w.id] || 0)}（支出には数えない）</div></div>`).join('') ||
    '<div class="empty">設定の支払い方法で「残高」をオンにすると出ます</div>';

  $('r-pays').innerHTML = Object.entries(t.byPay).sort((x, y) => y[1] - x[1]).map(([id, v]) =>
    `<div class="r" style="--c:var(--mute)"><span class="dot"></span><span class="nm">${esc(payOf(id).name)}</span><span class="am">${yen(v)}</span>${meter(v, t.all)}</div>`
  ).join('') || '<div class="empty">—</div>';
  $('r-pays-sum').textContent = Object.keys(t.byPay).length ? `${Object.keys(t.byPay).length}種類` : '';
  const balNow = await balances();
  $('r-ic-sum').textContent = wallets().map(w => `${w.name} ${yen(balNow[w.id])}`).join(' ・ ');
  if (rDay) await renderDayView();

  // この日(上で選んだ日)の支出
  const sd = new Date(selDay), dayEs = monthEntries.filter(e => day0(e.ts) === selDay);
  const dWal = dayEs.reduce((s, e) => s + (usesWallet(e) ? e.amount : 0), 0);
  $('r-today').innerHTML = `<div class="dc-l"><div class="note" style="margin:0">${sd.getMonth() + 1}月${sd.getDate()}日の${R_LABEL[rBasis]}</div><b>${yen(dayEs.reduce((s, e) => s + rc(e), 0))}</b><small>${dayEs.length}件${dWal ? ` ・ 残高利用 ${yen(dWal)}` : ''}</small></div>
    <button class="dc-go" id="dc-go">内訳と明細 ›</button>`;

  // 使った額の推移(日ごと / 月ごと を切り替え)。数え方は「今月」と同じ
  const daySum = Array(days).fill(0);
  for (const e of monthEntries) daySum[new Date(e.ts).getDate() - 1] += rc(e);
  const all = await store.listEntries(0, Number.MAX_SAFE_INTEGER);
  const months = [...Array(6)].map((_, i) => new Date(monthRef.getFullYear(), monthRef.getMonth() - 5 + i, 1));
  const mSum = months.map(m => { const [x, y] = monthRange(m); return all.reduce((s, e) => s + (e.ts >= x && e.ts < y ? rc(e) : 0), 0); });
  const seg = `<div class="cseg" role="tablist">${[['day', '日ごと'], ['month', '月ごと']].map(([k, v]) => `<button role="tab" data-cmode="${k}" aria-selected="${chartMode === k}" class="${chartMode === k ? 'on' : ''}">${v}</button>`).join('')}</div>`;
  const bar = (v, max) => max > 0 && v > 0 ? Math.max(4, v / max * 100) : 0;
  if (chartMode === 'day') {
    const sel = sd.getDate(), target = tb ? tb / days : 0, used = daySum.filter(v => v > 0).length;
    const avg = used ? daySum.reduce((a, v) => a + v, 0) / used : 0;
    const line = target || avg, max = Math.max(...daySum, line);
    $('r-chart').innerHTML = `${seg}<div class="ctop"><span><b>${sel}日</b> ${yen(daySum[sel - 1])}</span><span class="cl">${target ? '1日の目安' : '平均(使った日)'} ${yen(line)}</span></div>
      <div class="cbars days">${line ? `<div class="cline" style="bottom:${line / max * 100}%"></div>` : ''}${daySum.map((v, i) => `<button class="cb${i + 1 === sel ? ' sel' : ''}${line && v > line ? ' hi' : ''}" data-day="${i + 1}" aria-label="${monthRef.getMonth() + 1}月${i + 1}日 ${yen(v)}"><i style="height:${bar(v, max)}%"></i></button>`).join('')}</div>
      <div class="cax">${[1, 10, 20, days].map(d => `<span style="left:${(d - 0.5) / days * 100}%">${d}</span>`).join('')}</div>`;
  } else {
    const max = Math.max(...mSum, tb || 0);
    $('r-chart').innerHTML = `${seg}<div class="ctop"><span><b>${monthRef.getMonth() + 1}月</b> ${yen(mSum[5])}</span>${tb ? `<span class="cl">月の予算 ${yen(tb)}</span>` : ''}</div>
      <div class="cbars months">${tb ? `<div class="cline" style="bottom:${tb / max * 100}%"></div>` : ''}${months.map((m, i) => `<button class="cb${i === 5 ? ' sel' : ''}${tb && mSum[i] > tb ? ' hi' : ''}" data-mon="${m.getFullYear()}-${m.getMonth()}" aria-label="${m.getFullYear()}年${m.getMonth() + 1}月 ${yen(mSum[i])}"><i style="height:${bar(mSum[i], max)}%"></i></button>`).join('')}</div>
      <div class="cax m">${months.map((m, i) => `<span class="${i === 5 ? 'on' : ''}">${m.getMonth() + 1}月<small>${mSum[i] ? yen(mSum[i]) : '—'}</small></span>`).join('')}</div>`;
  }

  // 明細(日ごと)
  const groups = new Map();
  for (const e of monthEntries) {
    const d = new Date(e.ts), k = `${d.getMonth() + 1}/${d.getDate()}（${'日月火水木金土'[d.getDay()]}）`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  }
  $('r-list').innerHTML = [...groups].map(([k, es]) =>
    `<div class="day-h"><span>${k}</span><span>${yen(es.reduce((s, e) => s + rc(e), 0))}</span></div>` +
    es.map(entButton).join('')
  ).join('') || '<div class="empty">この月の記録はありません</div>';
}
// 明細の1行(タップで修正)
function entButton(e) {
  const k = kindOf(e), c = catOf(e.cat), d = new Date(e.ts);
  const tag = k === 'charge' ? ` → ${payOf(chargeTo(e)).name}${rc(e) ? '' : rBasis === 'use' ? ' ・ 使用金額には数えない' : ' ・ 支出には数えない'}` : usesWallet(e) ? (rBasis === 'use' ? ' ・ 残高払い' : ' ・ 支出はチャージで計上済み') :
    k === 'refund' ? (isWallet(e.pay) ? ' ・ 返金・受け取り（残高に戻る）' : ' ・ 返金（差し引き）') : k === 'point' ? ' ・ 残高に加算' : '';
  const nm = k === 'charge' && !isWallet(chargeTo(e)) ? `${payOf(chargeTo(e)).name}チャージ` : c.name;
  const amt = k === 'refund' ? '−' + yen(e.amount) : k === 'point' ? '+' + yen(e.amount) : yen(e.amount);
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `<button class="ent" data-id="${esc(e.id)}" style="--c:${esc(c.color)}"><span class="dot"></span><span>${esc(nm)}<small>${hm} ・ ${esc(payOf(e.pay).name)}${tag}${e.geo ? ' ・ 📍' : ''}${e.memo ? ' ・ ' + esc(e.memo) : ''}</small></span><b class="${rc(e) ? '' : 'off'}${k === 'refund' ? ' plus' : ''}">${amt}</b></button>`;
}
// ---- 日の詳細(日ごとのグラフから1つ下の階層)。戻るは左上 ----
$('d-back').onclick = () => { rDay = null; renderReview(); $('v-review').scrollTop = 0; };
let dayEntries = [];
async function renderDayView() {
  const d = new Date(rDay), next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  dayEntries = (await store.listEntries(rDay, next)).sort((x, y) => y.ts - x.ts);
  const t = totals(dayEntries);
  const cats = Object.entries(t.byCat).filter(([id, v]) => v > 0 && !(id === 'charge' && rBasis === 'use')).sort((x, y) => y[1] - x[1]);
  const max = Math.max(0, ...cats.map(([, v]) => v));
  const wal = dayEntries.reduce((s, e) => s + (usesWallet(e) ? e.amount : 0), 0);
  $('r-day').innerHTML = `
    <div class="card"><div class="note" style="margin:0">この日の${R_LABEL[rBasis]}</div><div class="big">${yen(dayEntries.reduce((s, e) => s + rc(e), 0))}</div><div class="note">${dayEntries.length}件${wal ? ` ・ 残高利用 ${yen(wal)}` : ''}</div></div>
    <h3>カテゴリ別 <small>残高払いも含む</small></h3>
    <div class="card">${cats.map(([id, v]) => { const c = catOf(id);
      return `<div class="hb" style="--c:${esc(c.color)}"><div class="t"><span>${esc(c.name)}</span><b>${yen(v)}</b></div><div class="bar1"><i style="width:${Math.max(2, v / max * 100)}%"></i></div></div>`; }).join('') || '<div class="empty">この日の記録はありません</div>'}</div>
    <h3>この日の明細 <small>タップで修正</small></h3>
    <div id="d-list">${dayEntries.map(entButton).join('') || '<div class="empty">記録はありません</div>'}</div>`;
}
$('r-main').addEventListener('click', e => {
  const cm = e.target.closest('[data-cmode]');
  if (cm) { chartMode = cm.dataset.cmode; renderReview(); return; }
  const dd = e.target.closest('[data-day]');   // 日の棒: その日を選んで詳細へ
  if (dd) { setDay(new Date(monthRef.getFullYear(), monthRef.getMonth(), +dd.dataset.day)); rDay = selDay; renderReview(); $('v-review').scrollTop = 0; return; }
  const mm = e.target.closest('[data-mon]');   // 月の棒: その月へ(同じ日、なければ月末)
  if (mm) { const [y, m] = mm.dataset.mon.split('-').map(Number); const d = new Date(selDay).getDate(); setDay(new Date(y, m, Math.min(d, new Date(y, m + 1, 0).getDate()))); renderReview(); return; }
  if (e.target.closest('#dc-go')) { rDay = selDay; renderReview(); $('v-review').scrollTop = 0; }
});
$('r-day').addEventListener('click', e => {
  const id = e.target.closest('button')?.id;
  if (id === 'd-prev' || id === 'd-next') { shiftDay(id === 'd-prev' ? -1 : 1); return; }
  const b = e.target.closest('.ent'); if (b) openEdit(dayEntries.find(x => x.id === b.dataset.id));
});
function meter(v, max, lv = '') {
  const pct = max ? Math.min(100, v / max * 100) : 0;
  return `<div class="meter ${lv}"><i style="width:${pct}%"></i></div>`;
}
$('r-list').addEventListener('click', e => {
  const b = e.target.closest('.ent'); if (!b) return;
  openEdit(monthEntries.find(x => x.id === b.dataset.id));
});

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
    <div class="acts"><button class="rm" id="e-del">削除</button><button class="ok" id="e-ok">保存</button></div>
  </div>`;
  sh.hidden = false;
  const pick = (id, key) => $(id).onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    ed[key] = b.dataset.id;
    $(id).querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  };
  pick('e-cat', 'cat'); pick('e-pay', 'pay');
  sh.onclick = e => { if (e.target === sh) sh.hidden = true; };
  $('e-del').onclick = async () => {
    if (!(await saving(store.deleteEntry(en)))) return; sh.hidden = true; renderReview();
    toast(`${yen(en.amount)} を削除`, false, async () => { await saving(store.restoreEntry(en)); renderReview(); });
  };
  $('e-ok').onclick = async () => {
    const amt = parseInt(($('e-amt').value || '').replace(/[^\d]/g, ''), 10);
    if (!(amt > 0)) { $('e-amt').focus(); return; }
    const ts = $('e-ts').value ? new Date($('e-ts').value).getTime() : en.ts;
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
  $('pm-edit').innerHTML = S.payments.map((p, i) =>
    `<div class="row"><input class="nm" data-pn="${i}" value="${esc(p.name)}" aria-label="名前"><label class="mini"><input type="checkbox" class="sw" data-pt="${i}" ${p.transit ? 'checked' : ''} aria-label="残高のある支払い方法">残高</label><button class="del" data-pd="${i}" aria-label="削除">✕</button></div>`).join('') +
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
}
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
    renderSettings(); toast(`${n}件を読み込みました`);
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

// ---- PayPay 明細(CSV)の取り込み ----
// 流れ: ファイルを選ぶ → 一覧(推測カテゴリ付き)をざっと見る → 1タップで保存。
// 重複: 取り込んだ記録は src に明細の鍵を持つ。同じ鍵があれば(消した記録も含め)出さない。
//       手で入れた PayPay 払いと同じ日・同じ金額のものは「入力済みかも」としてチェックを外しておく。
let imp = null;   // { rows: [{...item, cat, on, why, open}], skipDup, skipped }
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
      rows.push({ ...it, cat, pay, ...(it.kind === 'charge' ? { to: pid } : {}), on: !m, why: m ? '同じ日・同じ金額を手で入力済みかも' : '' });
    }
    imp = { rows, skipDup, skipped };
    renderImport(); show('import');
  } catch (err) { toast('読み込めませんでした: ' + (err.message || err), true); }
};
function renderImport() {
  const on = imp.rows.filter(r => r.on);
  const sum = on.reduce((s, r) => s + counted(r), 0);   // 今月の支出合計に足される額
  const sk = Object.entries(imp.skipped).map(([k, n]) => `${k} ${n}件`).join('・');
  $('i-info').innerHTML = (imp.rows.length ? `カテゴリはタップで変更。外す行はタップ。` : '新しい明細はありません。') +
    (imp.skipDup ? `<br>取り込み済み ${imp.skipDup}件は出していません` : '') + (sk ? `<br>飛ばした: ${esc(sk)}` : '');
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
    return `<div class="irow${r.on ? '' : ' off'}" data-i="${i}">
      <span class="ck">${r.on ? '✓' : ''}</span><span class="nm">${esc(r.shop || r.type)}<small>${when}${r.type !== '支払い' ? ' ・ ' + esc(r.type) : ''}</small></span><b class="${r.kind === 'expense' ? (wal ? 'k-charge' : '') : 'k-' + r.kind}">${amt}</b>
      ${r.why ? `<span class="why">${esc(r.why)}</span>` : ''}
      ${fixed ? `<span class="kl">${label}</span>` : `<button class="cc" data-cc="${i}" style="--c:${esc(c.color)}">${esc(c.name)}</button><span class="kl">${label}</span>`}
      ${r.open ? `<div class="picks">${visibleCats().map(x => `<button data-pick="${esc(x.id)}" data-i="${i}" class="${x.id === r.cat ? 'on' : ''}">${esc(x.name)}</button>`).join('')}</div>` : ''}
    </div>`;
  }).join('');
  $('i-save').textContent = on.length ? `${on.length}件を保存（支出 ${sum < 0 ? '−' : ''}${yen(Math.abs(sum))}）` : '閉じる';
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
let importing = false;   // 連打で二重に保存しない
$('i-save').onclick = async () => {
  if (importing || !imp) return;
  const on = imp.rows.filter(r => r.on);
  if (!on.length) { imp = null; show('set'); return; }
  importing = true;
  try {
    const saved = await saving(store.addEntries(on.map(r => ({
      ts: r.ts, amount: r.amount, kind: r.kind, cat: r.cat, pay: r.pay, memo: r.shop, src: r.key,
      ...(r.kind === 'charge' ? { to: r.to } : {}),
    }))));
    if (!saved) return;
    // 手で直した店のカテゴリを覚えて、次回の推測に使う
    S.shopCat = { ...(S.shopCat || {}) };
    for (const r of on) if (r.changed && shopKey(r.shop)) S.shopCat[shopKey(r.shop)] = r.cat;
    await saveS();
    imp = null;
    await renderHome();   // 上の「今月」の合計も更新
    setDay(Math.max(...saved.map(x => x.ts)));
    show('review');
    toast(`PayPay の明細 ${saved.length}件を取り込みました`, false, async () => {
      for (const x of saved) await saving(store.deleteEntry({ ...x, src: null }));   // 取り消した分は次にまた取り込めるように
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

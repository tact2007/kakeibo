// ポチ家計簿 改善試作。公開版とは別の保存先で動き、同期・位置情報の取得・CSV取り込みは行わない
import { Store } from './store.js';
import { calc, kindOf, chargeTo, level, pct } from './logic.js';

const $ = id => document.getElementById(id);
const yen = n => (n < 0 ? '−¥' : '¥') + Math.abs(Math.round(n)).toLocaleString('ja-JP');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = (id, cls = 'ic') => `<svg class="${cls}"><use href="#i-${id}"/></svg>`;
const MAX_DIGITS = 7;
const BASIS = { buy: '買い物に使った額', charge: 'チャージ時に計上' };
const BASIS_NOTE = {
  buy: 'チャージは数えず、PASMO・PayPay の残高で払った分を含めます。',
  charge: 'チャージした時に数えます(公開版と同じ)。残高で払った分は計上済みなので、下に参考として分けて出します。カードは使った日で数え、引き落とし日ではありません。',
};

// 彩度を少し落とした色
const DEFAULTS = {
  categories: [
    { id: 'food', name: '食費', color: '#f0a273', icon: 'food' },
    { id: 'misc', name: '雑費', color: '#b9a3ea', icon: 'misc' },
    { id: 'transport', name: '交通費', color: '#7fb2e6', icon: 'transport' },
    { id: 'social', name: '交際費', color: '#e891ad', icon: 'social' },
    { id: 'daily', name: '日用品', color: '#76cbb6', icon: 'daily' },
    { id: 'other', name: 'その他', color: '#c4cad4', icon: 'other' },
  ],
  payments: [
    { id: 'cash', name: '現金' },
    { id: 'card', name: 'カード' },
    { id: 'ic', name: 'PASMO', transit: true },
    { id: 'paypay', name: 'PayPay', transit: true },
    { id: 'emoney', name: 'その他電子' },
  ],
  budgets: {}, walletStart: {}, lastPay: {}, lastChargeTo: null,
  basis: 'buy',   // 試作の初期表示は仕様書の案1
  geo: false,     // 初期オフ。試作では実際の位置は取らない
};
const CHARGE = { id: 'charge', name: 'チャージ', color: '#a9cfe6', icon: 'charge' };

const store = await new Store().init();
let S = { ...structuredClone(DEFAULTS), ...(await store.getSettings() || {}) };
let C = calc(S);
const saveS = async () => { C = calc(S); try { await store.saveSettings(S); } catch { toast('設定を保存できませんでした'); } };
const catOf = id => id === 'charge' ? CHARGE : S.categories.find(c => c.id === id) || { id, name: '(削除済み)', color: '#888', icon: 'dot' };
const payOf = id => S.payments.find(p => p.id === id) || { id, name: id === 'bank' ? '銀行口座' : '(削除済み)' };
const visibleCats = () => S.categories.filter(c => !c.hidden && !c.deleted);
const monthRange = d => [new Date(d.getFullYear(), d.getMonth(), 1).getTime(), new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime()];
const allLive = async () => (await store.allEntries()).filter(e => !e.deleted);

// ---- 画面切替 ----
function show(v) {
  document.querySelectorAll('.view').forEach(el => el.classList.toggle('on', el.id === 'v-' + v));
  document.body.classList.toggle('focus', v === 'amount' || v === 'pay');
  document.body.classList.toggle('nohd', v === 'review' || v === 'set');   // 振り返り・設定では上の合計を出さない(画面を広く使う)
  document.querySelectorAll('#tabs button').forEach(b => {
    const on = b.dataset.v === v || (b.dataset.v === 'home' && (v === 'amount' || v === 'pay'));
    b.classList.toggle('on', on); b.setAttribute('aria-current', on ? 'page' : 'false');
  });
  if (v === 'home') renderHome();
  if (v === 'review') renderReview();
  if (v === 'set') renderSettings();
}
$('tabs').addEventListener('click', e => { const v = e.target.closest('button')?.dataset.v; if (v) { $('sheet').hidden = true; show(v); } });

// ---- ヘッダ ----
function renderHeader(t, todaySum) {
  const b = S.budgets.total, lv = level(t.all, b);
  const now = new Date(), left = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate() - now.getDate() + 1;
  let bud = '';
  if (b) {
    bud = t.all > b
      ? `<div class="bud"><span class="x">今月の予算を ${yen(t.all - b)} 超過</span><span>予算 ${yen(b)}</span></div>`
      : `<div class="bud"><span>残り <b>${yen(b - t.all)}</b></span><span>1日あたり <b>${yen((b - t.all) / left)}</b></span><span>予算 ${yen(b)}</span></div>`;
    bud += `<div class="prog ${lv}"><i style="width:${Math.min(100, t.all / b * 100)}%"></i></div>`;
  }
  $('top').innerHTML = `<div class="hd">
    <div class="m"><div class="lab">今月<button class="basis" id="h-basis" aria-label="集計の基準: ${BASIS[S.basis]}(押すと切り替え)">${BASIS[S.basis]}</button></div><b class="num">${yen(t.all)}</b></div>
    <div class="d"><div class="lab">今日</div><b class="num">${yen(todaySum)}</b></div>
    ${bud}
    <div class="stat">端末に保存(試作・同期なし)</div></div>`;
}
$('top').addEventListener('click', async e => {
  if (e.target.id !== 'h-basis') return;
  S.basis = S.basis === 'buy' ? 'charge' : 'buy'; await saveS(); await rerender();
  toast(`集計の基準: ${BASIS[S.basis]}`);
});

// ---- 入力: カテゴリのタイル ----
let monthNow = [];
// ヘッダはどの画面でも今月の値を出す
async function renderTop() {
  const [a, b] = monthRange(new Date());
  const all = await allLive();
  monthNow = all.filter(e => e.ts >= a && e.ts < b);
  const t = C.totals(monthNow, S.basis);
  const d0 = new Date(); d0.setHours(0, 0, 0, 0);
  renderHeader(t, monthNow.filter(e => e.ts >= d0.getTime()).reduce((s, e) => s + C.counted(e, S.basis), 0));
  return { all, t };
}
async function renderHome() {
  const { all, t } = await renderTop();
  const tile = (c, half) => {
    const sp = c.id === 'charge' ? (t.chargeBy && Object.values(t.chargeBy).reduce((x, y) => x + y, 0)) : (t.buyByCat[c.id] || 0);
    const bd = S.budgets[c.id], lv = level(sp, bd);
    const tag = !bd || half ? '' : lv === 'x' ? `<span class="tag x">${yen(sp - bd)}超過</span>` : lv === 'f' ? `<span class="tag f">予算ちょうど</span>` :
      `<span class="tag ${lv}">残り${yen(bd - sp)}</span>`;
    return `<button class="cat${half ? ' half' : ''}" data-id="${esc(c.id)}" style="--c:${esc(c.color)}">${icon(c.icon || 'dot')}${tag}<b>${esc(c.name)}</b><small>今月 ${yen(sp)}</small></button>`;
  };
  // 「その他」の上にチャージを半分の高さで重ねる(公開版の初期配置)
  const cats = visibleCats(), hasW = C.wallets().length > 0;
  const cells = cats.map(c => c.id === 'other' && hasW ? `<div class="cell">${tile(CHARGE, true)}${tile(c, true)}</div>` : tile(c));
  if (hasW && !cats.some(c => c.id === 'other')) cells.push(`<div class="cell">${tile(CHARGE, true)}</div>`);
  const cols = cells.length > 8 ? 3 : 2;
  $('cats').style.gridTemplateColumns = `repeat(${cols},minmax(0,1fr))`;
  $('cats').innerHTML = cells.join('');
  const bal = C.balances(all);
  $('wal').innerHTML = C.wallets().map(w => `<span>${esc(w.name)} <b class="num${bal[w.id] < 0 ? ' neg' : ''}">${yen(bal[w.id])}</b></span>`).join('');
}
$('cats').addEventListener('click', e => { const b = e.target.closest('.cat'); if (b) startEntry(b.dataset.id); });

// ---- 金額 ----
const draft = { cat: null, charge: false, to: null, digits: '', dayOffset: 0 };
function startEntry(catId) {
  const c = catOf(catId);
  Object.assign(draft, { cat: c.id, charge: c.id === 'charge', to: null, digits: '', dayOffset: 0, memo: '' });
  $('a-cat').textContent = c.name; $('a-cat').style.setProperty('--c', c.color);
  renderAmount(); renderDay(); show('amount');
}
const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '00', '0', '⌫'];
$('pad').innerHTML = KEYS.map(k => `<button data-k="${k}" class="${k === '⌫' || k === '00' ? 'fn' : ''}" aria-label="${k === '⌫' ? '1文字消す(長押しで全部)' : k}">${k}</button>`).join('');
function press(k) {
  if (k === '⌫') draft.digits = draft.digits.slice(0, -1);
  else if (k === 'C') draft.digits = '';
  else { const n = (draft.digits + k).replace(/^0+/, ''); if (n.length <= MAX_DIGITS) draft.digits = n; }
  renderAmount();
}
// 前回の支払い方法が今も使えるなら「〇〇で記録」を出す(チャージには出さない)
const quickPay = () => {
  if (draft.charge) return null;
  const p = S.lastPay[draft.cat];
  return p && S.payments.some(x => x.id === p) ? p : null;
};
function renderAmount() {
  const n = +draft.digits || 0, q = quickPay();
  $('a-val').textContent = yen(n);
  $('a-foot').innerHTML = q
    ? `<button class="go" id="a-quick" data-id="${esc(q)}" ${n ? '' : 'disabled'}>${esc(payOf(q).name)}で記録</button><button class="go2" id="a-next" ${n ? '' : 'disabled'}>ほかの支払い方法</button>`
    : `<button class="go" id="a-next" ${n ? '' : 'disabled'}>次へ</button>`;
}
let holdT;
$('pad').addEventListener('pointerdown', e => {
  const b = e.target.closest('button'); if (!b) return;
  e.preventDefault();
  b.classList.add('hit'); setTimeout(() => b.classList.remove('hit'), 90);
  press(b.dataset.k);
  if (b.dataset.k === '⌫') holdT = setTimeout(() => press('C'), 500);
});
['pointerup', 'pointercancel', 'pointerleave'].forEach(t => $('pad').addEventListener(t, () => clearTimeout(holdT)));
// pointerdown を使わない環境(キーボード操作など)向けに click でも押せるように
$('pad').addEventListener('click', e => { if (e.detail === 0) { const b = e.target.closest('button'); if (b) press(b.dataset.k); } });
document.addEventListener('keydown', e => {
  if (!$('v-amount').classList.contains('on')) return;
  if (/^\d$/.test(e.key)) press(e.key);
  else if (e.key === 'Backspace') press('⌫');
  else if (e.key === 'Enter' && +draft.digits) goPay();
});
$('a-foot').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b || b.disabled) return;
  if (b.id === 'a-quick') save(b.dataset.id);
  else goPay();
});
$('a-back').onclick = () => show('home');
const DAYS = ['今日', '昨日', 'おととい'];
function renderDay() { $('a-day').textContent = DAYS[draft.dayOffset]; $('a-day').classList.toggle('past', draft.dayOffset > 0); }
$('a-day').onclick = () => { draft.dayOffset = (draft.dayOffset + 1) % DAYS.length; renderDay(); };

// ---- 支払い方法 / チャージ ----
function goPay() {
  const c = catOf(draft.cat), amt = +draft.digits;
  $('p-sum').textContent = `${c.name}  ${yen(amt)}${draft.dayOffset ? ' ・ ' + DAYS[draft.dayOffset] : ''}`;
  $('p-sum').style.setProperty('--c', c.color);
  const last = S.lastPay[draft.cat];
  const btn = p => `<button class="pay${p.id === last ? ' last' : ''}" data-id="${esc(p.id)}">${esc(p.name)}${p.id === last ? '<small>前回</small>' : ''}</button>`;
  if (draft.charge) {
    // チャージ: 「チャージ先」と「支払い元」を分ける。支払い元に残高ありの方法は出さない
    const ws = C.wallets();
    if (!ws.some(w => w.id === draft.to)) draft.to = ws.some(w => w.id === S.lastChargeTo) ? S.lastChargeTo : ws[0]?.id;
    $('p-body').innerHTML = `
      <p class="ask">チャージ先</p>
      <div class="seg2" id="p-to" role="radiogroup">${ws.map(w => `<button role="radio" aria-checked="${w.id === draft.to}" data-to="${esc(w.id)}" class="${w.id === draft.to ? 'on' : ''}">${esc(w.name)}</button>`).join('')}</div>
      <p class="ttl" id="p-ttl">${esc(payOf(draft.to).name)}に${yen(amt)}チャージ</p>
      <p class="ask">支払い元(何でチャージした？)</p>
      <div class="pays" id="pays">${S.payments.filter(p => !p.transit).map(btn).join('')}</div>`;
  } else {
    $('p-body').innerHTML = `${draft.cat === 'other' ? `<p class="ask">何に使った？(なくてOK)</p><input class="memo" id="p-memo" placeholder="例: 傘、郵便、散髪" enterkeyhint="done" autocomplete="off" value="${esc(draft.memo)}">` : ''}
      <p class="ask">何で払った？</p>
      <div class="pays" id="pays">${S.payments.map(btn).join('')}</div>`;
  }
  show('pay');
}
$('p-back').onclick = () => { draft.memo = $('p-memo')?.value || draft.memo; show('amount'); };
$('p-body').addEventListener('click', e => {
  const to = e.target.closest('[data-to]');
  if (to) { draft.to = to.dataset.to; goPay(); return; }
  const p = e.target.closest('.pay'); if (p) save(p.dataset.id);
});
$('p-body').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.id === 'p-memo') e.target.blur(); });

let busy = false;   // 連打で二重に記録しない
async function save(pay) {
  if (busy || !(+draft.digits)) return;
  busy = true;
  try {
    const ts = new Date(); if (draft.dayOffset) ts.setDate(ts.getDate() - draft.dayOffset);
    const memo = draft.cat === 'other' ? ($('p-memo')?.value || draft.memo || '').trim() : '';
    const entry = await store.addEntry({
      ts: ts.getTime(), amount: +draft.digits, kind: draft.charge ? 'charge' : 'expense', pay, cat: draft.cat,
      ...(draft.charge ? { to: draft.to } : {}), ...(memo ? { memo } : {}),
    }).catch(() => null);
    if (!entry) { toast('保存できませんでした'); return; }
    S.lastPay[draft.cat] = pay; if (draft.charge) S.lastChargeTo = draft.to;
    await saveS();
    draft.digits = '';
    show('home'); await renderHome();
    toast(await savedMsg(entry), async () => { await store.deleteEntry(entry); await rerender(); return '取り消しました'; });
  } finally { busy = false; }
}
// 保存後の短いお知らせ: 金額・支払い方法(+超過は文字で)
async function savedMsg(e) {
  const bal = C.balances(await allLive());
  if (kindOf(e) === 'charge') return `${payOf(e.to).name}に${yen(e.amount)}チャージ<em style="color:inherit;opacity:.7">${payOf(e.pay).name}から ・ 残高 ${yen(bal[e.to])}</em>`;
  let m = `${esc(e.memo || catOf(e.cat).name)} ${yen(e.amount)} ・ ${esc(payOf(e.pay).name)}`;
  if (C.isWallet(e.pay)) m += ` ・ 残高 ${yen(bal[e.pay])}`;
  if (e.ts >= monthRange(new Date())[0]) {
    const t = C.totals(monthNow, S.basis), sp = t.buyByCat[e.cat] || 0, cb = S.budgets[e.cat], tb = S.budgets.total;
    if (cb && sp > cb) m += `<em>${esc(catOf(e.cat).name)}が予算を ${yen(sp - cb)} 超過</em>`;
    else if (tb && t.all > tb) m += `<em>今月の予算を ${yen(t.all - tb)} 超過</em>`;
  }
  return m;
}

// ---- お知らせ(取り消し付き) ----
let toastT;
function toast(html, undo) {
  const el = $('toast');
  el.innerHTML = `<span>${html}</span>${undo ? '<button id="t-undo">取り消す</button>' : ''}`;
  el.className = 'on';
  if (undo) $('t-undo').onclick = async () => { el.className = ''; toast(esc(await undo())); };
  clearTimeout(toastT); toastT = setTimeout(() => el.className = '', undo ? 5000 : 2500);
}
async function rerender() {
  const on = document.querySelector('.view.on')?.id;
  if (on === 'v-review') await renderReview(); else if (on === 'v-set') await renderSettings(); else await renderHome();
}

// ---- 振り返り ----
let monthRef = new Date(); monthRef.setDate(1);
let rTab = 'ana', rFilter = null, rDay = null, monthEntries = [];   // rDay: 日の詳細で表示中の日(その日0時のts)
$('m-prev').onclick = () => { monthRef.setMonth(monthRef.getMonth() - 1); if (rTab === 'day') rTab = 'ana'; renderReview(); };
$('m-next').onclick = () => { monthRef.setMonth(monthRef.getMonth() + 1); if (rTab === 'day') rTab = 'ana'; renderReview(); };
$('r-seg').addEventListener('click', e => { const b = e.target.closest('[data-r]'); if (b) { rTab = b.dataset.r; if (rTab === 'ana') rFilter = null; renderReview(); $('v-review').scrollTop = 0; } });

async function renderReview() {
  const [a, b] = monthRange(monthRef), now = new Date();
  const all = await allLive();
  monthEntries = all.filter(e => e.ts >= a && e.ts < b).sort((x, y) => y.ts - x.ts);
  const isNow = now.getTime() >= a && now.getTime() < b;
  $('m-title').textContent = `${monthRef.getFullYear()}年${monthRef.getMonth() + 1}月`;
  document.querySelectorAll('#r-seg button').forEach(x => { x.classList.toggle('on', x.dataset.r === rTab); x.setAttribute('aria-selected', x.dataset.r === rTab); });
  $('r-ana').hidden = rTab !== 'ana'; $('r-list').hidden = rTab !== 'list'; $('r-day').hidden = rTab !== 'day';
  const t = C.totals(monthEntries, S.basis);
  if (rTab === 'list') return renderList(t);
  if (rTab === 'day') return renderDayView(all);

  const tb = S.budgets.total, lv = level(t.all, tb);
  const days = new Date(monthRef.getFullYear(), monthRef.getMonth() + 1, 0).getDate(), left = days - now.getDate() + 1;
  // 合計と月予算
  let sub = `${monthEntries.length}件`;
  let bud = '';
  if (tb) {
    const st = lv === 'x' ? `${yen(t.all - tb)} 超過` : lv === 'f' ? '予算ちょうど' : `残り ${yen(tb - t.all)}${isNow ? ` ・ 1日あたり ${yen((tb - t.all) / left)}` : ''}`;
    bud = `<div class="bg" style="padding-bottom:0"><div class="t"><span>月の予算 ${yen(tb)}</span><b>${pct(t.all, tb) > 999 ? '999%超' : pct(t.all, tb) + '%'} 使用</b></div>
      <div class="gauge ${lv}"><i style="width:${Math.min(100, t.all / tb * 100)}%"></i></div><div class="s ${lv}">${st}</div></div>`;
  }
  // 内訳(合計と同じ分母で割合)
  const ids = Object.keys(t.parts).sort((x, y) => t.parts[y] - t.parts[x]);
  const zero = visibleCats().filter(c => !t.parts[c.id]);
  const rows = ids.map(id => { const c = catOf(id), v = t.parts[id];
    return `<button class="rw" data-cat="${esc(id)}" style="--c:${esc(c.color)}"><span class="dot"></span><span class="nm">${esc(c.name)}</span><span class="am">${yen(v)}</span><span class="pc">${t.all > 0 && v > 0 ? pct(v, t.all) + '%' : '—'}</span></button>`; }).join('');
  const stack = t.all > 0 ? `<div class="stack" aria-hidden="true">${ids.filter(id => t.parts[id] > 0).map(id => `<i style="width:${t.parts[id] / t.all * 100}%;--c:${esc(catOf(id).color)}"></i>`).join('')}</div>` : '';
  const ref = S.basis === 'charge' && t.ref ? `<div class="ref">参考: PASMO・PayPay の残高払い ${yen(t.ref)}(チャージ時に計上済みのため合計に入れていません)</div>` : '';
  const zeroHtml = zero.length && monthEntries.length ? `<details class="zero"><summary>記録なし ${zero.length}カテゴリ</summary>${zero.map(c => esc(c.name)).join('・')}</details>` : '';
  // カテゴリ予算(いつも購入額で判定)
  const budCats = visibleCats().filter(c => S.budgets[c.id]);
  const budHtml = budCats.map(c => {
    const sp = t.buyByCat[c.id] || 0, bd = S.budgets[c.id], l = level(sp, bd);
    const st = l === 'x' ? `${yen(sp - bd)} 超過` : l === 'f' ? '予算ちょうど' : l === 'w' ? `残り ${yen(bd - sp)}(80%を超えました)` : `残り ${yen(bd - sp)}`;
    return `<div class="bg"><div class="t"><b>${esc(c.name)}</b><span class="num">購入額 ${yen(sp)} / 予算 ${yen(bd)}</span></div><div class="gauge ${l}"><i style="width:${Math.min(100, sp / bd * 100)}%"></i></div><div class="s ${l}">${st}</div></div>`;
  }).join('');
  // 残高: 現在の残高と、過去月なら月末時点を分けて出す
  const balNow = C.balances(all), balEnd = C.balances(all, b);
  const walHtml = C.wallets().map(w => `<div class="wb"><b style="text-align:left">${esc(w.name)}</b><span></span>
    <span class="k">現在の残高</span><b>${yen(balNow[w.id])}</b>
    ${isNow ? '' : `<span class="k">${monthRef.getMonth() + 1}月末の残高</span><b>${yen(balEnd[w.id])}</b>`}
    <span class="k">この月のチャージ / 残高払い</span><b style="font-weight:600">${yen(t.chargeBy[w.id] || 0)} / ${yen(t.walletUse[w.id] || 0)}</b></div>`).join('');
  const recent = monthEntries.slice(0, 3);
  // 日ごとの使用額(押すとその日の詳細へ)
  const daySum = Array(days).fill(0);
  for (const e of monthEntries) daySum[new Date(e.ts).getDate() - 1] += C.counted(e, S.basis);
  const dMax = Math.max(0, ...daySum), used = daySum.filter(v => v > 0).length;
  const today = isNow ? now.getDate() : 0;
  const dayChart = `<div class="vchart"><div class="vtop"><span>最大 ${yen(dMax)}</span><span>使った日 ${used}日</span></div>
    <div class="vbars days">${daySum.map((v, i) => `<button class="vb${i + 1 === today ? ' today' : ''}" data-day="${i + 1}" aria-label="${monthRef.getMonth() + 1}月${i + 1}日 ${yen(v)}" title="${i + 1}日 ${yen(v)}"><i style="height:${dMax > 0 && v > 0 ? Math.max(3, v / dMax * 100) : 0}%"></i></button>`).join('')}</div>
    <div class="vax">${[1, 5, 10, 15, 20, 25, days].map(d => `<span style="left:${(d - 0.5) / days * 100}%">${d}</span>`).join('')}</div></div>`;
  // 月ごとの使用額(選択中の月まで6か月。押すとその月へ)
  const months = [...Array(6)].map((_, i) => new Date(monthRef.getFullYear(), monthRef.getMonth() - 5 + i, 1));
  const mSum = months.map(m => { const [x, y] = monthRange(m); return all.filter(e => e.ts >= x && e.ts < y).reduce((s, e) => s + C.counted(e, S.basis), 0); });
  const mMax = Math.max(0, ...mSum);
  const monthChart = `<div class="vchart"><div class="vtop"><span>最大 ${yen(mMax)}</span>${tb ? `<span>月の予算 ${yen(tb)}</span>` : ''}</div>
    <div class="vbars months">${months.map((m, i) => `<button class="vb${i === 5 ? ' sel' : ''}" data-mon="${m.getFullYear()}-${m.getMonth()}" aria-label="${m.getMonth() + 1}月 ${yen(mSum[i])}"><em>${mSum[i] ? yen(mSum[i]) : ''}</em><i style="height:${mMax > 0 && mSum[i] > 0 ? Math.max(3, mSum[i] / mMax * 100) : 0}%"></i></button>`).join('')}</div>
    <div class="vax m">${months.map(m => `<span>${m.getMonth() + 1}月</span>`).join('')}</div></div>`;
  // 見なくても困らない項目はプルダウン(開く前に1行の説明)
  const pull = (id, title, desc, stat, body) => `<details class="grp" data-rg="${id}" ${openR.has(id) ? 'open' : ''}><summary><span class="gt"><b>${title}</b><span class="gd">${desc}</span></span><small>${stat}</small></summary><div>${body}</div></details>`;
  const overCats = budCats.filter(c => level(t.buyByCat[c.id] || 0, S.budgets[c.id]) === 'x').length;

  $('r-ana').innerHTML = `
    <div class="card" style="margin-top:4px">
      <div class="note" style="margin:0">${monthRef.getMonth() + 1}月の合計 ・ ${BASIS[S.basis]}</div>
      <div class="big">${yen(t.all)}</div><div class="note">${sub}</div>${bud}
    </div>
    ${budCats.filter(c => level(t.buyByCat[c.id] || 0, S.budgets[c.id]) === 'x').map(c => `<div class="alert">${esc(c.name)}が予算を ${yen((t.buyByCat[c.id] || 0) - S.budgets[c.id])} 超過</div>`).join('')}
    ${tb && t.all > tb ? `<div class="alert">今月の予算を ${yen(t.all - tb)} 超過</div>` : ''}
    <h3>日ごと <small>棒を押すとその日の内訳</small></h3>
    <div class="card">${dayChart}</div>
    <h3>月ごと <small>棒を押すとその月へ</small></h3>
    <div class="card">${monthChart}</div>
    <h3>内訳 <small>合計に占める割合</small></h3>
    <div class="card">${monthEntries.length ? stack + rows + ref + zeroHtml : '<div class="empty">この月の記録はまだありません</div>'}</div>
    <h3>くわしく</h3>
    ${budCats.length ? pull('bud', 'カテゴリ予算', 'カテゴリごとの予算の使い具合', overCats ? `<span class="x">${overCats}件 超過</span>` : `${budCats.length}件`, budHtml) : ''}
    ${walHtml ? pull('wal', '残高', 'PASMO・PayPay の残高とチャージ', C.wallets().map(w => `${esc(w.name)} ${yen(balNow[w.id])}`).join(' ・ '), walHtml) : ''}
    ${pull('basis', '集計の基準', '合計にチャージを含めるかどうか', BASIS[S.basis], `<div class="seg2 bsel" id="r-basis" role="radiogroup" aria-label="集計の基準">${Object.entries(BASIS).map(([k, v]) => `<button role="radio" aria-checked="${k === S.basis}" data-b="${k}" class="${k === S.basis ? 'on' : ''}" style="font-size:14px">${v}</button>`).join('')}</div><p class="note">${BASIS_NOTE[S.basis]}</p>`)}
    <h3>最近の記録 <small>タップで修正</small></h3>
    ${recent.map(entRow).join('') || '<div class="empty">記録はありません</div>'}
    ${monthEntries.length > 3 ? `<button class="more" data-all="1">すべて見る(${monthEntries.length}件)</button>` : ''}`;
}
const openR = new Set();
$('r-ana').addEventListener('toggle', e => { const g = e.target.dataset?.rg; if (g) e.target.open ? openR.add(g) : openR.delete(g); }, true);
$('r-ana').addEventListener('click', async e => {
  const dd = e.target.closest('[data-day]');
  if (dd) { rDay = new Date(monthRef.getFullYear(), monthRef.getMonth(), +dd.dataset.day).getTime(); rTab = 'day'; renderReview(); $('v-review').scrollTop = 0; return; }
  const mm = e.target.closest('[data-mon]');
  if (mm) { const [y, m] = mm.dataset.mon.split('-').map(Number); monthRef = new Date(y, m, 1); renderReview(); return; }
  const bb = e.target.closest('[data-b]');
  if (bb) { S.basis = bb.dataset.b; await saveS(); renderReview(); return; }
  const r = e.target.closest('[data-cat]');
  if (r) { rFilter = r.dataset.cat; rTab = 'list'; renderReview(); $('v-review').scrollTop = 0; return; }
  if (e.target.closest('[data-all]')) { rFilter = null; rTab = 'list'; renderReview(); $('v-review').scrollTop = 0; return; }
  const en = e.target.closest('.ent'); if (en) openEdit(monthEntries.find(x => x.id === en.dataset.id));
});
// ---- 日の詳細(日ごとのグラフから1階層下) ----
async function renderDayView(all) {
  const d = new Date(rDay), next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  const es = all.filter(e => e.ts >= rDay && e.ts < next).sort((x, y) => y.ts - x.ts);
  const t = C.totals(es, S.basis);
  const ids = Object.keys(t.parts).filter(id => t.parts[id] > 0).sort((x, y) => t.parts[y] - t.parts[x]);
  const max = Math.max(0, ...ids.map(id => t.parts[id]));
  const label = `${d.getMonth() + 1}月${d.getDate()}日(${'日月火水木金土'[d.getDay()]})`;
  $('r-day').innerHTML = `
    <div class="dnav"><button class="ghost" id="d-prev" aria-label="前の日">${icon('back')}</button><b>${label}</b><button class="ghost" id="d-next" aria-label="次の日">${icon('back', 'ic flip')}</button></div>
    <div class="card"><div class="note" style="margin:0">この日の合計 ・ ${BASIS[S.basis]}</div><div class="big">${yen(t.all)}</div><div class="note">${es.length}件</div></div>
    <h3>カテゴリ別 <small>この日の内訳</small></h3>
    <div class="card">${ids.length ? ids.map(id => { const c = catOf(id), v = t.parts[id];
      return `<div class="hb" style="--c:${esc(c.color)}"><div class="t"><span>${esc(c.name)}</span><b class="num">${yen(v)}</b></div><div class="bar1"><i style="width:${Math.max(2, v / max * 100)}%"></i></div></div>`; }).join('') : '<div class="empty">この日の記録はありません</div>'}
      ${S.basis === 'charge' && t.ref ? `<div class="ref">参考: 残高払い ${yen(t.ref)}(チャージ時に計上済み)</div>` : ''}</div>
    <h3>この日の明細 <small>タップで修正</small></h3>
    ${es.map(entRow).join('') || '<div class="empty">記録はありません</div>'}
    <button class="more" id="d-back">${monthRef.getMonth() + 1}月の分析に戻る</button>`;
  dayEntries = es;
}
let dayEntries = [];
$('r-day').addEventListener('click', e => {
  const id = e.target.closest('button')?.id;
  if (id === 'd-prev' || id === 'd-next') {
    const d = new Date(rDay); d.setDate(d.getDate() + (id === 'd-prev' ? -1 : 1)); rDay = d.getTime();
    monthRef = new Date(d.getFullYear(), d.getMonth(), 1); renderReview(); return;
  }
  if (id === 'd-back') { rTab = 'ana'; renderReview(); return; }
  const en = e.target.closest('.ent'); if (en) openEdit(dayEntries.find(x => x.id === en.dataset.id));
});
function entRow(e) {
  const k = kindOf(e), c = catOf(e.cat), d = new Date(e.ts);
  const nm = k === 'charge' ? `${payOf(chargeTo(e)).name}にチャージ` : (e.memo && e.cat === 'other' ? e.memo : c.name);
  const c0 = C.counted(e, S.basis);
  const note = k === 'charge' ? `${payOf(e.pay).name}から${c0 ? '' : ' ・ 合計に入れない'}` :
    C.usesWallet(e) ? `${payOf(e.pay).name}残高${c0 ? '' : ' ・ チャージ時に計上済み'}` : payOf(e.pay).name;
  const hm = `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  const amt = k === 'refund' ? '−' + yen(e.amount) : yen(e.amount);
  return `<button class="ent" data-id="${esc(e.id)}" style="--c:${esc(k === 'charge' ? CHARGE.color : c.color)}"><span class="dot"></span><span><span class="nm">${esc(nm)}</span><small>${hm} ・ ${esc(note)}${e.memo && e.cat !== 'other' ? ' ・ ' + esc(e.memo) : ''}</small></span><b class="num${c0 ? '' : ' off'}">${amt}</b></button>`;
}
function renderList(t) {
  const es = rFilter ? monthEntries.filter(e => rFilter === 'charge' ? kindOf(e) === 'charge' : e.cat === rFilter && kindOf(e) !== 'charge') : monthEntries;
  const groups = new Map();
  for (const e of es) {
    const d = new Date(e.ts), k = `${d.getMonth() + 1}/${d.getDate()}(${'日月火水木金土'[d.getDay()]})`;
    if (!groups.has(k)) groups.set(k, []); groups.get(k).push(e);
  }
  $('r-list').innerHTML = (rFilter ? `<div class="filter"><span>${esc(catOf(rFilter).name)}だけ表示</span><button id="f-clear">${icon('x')}すべて表示</button></div>` : '') +
    ([...groups].map(([k, g]) => `<div class="day-h"><span>${k}</span><span class="num">${yen(g.reduce((s, e) => s + C.counted(e, S.basis), 0))}</span></div>` + g.map(entRow).join('')).join('')
      || '<div class="empty">この月の記録はありません</div>');
}
$('r-list').addEventListener('click', e => {
  if (e.target.closest('#f-clear')) { rFilter = null; renderReview(); return; }
  const b = e.target.closest('.ent'); if (b) openEdit(monthEntries.find(x => x.id === b.dataset.id));
});

// ---- 修正シート ----
function openEdit(en) {
  if (!en) return;
  const ed = { ...en }, isCh = kindOf(en) === 'charge';
  const d = new Date(en.ts), local = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const picks = (id, list, cur) => `<div class="picks" id="${id}">${list.map(x => `<button data-id="${esc(x.id)}" class="${x.id === cur ? 'on' : ''}">${esc(x.name)}</button>`).join('')}</div>`;
  const sh = $('sheet');
  sh.innerHTML = `<div class="in" role="dialog" aria-label="記録の修正"><div class="sc">
    <h4>金額</h4><input id="e-amt" inputmode="numeric" value="${en.amount}" autocomplete="off">
    ${isCh ? `<h4>チャージ先</h4>${picks('e-to', C.wallets(), chargeTo(en))}<h4>支払い元</h4>${picks('e-pay', S.payments.filter(p => !p.transit), en.pay)}`
      : `<h4>カテゴリ</h4>${picks('e-cat', S.categories.filter(c => !c.deleted || c.id === en.cat), en.cat)}<h4>支払い方法</h4>${picks('e-pay', S.payments, en.pay)}`}
    <h4>日時</h4><input id="e-ts" type="datetime-local" value="${local}">
    <h4>メモ</h4><input id="e-memo" value="${esc(en.memo || '')}" placeholder="なくてOK" enterkeyhint="done">
    <button class="rm" id="e-del">この記録を削除</button>
  </div><div class="acts"><button id="e-cancel">キャンセル</button><button class="ok" id="e-ok">保存</button></div></div>`;
  sh.hidden = false;
  fitSheet();
  sh.querySelectorAll('.picks').forEach(p => p.onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    ed[{ 'e-cat': 'cat', 'e-pay': 'pay', 'e-to': 'to' }[p.id]] = b.dataset.id;
    p.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  });
  const close = () => { sh.hidden = true; };
  sh.onclick = e => { if (e.target === sh) close(); };
  $('e-cancel').onclick = close;
  $('e-del').onclick = async () => {
    await store.deleteEntry(en); close(); await rerender();
    toast(`${esc(entName(en))} ${yen(en.amount)} を削除`, async () => { await store.restoreEntry(en); await rerender(); return '元に戻しました'; });
  };
  $('e-ok').onclick = async () => {
    const amt = parseInt(($('e-amt').value || '').replace(/[^\d]/g, ''), 10);
    if (!(amt > 0)) { $('e-amt').focus(); return; }
    const ts = $('e-ts').value ? new Date($('e-ts').value).getTime() : en.ts;
    const memo = $('e-memo').value.trim();
    const upd = { ...ed, amount: amt, ts, ...(memo ? { memo } : { memo: undefined }) };
    if (isCh) Object.assign(upd, { kind: 'charge', cat: 'charge' });
    await store.updateEntry(upd); close(); await rerender();
    toast(`修正しました ・ ${yen(en.amount)} → ${yen(amt)}`, async () => { await store.updateEntry(en); await rerender(); return '修正前に戻しました'; });
  };
}
const entName = e => kindOf(e) === 'charge' ? `${payOf(chargeTo(e)).name}チャージ` : catOf(e.cat).name;
// キーボードが出ても保存ボタンが隠れないよう、見えている高さに合わせる
function fitSheet() {
  const vv = window.visualViewport, sh = $('sheet');
  if (!vv || sh.hidden) return;
  sh.style.top = vv.offsetTop + 'px'; sh.style.height = vv.height + 'px'; sh.style.bottom = 'auto';
}
window.visualViewport?.addEventListener('resize', fitSheet);
window.visualViewport?.addEventListener('scroll', fitSheet);

// ---- 設定 ----
const numIn = v => v ? String(v) : '';
const parseYen = s => { const n = parseInt(String(s).replace(/[^\d]/g, ''), 10); return n > 0 ? n : undefined; };
const openGrp = new Set();
async function renderSettings() {
  const bal = C.balances(await allLive());
  const DESC = { bud: '月とカテゴリごとの使っていい額', cat: '名前・色・入力画面に出すか、残高の調整', geo: '支払った場所を残すか', sync: '試作データの書き出し・テストデータ・削除', pp: 'PayPay の取引履歴の取り込み', about: '試作版について' };
  const grp = (id, title, sum, body) => `<details class="grp" data-g="${id}" ${openGrp.has(id) ? 'open' : ''}><summary><span class="gt"><b>${title}</b><span class="gd">${DESC[id]}</span></span><small>${sum}</small></summary><div>${body}</div></details>`;
  const nBud = visibleCats().filter(c => S.budgets[c.id]).length;
  $('s-body').innerHTML = [
    grp('bud', '予算', S.budgets.total ? `月 ${yen(S.budgets.total)}${nBud ? ` ・ ${nBud}カテゴリ` : ''}` : '未設定',
      `<label class="row"><span>月の予算</span><input id="b-total" inputmode="numeric" placeholder="なし" value="${numIn(S.budgets.total)}"></label>` +
      visibleCats().map(c => `<label class="row"><span>${esc(c.name)}</span><input data-b="${esc(c.id)}" inputmode="numeric" placeholder="なし" value="${numIn(S.budgets[c.id])}"></label>`).join('') +
      `<p class="note">空欄なら予算なし。80%で注意、超えると「〇円超過」と文字でも出します。カテゴリ予算は集計の基準にかかわらず購入額で判定します。</p>`),
    grp('cat', 'カテゴリ・支払い方法', `${visibleCats().length}カテゴリ ・ ${S.payments.length}種類`,
      S.categories.map((c, i) => c.deleted ? '' : `<div class="row"><input type="color" data-ci="${i}" value="${esc(c.color)}" aria-label="${esc(c.name)}の色"><input class="nm" data-cn="${i}" value="${esc(c.name)}" aria-label="カテゴリ名"><input type="checkbox" class="sw" data-ch="${i}" ${c.hidden ? '' : 'checked'} aria-label="${esc(c.name)}を入力画面に出す"></div>`).join('') +
      `<p class="note">右のスイッチで入力画面に出すかを切り替えます。並び替え・追加・削除は公開版の機能を試作では省いています。</p>` +
      `<h3 style="margin:14px 0 4px">支払い方法</h3>` +
      S.payments.map((p, i) => `<div class="row"><input class="nm" data-pn="${i}" value="${esc(p.name)}" aria-label="支払い方法の名前"><label class="mini"><input type="checkbox" class="sw" data-pt="${i}" ${p.transit ? 'checked' : ''}>残高あり</label></div>`).join('') +
      C.wallets().map(w => `<label class="row"><span>${esc(w.name)}の今の残高</span><input data-wb="${esc(w.id)}" inputmode="numeric" value="${bal[w.id]}"></label>`).join('') +
      `<p class="note">「今の残高」を入れると開始残高を逆算して合わせます。これは残高の調整で、支出やチャージの記録にはなりません。</p>`),
    grp('geo', '記録と位置情報', S.geo ? '位置情報: オン(試作では取得しない)' : '位置情報: オフ',
      `<label class="row"><span>位置情報も記録</span><input type="checkbox" class="sw" id="s-geo" ${S.geo ? 'checked' : ''}></label>
      <p class="note"><b>用途</b>: 明細から「どこで払ったか」を地図で見返すためだけに使います。<br><b>保存先</b>: この端末の記録の中。<br><b>同期</b>: 同期をオンにすると記録と一緒に自分のアカウントにだけ送られます。</p>
      <p class="note">アプリでオンにしても、iPhone の設定で許可していなければ取れません(端末の許可とは別です)。<b>この試作では、オンにしても実際の位置は取得しません。</b></p>`),
    grp('sync', '同期・バックアップ', '未接続(試作)',
      `<p class="note" style="margin-top:0">この試作は同期に接続していません。記録はこの端末の試作用の保存先(${esc(store.kind)})だけにあり、公開版の記録とは混ざりません。</p>
      <button class="sub" id="x-copy">試作データをコピー(JSON)</button>
      <button class="sub" id="x-sample">仕様書 第4節のテストデータを入れる</button>
      <button class="sub danger" id="x-clear">試作データをすべて消す</button>`),
    grp('pp', 'PayPay明細', '試作では無効',
      `<p class="note" style="margin-top:0">CSV の取り込みは公開版の機能です。この試作では接続していません。</p>`),
    grp('about', 'アプリ情報', '試作版',
      `<p class="note" style="margin-top:0">ポチ家計簿 改善試作(公開版 ver 1.8.x とは別物)。集計の基準: ${BASIS[S.basis]}。</p>`),
  ].join('');
}
$('s-body').addEventListener('toggle', e => { const g = e.target.dataset?.g; if (g) e.target.open ? openGrp.add(g) : openGrp.delete(g); }, true);
$('s-body').addEventListener('change', async e => {
  const t = e.target, d = t.dataset;
  if (t.id === 'b-total') S.budgets.total = parseYen(t.value);
  else if (d.b) S.budgets[d.b] = parseYen(t.value);
  else if (d.ci) S.categories[d.ci].color = t.value;
  else if (d.cn) S.categories[d.cn].name = t.value.trim() || S.categories[d.cn].name;
  else if (d.ch) { if (!t.checked && visibleCats().length <= 1) { t.checked = true; return toast('カテゴリは1つ以上出してください'); } S.categories[d.ch].hidden = !t.checked; }
  else if (d.pn) S.payments[d.pn].name = t.value.trim() || S.payments[d.pn].name;
  else if (d.pt) S.payments[d.pt].transit = t.checked;
  else if (t.id === 's-geo') S.geo = t.checked;
  else if (d.wb) {
    const v = parseInt(String(t.value).replace(/[^\d-]/g, ''), 10) || 0;
    S.walletStart = { ...S.walletStart, [d.wb]: v - C.walletNet(await allLive(), d.wb) };
    await saveS(); toast(`${esc(payOf(d.wb).name)}の残高を ${yen(v)} に合わせました`); return;
  } else return;
  await saveS(); renderSettings();
  if (t.id === 'b-total' || d.b) toast('予算を保存しました');
});
$('s-body').addEventListener('click', async e => {
  const id = e.target.closest('button')?.id;
  if (id === 'x-copy') {
    const data = { app: 'kakeibo', version: 1, proto: true, exportedAt: new Date().toISOString(), settings: S, entries: await store.allEntries() };
    try { await navigator.clipboard.writeText(JSON.stringify(data)); toast('コピーしました'); } catch { toast('コピーできませんでした'); }
  }
  if (id === 'x-sample') {
    await store.clearAll();
    S = { ...structuredClone(DEFAULTS), basis: S.basis, budgets: { total: 2000, food: 800 } };
    await saveS();
    const base = Date.now() - 3 * 60000;
    await store.addEntry({ ts: base, amount: 580, kind: 'expense', cat: 'food', pay: 'cash' });
    await store.addEntry({ ts: base + 60000, amount: 1000, kind: 'charge', cat: 'charge', pay: 'card', to: 'ic' });
    await store.addEntry({ ts: base + 120000, amount: 300, kind: 'expense', cat: 'food', pay: 'ic' });
    renderSettings(); toast('テストデータ(3件・月予算2,000円・食費予算800円)を入れました');
  }
  if (id === 'x-clear') {
    const b = e.target.closest('button');
    if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'もう一度押すと消します'; setTimeout(() => { b.dataset.sure = ''; b.textContent = '試作データをすべて消す'; }, 4000); return; }
    await store.clearAll(); S = structuredClone(DEFAULTS); await saveS(); renderSettings(); toast('試作データを消しました');
  }
});

// ---- 起動 ----
await renderHome();
const h = location.hash.slice(1);
if (h === 'review' || h === 'set') show(h);
window.__kbReady = true;

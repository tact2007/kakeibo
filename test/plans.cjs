// 予定(試験中)の P0 確認。1.14.0(new)と 1.13.0(old)を同じ場所から配信し、Supabase は偽物(テスト内の共有メモリ)で置き換える。
//   準備: /tmp/srv/new → このリポジトリ、/tmp/srv/old → 1.13.0 の作業ツリー、cd /tmp/srv && python3 -m http.server 8820
//   実行: node test/plans.cjs
// 端末 = ブラウザのコンテキスト(記録は端末ごと)。同じ端末で new と old を開くと同じ IndexedDB を使う(旧版に戻した状態)。
const { chromium } = require('playwright'); const assert = require('assert'); const fs = require('fs');
const BASE = process.env.BASE || 'http://localhost:8820';
const R = []; const check = async (n, f) => { try { await f(); R.push(['PASS', n]); } catch (e) { R.push(['FAIL', n, e.message.split('\n')[0]]); } };
const at = s => new Date(s + '+09:00');
// ---- 偽の Supabase(サーバー側の表)。端末ごとに offline にできる ----
const DB = { entries: new Map(), settings: null, plans: new Map() };
const FAKE = `(() => {
  const call = (...a) => window.__sb(...a);
  class Q { constructor(t) { this.t = t; this.f = {}; }
    select() { this.op = 'select'; return this; } gt(c, v) { this.f.gt = v; return this; } order() { return this; }
    range(a, b) { this.f.range = [a, b]; return this; } maybeSingle() { this.f.single = true; return this; }
    upsert(rows) { this.op = 'upsert'; this.rows = rows; return this; }
    then(ok, ng) { return call(this.t, this.op, JSON.stringify({ f: this.f, rows: this.rows })).then(r => JSON.parse(r)).then(ok, ng); } }
  window.supabase = { createClient: () => ({
    auth: { storageKey: 'sb-fake', getSession: async () => ({ data: { session: JSON.parse(localStorage.getItem('sb-fake') || 'null') } }),
      onAuthStateChange() {}, signOut: async () => ({}) },
    from: t => new Q(t) }) };
})();`;
async function device(b, name, opts = {}) {
  const ctx = await b.newContext({ viewport: { width: 375, height: 667 }, timezoneId: 'Asia/Tokyo', serviceWorkers: 'block' });
  const d = { ctx, name, offline: false, errs: [] };
  await ctx.exposeFunction('__sb', async (t, op, a) => {
    if (d.offline) return JSON.stringify({ error: { message: 'offline' } });
    a = JSON.parse(a);
    if (t === 'plans' && opts.noPlansTable) return JSON.stringify({ error: { message: 'Could not find the table public.plans', code: 'PGRST205' } });
    if (op === 'upsert') {
      if (t === 'settings') DB.settings = a.rows; else for (const r of a.rows) DB[t].set(r.id, JSON.parse(JSON.stringify(r)));
      return JSON.stringify({ data: null, error: null });
    }
    if (t === 'settings') return JSON.stringify({ data: DB.settings, error: null });
    const rows = [...DB[t].values()].filter(r => r.updated_at > (a.f.gt ?? -Infinity)).sort((x, y) => x.updated_at - y.updated_at);
    const [s, e] = a.f.range || [0, 999];
    return JSON.stringify({ data: rows.slice(s, e + 1).map(r => ({ data: r.data, updated_at: r.updated_at })), error: null });
  });
  await ctx.route(/vendor\/supabase-[\d.]+\.js$/, r => r.fulfill({ contentType: 'text/javascript', body: FAKE }));
  await ctx.addInitScript(() => { try { Object.defineProperty(Navigator.prototype, 'canShare', { value: undefined, configurable: true }); } catch {} });
  await ctx.addInitScript(([on]) => {
    if (!localStorage.getItem('sb-fake')) localStorage.setItem('sb-fake', JSON.stringify({ user: { id: 'u1', email: 'me@example.com' } }));
    if (on && localStorage.getItem('kb.plans') === null) localStorage.setItem('kb.plans', '1');
  }, [opts.plans !== false]);
  d.open = async (ver, time) => {
    if (d.p) await d.p.close();
    const p = d.p = await ctx.newPage(); p.on('pageerror', e => d.errs.push(`${name}/${ver}: ${e.message}`));
    await p.clock.setFixedTime(at(time)); await p.goto(`${BASE}/${ver}/`); await p.waitForFunction(() => window.__kbReady);
    await p.waitForTimeout(300); return p;
  };
  return d;
}
const T = async (p, s) => (await p.textContent(s)).replace(/\s+/g, '');
const wait = p => p.waitForTimeout(300);
const grp = async (p, g) => { if (!(await p.$eval(`details[data-g=${g}]`, e => e.open))) await p.click(`details[data-g=${g}] summary`); };
const home = async p => { await p.click('#tabs [data-v=home]'); await wait(p); };
async function rec(p, cat, digits, pay, off) {
  await home(p); await p.click(`.cat[data-id=${cat}]`);
  if (off !== undefined) { await p.click('#a-day'); await p.click('#a-day');
    if (!(await p.$(`#sheet [data-off="${off}"]`))) await p.click('#sheet [data-pm="' + (off < 0 ? 1 : -1) + '"]');
    await p.click(`#sheet [data-off="${off}"]`); }
  for (const k of digits) await p.click(`#pad [data-k="${k}"]`); await p.click('#a-next'); await p.click(`.pay[data-id=${pay}]`); await wait(p);
}
const sum = async p => { await home(p); const s = await T(p, '#sum'); return { month: (s.match(/今月¥([\d,]+)/) || [])[1], today: (s.match(/今日¥([\d,]+)/) || [])[1] }; };
const idb = (p, what) => p.evaluate(async what => {
  const r = indexedDB.open('kakeibo'); await new Promise(o => r.onsuccess = o); const db = r.result;
  const get = (st, k) => new Promise(o => { const q = k ? db.transaction(st).objectStore(st).get(k) : db.transaction(st).objectStore(st).getAll(); q.onsuccess = () => o(q.result); });
  return what === 'plans' ? (await get('kv', 'plans')) || [] : (await get('entries')).filter(e => !e.deleted);
}, what);
const sync = async p => { await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); await p.waitForTimeout(600); };
const monthTot = async p => { await p.click('#tabs [data-v=review]'); await wait(p); await p.click('[data-cmode=month]'); await wait(p); await p.click('#r-head [data-rb=spend]'); await wait(p); const v = await T(p, '.mtot'); await p.click('[data-cmode=day]'); return (v.match(/¥([\d,]+)/) || [])[1]; };

(async () => {
  const b = await chromium.launch();
  const A = await device(b, 'A'), B = await device(b, 'B'), O = await device(b, 'O', { plans: false });
  // ---- 1. 予定の保存場所と同期 ----
  let p = await A.open('new', '2026-12-20T12:00:00');
  await rec(p, 'food', '580', 'cash'); await rec(p, 'food', '100', 'cash', -5);
  await check('予定は entries に入らず kv の plans にだけ保存', async () => {
    const es = await idb(p), ps = await idb(p, 'plans');
    assert.equal(es.length, 1); assert.equal(ps.length, 1); assert.equal(ps[0].status, 'plan'); assert.equal(ps[0].amount, 100); });
  await check('サーバー: plans 表に予定、entries 表には実績だけ', async () => {
    assert.equal(DB.entries.size, 1); assert.equal(DB.plans.size, 1); assert.equal([...DB.plans.values()][0].data.status, 'plan'); });
  await check('予定を入れても今日580・今月580のまま', async () => { const s = await sum(p); assert.equal(s.today, '580'); assert.equal(s.month, '580'); });
  const planId = (await idb(p, 'plans'))[0].id;
  let q = await B.open('new', '2026-12-20T12:30:00');
  await check('端末B(新版)に同じ id の予定が届く・実績は1件', async () => {
    const ps = await idb(q, 'plans'); assert.equal(ps.length, 1); assert.equal(ps[0].id, planId); assert.equal((await idb(q)).length, 1);
    await q.click('#tabs [data-v=review]'); await wait(q); await q.click('[data-cmode=month]'); await wait(q); assert.match(await T(q, '#r-plans'), /食費予定12\/25/); });
  let o = await O.open('old', '2026-12-20T12:40:00');
  await check('端末O(1.13.0)には予定が届かない: 今日580・今月580・明細1件', async () => {
    const s = await sum(o); assert.equal(s.today, '580'); assert.equal(s.month, '580'); assert.equal((await idb(o)).length, 1); });
  // ---- 2. 同じ端末で旧版に戻す ----
  p = await A.open('old', '2026-12-20T13:00:00');
  await check('同じ端末で1.13.0に戻しても予定は実績に混ざらない(今日580・今月580)', async () => { const s = await sum(p); assert.equal(s.today, '580'); assert.equal(s.month, '580'); });
  await rec(p, 'misc', '50', 'cash');
  p = await A.open('new', '2026-12-20T13:10:00');
  await check('旧版で記録したあと新版に戻っても予定は残る', async () => { assert.equal((await idb(p, 'plans')).filter(x => x.status === 'plan').length, 1); const s = await sum(p); assert.equal(s.today, '630'); });
  // ---- 3. バックアップ ----
  await p.click('#tabs [data-v=set]'); await grp(p, 'bk');
  const [dl] = await Promise.all([p.waitForEvent('download'), p.click('#x-dl')]);
  const bk = JSON.parse(fs.readFileSync(await dl.path(), 'utf8')); fs.writeFileSync('/tmp/kb-new-backup.json', JSON.stringify(bk));
  await check('書き出し: 予定は plans 配列に別で、entries は実績だけ', async () => {
    assert.equal(bk.plans.length, 1); assert(bk.entries.every(e => e.id !== planId)); assert.equal(bk.entries.filter(e => !e.deleted).length, 2); });
  const F = await device(b, 'F', { plans: false }); const f = await F.open('old', '2026-12-20T13:20:00');
  F.offline = true;
  await f.click('#tabs [data-v=set]'); await grp(f, 'bk'); await f.setInputFiles('#x-in', '/tmp/kb-new-backup.json'); await wait(f);
  await check('新版のバックアップを1.13.0で読み込んでも予定は読まない(今日630・今月630・明細2件)', async () => {
    const s = await sum(f); assert.equal(s.today, '630'); assert.equal(s.month, '630'); assert.equal((await idb(f)).length, 2); });
  const G = await device(b, 'G'); G.offline = true; const g = await G.open('new', '2026-12-20T13:30:00');
  await g.click('#tabs [data-v=set]'); await grp(g, 'bk'); await g.setInputFiles('#x-in', '/tmp/kb-new-backup.json'); await wait(g);
  await check('新→新: 予定も戻る(予定1件・実績は630のまま)', async () => {
    assert.match(await T(g, '#toast'), /予定1件/); assert.equal((await idb(g, 'plans')).length, 1); const s = await sum(g); assert.equal(s.today, '630'); });
  // 旧→新: 旧版の書き出しを新版で読み込む
  await f.click('#tabs [data-v=set]'); await grp(f, 'bk');
  const [dl2] = await Promise.all([f.waitForEvent('download'), f.click('#x-dl')]); const oldBk = JSON.parse(fs.readFileSync(await dl2.path(), 'utf8'));
  await check('1.13.0の書き出しには予定がない', async () => assert(!oldBk.plans));
  fs.writeFileSync('/tmp/kb-old-backup.json', JSON.stringify(oldBk));
  await g.click('#tabs [data-v=set]'); await grp(g, 'bk'); await g.setInputFiles('#x-in', '/tmp/kb-old-backup.json'); await wait(g);
  await check('旧→新: 実績は変わらず予定も残る', async () => { const s = await sum(g); assert.equal(s.today, '630'); assert.equal((await idb(g, 'plans')).filter(x => x.status === 'plan').length, 1); });
  // 印なしの未来行(旧試作・CSV・手作りのバックアップ)
  const fut = { ...oldBk, entries: [...oldBk.entries, { id: 'legacy-fut', ts: at('2026-12-25T12:00:00').getTime(), amount: 100, cat: 'food', pay: 'cash', kind: 'expense', createdAt: 1, updatedAt: 1, deleted: false }] };
  fs.writeFileSync('/tmp/kb-fut.json', JSON.stringify(fut));
  await g.click('#tabs [data-v=set]'); await grp(g, 'bk'); await g.setInputFiles('#x-in', '/tmp/kb-fut.json'); await wait(g);
  await check('印なしの未来日の記録: 原本はそのまま(実績1件として残す)・今日には入れない・振り返りに別表示', async () => {
    assert((await idb(g)).some(e => e.id === 'legacy-fut')); const s = await sum(g); assert.equal(s.today, '630');
    await g.click('#tabs [data-v=review]'); await wait(g); assert(await g.isVisible('#r-fut')); assert.match(await T(g, '#r-fut'), /今日より先の日付の記録.*食費/); });
  // ---- 4. 未来日の扱い ----
  await check('予定オフの端末は未来日を選べない(1.13.0と同じ)', async () => {
    const H = await device(b, 'H', { plans: false }); H.offline = true; const h = await H.open('new', '2026-12-20T14:00:00');
    await h.click('.cat[data-id=food]'); await h.click('#a-day'); await h.click('#a-day');
    assert(await h.$eval('#sheet [data-off="-1"]', e => e.disabled)); assert(await h.$eval('#sheet [data-pm="1"]', e => e.disabled)); await H.ctx.close(); });
  await check('予定オン: 実績の修正では未来日に変えられない', async () => {
    p = await A.open('new', '2026-12-20T14:10:00'); await p.click('#tabs [data-v=review]'); await wait(p);
    await p.click('#r-sel .ent:has-text("雑費")'); await p.fill('#e-ts', '2026-12-26T12:00'); await p.click('#e-ok'); await wait(p);
    assert.match(await T(p, '#toast'), /今日より先の日付には変えられません/); await p.click('#e-cancel'); });
  await check('予定日より前は「支払い済み」が押せない', async () => {
    await p.click('[data-cmode=month]'); await wait(p); await p.click('#r-plans [data-plan]'); assert(!(await p.$('#p-done'))); await p.click('#p-cancel'); });
  // ---- 5. 確定: 2台で同時に ----
  p = await A.open('new', '2026-12-25T10:00:00'); q = await B.open('new', '2026-12-25T10:00:00');
  await check('予定日: 入力画面に「本日予定 1件 ¥100」', async () => assert.match(await T(p, '#plan-bar'), /本日予定1件¥100/));
  A.offline = true; B.offline = true;   // 2台とも相手の確定を知らないまま確定する
  for (const x of [p, q]) { await x.click('#plan-bar'); await wait(x); await x.click('#r-plans [data-plan]'); await x.waitForSelector('#p-done'); }
  await check('確定ボタンに支払日が出る(本日予定は今日)', async () => assert.match(await T(p, '#p-done'), /12\/25に支払い済みにする（¥100）/));
  await p.evaluate(() => { const b = document.getElementById('p-done'); b.click(); b.click(); b.click(); }); await q.click('#p-done'); await wait(p);
  A.offline = false; B.offline = false; await sync(p); await sync(q); await sync(p); await sync(q);
  const food100 = async x => (await idb(x)).filter(e => e.cat === 'food' && e.amount === 100 && e.id !== 'legacy-fut').length;
  await check('2台で同時に確定しても実績は1件(サーバー・両端末)', async () => {
    assert.equal([...DB.entries.values()].filter(r => !r.data.deleted && r.data.cat === 'food' && r.data.amount === 100).length, 1);
    assert.equal(await food100(p), 1); assert.equal(await food100(q), 1);
    assert.equal((await idb(p, 'plans')).find(x => x.id === planId).status, 'done'); assert.equal(DB.plans.get(planId).data.status, 'done'); });
  await check('確定後: 今日100・今月730(580+50+100)', async () => { const s = await sum(p); assert.equal(s.today, '100'); assert.equal(s.month, '730'); });
  o = await O.open('old', '2026-12-25T10:30:00');
  await check('1.13.0の端末には確定後の実績1件だけ届く(今月730)', async () => { const s = await sum(o); assert.equal(s.month, '730'); });
  // ---- 6. 確定 対 延期(行き違い) ----
  await rec(p, 'daily', '300', 'cash', -3);   // 12/28 の予定
  await sync(q);
  const p2 = (await idb(p, 'plans')).find(x => x.amount === 300).id;
  p = await A.open('new', '2026-12-28T09:00:00'); q = await B.open('new', '2026-12-28T09:00:00');
  B.offline = true;
  await p.click('#plan-bar'); await wait(p); await p.click(`#r-plans [data-plan="${p2}"]`); await p.click('#p-done'); await wait(p);   // A: 確定(サーバーへ)
  await q.click('#plan-bar'); await wait(q); await q.click(`#r-plans [data-plan="${p2}"]`); await q.fill('#p-date', '2027-01-05'); await q.click('#p-ok'); await wait(q);   // B: 知らずに延期
  B.offline = false; await sync(q); await sync(p); await sync(q);
  await check('確定と延期が行き違っても確定が残る(延期で実績が消えない・予定に戻らない)', async () => {
    assert.equal(DB.plans.get(p2).data.status, 'done'); assert.equal((await idb(p, 'plans')).find(x => x.id === p2).status, 'done');
    assert.equal((await idb(q, 'plans')).find(x => x.id === p2).status, 'done'); assert.equal((await idb(q)).filter(e => e.id === p2).length, 1); });
  await check('行き違いは黙って捨てずにお知らせ', async () => assert.match(await T(p, '#toast') + await T(q, '#toast'), /別の端末で支払い済みでした|ほかの端末で確定・取消済み/));
  // ---- 7. 確定の取り消し・前月以前の未確認・紐付け ----
  await rec(p, 'social', '700', 'cash', -1);   // 12/29 の予定
  p = await A.open('new', '2027-01-02T09:00:00');
  const p3 = (await idb(p, 'plans')).find(x => x.amount === 700).id;
  await check('前月以前の未確認は畳んで別に出し、自動で実績にしない', async () => {
    assert.match(await T(p, '#plan-bar'), /未確認1件/); await p.click('#plan-bar'); await wait(p);
    assert.match(await T(p, '#r-plans'), /前月以前の未確認1件/); assert.equal((await idb(p)).filter(e => e.amount === 700).length, 0); });
  await check('未確認の確定では支払日を 予定日/今日/別の日 から選べ、確定前に日付が出る', async () => {
    await p.click('#r-plans summary'); await p.click(`#r-plans [data-plan="${p3}"]`); await p.waitForSelector('#p-done');
    assert.match(await T(p, '#p-done'), /12\/29に支払い済み/); await p.click('#p-when [data-w=today]'); assert.match(await T(p, '#p-done'), /1\/2に支払い済み/);
    await p.click('#p-when [data-w=other]'); await p.fill('#p-when-d', '2026-12-31'); await p.dispatchEvent('#p-when-d', 'change'); assert.match(await T(p, '#p-done'), /12\/31に支払い済み/);
    await p.click('#p-done'); await wait(p);
    const e = (await idb(p)).find(x => x.id === p3); assert.equal(new Date(e.ts).getDate(), 31); });
  await check('確定の取り消し: 実績が消え予定に戻る', async () => {
    await p.click('#toast .und'); await wait(p); assert.equal((await idb(p)).filter(x => x.id === p3).length, 0); assert.equal((await idb(p, 'plans')).find(x => x.id === p3).status, 'plan'); });
  await check('通常入力と同じ予定は「予定と紐付ける」で実績1件のまま確定', async () => {
    await rec(p, 'social', '700', 'cash'); assert.match(await T(p, '#toast'), /予定と同じかも/); await p.click('#toast .act'); await wait(p);
    assert.equal((await idb(p)).filter(e => e.amount === 700).length, 1); assert.equal((await idb(p, 'plans')).find(x => x.id === p3).status, 'done'); });
  // ---- 8. PayPay CSV ----
  p = await A.open('new', '2027-01-05T12:00:00');
  await rec(p, 'misc', '450', 'paypay', -1);   // 1/6 PayPay 450 の予定
  p = await A.open('new', '2027-01-06T20:00:00');
  const csv = '\ufeff取引日,出金金額（円）,入金金額（円）,海外出金金額,通貨,変換レート（円）,利用国,取引内容,取引先,取引方法,支払い区分,利用者,取引番号\n' +
    '2027/01/06 10:00:00,450,-,-,-,-,-,支払い,セブンイレブン,PayPay残高,-,-,Z1\n2027/01/09 10:00:00,800,-,-,-,-,-,支払い,ローソン,PayPay残高,-,-,Z2\n';
  fs.writeFileSync('/tmp/kb-pp.csv', csv);
  await p.click('#tabs [data-v=set]'); await grp(p, 'pp'); await p.setInputFiles('#i-file', '/tmp/kb-pp.csv'); await wait(p);
  await check('CSV: 予定は「手入力済み」と見なさない(同日同額でもチェックあり)', async () => {
    const r0 = await p.$eval('#i-list .irow:has-text("セブンイレブン")', e => ({ off: e.classList.contains('off'), t: e.textContent })); assert(!r0.off, r0.t); assert(!/手で入力済み/.test(r0.t)); });
  await check('CSV: 今日より先の日付の明細はチェックを外して理由を出す', async () => {
    const r1 = await p.$eval('#i-list .irow:has-text("ローソン")', e => ({ off: e.classList.contains('off'), t: e.textContent })); assert(r1.off); assert.match(r1.t, /今日より先の日付/); });
  await p.click('#i-save'); await wait(p);
  await check('CSV取り込みで予定は消えない', async () => assert.equal((await idb(p, 'plans')).find(x => x.amount === 450).status, 'plan'));
  await check('予定を取り込んだ実績と紐付けると実績1件・予定は確定', async () => {
    await p.click('#tabs [data-v=review]'); await wait(p); await p.click('#r-plans [data-plan]'); await p.waitForSelector('#p-link');
    await p.click('#p-link [data-link]'); await wait(p);
    assert.equal((await idb(p)).filter(e => e.amount === 450).length, 1); assert.equal((await idb(p, 'plans')).find(x => x.amount === 450).status, 'done'); });
  await check('同じCSVをもう一度取り込んでも増えない', async () => {
    await p.click('#tabs [data-v=set]'); await grp(p, 'pp'); await p.setInputFiles('#i-file', '/tmp/kb-pp.csv'); await wait(p);
    const on = await p.$$eval('#i-list .irow:not(.off)', es => es.length); assert.equal(on, 0); await p.click('#i-back'); });
  // ---- 9. plans 表が無いとき ----
  await check('plans 表が無くても実績の同期は止まらず、設定に案内が出る', async () => {
    const N = await device(b, 'N', { noPlansTable: true }); const n = await N.open('new', '2027-01-06T21:00:00');
    await rec(n, 'food', '123', 'cash', -1); await sync(n);
    assert([...DB.entries.values()].some(r => r.data.amount === 123) === false);
    await rec(n, 'food', '124', 'cash'); await sync(n); assert([...DB.entries.values()].some(r => r.data.amount === 124));
    assert.doesNotMatch(await T(n, '#sum'), /未送信/);
    await n.click('#tabs [data-v=set]'); await grp(n, 'plan'); assert.match(await T(n, '#pl-state'), /plans表がありません/); await N.ctx.close(); });
  await check('JSエラーなし', async () => assert.equal([A, B, O, F, G].flatMap(d => d.errs).length, 0, [A, B, O, F, G].flatMap(d => d.errs).join(' / ')));
  await b.close(); R.forEach(r => console.log(r.join(' | '))); console.log(`${R.filter(r => r[0] === 'PASS').length}/${R.length} PASS`);
})();

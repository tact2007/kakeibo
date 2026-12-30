// 交通系IC の CSV 取り込みの画面テスト。
//   準備: リポジトリの場所で python3 -m http.server 8830   実行: node test/ic-import.cjs   (SHOTS=フォルダ で画面を保存)
const { chromium } = require('playwright'); const assert = require('assert');
const BASE = process.env.BASE || 'http://localhost:8830/', SHOTS = process.env.SHOTS;
const R = []; const check = async (n, f) => { try { await f(); R.push(['PASS', n]); } catch (e) { R.push(['FAIL', n, e.message.split('\n').slice(0, 6).join(' ')]); } };
const at = (d, h = 20) => new Date(`2026-12-${d}T${h}:00:00+09:00`).getTime();
const H = 'Card Name,ID,Date,Company Name,Title,Value,In Value,Out Value,Balance Value,In Station,Out Station,Memo\n';
const D22 = `交通系カード,2,2026/12/22,見本鉄道,運賃,¥150,,150,850,渋谷,新宿,
交通系カード,1,2026/12/22,,チャージ,"+¥1,000",1000,,1000,渋谷,,\n`;
const D23 = `交通系カード,3,2026/12/23,見本鉄道,運賃,¥300,,300,550,新宿,横浜,\n`;
const CSV1 = H + D23 + D22, CSV2 = H + `交通系カード,4,2026/12/23,,支払,¥120,,120,430,,,\n` + D23 + D22;
const seed = [{ id: 'm1', ts: at(23), amount: 200, kind: 'expense', cat: 'transport', pay: 'ic' }, { id: 'm2', ts: at(22), amount: 150, kind: 'expense', cat: 'transport', pay: 'ic' },
  { id: 'm3', ts: at(24), amount: 100, kind: 'expense', cat: 'misc', pay: 'ic' }, { id: 'm4', ts: at(23), amount: 580, kind: 'expense', cat: 'food', pay: 'cash' }].map(e => ({ createdAt: 1, updatedAt: 1, deleted: false, ...e }));
(async () => {
  const b = await chromium.launch(), errs = [];
  for (const [w, h] of [[375, 667], [375, 812]]) {
    const ctx = await b.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, timezoneId: 'Asia/Tokyo', serviceWorkers: 'block' });
    const p = await ctx.newPage(); p.on('pageerror', e => errs.push(e.message));
    await p.clock.setFixedTime(new Date(at(25))); await p.goto(BASE); await p.waitForFunction(() => window.__kbReady);
    const wait = () => p.waitForTimeout(300), T = async s => (await p.textContent(s)).replace(/\s+/g, '');
    const file = async (sel, name, text) => { await p.click('#tabs [data-v=set]'); await wait(); await p.setInputFiles(sel, { name, mimeType: 'text/csv', buffer: Buffer.from(text) }); await wait(); };
    const live = () => p.evaluate(async () => { const r = indexedDB.open('kakeibo'); await new Promise(o => r.onsuccess = o); return new Promise(o => { const q = r.result.transaction('entries').objectStore('entries').getAll(); q.onsuccess = () => o(q.result.filter(e => !e.deleted)); }); });
    const bal = async () => { await p.click('#tabs [data-v=home]'); await wait(); return (await T('#icbal')).match(/PASMO([−¥\d,]+)/)[1]; };
    const day = async (d, k = 'expense') => (await live()).filter(e => e.pay === 'ic' && e.kind === k && new Date(e.ts).getDate() === d).reduce((s, e) => s + e.amount, 0);
    const shot = n => SHOTS && p.screenshot({ path: `${SHOTS}/${w}x${h}-${n}.png` });
    const ck = (n, f) => check(`${w}x${h} ${n}`, f);
    await file('#x-in', 'a.json', JSON.stringify({ app: 'kakeibo', entries: seed }));
    const before = await bal();
    await file('#ic-file', 'a.csv', CSV1); await shot('1-import');
    await ck('差額100円だけ・同額はチェックなし・チャージは追加', async () => {
      assert.equal(await p.textContent('#i-save'), '2件を保存（支出 ¥1,000）');
      const rows = await p.$$eval('.irow', x => x.map(r => [r.classList.contains('off'), r.querySelector(':scope > b').textContent, r.querySelector('.why')?.textContent || '']));
      assert.deepEqual(rows, [[false, '¥100', '差額だけ記録（明細 ¥300 − 入力済み ¥200）'], [true, '¥150', '同じ日・同じ金額を入力済み'], [false, '+¥1,000', '']]);
      assert.match(await T('#i-list'), /利用CSV¥300・入力済み¥200/); assert.match(await T('#i-info'), /CSVの残高¥550（12\/23）に合わせます/); });
    await p.click('#i-save'); await wait(); await shot('2-saved');
    await ck('保存後: 23日の合計は300円、残高は CSV の550円から24日の100円を引いた450円', async () => { assert.equal(await day(23), 300); assert.equal(await day(22), 150); assert.equal(await bal(), '¥450'); });
    await file('#ic-file', 'a.csv', CSV1);
    await ck('同じ CSV をもう一度: 新しい明細なし', async () => { assert.equal((await p.$$('.irow:not(.off)')).length, 0); assert.match(await T('#i-info'), /取り込み済み2件/); });
    await p.click('#i-back'); await file('#ic-file', 'b.csv', CSV2);
    await ck('続きの入った CSV: 新しい120円だけ', async () => { assert.equal((await p.$$('.irow:not(.off)')).length, 1); assert.match(await p.textContent('#i-save'), /^1件/); });
    await p.click('#i-save'); await wait();
    await ck('保存後: 23日は420円・残高330円', async () => { assert.equal(await day(23), 420); assert.equal(await bal(), '¥330'); });
    await p.click('#tabs [data-v=review]'); await wait(); await shot('3-review');
    await ck('手で合わせた残高は、古い CSV では動かない', async () => {
      await p.click('#tabs [data-v=set]'); await wait(); await p.evaluate(() => { document.querySelector('details[data-g=rec]').open = true; });
      await p.fill('[data-wb=ic]', '777'); await p.press('[data-wb=ic]', 'Tab'); await wait(); assert.equal(await bal(), '¥777');
      await file('#ic-file', 'c.csv', CSV2.replace(D22, D22 + '交通系カード,0,2026/12/21,,支払,¥90,,90,0,,,\n')); assert.match(await T('#i-info'), /そのままにします/);
      await p.click('#i-save'); await wait(); assert.equal(await day(21), 90); assert.equal(await bal(), '¥777'); });
    await ck('違う CSV は断る', async () => { await file('#ic-file', 'x.csv', 'a,b\n1,2\n'); assert.match(await T('#toast'), /読み込めませんでした/); assert.ok(await p.$('#v-set.on')); });
    await ctx.close();
    // 取り消し
    const c2 = await b.newContext({ viewport: { width: w, height: h }, timezoneId: 'Asia/Tokyo', serviceWorkers: 'block' }), q = await c2.newPage();
    await q.clock.setFixedTime(new Date(at(25))); await q.goto(BASE); await q.waitForFunction(() => window.__kbReady);
    const imp = async () => { await q.click('#tabs [data-v=set]'); await q.waitForTimeout(200); await q.setInputFiles('#ic-file', { name: 'a.csv', mimeType: 'text/csv', buffer: Buffer.from(CSV1) }); await q.waitForTimeout(300); };
    await ck('取り消すと残高も戻り、もう一度取り込める', async () => {
      await imp(); await q.click('#i-save'); await q.waitForTimeout(300); await q.click('#toast button'); await q.waitForTimeout(300);
      await q.click('#tabs [data-v=home]'); await q.waitForTimeout(200); assert.match(await q.textContent('#icbal'), /PASMO ¥0/);
      await imp(); assert.match(await q.textContent('#i-save'), /^3件/); });
    await c2.close();
  }
  await check('画面のエラーなし', async () => assert.deepEqual(errs, []));
  await b.close();
  for (const r of R) console.log(r.join(' | ')); const ng = R.filter(r => r[0] === 'FAIL').length; console.log(`${R.length - ng}/${R.length}`); process.exit(ng ? 1 : 0);
})();

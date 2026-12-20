// 予定の合格表(kakeibo_v112_plan.md 2章)を本番コードで。予定はオン(kb.plans=1)にして、今日=12/20 として確かめる
const { chromium } = require('playwright'); const assert = require('assert');
const URL = process.env.URL || 'http://localhost:8820/new/';
const R = []; const check = async (n, f) => { try { await f(); R.push(['PASS', n]); } catch (e) { R.push(['FAIL', n, e.message.split('\n')[0]]); } };
const at = s => new Date(s + '+09:00');
(async () => {
  const b = await chromium.launch();
  for (const [w, h] of [[375, 812], [375, 667]]) {
    const sz = `${w}x${h}`;
    const ctx = await b.newContext({ viewport: { width: w, height: h }, timezoneId: 'Asia/Tokyo', serviceWorkers: 'block' });
    const errs = []; await ctx.addInitScript(() => localStorage.setItem('kb.plans', '1')); await ctx.route(/supabase/, r => r.abort());
    const open = async (time) => { const p = await ctx.newPage(); p.on('pageerror', e => errs.push(e.message)); await p.clock.setFixedTime(at(time)); await p.goto(URL); await p.waitForFunction(() => window.__kbReady); return p; };
    let p = await open('2026-12-20T12:00:00');
    const T = async s => (await p.textContent(s)).replace(/\s+/g, '');
    const wait = () => p.waitForTimeout(250);
    const rec = async (cat, digits, pay, off) => {
      if (await p.isVisible('#tabs')) await p.click('#tabs [data-v=home]');
      await p.click(`.cat[data-id=${cat}]`);
      if (off !== undefined) { await p.click('#a-day'); await p.click('#a-day');
        if (!(await p.$(`#sheet [data-off="${off}"]`))) await p.click('#sheet [data-pm="' + (off < 0 ? 1 : -1) + '"]');
        await p.click(`#sheet [data-off="${off}"]`); }
      for (const k of digits) await p.click(`#pad [data-k="${k}"]`); await p.click('#a-next'); await p.click(`.pay[data-id=${pay}]`); await wait();
    };
    await p.click('#tabs [data-v=set]'); await p.click('details[data-g=bud] summary');
    await p.fill('#b-total', '2000'); await p.dispatchEvent('#b-total', 'change'); await wait();
    await p.fill('[data-b=food]', '800'); await p.dispatchEvent('[data-b=food]', 'change'); await wait();
    await p.click('#tabs [data-v=home]');
    await rec('food', '580', 'cash'); await rec('charge', '1000', 'card'); await rec('food', '300', 'ic');
    await p.click('#tabs [data-v=review]'); await wait();
    await p.click('#r-sel .ent:has-text("食費"):has-text("PASMO")'); await p.fill('#e-amt', '200'); await p.click('#e-ok'); await wait();
    await p.click('#tabs [data-v=home]'); await rec('misc', '250', 'cash', 5);
    // 表を読む
    const read = async () => {
      await p.click('#tabs [data-v=home]'); await wait();
      const sum = await T('#sum');
      await p.click('#tabs [data-v=review]'); await wait(); await p.click('[data-cmode=month]'); await wait();
      await p.click('#r-head [data-rb=use]'); await wait(); const use = await T('.mtot');
      await p.click('#r-head [data-rb=spend]'); await wait(); const spend = await T('.mtot');
      const r = { today: (sum.match(/今日¥([\d,]+)/) || [])[1], todayWal: (sum.match(/今日.*残高利用¥([\d,]+)/) || [])[1], use: (use.match(/¥([\d,]+)/) || [])[1], spend: (spend.match(/¥([\d,]+)/) || [])[1],
        left: ((await T('.mbud .bl')).match(/¥([\d,]+)/) || [])[1], food: await T('#r-bud .r:first-child'), pasmo: ((await T('#r-ic-sum')).match(/PASMO¥([\d,]+)/) || [])[1],
        outlook: (await p.$('.outlook')) ? await T('.outlook') : '', ic: await T('#r-ic'), plans: (await p.isVisible('#r-plans')) ? await T('#r-plans') : '' };
      await p.click('[data-cmode=day]'); return r;
    };
    const base = { today: '1,580', use: '1,030', spend: '1,830', left: '170', pasmo: '800' };
    const same = (r, x = base) => { for (const k in x) assert.equal(r[k], x[k], `${k}: ${r[k]} ≠ ${x[k]}`); assert.match(r.food, /／¥800残り¥20/); };
    let r = await read();
    await check(`${sz} 1. 3件・修正・15日雑費250: 今日1,580 買い物1,030 支出1,830 残り170 食費残り20 PASMO800`, async () => { same(r); assert.equal(r.todayWal, '200'); });
    await rec('food', '100', 'cash', -5);
    await check(`${sz} 予定の登録: 支払い画面とお知らせに「予定」`, async () => assert.match(await T('#toast'), /12\/25の予定を登録（食費¥100）/));
    r = await read();
    await check(`${sz} 2. 25日に食費100を現金で予定: 実績は変わらない・今日の残高利用200`, async () => { same(r); assert.equal(r.todayWal, '200'); });
    await check(`${sz} 2. 見通し: 月予算は予定を含むと残り¥70・食費は¥80超過見込み・予定一覧に「予定」`, async () => {
      assert.match(r.outlook, /予定1件¥100/); assert.match(r.outlook, /残り¥70/); assert.match(r.food, /予定¥100を含むと¥80超過見込み/); assert.match(r.plans, /食費予定12\/25/); });
    await check(`${sz} カレンダーは「予」・グラフは点線で区別`, async () => {
      await p.click('#m-title'); await wait(); assert.match(await p.$eval('#cal .cal-d[aria-label^="12月25日"]', e => e.textContent), /予100/); await p.click('#m-title');
      assert(await p.$('.cb[data-i="24"] s.pl')); });
    // 3. PASMO に変更
    await p.click('[data-cmode=month]'); await wait(); await p.click('#r-plans [data-plan]'); await p.click('#p-pay [data-id=ic]'); await p.click('#p-ok'); await wait();
    r = await read();
    await check(`${sz} 3. 予定をPASMOに変更: 実績は変わらない(PASMO800・残高利用200)・予定後の残高700・月予算の見通し170`, async () => {
      same(r); assert.equal(r.todayWal, '200'); assert.match(r.ic, /予定をすべて払うと¥700/); assert.match(r.outlook, /残り¥170/); });
    // 4. 取り消す(現金に戻してから)
    await p.click('[data-cmode=month]'); await wait(); await p.click('#r-plans [data-plan]'); await p.click('#p-pay [data-id=cash]'); await p.click('#p-ok'); await wait();
    await p.click('#r-plans [data-plan]'); await p.click('#p-del'); await wait();
    r = await read();
    await check(`${sz} 4. 現金の予定を取り消す: 実績は変わらない・予定一覧なし`, async () => { same(r); assert.equal(r.plans, ''); assert.equal(r.outlook, ''); });
    // 5. 予定を入れ直し、25日に確定
    await p.click('#tabs [data-v=home]'); await rec('food', '100', 'cash', -5); await rec('daily', '300', 'cash', -6);
    await p.close();
    p = await open('2026-12-25T10:00:00');
    await check(`${sz} 予定日: 入力画面に「本日予定」`, async () => { assert(await p.isVisible('#plan-bar')); assert.match(await T('#plan-bar'), /本日予定1件¥100/); });
    await p.click('#plan-bar'); await wait();
    await check(`${sz} 予定日: 振り返りに「本日予定」`, async () => assert.match(await T('#r-plans'), /食費本日予定12\/25/));
    await p.click('#r-plans [data-plan]');
    await p.waitForSelector('#p-done', { timeout: 3000 }).catch(() => {}); 
    await p.evaluate(() => { const b = document.getElementById('p-done'); b.click(); b.click(); b.click(); });   // 連打
    await p.waitForTimeout(500);
    const count = async () => p.evaluate(async () => { const r = indexedDB.open('kakeibo'); await new Promise(o => r.onsuccess = o); return new Promise(o => { const q = r.result.transaction('entries').objectStore('entries').getAll(); q.onsuccess = () => o(q.result.filter(e => !e.deleted && e.cat === 'food' && e.amount === 100)); }); });
    await check(`${sz} 確定は1件に1回だけ(連打しても1件・予定の印が外れる)`, async () => { const es = await count(); assert.equal(es.length, 1); assert(!es[0].plan); });
    await p.reload(); await p.waitForFunction(() => window.__kbReady);
    r = await read();
    await check(`${sz} 5. 25日に現金100を確定: 今日100 買い物1,130 支出1,930 残り70 食費80超過 PASMO800`, async () => {
      for (const [k, v] of Object.entries({ today: '100', use: '1,130', spend: '1,930', left: '70', pasmo: '800' })) assert.equal(r[k], v, `${k}: ${r[k]} ≠ ${v}`);
      assert.match(r.food, /／¥800¥80超過/); assert.equal((await count()).length, 1); });
    await p.close();
    p = await open('2026-12-27T09:00:00');
    await check(`${sz} 予定日を過ぎた予定は「未確認」(自動で実績にしない)`, async () => {
      assert.match(await T('#plan-bar'), /未確認1件/); await p.click('#plan-bar'); await wait(); assert.match(await T('#r-plans'), /日用品未確認12\/26/);
      await p.click('[data-cmode=month]'); await wait(); assert.match(await T('.mtot'), /¥1,930/); });
    await check(`${sz} 延期: 1月10日に変更すると翌月の予定になり、今月の見通しから外れる`, async () => {
      await p.click('#r-plans [data-plan]'); await p.fill('#p-date', '2027-01-10'); await p.click('#p-ok'); await wait();
      assert.match(await T('#toast'), /1\/10に延期/); assert(await p.isHidden('#r-plans')); });
    await check(`${sz} JSエラーなし`, async () => assert.equal(errs.length, 0, errs.join(' / ')));
    await ctx.close();
  }
  await b.close(); R.forEach(r => console.log(r.join(' | '))); console.log(`${R.filter(r => r[0] === 'PASS').length}/${R.length} PASS`);
})();

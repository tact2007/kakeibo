const { chromium } = require('playwright');
const assert = require('assert');
const OUT = process.env.OUT || '/tmp/p2-shots'; require('fs').mkdirSync(OUT, { recursive: true }); const URL = process.env.URL || 'http://localhost:8812/proto2/';
const R = []; const check = async (n, f) => { try { await f(); R.push(['PASS', n]); } catch (e) { R.push(['FAIL', n, e.message.split('\n')[0]]); } };
(async () => {
  const b = await chromium.launch();
  for (const [w, h] of [[375, 812], [375, 667]]) {
    const sz = `${w}x${h}`;
    const ctx = await b.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, timezoneId: 'Asia/Tokyo', locale: 'ja-JP', hasTouch: false, serviceWorkers: 'block' });
    const p = await ctx.newPage(); await p.route(/supabase\.co/, r => r.abort()); const errs = []; p.on('pageerror', e => errs.push(e.message));
    const net = []; p.on('request', r => { if (!r.url().startsWith('http://localhost')) net.push(r.url()); });
    await p.clock.setFixedTime(new Date('2026-12-20T18:00:00+09:00'));   // 期待値が 12/20 の前提なので日付を固定
    await p.goto(URL); await p.waitForFunction(() => window.__kbReady);
    const text = async s => (await p.textContent(s)).replace(/\s+/g, '');
    const noH = async () => assert((await p.evaluate(() => document.documentElement.scrollWidth)) <= w, 'horizontal overflow');
    const wait = () => p.waitForTimeout(250);
    const inView = async s => { const r = await p.$eval(s, e => e.getBoundingClientRect().toJSON()); assert(r.bottom <= h && r.top >= 0, s + ' ' + JSON.stringify(r)); };
    // 食費580 現金: 6タップ
    let taps = 0; const tap = async s => { taps++; await p.click(s); };
    await tap('.cat[data-id=food]'); await check(`${sz} テンキー画面が収まる(次へが画面内)`, async () => { await tap('#pad [data-k="5"]'); await tap('#pad [data-k="8"]'); await tap('#pad [data-k="0"]'); await inView('#a-next'); await inView('#pad [data-k="1"]'); await noH(); });
    await p.screenshot({ path: `${OUT}/${sz}-1-amount.png` });
    await tap('#a-next');
    await check(`${sz} 支払い画面から戻っても金額が残る`, async () => { await p.click('#p-back'); assert.match(await text('#a-val'), /¥580/); await p.click('#a-next'); });
    await p.screenshot({ path: `${OUT}/${sz}-2-pay.png` });
    await check(`${sz} 支払い画面が収まる`, async () => { for (const id of ['cash', 'card', 'ic', 'paypay', 'emoney']) await inView(`.pay[data-id=${id}]`); });
    await tap('.pay[data-id=cash]'); await wait();
    await check(`${sz} 食費580円の現金払いが6タップで保存`, async () => { assert.equal(taps, 6); assert.match(await text('#toast'), /食費¥580を記録/); });
    const rec = async (cat, digits, pay) => { await p.click(`.cat[data-id=${cat}]`); for (const k of digits) await p.click(`#pad [data-k="${k}"]`); await p.click('#a-next'); await p.click(`.pay[data-id=${pay}]`); await wait(); };
    await rec('charge', '1000', 'card'); await rec('food', '300', 'ic');
    await check(`${sz} 入力画面の保存先表示は控えめ`, async () => assert.match(await text('#sum'), /端末に保存（試作2/));
    await p.click('#tabs [data-v=set]'); await p.click('details[data-g=bud] summary');
    await p.fill('#b-total', '2000'); await p.dispatchEvent('#b-total', 'change'); await wait();
    await p.fill('[data-b=food]', '800'); await p.dispatchEvent('[data-b=food]', 'change'); await wait();
    await p.click('#tabs [data-v=review]'); await wait();
    await check(`${sz} 振り返りでは上の金額ヘッダを出さない`, async () => assert(await p.isHidden('#top')));
    const catSum = () => p.$$eval('#r-cats .r .am', es => es.reduce((s, e) => s + +e.textContent.replace(/[^\d-]/g, ''), 0));
    await check(`${sz} 買い物額: 月880・内訳 食費880(100%)・チャージなし・内訳合計=月合計`, async () => {
      assert.match(await text('#r-head .bseg .on'), /買い物額/); assert.match(await text('.mtot'), /12月20日の買い物額¥880/);
      assert.match(await text('#r-cats'), /食費¥880100%/); assert.doesNotMatch(await text('#r-cats'), /チャージ/); assert.equal(await catSum(), 880);
    });
    await check(`${sz} 日ごと: 月予算は「12月予算の残り（現在）¥420」の1行だけ・1日あたりとカテゴリ予算は出さない`, async () => { const t = await text('.mbud'); assert.match(t, /^12月予算の残り（現在）支出額基準¥420$/); assert(await p.isHidden('#r-budw')); });
    await p.click('[data-cmode=month]'); await wait();
    await check(`${sz} 月ごと: 月予算420・残り12日で1日¥35`, async () => { const t = await text('.mbud'); assert.match(t, /残り支出額基準¥420/); assert.match(t, /残り12日で1日¥35/); });
    await check(`${sz} カテゴリ予算: 食費880/800・80超過・現金等580＋残高払い300`, async () => { const t = await text('#r-bud'); assert.match(t, /食費¥880／¥800/); assert.match(t, /¥80超過/); assert.match(t, /現金・カード等¥580＋残高払い¥300/); });
    await check(`${sz} PASMO残高700`, async () => assert.match(await text('#r-ic-sum'), /PASMO¥700/));
    await p.click('[data-cmode=day]'); await wait();
    await check(`${sz} グラフ・選んだ日・カレンダーも880`, async () => { assert.match(await text('#c-cur'), /12月20日¥880/); assert.match(await text('.mtot'), /¥880/); await p.click('#m-title'); await wait(); assert.match(await text('#cal .cal-d.on'), /20880/); await p.click('#m-title'); await noH(); });
    await check(`${sz} 集計外の記録に印(チャージ)`, async () => assert.match(await text('#r-sel'), /チャージ集計外/));
    await p.screenshot({ path: `${OUT}/${sz}-3-use.png`, fullPage: false });
    await p.click('#r-head [data-rb=spend]'); await wait();
    await check(`${sz} 件数は対象と全件を分ける(全3件・対象2件)・集計外に取り消し線なし`, async () => {
      assert.match(await text('.mtot'), /全3件・対象2件/); assert.equal(await p.$eval('.ent b.off', e => getComputedStyle(e).textDecorationLine), 'none'); });
    await check(`${sz} 月初の目安の線(1日の残り表示と区別)`, async () => assert.match(await text('#r-chart'), /月初の目安¥65/));
    await check(`${sz} 支出額: 月1,580・食費580(37%)・チャージ1,000(63%)・内訳合計=月合計`, async () => {
      assert.match(await text('.mtot'), /12月20日の支出額¥1,580/); const t = await text('#r-cats');
      assert.match(t, /チャージ¥1,00063%/); assert.match(t, /食費¥58037%/); assert.equal(await catSum(), 1580);
    });
    await check(`${sz} 支出額でも月予算の残り420・あと35/日・食費80超過・PASMO700は同じ`, async () => {
      const t = await text('.mbud'); assert.match(t, /残り（現在）¥420/); assert.doesNotMatch(t, /支出額基準/);
      assert.match(await text('#r-bud'), /¥80超過/); assert.match(await text('#r-ic-sum'), /PASMO¥700/);
    });
    await check(`${sz} 日・月のグラフも1,580`, async () => { assert.match(await text('#c-cur'), /12月20日¥1,580/); await p.click('[data-cmode=month]'); await wait(); assert.match(await text('#c-cur'), /12月¥1,580/); });
    await check(`${sz} 月ごと: 上の表示は月・明細も月`, async () => { assert.match(await text('#m-title'), /^2026年12月$/); assert.match(await text('.mtot'), /12月の支出額¥1,580/); assert.match(await text('#r-sel h3'), /12月の明細/); assert.match(await text('#r-ch'), /12月のカテゴリ別/); assert(await p.isVisible('#r-bud')); });
    await p.screenshot({ path: `${OUT}/${sz}-4-spend-month.png` });
    await p.click('[data-cmode=day]'); await wait();
    await p.screenshot({ path: `${OUT}/${sz}-5-spend.png`, fullPage: false });
    await p.reload(); await p.waitForFunction(() => window.__kbReady); await p.click('#tabs [data-v=review]'); await wait();
    await check(`${sz} 数え方は再読み込み後も残る`, async () => assert.match(await text('#r-head .bseg .on'), /支出額/));
    // PASMO 300 → 200
    await p.click('#r-head [data-rb=use]'); await wait();
    await p.click('#r-sel .ent:has-text("食費"):has-text("PASMO")');
    await check(`${sz} 修正シート: キャンセルと保存が並び、削除は離れて下`, async () => { const c = await p.$eval('#e-cancel', e => e.getBoundingClientRect().toJSON()), o = await p.$eval('#e-ok', e => e.getBoundingClientRect().toJSON()), d = await p.$eval('#e-del', e => e.getBoundingClientRect().toJSON()); assert(Math.abs(c.top - o.top) < 2 && d.top > o.bottom + 15); });
    await p.fill('#e-amt', '200'); await p.click('#e-ok'); await p.waitForSelector('#sheet', { state: 'hidden' }); await wait();
    await check(`${sz} P0: 修正直後に設定へ直接移動しても上の残高利用が200`, async () => { await p.click('#tabs [data-v=set]'); await wait(); assert.match(await text('#sum'), /残高利用¥200/); await p.click('#tabs [data-v=review]'); await wait(); });
    await check(`${sz} PASMO払い200に修正: 買い物780・PASMO800・食費予算残り20`, async () => {
      assert.match(await text('.mtot'), /¥780/); assert.match(await text('#r-ic-sum'), /PASMO¥800/); assert.match(await text('#r-bud'), /残り¥20/); assert.match(await text('.mbud'), /¥420/);
    });
    await p.click('#r-head [data-rb=spend]'); await wait();
    await check(`${sz} 修正後 支出額1,580・内訳合計一致`, async () => { assert.match(await text('.mtot'), /¥1,580/); assert.equal(await catSum(), 1580); });
    // グラフの選択
    const barX = async i => p.$eval('#r-chart .cbars', (e, i) => { const r = e.getBoundingClientRect(), n = e.querySelectorAll('.cb').length; return { x: r.left + (i + 0.5) / n * r.width, y: r.top + r.height / 2 }; }, i);
    let c = await barX(18); await p.mouse.click(c.x, c.y); await wait();
    await check(`${sz} 隣の日(19日)をタップ: 上の日付・明細・カレンダーが19日、0円の日も選べる`, async () => {
      assert.match(await text('#m-title'), /12月19日/); assert.match(await text('.mtot'), /12月19日の支出額¥0/); assert.match(await text('#r-ch'), /12月19日のカテゴリ別/); assert.match(await text('#r-cats'), /この日の記録はありません/); assert.match(await text('#r-sel'), /記録はありません/);
      await p.click('#m-title'); await wait(); assert.match(await text('#cal .cal-d.on'), /^19$/); await p.click('#m-title');
    });
    c = await barX(18); const c2 = await barX(19);
    await p.mouse.move(c.x, c.y); await p.mouse.down(); await p.mouse.move(c2.x - 30, c.y, { steps: 3 }); await p.mouse.move(c2.x, c.y, { steps: 3 });
    await check(`${sz} 横になぞっている間は表示だけ更新`, async () => { assert.match(await text('#c-cur'), /12月20日/); assert.match(await text('#m-title'), /12月19日/); });
    await p.mouse.up(); await wait();
    await check(`${sz} 指を離すと確定(20日)`, async () => { assert.match(await text('#m-title'), /12月20日/); assert.match(await text('.mtot'), /¥1,580/); });
    // 縦スクロール(タッチで縦に動いて pointercancel)では選択を変えない
    c = await barX(9);
    await p.evaluate(({ x, y }) => { const el = document.querySelector('.cpick'); const o = { pointerId: 9, pointerType: 'touch', bubbles: true, clientX: x, clientY: y };
      el.dispatchEvent(new PointerEvent('pointerdown', o)); el.dispatchEvent(new PointerEvent('pointermove', { ...o, clientX: x + 2, clientY: y - 30 })); el.dispatchEvent(new PointerEvent('pointercancel', o)); }, c);
    await wait();
    await check(`${sz} 縦スクロール中は選択日が変わらない`, async () => { assert.match(await text('#m-title'), /12月20日/); assert(await p.$eval('.cb[data-i="19"]', e => e.classList.contains('sel'))); });
    for (const [i, d] of [[0, 1], [30, 31]]) {
      c = await barX(i); await p.mouse.click(c.x, c.y); await wait();
      await check(`${sz} 月${i ? '末' : '初'}(${d}日)を選べる・カレンダー一致`, async () => { assert.match(await text('#m-title'), new RegExp(`12月${d}日`)); await p.click('#m-title'); await wait(); assert.match(await text('#cal .cal-d.on'), new RegExp(`^${d}$`)); await p.click('#m-title'); });
    }
    await check(`${sz} 今日以外では「今日に戻る」が出る`, async () => assert(await p.isVisible('#m-now'), await p.$eval('#m-now', e => e.outerHTML + getComputedStyle(e).display))); await p.$eval('#m-now', e => e.click()); await wait();
    // すべて見る
    await p.click('#tabs [data-v=home]'); for (let i = 0; i < 4; i++) await rec('misc', '100', 'cash');
    await p.click('#tabs [data-v=review]'); await wait();
    await check(`${sz} 6件以上は直近5件と「すべて見る」`, async () => { assert.equal(await p.$$eval('#r-sel .ent', e => e.length), 5); assert.match(await text('#sel-all'), /すべて見る（7件）/); });
    await p.click('#sel-all'); await wait();
    await check(`${sz} すべて見る: 7件・戻るは左上`, async () => {
      assert.equal(await p.$$eval('#d-list .ent', e => e.length), 7);
      const r = await p.$eval('#d-back', e => e.getBoundingClientRect()); assert(r.left < 30 && r.top < 70, JSON.stringify(r));
    });
    await p.screenshot({ path: `${OUT}/${sz}-6-all.png` });
    await p.click('#d-back'); await wait();
    // 支払い方法の並び替え
    await p.click('#tabs [data-v=set]'); await p.click('details[data-g=pm] summary');
    await check(`${sz} 支払い方法の設定: 矢印44×44・名前が欠けない`, async () => {
      const r = await p.$eval('[data-pdn="2"]', e => e.getBoundingClientRect().toJSON()); assert(r.width >= 44 && r.height >= 44, JSON.stringify(r));
      assert(await p.$$eval('[data-pn]', es => es.every(e => e.scrollWidth <= e.clientWidth + 1 && e.clientWidth >= 120)));
      await p.screenshot({ path: `${OUT}/${sz}-8-pm.png` }); });
    await p.click('[data-pdn="0"]'); await wait(); await p.click('[data-pdn="1"]'); await wait(); await p.click('[data-pdn="2"]'); await wait(); await p.click('[data-pdn="3"]'); await wait();
    await p.click('#tabs [data-v=home]'); await p.click('.cat[data-id=food]'); await p.click('#pad [data-k="1"]'); await p.click('#a-next');
    await check(`${sz} 支払い方法を↓で最後へ → 支払い画面で現金が一番下`, async () => {
      const ys = await p.$$eval('.pay', es => es.map(e => [e.dataset.id, e.getBoundingClientRect().top]));
      assert.equal(ys[ys.length - 1][0], 'cash'); assert(ys.every(([, y]) => y <= ys[ys.length - 1][1]));
    });
    await p.screenshot({ path: `${OUT}/${sz}-7-pay-reordered.png` });
    await check(`${sz} 公開版のDB(kakeibo)に触れていない・外部通信なし・JSエラーなし`, async () => {
      const dbs = await p.evaluate(async () => (await indexedDB.databases()).map(d => d.name));
      assert(!dbs.includes('kakeibo') && dbs.includes('kakeibo-proto2'), dbs.join(','));
      const keys = await p.evaluate(() => Object.keys(localStorage)); assert(!keys.some(k => k.startsWith('kb.')), keys.join(','));
      assert.equal(net.length, 0, net.join(',')); assert.equal(errs.length, 0, errs.join('/'));
    });
    await ctx.close();
    // 記録0件: 不正な割合が出ない
    const c0 = await b.newContext({ viewport: { width: w, height: h }, timezoneId: 'Asia/Tokyo', serviceWorkers: 'block' }); const q = await c0.newPage(); await q.route(/supabase\.co/, r => r.abort()); await q.clock.setFixedTime(new Date('2026-12-20T18:00:00+09:00'));
    await q.goto(URL); await q.waitForFunction(() => window.__kbReady); await q.click('#tabs [data-v=review]'); await q.waitForTimeout(250);
    await check(`${sz} 記録0件で NaN・不正な割合が出ない`, async () => { const t = await q.textContent('#v-review'); assert.doesNotMatch(t, /NaN|Infinity|undefined/); for (const m of ['spend', 'use']) { await q.click(`#r-head [data-rb=${m}]`); await q.waitForTimeout(150); assert.doesNotMatch(await q.textContent('#v-review'), /NaN|Infinity|%/); } });
    await q.click('#tabs [data-v=home]'); await q.click('.cat[data-id=food]');
    await check(`${sz} 日付: 今日 → 昨日 → カレンダー(先の日は予定)・支払い画面と通知に日付`, async () => {
      const lab = async () => (await q.textContent('#a-day')).trim();
      assert.equal(await lab(), '今日'); await q.click('#a-day'); assert.equal(await lab(), '昨日');
      await q.click('#a-day'); assert(await q.isVisible('#sheet .dpick')); assert(await q.isEnabled('#sheet [data-off="-1"]'));
      await q.click('#sheet [data-off="5"]'); assert(await q.isHidden('#sheet')); assert.equal(await lab(), '12/15');
      for (const k of '250') await q.click(`#pad [data-k="${k}"]`); await q.click('#a-next');
      assert.match((await q.textContent('#p-sum')).replace(/\s+/g, ''), /^12\/15食費¥250$/);
      await q.click('.pay[data-id=cash]'); await q.waitForTimeout(250);
      assert.match((await q.textContent('#toast')).replace(/\s+/g, ''), /12\/15食費¥250を記録/);
      await q.click('.cat[data-id=food]'); assert.equal(await lab(), '今日');   // 次の入力は今日に戻る
      await q.click('#a-back');
    });
    await q.click('#tabs [data-v=review]'); await q.waitForTimeout(200);
    await check(`${sz} 15日: カレンダー250・日ごとの支払い方法は現金¥250の1種類`, async () => {
      await q.click('#m-title'); await q.waitForTimeout(200);
      assert.match(await q.$eval(`#cal .cal-d[aria-label^="12月15日"]`, e => e.textContent), /250/);
      await q.click('#cal .cal-d[aria-label^="12月15日"]'); await q.waitForTimeout(250);
      assert.match((await q.textContent('.mtot')).replace(/\s+/g, ''), /12月15日の買い物額¥250/);
      assert.match((await q.textContent('#r-pays-sum')).replace(/\s+/g, ''), /12月15日1種類/);
      assert.match((await q.textContent('#r-pays')).replace(/\s+/g, ''), /^現金¥250$/);
      await q.click('[data-cmode=month]'); await q.waitForTimeout(200); await q.click('#m-title'); await q.waitForTimeout(200); await q.click('#cal .cal-d[aria-label^="12月15日"]'); await q.waitForTimeout(250);
      assert.match((await q.textContent('.mtot')).replace(/\s+/g, ''), /12月15日/);
    });
    await check(`${sz} 支払い方法の設定: ✕も44×44・案内は上に`, async () => {
      await q.click('#tabs [data-v=set]'); await q.click('details[data-g=pm] summary');
      const r = await q.$eval('[data-pd="0"]', e => e.getBoundingClientRect().toJSON()); assert(r.width >= 44 && r.height >= 44, JSON.stringify(r));
      assert.match(await q.textContent('#pm-edit .pmhint'), /↑↓で並べ替え。よく使うものは下へ/);
    });
    await c0.close();
  }
  await b.close(); R.forEach(r => console.log(r.join(' | '))); console.log(`${R.filter(r => r[0] === 'PASS').length}/${R.length} PASS`);
})();

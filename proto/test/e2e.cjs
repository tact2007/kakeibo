const { chromium } = require('playwright');
const assert = require('assert');
const OUT = process.argv[2] || '/tmp/t/shots';
require('fs').mkdirSync(OUT, { recursive: true });
const URL = 'http://localhost:8811/proto/';
const results = [];
const check = async (name, fn) => { try { await fn(); results.push(['PASS', name]); } catch (e) { results.push(['FAIL', name, e.message.split('\n')[0]]); } };

(async () => {
  const b = await chromium.launch();
  for (const [w, h] of [[375, 812], [375, 667]]) {
    const ctx = await b.newContext({ viewport: { width: w, height: h }, hasTouch: false, deviceScaleFactor: 2 });
    const p = await ctx.newPage();
    const errs = []; p.on('pageerror', e => errs.push(e.message));
    const sz = `${w}x${h}`;
    const shot = n => p.screenshot({ path: `${OUT}/${sz}-${n}.png` });
    const go = async () => { await p.goto(URL); await p.waitForFunction(() => window.__kbReady); };
    const tab = async v => { await p.click(`#tabs [data-v=${v}]`); await p.waitForTimeout(60); };
    let taps = 0;
    const tap = async sel => { await p.click(sel); taps++; await p.waitForTimeout(40); };
    const keys = async s => { for (const k of s) await tap(`#pad [data-k="${k}"]`); };
    const text = async sel => (await p.textContent(sel)).replace(/\s+/g, '');
    const inView = async sel => {
      const r = await p.$$eval(sel, (els, H) => els.map(e => { const b = e.getBoundingClientRect(); return [b.top, b.bottom, b.left, b.right]; }), h);
      for (const [t, bt, l, rt] of r) { assert(t >= 0 && bt <= h + 0.5 && l >= 0 && rt <= w + 0.5, `${sel} out of view ${t},${bt},${l},${rt}`); }
    };
    const noHScroll = async () => assert((await p.evaluate(() => document.documentElement.scrollWidth)) <= w, 'horizontal scroll');
    const setInput = async (sel, v) => { await p.fill(sel, String(v)); await p.dispatchEvent(sel, 'change'); };
    const openGrp = async g => { await p.waitForSelector(`details[data-g=${g}]`, { state: 'attached' }); await p.evaluate(g => { const d = document.querySelector(`details[data-g=${g}]`); d.open = true; }, g); };
    const openRg = async g => { await p.waitForSelector(`details[data-rg=${g}]`, { state: 'attached' }); await p.evaluate(g => { document.querySelector(`details[data-rg=${g}]`).open = true; }, g); await p.waitForTimeout(30); };
    const reset = async () => { await tab('set'); await openGrp('sync'); await p.waitForTimeout(50); await p.click('#x-clear'); await p.click('#x-clear'); await p.waitForTimeout(100); };

    await go();
    await reset(); await tab('home'); await p.waitForTimeout(100);
    await check(`${sz} ホーム: 初期カテゴリ・下部タブが画面内・横スクロールなし`, async () => { await inView('#cats .cat'); await inView('#tabs button'); await noHScroll(); });
    await shot('01-home-empty');

    // 初回 6タップ
    taps = 0;
    await tap('.cat[data-id=food]'); await keys('580');
    await check(`${sz} 金額: テンキーと次へが画面内`, async () => { await inView('#pad button'); await inView('#a-next'); await noHScroll(); });
    await shot('02-amount-first');
    await tap('#a-next');
    await check(`${sz} 通常支出: PASMO・PayPayが各1つ、チャージ先欄なし`, async () => {
      const names = await p.$$eval('#pays .pay', e => e.map(x => x.firstChild.textContent));
      assert.equal(names.filter(n => n === 'PASMO').length, 1); assert.equal(names.filter(n => n === 'PayPay').length, 1);
      assert.equal(await p.$('#p-to'), null);
      assert.equal(await p.locator('#v-pay >> text=PASMO').count(), 1);
    });
    await shot('03-pay-expense');
    await tap('.pay[data-id=cash]');
    await check(`${sz} 初回の現金580円は6タップ以内 (${taps})`, async () => { assert(taps <= 6); assert.match(await text('#top'), /¥580/); });
    await shot('04-saved-toast');
    await p.waitForTimeout(5200);

    // 2回目 5タップ
    taps = 0;
    await tap('.cat[data-id=food]'); await keys('580');
    await check(`${sz} 2回目: 「現金で記録」と「ほかの支払い方法」が出て画面内`, async () => {
      assert.equal((await text('#a-quick')).trim(), '現金で記録'); await inView('#a-quick'); await inView('#a-next'); await inView('#pad button');
    });
    await shot('05-amount-quick');
    await tap('#a-quick');
    await check(`${sz} 同じカテゴリ・支払い方法の次回入力は5タップ以内 (${taps})`, async () => { assert(taps <= 5); assert.match(await text('#top'), /¥1,160/); });

    // 連打で二重登録しない
    await p.click('.cat[data-id=misc]'); await keys('100'); await p.click('#a-next');
    await p.evaluate(() => { const b = document.querySelector('.pay[data-id=cash]'); b.click(); b.click(); b.click(); });
    await p.waitForTimeout(300);
    await check(`${sz} 支払い方法の連打で二重登録しない`, async () => { assert.match(await text('#top'), /¥1,260/); });

    // 支払い方法を変えても金額・日付を保持
    await p.click('.cat[data-id=food]'); await keys('123'); await p.click('#a-day');
    await p.click('#a-next'); await p.click('#p-back');
    await check(`${sz} 支払い方法から戻っても金額と日付を保持`, async () => { assert.equal(await text('#a-val'), '¥123'); assert.equal(await text('#a-day'), '昨日'); });
    await p.click('#a-back');

    // チャージ: 宛先と支払い元を分ける・即保存なし・通常支出へ引き継がない
    await p.click('.cat[data-id=charge]'); await keys('1000');
    await check(`${sz} チャージには「〇〇で記録」を出さない`, async () => { assert.equal(await p.$('#a-quick'), null); });
    await p.click('#a-next');
    await p.click('#p-to [data-to=paypay]');
    await check(`${sz} チャージ: 宛先を選べて「PayPayに¥1,000チャージ」と明記、支払い元に残高ありは出ない`, async () => {
      assert.equal((await text('#p-ttl')).trim(), 'PayPayに¥1,000チャージ');
      const names = await p.$$eval('#pays .pay', e => e.map(x => x.firstChild.textContent));
      assert(!names.includes('PASMO') && !names.includes('PayPay'));
    });
    await shot('06-pay-charge');
    await p.click('#p-back'); await p.click('#a-back');
    await p.click('.cat[data-id=food]'); await keys('50'); await p.click('#a-next');
    await check(`${sz} チャージから通常支出に戻るとチャージ先は引き継がない`, async () => { assert.equal(await p.$('#p-to'), null); });
    await p.click('#p-back'); await p.click('#a-back');

    // ---- 第4節のテストデータ ----
    await tab('set'); await openGrp('sync'); await p.waitForTimeout(50); await p.click('#x-sample'); await p.waitForTimeout(100);
    await tab('review');
    await openRg('basis'); await p.click('#r-basis [data-b=buy]'); await p.waitForTimeout(100);
    const ana = () => text('#r-ana');
    await check(`${sz} 買い物ベース: 合計880・食費100%・残り1,120・食費80円超過・PASMO700`, async () => {
      const s = await ana(); assert.match(s, /¥880/); assert.match(s, /食費¥880100%/); assert.match(s, /残り¥1,120/); assert.match(s, /食費が予算を¥80超過/); assert.match(s, /現在の残高¥700/);
      await tab('home'); assert.match(await text('#top'), /残り¥1,120/); await tab('review');
    });
    await shot('07-review-buy');
    await openRg('basis'); await p.click('#r-basis [data-b=charge]'); await p.waitForTimeout(100);
    await check(`${sz} チャージ時計上: 合計1,580・チャージ63%・食費37%・残り420・参考300・食費予算は購入額880`, async () => {
      const s = await ana(); assert.match(s, /¥1,580/); assert.match(s, /チャージ¥1,00063%/); assert.match(s, /食費¥58037%/); assert.match(s, /残り¥420/); assert.match(s, /残高払い¥300/); assert.match(s, /購入額¥880\/予算¥800/); assert.match(s, /¥80超過/);
    });
    await shot('08-review-charge');
    await openRg('basis'); await p.click('#r-basis [data-b=buy]'); await p.waitForTimeout(100);

    // 直後に300円の支払いを取り消す(UIで登録→取り消す)
    await reset(); await p.click('#x-sample'); await p.waitForTimeout(100);
    // サンプルの300円を消して、UIで300円PASMOを登録してすぐ取り消す
    await tab('review'); await p.click('#r-seg [data-r=list]'); await p.waitForTimeout(100);
    await p.click('#r-list .ent:has-text("PASMO残高")'); await p.click('#e-del'); await p.waitForTimeout(5300);
    await tab('home');
    await p.click('.cat[data-id=food]'); await keys('300'); await p.click('#a-next'); await p.click('.pay[data-id=ic]'); await p.waitForTimeout(150);
    await check(`${sz} 300円登録直後: 食費タイルに超過表示`, async () => { assert.match(await text('.cat[data-id=food] .tag'), /¥80超過/); });
    await shot('09-over-toast');
    await p.click('#t-undo'); await p.waitForTimeout(150);
    await check(`${sz} 300円を取り消すとPASMO1,000・食費580・超過警告が消える`, async () => {
      assert.match(await text('#wal'), /PASMO¥1,000/); assert.match(await text('.cat[data-id=food]'), /今月¥580/);
      assert.doesNotMatch(await text('.cat[data-id=food]'), /超過/);
      await tab('review'); await p.click('#r-seg [data-r=ana]'); await p.waitForTimeout(100); assert.doesNotMatch(await ana(), /超過/);
    });
    // 再登録して200円へ修正
    await tab('home');
    await p.click('.cat[data-id=food]'); await keys('300'); await p.click('#a-next'); await p.click('.pay[data-id=ic]'); await p.waitForTimeout(150);
    await p.waitForTimeout(5300);
    await tab('review'); await p.click('#r-seg [data-r=list]'); await p.waitForTimeout(100);
    await check(`${sz} 振り返りからスクロールせず明細一覧へ`, async () => { assert.equal(await p.evaluate(() => document.getElementById('v-review').scrollTop), 0); assert(await p.isVisible('#r-list .ent')); await inView('#r-list .ent >> nth=0'); });
    await shot('10-list');
    await p.click('#r-list .ent:has-text("PASMO残高")');
    await shot('11-edit-sheet');
    await check(`${sz} 修正シートの保存・キャンセルが画面内`, async () => { await inView('#e-ok'); await inView('#e-cancel'); });
    await p.fill('#e-amt', '999'); await p.click('#e-cancel');
    await check(`${sz} 修正をキャンセルすると元の記録が残る`, async () => { assert.match(await text('#r-list'), /¥300/); assert.doesNotMatch(await text('#r-list'), /¥999/); });
    await p.click('#r-list .ent:has-text("PASMO残高")'); await p.fill('#e-amt', '200'); await p.click('#e-ok'); await p.waitForTimeout(100);
    await p.click('#r-seg [data-r=ana]'); await p.waitForTimeout(100); await openRg('basis'); await p.click('#r-basis [data-b=charge]'); await p.waitForTimeout(100);
    await check(`${sz} 200円へ修正: 残高800・食費780・チャージ時計上1,580`, async () => {
      const s = await ana(); assert.match(s, /現在の残高¥800/); assert.match(s, /購入額¥780/); assert.match(s, /月の合計・チャージ時に計上¥1,580/);
    });
    await openRg('basis'); await p.click('#r-basis [data-b=buy]'); await p.waitForTimeout(100);
    // カテゴリを押すと該当明細
    await p.click('#r-ana .rw[data-cat=food]'); await p.waitForTimeout(100);
    await check(`${sz} 分析のカテゴリを押すとその月の該当明細`, async () => { assert(await p.isVisible('#f-clear')); assert.equal(await p.locator('#r-list .ent').count(), 2); });
    await p.click('#f-clear');
    // 日ごと・月ごとのグラフと日の詳細
    await p.click('#r-seg [data-r=ana]'); await p.waitForTimeout(100);
    const today = new Date().getDate();
    await check(`${sz} 日ごとグラフ: 今日の棒が高さを持つ・月ごとグラフに今月の合計`, async () => {
      const hgt = await p.$eval(`.vbars.days [data-day="${today}"] i`, e => e.getBoundingClientRect().height); assert(hgt > 10, 'bar ' + hgt);
      assert.match(await text('.vbars.months .vb.sel'), /¥780/); await noHScroll();
    });
    await shot('19-review-charts');
    await p.click(`.vbars.days [data-day="${today}"]`); await p.waitForTimeout(150);
    await check(`${sz} 日の棒を押すと、その日の合計・カテゴリ別グラフ・明細`, async () => {
      const s = await text('#r-day'); assert.match(s, /この日の合計/); assert.match(s, /¥780/); assert(await p.isVisible('#r-day .hb')); assert.equal(await p.locator('#r-day .ent').count(), 3); await noHScroll();
    });
    await shot('20-review-day');
    await p.click('#d-prev'); await p.waitForTimeout(100);
    await check(`${sz} 前の日へ移動できる`, async () => { assert.match(await text('#r-day'), /この日の記録はありません|¥0/); });
    await p.click('#d-back'); await p.waitForTimeout(100);
    await check(`${sz} 分析に戻れる`, async () => { assert(await p.isVisible('#r-ana .vchart')); });
    await p.click('.vbars.months .vb >> nth=4'); await p.waitForTimeout(100);
    await check(`${sz} 月の棒を押すとその月へ`, async () => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 1); assert.equal(await text('#m-title'), `${d.getFullYear()}年${d.getMonth() + 1}月`); });
    await p.click('#m-next'); await p.waitForTimeout(100);
    await check(`${sz} プルダウンは閉じた状態で説明が見える`, async () => {
      assert(await p.isVisible('details[data-rg=wal] .gd')); assert.equal(await p.$eval('details[data-rg=wal]', d => d.open), false);
      await tab('set'); assert(await p.isVisible('details[data-g=bud] .gd')); await tab('review');
    });
    // 前月表示
    await p.click('#r-seg [data-r=ana]'); await p.waitForTimeout(100); await p.click('#m-prev'); await p.waitForTimeout(100);
    await check(`${sz} 前月: 現在の残高と月末残高を区別`, async () => { const s = await ana(); assert.match(s, /現在の残高¥800/); assert.match(s, /月末の残高¥0/); assert.match(s, /この月の記録はまだありません/); });
    await shot('12-review-prev-month');
    await p.click('#m-next');

    // 再読み込み後も残る・保存先が本番と別
    await p.reload(); await p.waitForFunction(() => window.__kbReady);
    await check(`${sz} 再読み込み後も試作の記録が残る・保存先は kakeibo-proto`, async () => {
      assert.match(await text('#wal'), /PASMO¥800/);
      const dbs = await p.evaluate(async () => (await indexedDB.databases()).map(d => d.name));
      assert(dbs.includes('kakeibo-proto') && !dbs.includes('kakeibo'), dbs.join(','));
    });

    // 予算 80% / 100% / 超過 / 予算なし / 0件 / 長い名前 / 6桁
    const setBud = async (total, food) => { await tab('set'); await openGrp('bud'); await setInput('#b-total', total); await setInput('[data-b=food]', food); };
    await reset(); await tab('home');
    await check(`${sz} 記録0件・予算なし: 残り・1日目安を出さない`, async () => { const s = await text('#top'); assert.doesNotMatch(s, /残り|1日あたり/); await noHScroll(); });
    await tab('review'); await shot('13-review-empty'); await tab('home');
    await p.click('.cat[data-id=food]'); await keys('800'); await p.click('#a-next'); await p.click('.pay[data-id=cash]'); await p.waitForTimeout(100);
    await setBud('1000', '1000'); await tab('home');
    await check(`${sz} 80%: 注意表示`, async () => { assert.match(await text('.cat[data-id=food] .tag.w'), /残り¥200/); });
    await shot('14-home-80');
    await setBud('800', '800'); await tab('home');
    await check(`${sz} 100%: 予算ちょうど`, async () => { assert.match(await text('.cat[data-id=food] .tag'), /予算ちょうど/); });
    await setBud('700', '700'); await tab('home');
    await check(`${sz} 超過: 「¥100超過」と文字で表示`, async () => { assert.match(await text('.cat[data-id=food] .tag'), /¥100超過/); assert.match(await text('#top'), /¥100超過/); });
    await shot('15-home-over');
    await tab('set'); await openGrp('cat'); await setInput('[data-cn="1"]', 'コンビニとドラッグストアの雑費');
    await tab('home'); await p.click('.cat[data-id=misc]'); await keys('999999'); await p.click('#a-next'); await p.click('.pay[data-id=card]'); await p.waitForTimeout(5300);
    await check(`${sz} 長いカテゴリ名・6桁の金額で重ならず横スクロールなし`, async () => {
      await noHScroll(); await inView('#cats .cat');
      const over = await p.$$eval('.cat b, .cat small, .cat .tag, .hd b', els => els.filter(e => { const r = e.getBoundingClientRect(), q = e.parentElement.getBoundingClientRect(); return r.right > q.right + 1 || r.left < q.left - 1; }).length); assert.equal(over, 0);
    });
    await shot('16-home-long');
    await tab('review'); await shot('17-review-long'); await check(`${sz} 振り返り: 長い名前・6桁で横スクロールなし`, noHScroll);
    await tab('set'); await openGrp('geo'); await openGrp('sync'); await shot('18-settings');
    await check(`${sz} 位置情報は初期オフ`, async () => { await reset(); await openGrp('geo'); assert.equal(await p.isChecked('#s-geo'), false); });
    await check(`${sz} JSエラーなし`, async () => assert.equal(errs.length, 0, errs.join(' / ')));
    await ctx.close();
  }
  await b.close();
  for (const r of results) console.log(r.join(' | '));
  console.log(`\n${results.filter(r => r[0] === 'PASS').length}/${results.length} PASS`);
})();

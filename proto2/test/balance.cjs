// 残高の記録(現金・口座・PASMO の履歴)。当日を 12/24 として確かめる
const { chromium } = require('playwright'); const assert = require('assert');
const OUT = process.env.OUT || '/tmp/p2-shots'; require('fs').mkdirSync(OUT, { recursive: true });
const URL = process.env.URL || 'http://localhost:8812/proto2/';
const R = []; const check = async (n, f) => { try { await f(); R.push(['PASS', n]); } catch (e) { R.push(['FAIL', n, e.message.slice(0, 300)]); } };
const HIST = `12/23\t入\t新宿\t出\t渋谷\t¥3,456\t-178\n12/23\t物販\t\t\t\t¥3,634\t-366\n12/22\tバス等\t東急バス\t\t\t¥4,000\t-230\n12/21\tｶｰﾄﾞ\tモバイル\t\t\t¥4,230\t+3,000\n12/20\t繰\t\t\t\t¥1,230`;
async function run(b, w, h) {
  const sz = `${w}x${h}`, errs = [], net = [];
  const ctx = await b.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, timezoneId: 'Asia/Tokyo', locale: 'ja-JP', serviceWorkers: 'block' });
  const p = await ctx.newPage(); p.on('pageerror', e => errs.push(e.message)); p.on('request', r => { if (!r.url().startsWith('http://localhost')) net.push(r.url()); });
  let t = new Date('2026-12-24T12:00:00+09:00').getTime();
  const tick = async () => { await p.clock.setFixedTime(new Date(t += 60000)); await p.evaluate(() => { const e = document.querySelector('#toast'); if (e) { e.className = ''; e.style.transition = 'none'; } }); };   // 時刻を進め、前のお知らせを閉じる
  await tick(); await p.goto(URL); await p.waitForFunction(() => window.__kbReady);
  p.setDefaultTimeout(4000);
  const T = async s => (await p.textContent(s)).replace(/\s+/g, ''), wait = () => p.waitForTimeout(200);
  const fits = async () => assert((await p.evaluate(() => document.documentElement.scrollWidth)) <= w, '横にはみ出し');
  const shot = n => p.screenshot({ path: `${OUT}/${sz}-bal-${n}.png` });
  const rec = async (cat, digits, pay) => { await tick(); await p.click('#tabs [data-v=home]'); await p.click(`.cat[data-id=${cat}]`); for (const k of digits) await p.click(`#pad [data-k="${k}"]`); await p.click('#a-next'); await p.click(`.pay[data-id=${pay}]`); await wait(); };
  const setBal = async (id, v) => { await tick(); await p.click('#tabs [data-v=home]'); await p.click('#icbal'); await p.click(`[data-a=${id}]`); await p.fill('#ba-v', v); await p.click('#ba-ok'); await wait(); };
  const read = async txt => { await tick(); await p.click('#tabs [data-v=home]'); await p.click('#icbal'); await p.click('#bl-ic'); await p.fill('#ic-text', txt); await p.click('#ic-go'); await wait(); };

  await check(`${sz} 記録前は入力画面に現金を出さない`, async () => assert.doesNotMatch(await T('#icbal'), /現金/));
  await setBal('cash', '10,000'); await rec('food', '850', 'cash');
  await check(`${sz} 現金10,000を記録→現金払い850で9,150、支出は850のまま`, async () => { assert.match(await T('#icbal'), /現金¥9,150/); assert.match(await T('#sum'), /今月¥850/); await fits(); });
  await shot('home');
  await rec('food', '500', 'card');
  await check(`${sz} カード払いでは現金は減らない`, async () => assert.match(await T('#icbal'), /現金¥9,150/));
  await setBal('cash', '9000');
  await check(`${sz} 数え直すと計算との差が出る`, async () => { assert.match(await T('#toast'), /計算より−¥150/); assert.match(await T('#icbal'), /現金¥9,000/); });
  await p.click('#toast .und'); await wait(); await tick();
  await check(`${sz} 取り消すと元に戻る`, async () => assert.match(await T('#icbal'), /現金¥9,150/));
  await setBal('bank', '120000'); await setBal('bank', '115000'); await tick();
  await p.click('#icbal'); await wait();
  await check(`${sz} 口座の額・合計・閉じるが見える`, async () => { assert.match(await T('.ballist'), /銀行口座12\/24に記録¥115,000/); assert.match(await T('.balrow.sum'), /¥124,150/); await fits(); const r = await (await p.$('#bl-close')).boundingBox(); assert(r.y + r.height <= h, '閉じるが画面外'); });
  await shot('sheet');
  await p.click('[data-a=bank]'); await wait();
  await check(`${sz} 口座の前回からの増減`, async () => assert.match(await T('#sheet'), /前回から−¥5,000/));
  await shot('bank');
  await p.fill('#ba-v', 'abc'); await p.click('#ba-ok');
  await check(`${sz} 数字以外は記録しない`, async () => assert.match(await T('#toast'), /数字で/));
  await p.click('#ba-back'); await p.click('#bl-add'); await p.fill('#ba-name', '貯金'); await p.fill('#ba-v', '50000'); await p.click('#ba-ok'); await wait(); await tick();
  await p.click('#icbal'); await wait();
  await check(`${sz} 口座を追加`, async () => assert.match(await T('.ballist'), /貯金.*¥50,000/));
  await p.click('.balrow:has-text("貯金")'); await p.click('#ba-del'); await wait();

  // PASMO
  await rec('transport', '230', 'ic'); await tick();   // 今日の分(履歴は前日まで)
  await p.click('#icbal'); await p.click('#bl-ic'); await wait(); await shot('read'); await p.click('#ic-close');
  await read(HIST);
  await check(`${sz} 履歴4件・合わせる残高・つながり`, async () => { assert.equal((await p.$$('.irow')).length, 4); const x = await T('#i-info'); assert.match(x, /履歴の残高¥3,456（12\/23）に合わせます/); assert.doesNotMatch(x, /つながらない/); assert.match(await T('#i-save'), /4件を保存（支出¥3,000）/); assert.match(await T('#i-list'), /新宿→渋谷.*交通費/); await fits(); });
  await shot('import');
  await p.click('#i-save'); await wait();
  await p.click('#tabs [data-v=home]'); await wait();
  await check(`${sz} PASMO = 履歴3,456 − 今日の230。支出はチャージ3,000だけ増える`, async () => { assert.match(await T('#icbal'), /PASMO¥3,226/); assert.match(await T('#sum'), /今月¥4,350/); });
  await read(HIST);
  await check(`${sz} 同じ履歴は二度入らない`, async () => { assert.equal((await p.$$('.irow')).length, 0); assert.match(await T('#i-info'), /取り込み済み4件/); });
  await p.click('#i-back'); await setBal('ic', '3000');
  await read('12/19 入 上野 出 東京 ¥1,230 -170\n12/18 入 東京 出 上野 ¥1,400 -170');
  await check(`${sz} 後で手で合わせた残高は、古い履歴では動かさない`, async () => { assert.match(await T('#i-info'), /そのままにします/); await p.click('#i-save'); await wait(); await p.click('#tabs [data-v=home]'); await wait(); assert.match(await T('#icbal'), /PASMO¥3,000/); });
  await read('これは履歴ではない');
  await check(`${sz} 読めない文字はエラーを出す`, async () => assert.match(await T('#toast'), /読み取れませんでした/));
  await p.click('#ic-close');
  await p.click('#tabs [data-v=review]'); await wait(); await p.click('details[data-g=r-ic] summary'); await wait();
  await check(`${sz} 振り返りの残高にも現金と口座`, async () => { const x = await T('#r-ic'); assert.match(x, /財布の現金¥9,150/); assert.match(x, /銀行口座¥115,000/); });
  await tick(); await p.reload(); await p.waitForFunction(() => window.__kbReady);
  await check(`${sz} 開き直しても残る`, async () => assert.match(await T('#icbal'), /PASMO¥3,000.*現金¥9,150/));
  await check(`${sz} JSエラー・外部通信なし`, async () => { assert.deepEqual(errs, []); assert.deepEqual(net, []); });
}
(async () => {
  const b = await chromium.launch();
  await Promise.all([run(b, 375, 812), run(b, 375, 667)]);
  await b.close();
  R.forEach(r => console.log(r.join(' | '))); const ng = R.filter(r => r[0] === 'FAIL').length;
  console.log(`${R.length - ng}/${R.length} PASS`); process.exit(ng ? 1 : 0);
})().catch(e => { R.forEach(r => console.log(r.join(' | '))); console.error(e); process.exit(1); });

// 残額履歴の読み取り。行の例は公式に説明されている項目(日付・種別・駅名・残額・差額)から作ったもので、実際のコピーではない
import assert from 'node:assert';
import { parseIc } from '../pasmo.js';
const now = new Date(2026, 11, 24, 20);
const T = `SF（電子マネー）残額履歴  2026年12月24日 現在
月日 種別 利用駅 種別 利用駅 残額 差額
12/23\t入\t新宿\t出\t渋谷\t¥3,456\t-178
12/23\t物販\t\t\t\t￥3,634\t−366
12/22\tバス等\t東急バス\t\t\t\\4,000\t-230
12/21\tｶｰﾄﾞ\tモバイル\t\t\t\\4,230\t+3,000
12/20\t繰\t\t\t\t\\1,230\t
100件まで表示します`;
const a = parseIc(T, now);
const brief = r => r.items.map(i => [new Date(i.ts).getDate(), i.kind, i.amount, i.type, i.shop].join('|'));
assert.deepEqual(brief(a), ['23|expense|178|電車|新宿→渋谷', '23|expense|366|買い物|物販', '22|expense|230|バス|バス等 東急バス', '21|charge|3000|チャージ|']);
assert.equal(a.last.bal, 3456); assert.equal(a.gaps, 0);
// セルごとに改行・古い順でも同じ
const lines = T.split('\n').slice(2, 7);
assert.deepEqual(brief(parseIc(lines.join('\n').replace(/\t+/g, '\n'), now)), brief(a));
assert.deepEqual(brief(parseIc([...lines].reverse().join('\n'), now)), brief(a));
// 同じ履歴なら同じ鍵、範囲がずれても重なりは同じ
const keys = a.items.map(i => i.key); assert.deepEqual(parseIc(lines.slice(0, 3).join('\n'), now).items.map(i => i.key), keys.slice(0, 3));
// 抜けた行は残高のつながりで気づく
assert.equal(parseIc(lines.filter((_, i) => i !== 2).join('\n'), now).gaps, 1);
// 年: 先の日付は去年
assert.equal(new Date(parseIc('12/30 入 A 出 B ¥500 -100', new Date(2027, 0, 5)).last.ts).getFullYear(), 2026);
// CSV: 金額は残高の差から
const c = parseIc('利用日時,種別,駅,残高,金額\n2026/12/23 08:10,電車,渋谷,"1,300",200\n2026/12/22 09:00,物販,売店,1500,150\n2026/12/21 09:00,電車,新宿,1650,0\n', now);
assert.deepEqual(brief(c), ['23|expense|200|電車|電車→渋谷', '22|expense|150|買い物|物販 売店']); assert.equal(c.last.bal, 1300);
assert.throws(() => parseIc('こんにちは 12/23', now));
console.log('PASS pasmo');

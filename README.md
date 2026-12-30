# ポチ家計簿（入力特化の家計簿 PWA）

カテゴリ → テンキー → 支払い方法 の3タップで記録する、自分用の家計簿。ビルド不要の静的ファイルだけで動きます。

公開先: https://tact2007.github.io/kakeibo/

## 同期
端末内(IndexedDB)が正本で、ログインすると Supabase(`config.js`)と同期します。表の作り方は下の SQL。

```sql
create table entries (id uuid primary key, user_id uuid not null default auth.uid() references auth.users on delete cascade, updated_at bigint not null, data jsonb not null);
create table settings (user_id uuid primary key default auth.uid() references auth.users on delete cascade, updated_at bigint not null, data jsonb not null);
alter table entries enable row level security;
alter table settings enable row level security;
create policy own_entries on entries for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy own_settings on settings for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
```

予定（試験中・ver 1.14.0〜）を複数の端末で同期するときだけ、次も実行します（予定は entries とは別の表なので、古い版のアプリには届きません）。

```sql
create table plans (id uuid primary key, user_id uuid not null default auth.uid() references auth.users on delete cascade, updated_at bigint not null, data jsonb not null);
alter table plans enable row level security;
create policy own_plans on plans for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
```

## 置き方（どれも無料）
- **GitHub Pages**: 公開リポジトリにこのフォルダの中身を置き、Settings → Pages で main ブランチを公開。
- **Cloudflare Pages**: ダッシュボード → Workers & Pages → Create → Pages → Upload assets にフォルダをドラッグ。
- **Netlify**: https://app.netlify.com/drop にフォルダをドラッグ（アカウントで引き取ると残ります）。

公開した URL を iPhone の Safari で開き、共有 →「ホーム画面に追加」。HTTPS 必須（上の3つはどれも HTTPS）。

## 入口 URL（ショートカット・ウィジェット用）
- `./?c=food` 食費 / `misc` 雑費 / `transport` 交通費 / `social` 交際費 / `daily` 日用品 / `other` その他
そのカテゴリのテンキーから開きます。

## データ
- 端末内の IndexedDB に保存し、ログイン中は Supabase と同期（`store.js`）。設定 → バックアップでコピー/書き出し/読み込み。
- iOS ではホーム画面のアプリと Safari の端末内データは別々ですが、同じアカウントでログインすれば同期されます。
- 予定（試験中）: IndexedDB の kv['plans'] とバックアップの `plans` 配列、Supabase の plans 表に保存（entries には入れない）。`{id, ts, amount, cat, pay, kind, to?, memo?, status: plan|done|cancelled, entryId?, confirmedAt?, undoneAt?, createdAt, updatedAt}`。確定すると同じ id の実績を1件作る
- エントリ: `{id, ts, amount, cat, pay, kind, to?, geo?, memo?, src?, createdAt, updatedAt, deleted}`
  - kind: `charge` 残高あり(PASMO・PayPay)へのチャージ（ここで支出に数える。`pay` はチャージ代の払い方、`to` はチャージ先）/ `expense` 支出（交通系ICなど「残高」ありで払った分は今月の支出合計に入れず残高から引く。カテゴリ別・カテゴリ予算には入れる）
  - 残高 = 開始残高 + チャージ − ICでの支払い。設定で今の残高を入れると開始残高を逆算
  - チャージは入力画面の「チャージ」(「その他」の上半分)から。入口 URL `#charge`。`#other` は「その他」の支出(用途メモ欄つき)
- PayPay も PASMO と同じ「残高」あり(設定 v4 で transit=true)。チャージで支出に数え、PayPay 残高での支払いは残高から引くだけ。チャージ画面は残高ありの支払い方法が複数あると、チャージ先(PASMO / PayPay)を選ぶ(前回の先が初期値)。
- PayPay 明細: 設定 →「CSV を取り込む」で PayPay アプリの取引履歴 CSV(`paypay.js` が読む)を一覧表示し、まとめて保存。`memo` に店名。
  - 支払い・請求書払い・送った金額 → `kind: expense`。取引方法がクレジット(PayPayカード)なら `pay: card`(支出に数える)、ほかは `pay: paypay`(残高から引く)
  - 返金・受け取った金額 → `kind: refund`。カテゴリから差し引き、PayPay 残高に足す(カード払いの返金なら今月の支出からも差し引く)
  - ポイント獲得 → `kind: point`(PayPay 残高に足す)
  - チャージ → `kind: charge`, `to: paypay`, `pay` はチャージ元(card/cash/bank。PayPay銀行は bank)。支出に数える
  - 投資・取消などは飛ばす
  - `src: "paypay:<取引番号>|<取引内容>|<取引方法>|<金額>"` で重複を防ぐ(消した記録も含め、同じ src は二度出さない)。手入力の PayPay 払い・PayPay へのチャージと種類・日付・金額が同じ行はチェックを外して出す。
  - カテゴリは店名から推測。取り込み時に直した店は設定 `shopCat` に覚えて次から使う。
- 交通系IC の明細: 設定 →「交通系ICの明細」で利用履歴の CSV を取り込む(`ic.js`)。列は見出しで探す(ICカードリーダー系アプリの `Date, Title, Value, In Value, Out Value, Balance Value, In Station, Out Station` で確認)
  - 運賃・バス → 交通費、支払・物販 → 雑費(どちらも残高払い)、チャージ → `kind: charge`(駅名があれば現金、なければカード)
  - `src: "ic:<日付>|<増減>|<残高>"`(残高の列が無い CSV は `icn:<日付>|<増減>|<駅・店>`)。同じ src は消した記録も含めて二度出さない。時刻が無い明細は `noTime: true`
  - 日付ごとに、追加する額 = max(0, CSV の合計 − 入力済みの合計)。使用とチャージは別々に比べる。差額だけ入れた記録は `srcPart: {full: 明細の額, add: 入れた額}` を持つ
  - 残高は CSV の最後の残高に合わせる(`walletStart` を逆算)。`walletAt` がそれより新しければ合わせない
- updatedAt と論理削除(deleted)は同期用。同じ id は updatedAt が新しい方を残す。

## 更新時
ファイルを変えたら `sw.js` の `VERSION` を上げ、`changelog.js` の先頭に同じ版の更新内容(日時つき)を足す(設定の一番下に出る)。
バージョンは 大.中.小:
- 大型(2.0.0): 記録の数え方・保存形式・画面構成が根本から変わり、使い方を覚え直す必要がある
- 中型(1.1.0): 新しい機能や画面を足す。今までの使い方はそのまま
- 小型(1.0.1): 不具合の修正、見た目・文言の調整、既存の機能の小さな変更新しい版は全ファイルをまとめて取り直し(ブラウザのキャッシュを使わない)、次に開いたときに切り替わる。

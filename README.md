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
- エントリ: `{id, ts, amount, cat, pay, kind, to?, geo?, memo?, src?, createdAt, updatedAt, deleted}`
  - kind: `charge` 交通系ICへのチャージ（ここで支出に数える。`pay` はチャージ代の払い方、`to` はチャージ先）/ `expense` 支出（交通系ICなど「残高」ありで払った分は今月の支出合計に入れず残高から引く。カテゴリ別・カテゴリ予算には入れる）
  - 残高 = 開始残高 + チャージ − ICでの支払い。設定で今の残高を入れると開始残高を逆算
  - チャージは入力画面の「チャージ」(「その他」の上半分)から。入口 URL `#charge`。`#other` は「その他」の支出(用途メモ欄つき)
- PayPay 明細: 設定 →「CSV を取り込む」で PayPay アプリの取引履歴 CSV(`paypay.js` が読む)を一覧表示し、まとめて保存。`memo` に店名。
  - 支払い・請求書払い・送った金額 → `kind: expense`, `pay: paypay`(PayPay は支払いの方で支出に数える)
  - 返金・受け取った金額 → `kind: refund`(そのカテゴリと今月の支出から差し引く)
  - チャージ → `kind: charge`, `to: paypay`, `pay` はチャージ元(card/cash/bank)。PayPay は「残高」なしなので支出には数えない(お金の移動)
  - ポイント獲得 → `kind: point`(記録のみ)。投資・取消などは飛ばす
  - `src: "paypay:<取引番号>|<取引内容>|<取引方法>|<金額>"` で重複を防ぐ(消した記録も含め、同じ src は二度出さない)。手入力の PayPay 払いと同じ日・同じ金額の支払い行はチェックを外して出す。
  - カテゴリは店名から推測。取り込み時に直した店は設定 `shopCat` に覚えて次から使う。
- updatedAt と論理削除(deleted)は同期用。同じ id は updatedAt が新しい方を残す。

## 更新時
ファイルを変えたら `sw.js` の `VERSION` を上げる。

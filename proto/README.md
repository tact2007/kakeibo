# ポチ家計簿 改善試作(proto/)

公開版(リポジトリ直下、ver 1.8.x)とは別の試作。公開版のファイル・保存先・同期には触れない。

- 保存先: IndexedDB `kakeibo-proto`(使えなければ localStorage `kbp.*`)。公開版の `kakeibo` / `kb.*` とは別。
- 同期・CSV取り込み・位置情報の取得はしない(設定に「未接続」と表示)。
- 記録の形は公開版と同じ(`{id, ts, amount, cat, pay, kind, to?, memo?}`)。集計の基準(買い物に使った額 / チャージ時に計上)は表示の切り替えだけで、記録は書き換えない。

## 起動
```
python3 -m http.server 8811      # リポジトリ直下で
# → http://localhost:8811/proto/
```
設定 →「同期・バックアップ」→「仕様書 第4節のテストデータを入れる」で検証用の3件が入る。

## テスト
```
node proto/test/logic.test.mjs                       # 集計の計算(第4節・第6節の数値)
NODE_PATH=$(npm root -g) node proto/test/e2e.cjs out/  # 画面操作(375×812 / 375×667)。上のサーバーを起動しておく
```

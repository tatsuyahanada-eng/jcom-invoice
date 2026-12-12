# 機種データの追加・更新

`models.dsl` に1機種＝1行で書き、`python3 tools/build.py` を実行すると `data.js` の `DEVICES` が再生成されます。

```
id | 機種名 | 確認手順グループ | 読み(検索用) | キャリア版 | 発売時期 [| mfr=メーカーキー] [## メモ]
```

- キャリア版：`d`=ドコモ `a`=au `s`=ソフトバンク `u`=UQ `y`=ワイモバイル `r`=楽天 `f`=SIMフリー
  - `d:SO-54C`（型番）／`y@2024.07`（そのキャリアだけ発売時期が違う）／`a!F`（ロック有無を強制：F=なし L=あり C=購入時期で異なる）
- ロック有無は発売時期から自動判定（ドコモ2021/8/27・au/UQ 2021/10/1・SB/Y! 2021/10/1以降はロックなし、楽天・SIMフリーは常にロックなし）
- 型番は公式サイト等で確認できたものだけを書く（不明は空欄）
- `legacy.json` は2021年以前の既存データ（`build.py` の REMOVE に載せた機種は除く）

## J:COM「動作確認端末チェッカー」PDFの取り込み
```
python3 tools/extract_jcom_pdf.py <PDFのパス>   # → tools/jcom_source.json
python3 tools/import_jcom.py                    # → tools/jcom_overlay.json（既存データと突き合わせ）
python3 tools/build.py                          # → data.js
```

## 公式一覧による自動補正
`tools/official_locked.json`（各キャリア公式の「SIMロック解除対応機種」一覧）を `build.py` が読み込み、
ロックあり／なしを公式ルールで確定させます。変更内容は `tools/official_changes.log` に出力されます。
一覧を更新したときは JSON を差し替えて `python3 tools/build.py` を実行してください。

## J:COMチェッカーとの照合（上書きなし）
```
curl -sL -A "Mozilla/5.0" https://www.jcom.co.jp/service/mobile/device/sim/detail/device.html -o device.html
python3 tools/extract_jcom_checker.py device.html   # → tools/jcom_checker.json
node tools/jcom_compare.js                          # → jcom_ref.js（詳細画面の参考表示）／JCOM_COMPARE.md／tools/jcom_compare.csv
```
本ツールの判定は変更せず、J:COMの判定を「参考」として並べて表示します。build.py でデータを作り直したら jcom_compare.js も再実行してください。

## J:COMチェッカーの定期確認
- `bash tools/update_from_jcom.sh` … J:COMのページを取得し直し、前回との差分を `tools/jcom_changes.json` に出力、`jcom_ref.js`・`JCOM_COMPARE.md` を更新（終了コード 10＝差分あり）
- `.github/workflows/jcom-check.yml` … 毎週月曜9:00(JST)に上記を自動実行し、差分があればプルリクエストを作成
- アプリの「確認の基本」タブ（管理者）に確認日・差分件数・未登録機種を表示

## 管理者用「J:COM差分確認」ボタン（アプリ内）
ログインした管理者の「確認の基本」タブ（ヘッダーの「J:COM差分確認」ボタンからも移動可）に、パスワード入力欄と「J:COMと差分を確認」ボタンがあります。
1. サーバー上の `api/jcom.php` がJ:COMのページを取得し、保存済みスナップショット（`data/jcom_snapshot.json`）との差分を返す
2. ブラウザが `jcom_lib.js` でアプリとの一致／相違を照合して結果を表示（この時点では何も書き換えない）
3. 「反映する」を押すと、`jcom_ref.js` と `data/jcom_snapshot.json` をサーバーに保存（変更前はバックアップ `data/*.bak.*`）→ 自動で最新データを読み込み直す

サーバー側の条件：PHP（cURL または allow_url_fopen）が動くこと、`jcom_ref.js` と `data/` にPHPから書き込めること。
`api/jcom.php` の管理者パスワード確認はサーバー側で行います（パスワードを変えるときは `ADMIN_HASH` を `sha256('psc-v1:admin:新パスワード')` に更新し、`index.html` の `AUTH_USERS` も同じ値に更新）。

## 連絡先・コープ番号（「連絡先」タブ）
- データは `contacts.js`（各部署の連絡先・CC連絡先一覧・フォーム、コープ番号 `COOPS`）。**社外秘のため `.gitignore` でGitHubには上げない**。サーバー用ZIPにだけ入れる
- `contacts.js` が無い環境（GitHub上・アーティファクト版）では、連絡先タブに「サーバー版にだけ収録」と表示される
- コープ番号は一覧の受領待ち。`COOPS` に `{ coop: "00", name: "局名", areas: ["市区町村", ...] }` を追加すると、検索欄で局名・エリアから引ける
- 連絡先の元資料を更新したら `contacts.js` を直し、`CONTACT_SOURCE.updated` を更新する

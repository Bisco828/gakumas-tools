cat << 'EOF' > my-optimizer/MEMO.md
# 学マス コンテスト自動最適化 毎シーズン手順

## 1. 本家の最新データを取り込む（新ステージ・新キャラ反映）
git pull upstream master && pnpm install

## 2. 今期の3ステージのIDを調べる・反映する
末尾のステージ一覧を確認して、今期のコンテストに該当する id をメモします。
tail -n 20 packages/gakumas-data/csv/stages.csv

キーワード（例: 57 やステージ名）で絞り込んで探したい場合は以下を実行します。
grep -i "57" packages/gakumas-data/csv/stages.csv

調べた3つのステージIDを my-optimizer/auto-config.json の "stageIds" に書き込んで保存します（Ctrl + S）。
{
  "stageIds": [ステージ1のID, ステージ2のID, ステージ3のID],
  "targetStage": "all",
  "onlyOwned": true,
  "params": [3200, 1400, 2400, 50]
}
※ コマンドライン引数で all や 1 / 2 / 3、all / owned、idol / stage / fixed を指定した場合は、実行時にそちらが優先されます。

## 3. 新しく引いたSSRがいれば owned.json に足す
node --no-warnings --loader ./scripts/extensionless-loader.mjs -e 'import { PIdols, Idols } from "gakumas-data"; const map = new Map(Idols.getAll().map(i => [i.id, i.name])); PIdols.getAll().filter(p => p.rarity === "SSR" && p.title && !map.get(p.idolId)?.includes("亜紗里")).slice(-10).forEach(p => console.log(`"${map.get(p.idolId)}【${p.title}】"`));'

出てきた行を my-optimizer/owned.json に追加して保存します（Ctrl + S）。
※ 一番最後の行の後ろだけカンマ , を付けないこと。

## 4. 構文チェック（修正・更新後に任意実行）
node --check my-optimizer/auto-optimize.mjs

## 5. 自動最適化を実行する
実行時に [並列実行] ワーカー数: ... / 上位再確認(confirmTopK): ... と表示されて並列探索が動きます。

### 全ステージ × 全キャラ
アイドルに合わせる：
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs all all idol

ステージに合わせる：
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs all all stage

### 全ステージ × 所持キャラ
アイドルに合わせる：
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs all owned idol

ステージに合わせる：
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs all owned stage

### ステージ指定 × 全キャラ（※ 1 を 2 や 3 に変えれば他ステージ）
アイドルに合わせる：
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 1 all idol
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 2 all idol
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 3 all idol

ステージに合わせる：
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 1 all stage
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 2 all stage
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 3 all stage

### ステージ指定 × 所持キャラ（※ 1 を 2 や 3 に変えれば他ステージ）
アイドルに合わせる：
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 1 owned idol
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 2 owned idol
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 3 owned idol

ステージに合わせる：
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 1 owned stage
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 2 owned stage
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 3 owned stage

※ 途中で止めたいときはターミナルで Ctrl + C。

## 6. 終了後の停止・バックアップ・無料枠管理
- Codespaceの停止：終わったら左下の >< Codespaces → Stop Current Codespace で停止すると、放置中のコア時間消費を防げます（GitHub設定の Default idle timeout も15分に設定しておくと安心です）。
- 残り枠の確認：[https://github.com/settings/billing](https://github.com/settings/billing) の Codespaces タブから今月のコア時間・ストレージ使用量を確認できます。
- GitHubへのバックアップ：フォークした自分のリポジトリなら、以下で my-optimizer フォルダごと保存できます。
git add my-optimizer && git commit -m "update optimizer and memo" && git push
EOF
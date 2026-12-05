cat << 'EOF' > my-optimizer/MEMO.md
# 学マス コンテスト自動最適化 毎シーズン手順

---

## 1. 本家の最新データを取り込む（新ステージ・新キャラ反映）

```bash
git pull upstream master && pnpm install
```

---

## 2. 今期の3ステージのIDを調べる・反映する

末尾のステージ一覧から、今期のコンテストに該当する `id` を確認します。

```bash
# 末尾20件を表示
tail -n 20 packages/gakumas-data/csv/stages.csv

# キーワード（例: 57 やステージ名）で絞り込み
grep -i "57" packages/gakumas-data/csv/stages.csv
```

調べた3つのIDを `my-optimizer/auto-config.json` の `"stageIds"` に記入して保存します（`Ctrl + S`）。

```json
{
  "stageIds": [ステージ1のID, ステージ2のID, ステージ3のID],
  "targetStage": "all",
  "onlyOwned": true,
  "params": [3200, 1400, 2400, 50]
}
```

> **補足**: 実行時のコマンドライン引数（`all / 1 / 2 / 3`、`all / owned`、`idol / stage / fixed`）を指定した場合は、そちらが優先されます。

---

## 3. 新しく引いたSSRがいれば `owned.json` に足す

直近追加されたSSRの名前一覧を表示します。

```bash
node --no-warnings --loader ./scripts/extensionless-loader.mjs -e 'import { PIdols, Idols } from "gakumas-data"; const map = new Map(Idols.getAll().map(i => [i.id, i.name])); PIdols.getAll().filter(p => p.rarity === "SSR" && p.title && !map.get(p.idolId)?.includes("亜紗里")).slice(-10).forEach(p => console.log(`"${map.get(p.idolId)}【${p.title}】"`));'
```

出てきた行を `my-optimizer/owned.json` に追記して保存します（`Ctrl + S`）。

> **注意**: JSONの**一番最後の行の後ろだけカンマ `,` を付けない**こと。

---

## 4. 構文チェック（コード修正後のみ任意実行）

```bash
node --check my-optimizer/auto-optimize.mjs
```

---

## 5. 自動最適化を実行する

実行時に `[並列実行] ワーカー数: ... / 上位再確認(confirmTopK): ...` と表示されて並列探索が動きます。

### 引数のルール
`node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs <ステージ> <対象> <ステ割当>`

| 引数 | 指定できる値 | 説明 |
| :--- | :--- | :--- |
| **ステージ** | `all` / `1` / `2` / `3` | 全ステージ一括、または個別指定 |
| **対象** | `all` / `owned` | 全SSR、または `owned.json` の所持SSRのみ |
| **ステ割当** | `idol` / `stage` / `fixed` | アイドル得意属性 / ステージ流行 / 固定 |

### 全ステージ一括

```bash
# 全ステージ × 全キャラ × アイドル基準
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs all all idol

# 全ステージ × 全キャラ × ステージ基準
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs all all stage

# 全ステージ × 所持キャラ × アイドル基準
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs all owned idol

# 全ステージ × 所持キャラ × ステージ基準
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs all owned stage
```

<details>
<summary><strong>ステージ個別指定コマンド一覧（クリックで展開）</strong></summary>

#### ステージ指定 × 全キャラ
```bash
# アイドルに合わせる
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 1 all idol
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 2 all idol
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 3 all idol

# ステージに合わせる
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 1 all stage
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 2 all stage
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 3 all stage
```

#### ステージ指定 × 所持キャラ
```bash
# アイドルに合わせる
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 1 owned idol
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 2 owned idol
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 3 owned idol

# ステージに合わせる
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 1 owned stage
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 2 owned stage
node --no-warnings --loader ./scripts/extensionless-loader.mjs my-optimizer/auto-optimize.mjs 3 owned stage
```

</details>

> **途中停止**: ターミナルで `Ctrl + C`

---

## 6. 終了後の停止・バックアップ・無料枠管理

- **GitHubへバックアップ**（`my-optimizer` フォルダごと保存）:
  ```bash
  git add my-optimizer && git commit -m "update optimizer and memo" && git push
  ```
- **Codespaceの停止**: 作業が終わったら左下の `>< Codespaces` → **`Stop Current Codespace`** で停止する（放置によるコア時間消費を防止 / `Default idle timeout` も15分設定推奨）。
- **残り枠の確認**: [GitHub Billing (Codespaces)](https://github.com/settings/billing) から今月のコア時間・ストレージ使用量を確認。
EOF
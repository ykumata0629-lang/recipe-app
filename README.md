# レシピアプリ（個人用）

Expo + React Native（TypeScript）のローカルファーストなレシピ帳です。  
データは端末内の SQLite（`expo-sqlite`）に保存し、将来の同期（例: Supabase）を見据えて UUID 主キー・`created_at` / `updated_at` / `deleted_at`（ソフトデリート）・リポジトリ層を用意しています。有料サービスは使いません。

## 構成

```
app/                 # expo-router 画面
  index.tsx          # 一覧（検索・タグフィルタ）
  recipe/[id].tsx    # 詳細（人数スケール）
  recipe/edit.tsx    # 追加・編集フォーム
src/
  db/                # SQLite クライアント・マイグレーション・リポジトリ
  lib/scale.ts       # 人数に応じた分量スケール＆分数表示
  lib/id.ts          # UUID 生成（expo-crypto）
```

## セットアップ / 実行（Android・Expo Go）

```bash
cd recipe-app
npm install
npx expo start
```

表示された QR コードを Android の **Expo Go** でスキャンすると実機で開けます。  
同じ LAN に接続し、ファイアウォールで Metro ポートを許可してください。

その他:

```bash
npm run typecheck   # tsc --noEmit
npm test            # scale.ts のユニットテスト
npx expo export --platform android
```

## データモデル（概要）

- `recipes` … タイトル・人数（基準）・出典 URL・メモなど
- `ingredients` … 分量（REAL・null 可）・単位・名前
- `steps` … 手順テキスト
- `tags` / `recipe_tags` … タグ（多対多）

スキーマ変更は `src/db/schema.ts` にマイグレーションを追加し、`PRAGMA user_version` で適用します。

## 今後の予定

- URL からレシピ取り込み
- 写真の取り込み（端末ローカル）
- Supabase などへの同期（リポジトリ層の差し替え）

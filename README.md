# レシピアプリ（個人用）

Expo + React Native（TypeScript）のローカルファーストなレシピ帳です。  
データは端末内の SQLite（`expo-sqlite`）に保存し、将来の同期（例: Supabase）を見据えて UUID 主キー・`created_at` / `updated_at` / `deleted_at`（ソフトデリート）・リポジトリ層を用意しています。有料サービスは使いません。

このアプリは、任意の URL や YouTube からレシピを自動で完成させるものではありません。JSON-LD の Recipe があるページと、サーバーに YouTube Data API キーがあるときの一部の動画 URL だけが下書きになります。キーも取り込みサーバーも、このリポジトリでは未設定・未デプロイです。

## 構成

```
app/                 # expo-router 画面
  index.tsx          # 一覧（検索・タグフィルタ、URL取り込みへの入口）
  recipe/import.tsx  # URL を1つ受け取る取り込み
  recipe/[id].tsx    # 詳細（人数が分かるときだけスケール、YouTube の出典表示）
  recipe/edit.tsx    # 追加・編集（取り込み結果はメモリ上の id で渡す）
src/
  db/                # SQLite クライアント・マイグレーション・リポジトリ
  shared/            # 動画ID・説明文パーサ・SSRF 判定・30日期限
  lib/               # スケール、取り込みクライアント、下書きストア
services/extractor/  # URL 取り込みサーバー（未デプロイ）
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
npm run typecheck              # tsc --noEmit（アプリ）
npm run typecheck:extractor    # services/extractor の tsc
npm test                       # 共有パーサ、クライアント、extractor のユニットテスト
npx expo export --platform android
```

画面の操作確認は、この環境では Expo Go もブラウザも使っていません。

## データモデル（概要）

- `recipes` … タイトル・人数（基準）・出典 URL・メモ・画像 URI など
- `ingredients` … 分量（REAL・null 可）・単位・名前・メモ（分量不明のときは元の行）
- `steps` … 手順テキスト
- `tags` / `recipe_tags` … タグ（多対多）

スキーマ変更は `src/db/schema.ts` にマイグレーションを追加し、`PRAGMA user_version` で適用します。

YouTube Data API 由来の行には、次の列があります（マイグレーション v3）。

- `api_source` … `'youtube'`
- `api_video_id` / `api_channel_title`
- `api_fetched_at` / `api_expires_at`（取得から 30 日）

マイグレーション v4 の `servings_unknown` は、人数が分からないときに 1 です。そのとき保存されている人数の数値は表示上の事実として使いません。

マイグレーション v5 は `servings_origin` / `minutes_origin` / `image_origin`（`api` または `user`）です。期限切れで消すのは `api` のものだけです。再取得で人数が不明なときは、利用者が入れた人数を不明で上書きしません。分量の入力は `0.5` や `1.5` を受け、`1e2` や末尾のドットは受けません。カンマは1つだけ小数点として扱います。

YouTube の同意は「許可」のあいだだけ省略します。断った次の取り込みではもう一度尋ねます。モーダルの戻る操作は同意も拒否も記録しません。取り込みから編集へは `replace` で進むので、戻っても入力済みの取り込み画面には戻りません。

タイトル・説明・材料・手順は、利用者が編集したあとも API 由来として扱います。利用者が自分で書いた `notes` は別で、期限が来ても削除しません。編集で画像 URI は消さずに書き戻します。

## URL から取り込む

入口は一覧の「URLから取り込む」だけです。編集画面は保存済みの出典 URL を直す場所で、そこから取得はしません。

取り込みはアプリから直接ページを取りに行きません。別プロセスの `services/extractor` が受けます。アプリに同梱する秘密はありません。ベース URL（`EXPO_PUBLIC_EXTRACTOR_URL`）は秘密ではなく、接続先を示すだけです。トークンは利用者が取り込み画面に入力し、端末の SQLite にだけ保存します。トークンが空のときは通信せず、URL を入れたフォームを開きます。

非公開・ローカル・認証情報つき・80/443 以外の URL は、共有の判定で弾き、サーバーへ送りません。

サーバーが 401 または 503、オフライン、タイムアウト、壊れた応答のときも、URL を入れたフォームに戻します。JSON-LD が複数あるときは1つ選びます。まとめません。下書きはメモリ上の id だけで編集画面へ渡し、保存・キャンセル・次の取り込みで捨てます。古い id は「見つからない」として扱います。

一般のウェブページは schema.org の Recipe（JSON-LD）だけを読みます。見出しの無いページからは材料も手順も出ません。

### サーバーを使うとき

`services/extractor` はデプロイしていません。ローカルで動かす手順と、有効化に必要な環境変数は `services/extractor/README.md` にあります。`EXTRACTOR_ENABLED=1` かつトークンの SHA-256 リストが無いと、サーバーは 503 で閉じます。

レート制限はプロセス内のメモリだけで、インスタンスをまたぎません。永続的なユーザー単位の制限（例: Upstash Redis）は作っていません。

### YouTube

動画 URL（`watch?v=`、`youtu.be/<id>`、`/shorts/<id>`、`/embed/<id>`、`/live/<id>`。ID は `[A-Za-z0-9_-]{11}`）は、extractor が **YouTube Data API v3** の `videos.list`（`part=snippet`）だけを呼びます。呼び出し先のホストは固定で `https://www.googleapis.com/youtube/v3/videos` です。利用者の URL をホストには使いません。

- **API キー**: サーバーの環境変数 `YOUTUBE_API_KEY` のみ。アプリのバンドルには入れません。キーの発行と設定は別作業で、未設定のままです。未設定の応答は `{ ok: false, code: "youtube_not_configured" }` で、アプリは URL をフォームに入れたまま通知します。
- **無料枠**: 既定の割り当ては 1 日 10,000 ユニットです。`videos.list` は 1 回につき 1 ユニットです。キーが無いので、この枠はまだ使っていません。
- **保存期間**: API 由来のデータは端末内に取得から 30 日残し、期限後はアプリ起動時と一覧・詳細を開いたときに消します。出典 URL とメモは残します。判定は端末の時刻だけで、通信は要りません。
- **再取得**: 詳細の「YouTubeから再取得」は取り込み画面を開きます。結果は編集フォームに入るだけで、保存するまで上書きしません。保存しない限り期限は延びません。
- **削除**: 「YouTube由来データを削除」で API 由来の内容をすぐ消せます。メモと出典 URL は残します。
- **同意**: 最初の YouTube 取得の前に、YouTube API Services から取ること、30 日で自動削除されること、[YouTube Terms](https://www.youtube.com/t/terms) と [Google Privacy Policy](https://policies.google.com/privacy) を示します。同意しない場合は URL だけの入力になります。
- **表示**: API 由来の詳細に「YouTube提供のデータ」、チャンネル名、出典リンクを出します。
- **取らないもの**: 字幕・キャプション、音声、文字起こし、有料の AI は使いません。説明文に材料・手順の見出しが無いときは推測せず空にします。分量は範囲や「少々」のとき null にし、元の行は材料メモに残します。
- **対象外のホスト**: `music.youtube.com` や `youtube-nocookie.com` は動画 ID の許可リストに入れていません。YouTube 所有のホストの HTML は取得しません。

偽のホスト（`youtube.com.evil.com` など）は動画 ID として採用しません。

## 今後の予定

- 写真の取り込み（端末ローカル）
- YouTube API キーの発行（別作業）
- 取り込みサーバーのデプロイ（未実施）
- インスタンスをまたぐレート制限（外部ストア。未実施）
- Supabase などへの同期（リポジトリ層の差し替え）

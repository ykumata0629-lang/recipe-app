# レシピアプリ（個人用）

Expo + React Native（TypeScript）のローカルファーストなレシピ帳です。  
データは端末内の SQLite（`expo-sqlite`）に保存し、将来の同期（例: Supabase）を見据えて UUID 主キー・`created_at` / `updated_at` / `deleted_at`（ソフトデリート）・リポジトリ層を用意しています。有料サービスは使いません。

このアプリは、任意の URL や YouTube からレシピを自動で完成させるものではありません。JSON-LD の Recipe があるページと、サーバーに YouTube Data API キーがあるときの一部の動画 URL だけが下書きになります。キーも取り込みサーバーも、このリポジトリでは未設定・未デプロイです。

## 構成

```
app/                      # expo-router 画面
  index.tsx               # 一覧（検索・タグフィルタ、URL取り込みへの入口）
  recipe/import.tsx       # URL を1つ受け取る取り込み（YouTube なら動画解析の入口）
  recipe/video-review.tsx # 動画解析の結果を確認して編集へ渡す
  recipe/[id].tsx         # 詳細（人数が分かるときだけスケール、YouTube の出典表示）
  recipe/edit.tsx         # 追加・編集（取り込み結果はメモリ上の id で渡す）
  dev/video-draft.tsx     # 開発ビルドだけで開ける合成データの確認画面
src/
  db/                     # SQLite クライアント・マイグレーション・リポジトリ（書き込みは tx.ts の1本のキュー）
  shared/                 # 動画ID・説明文パーサ・SSRF 判定・30日期限・下書きの突き合わせ
  lib/                    # スケール、取り込み・動画解析クライアント、下書きストア、バックアップ
  components/             # 動画下書きの確認 UI
services/extractor/       # URL 取り込み・動画解析サーバー（未デプロイ）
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
npm run lint                   # expo lint（ESLint）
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

取り込みはアプリから直接ページを取りに行きません。別プロセスの `services/extractor` が受けます。アプリに同梱する秘密はありません。ベース URL（`EXPO_PUBLIC_EXTRACTOR_URL`）は秘密ではなく、接続先を示すだけです。トークンは利用者が取り込み画面に入力し、端末の SecureStore にだけ保存します。バックアップには入れません。トークンが空のときは通信せず、URL を入れたフォームを開きます。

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
- **AIで直したとき**: 「AIと相談して直す」で直した内容を保存すると、確認のうえ YouTube 由来の印を外し、自分のレシピとして残します（30日で消えません）。出典 URL とメモはそのままです。YouTube API の利用規約上の扱いは利用者の判断です。手で編集しただけでは、これまでどおり YouTube 由来のままです。
- **削除**: 「YouTube由来データを削除」で API 由来の内容をすぐ消せます。メモと出典 URL は残します。
- **同意**: 最初の YouTube 取得の前に、YouTube API Services から取ること、30 日で自動削除されること、[YouTube Terms](https://www.youtube.com/t/terms) と [Google Privacy Policy](https://policies.google.com/privacy) を示します。同意しない場合は URL だけの入力になります。
- **表示**: API 由来の詳細に「YouTube提供のデータ」、チャンネル名、出典リンクを出します。
- **取らないもの**: 字幕・キャプション、音声、文字起こし、有料の AI は使いません。説明文に材料・手順の見出しが無いときは推測せず空にします。分量は範囲や「少々」のとき null にし、元の行は材料メモに残します。
- **対象外のホスト**: `music.youtube.com` や `youtube-nocookie.com` は動画 ID の許可リストに入れていません。YouTube 所有のホストの HTML は取得しません。

偽のホスト（`youtube.com.evil.com` など）は動画 ID として採用しません。

## AIと相談して直す

レシピ詳細の「AIと相談して直す」で、Gemini と会話しながらレシピを直せます（`app/recipe/chat.tsx`）。

- 最初の送信の前に、何を送るかと Gemini 無料枠の条件を示して同意を取ります。同意は画面を開くたびに取り直します。
- 送るのはタイトル・説明・人数・調理時間・材料・手順と入力した文だけです。メモ・タグ・画像・出典 URL は送りません。取り込みトークンが必要です。
- AI の案は変更点（追加・変更・削除）として表示します。「この案を反映」で編集画面に入り、保存は自分で押します。続けて頼むと、直前の案をもとに直します。
- 会話は画面を閉じると消えます。端末にもサーバーにも保存しません。
- サーバー側は `services/extractor` の `POST /recipe-chat` です（同じ `RECIPE_GEMINI_API_KEY` を使います）。

## 単体の Android APK（個人用）

ストアには出しません。この端末に直接入れるリリース APK です。パッケージ名は `com.yusukekkk.recipeapp`、`versionCode` は 1 からです。

Expo Go で作ったデータは APK へ自動では移りません。Expo Go のアプリ ID とこの APK のアプリ ID は別なので、SQLite も SecureStore も別の領域です。一覧の「バックアップを書き出す」で JSON を共有し、APK の「バックアップから復元」で戻してください。残っている同じ ID のレシピは上書きしません。削除済みの同じ ID は、ファイルの内容で戻します。ファイルに無いレシピは消しません。形式はバージョン 2 です。バージョン 1 のファイルも読めますが、YouTube Data API 由来の本文が入っていれば、書き込む前に同じ規則で落とします。期限は延ばしません。

書き出したファイルは端末のキャッシュに残し、次に書き出すときに消します。共有先のアプリが共有シートを閉じたあとでファイルを読むことがあるためです。

画像（`image_uri`）はバックアップに入れません。端末内のパスは別のインストールでは使えないためです。新しく追加したレシピの画像は空です。削除済みの同じ ID を戻すときは、端末に残っている画像を消しません。

YouTube Data API 由来のレシピは、本文を書き出しません。残すのは id、出典 URL、自分で書いたメモ、作成・更新時刻、タグ、そして由来が明示的に `user` の人数・時間・画像の由来だけです。タイトルは「YouTubeレシピ（再取得が必要）」に置き、説明・材料・手順・チャンネル名・動画 ID・取得時刻・期限・`api_source` は入れません。`needsRefetch` を付け、復元すると出典 URL のある手動レシピになります。API の出所は残りません。詳細の再取得から、もう一度取り込めます。手入力のレシピは画像以外をすべて書き出します。

20MB を超えるファイルは、中身を読む前に拒否します。ピッカーがサイズを返すときはその値と、expo-file-system の File の実サイズの両方を見ます。ピッカーのサイズが無いときは File のサイズを見ます。どちらも分からないときは読みません。

取り込みトークン、同意、その他の設定はバックアップに入りません。トークンは SecureStore（キー `extractor_token`）にあります。以前 SQLite の `extractor_device_token` に保存していた値は、最初に読み出すときに SecureStore へコピーし、読み戻した値が一致したときだけ SQLite から消します。コピーに失敗したとき、または SecureStore の値と SQLite の値が違って SecureStore 側を消せないときは、SQLite の値を残してそれを返します。確認できない SecureStore の値は使いません。保存に失敗したときは取り込み画面に通知し、取得中の表示は残しません。APK では取り込み画面にトークンを一度入れ直してください。

Android の自動バックアップはオフです（`allowBackup: false`）。`SYSTEM_ALERT_WINDOW` と外部ストレージの読み書き権限は要求しません。バックアップの選択と共有は Storage Access Framework（ドキュメントピッカーと共有シート）で行い、これらの権限が無くても動きます。

### ローカルでリリース APK を作る

必要なもの: JDK 17、Android SDK（環境変数 `ANDROID_HOME` または `ANDROID_SDK_ROOT`）。

```bash
npx expo prebuild --platform android
cd android
GRADLE_USER_HOME=<private dir> GRADLE_RO_DEP_CACHE=$HOME/.gradle/caches ./gradlew assembleRelease
```

APK は `android/app/build/outputs/apk/release/app-release.apk` です。`android/` と `ios/` は prebuild が生成し、このリポジトリには含めません。prebuild をやり直すと `android/` は作り直されます。署名の置き場所は次の節です。`GRADLE_RO_DEP_CACHE` は省けます。

### 署名

キーストアとパスワードはリポジトリの外に置きます。このリポジトリ、`app.json`、`~/.gradle/gradle.properties` には書きません。`*.keystore` と `*.jks` は gitignore しています。署名の設定を `~/.gradle/gradle.properties` に置いてはいけません。

署名に使うのは、リポジトリの外に作る専用の `GRADLE_USER_HOME` だけです。ディレクトリのモードは `700`、その中の `gradle.properties` のモードは `600` にします。そのファイルに次の4つを書きます。値はこの説明には書きません。`store.file` はリポジトリの外にあるキーストアの絶対パスです。

- `android.injected.signing.store.file`
- `android.injected.signing.store.password`
- `android.injected.signing.key.alias`
- `android.injected.signing.key.password`

`app.json` の config plugin（`plugins/withReleaseSigningGuard.js`）が、prebuild のたびに `android/app/build.gradle` を直します。`expo prebuild --clean` のあとでも残ります。`android/` は手で編集しません。リリースの `signingConfig` は debug 鍵を使わず、上記の注入プロパティで署名します。`assembleRelease` または `bundleRelease` がタスクグラフにあるのに4つのどれかが空なら、値を表示せずにビルドを止めます。debug 鍵への黙った切り替えはありません。

`android/` で次を実行します。`GRADLE_RO_DEP_CACHE` は依存キャッシュを読み取り専用で使う任意の指定です。

```bash
GRADLE_USER_HOME=<private dir> GRADLE_RO_DEP_CACHE=$HOME/.gradle/caches ./gradlew assembleRelease
```

## 今後の予定

- 写真の取り込み（端末ローカル）
- YouTube API キーの発行（別作業）
- 取り込みサーバーのデプロイ（未実施）
- インスタンスをまたぐレート制限（外部ストア。未実施）
- Supabase などへの同期（リポジトリ層の差し替え）

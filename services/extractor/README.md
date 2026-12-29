# レシピ取り込みサーバー

アプリとは別のプロセスです。一般ページの schema.org Recipe（JSON-LD）と、YouTube 動画の **YouTube Data API v3** `videos.list`（`part=snippet`、長さが必要なときだけ `part=contentDetails`）を扱います。サーバー側の任意機能として、Gemini による動画区間の解析（`video-analyze`）と、雑誌・書籍ページの画像からのレシピ解析（`image-analyze`）があります。YouTube の HTML、oEmbed、字幕、音声は取りません。Gemini のキーが無いときは動画解析と画像解析は動きません。

**このディレクトリはデプロイしていません。** この変更でもデプロイせず、Vercel の環境変数も設定しません。Vercel 用の入口は `api/extract.ts`、`api/recipe-chat.ts`、`api/video-analyze/plan.ts`、`start.ts`、`status.ts`、および `api/image-analyze/start.ts`、`status.ts` です。プロジェクトは作っておらず、公開 URL はありません。すべての URL や YouTube が自動でレシピになるわけではありません。JSON-LD が無いページは `no_recipe` です。YouTube は API キーが無いと取得しません。

## 有効化（既定は停止）

次の両方が無いと、`POST /extract` は **503** `not_configured` です。

- `EXTRACTOR_ENABLED` が文字列の `1`
- `EXTRACTOR_TOKEN_SHA256_LIST` が、受け付けるトークンの SHA-256 十六進（64文字）をカンマ区切りにしたもの

リクエストは `Authorization: Bearer <トークン>` が必要です。トークンそのものは環境変数に置きません。比較は SHA-256 の定数時間比較です。トークンが無い、または一致しないときは **401** です。同じ接続元アドレスから 10 分間に 20 回失敗すると、その後はトークンを比べずに **429** を返します。

トークンは **32 文字以上のランダムな文字列**にしてください（例: `openssl rand -base64 32`）。ソルトの無い SHA-256 なので、短いトークンや推測できるトークンはハッシュから総当たりで戻せます。サーバーは設定されたハッシュから元のトークンの長さや強さを確かめられません。

アプリのバンドルにトークンはありません。利用者が取り込み画面で入力し、その端末の SQLite にだけ保存します。空のときはアプリは通信しません。

## API キー（別作業・未設定）

YouTube のキー発行と配置は、このリポジトリの作業範囲外です。置く場所はサーバーの環境変数 `YOUTUBE_API_KEY` だけです。未設定のときは動画 URL に対して次を返します。

```json
{ "ok": false, "code": "youtube_not_configured", "message": "YouTube APIキーが設定されていません" }
```

呼び出しは固定の `https://www.googleapis.com/youtube/v3/videos` です。利用者の URL をホストに使いません。ログには API キー、リクエスト URL、クエリ、ボディ、トークンを出しません。

動画解析のキーはサーバーの環境変数 `RECIPE_GEMINI_API_KEY` だけです。アプリのバンドルや `EXPO_PUBLIC_*` には置きません。未設定のとき `POST /video-analyze/start` と `GET /video-analyze/status`、および画像解析の start / status は **503** `gemini_not_configured`（メッセージは「動画解析が未設定です」）です。応答に環境変数名は入れません。

## 動画解析（任意・サーバーのみ）

経路は次の3つです。ローカルサーバーは `/video-analyze/...` と `/api/video-analyze/...` の両方を受けます。Vercel の関数は `api/video-analyze/` の3ファイルです。

- `POST /video-analyze/plan` … 区間の計画だけ。ジョブは保存しません。本文に `youtubeConsent` と `geminiConsent` の両方が真偽値の `true` である必要があります。どちらかが欠ける、文字列の `"true"` である、などのときは **403** `consent_required` です。`durationSec` が無いときは、`YOUTUBE_API_KEY` があれば `videos.list` の `part=contentDetails` で長さを見ます。キーも長さも無いときは `{ "clips": [{ "start": 0, "end": 180 }], "warning": "duration_unknown" }` です。長い動画は 180 秒の窓を 10 秒重ね、最大 8 区間です。
- `POST /video-analyze/start` … 1区間につき Gemini Interactions を `background: true` で1回作ります。成功時は `{ "ok": true, "handle": "..." }` だけです。`interactionId` は返しません。キーは `x-goog-api-key` ヘッダだけで、URL には付けません。
- `GET /video-analyze/status?handle=` … 署名付きの handle を検証してから、束縛された interaction を1回 GET します。クエリの `id` は使いません。`id` だけのリクエストは Gemini を呼ばず **400** です。`start` と `end` を付けたときは handle の区間と一致する必要があります。ループはクライアントです。`completed` のときだけ `observations` を返します。モデル文は主に `steps`（`type=model_output` の `content[].text`）にあり、トップレベルの `model_output` / `outputs` はフォールバックです。文が無い・解釈できない completed は空配列ではなくエラー（502 `gemini_error`）です。応答にもログにも interaction id と handle は出しません。Gemini の生ペイロードは返しません。

handle はサーバーだけが戻せます。平文は `v1|トークンSHA-256|videoId|start|end|interactionId|issuedAtMs` で、AES-256-CTR のあと HMAC-SHA256 です（encrypt-then-MAC）。鍵は新しい環境変数ではなく、`RECIPE_GEMINI_API_KEY`（前後の空白を除いた値）を IKM にした HKDF-SHA256 です。info は `recipe-extractor/video-analyze-handle/v1`、salt は `recipe-extractor/video-analyze-handle/v1/salt` で、どちらも固定の公開ラベルです。先頭 32 バイトが AES 鍵、残り 32 バイトが HMAC 鍵です。このキーをローテーションすると、未使用の handle は無効になります。有効期限は発行から 24 時間です（Gemini 無料枠の stored interaction の保存期間と同じです）。別の端末のトークンでは検証できません。

開始回数の上限はプロセス内のメモリだけです。**永続ではありません。** UTC の日が変わると、そのプロセスの中だけで数を戻します。1トークン（端末）あたり 1 日 16 回（最長の動画は 8 区間なので 2 本分）、全トークン合計 30 回です。再起動や別のサーバーレス実体では共有されません。日をまたいで残す制限にするには外部ストアが要ります。そのストアは作っておらず、接続もしていません。課金は接続していないので、Gemini 無料枠のクォータが実際の上限です。明確な失敗（`quota_exhausted` と、HTTP エラーとして確定した `gemini_error`）だけ枠を返します。タイムアウトと、応答が壊れていて interaction が作られたか分からない開始は枠を返しません。成功した開始は、同じプロセスの中で同じ端末トークン・動画・区間について 10 分間、同じ handle を返します。その間は Gemini を再度呼ばず、枠も追加で消費しません。この冪等マップもメモリ上のベストエフォートで、実体をまたいで共有しません。

サーバーはジョブを保存しません。クライアントが持つのは handle だけです。Gemini の無料枠では、保存された interaction（stored interactions）は Google 側で約 1 日残ります。

## 雑誌・書籍の画像解析（任意・サーバーのみ）

経路は次の2つです。ローカルサーバーは `/image-analyze/...` と `/api/image-analyze/...` の両方を受けます。Vercel の関数は `api/image-analyze/start.ts` と `api/image-analyze/status.ts` で、どちらも `maxDuration` 30 秒です。

- `POST /image-analyze/start` … 雑誌または書籍のレシピページの JPEG を 1〜4 枚受け、Gemini Interactions を `background: true` で1回作ります。認証、`EXTRACTOR_ENABLED`、トークンのハッシュ、10 分 30 回の一般制限は動画の start と同じです。本文は `{ "geminiConsent": true, "images": [{ "mimeType": "image/jpeg", "data": "<base64>" }] }` です。`fallbackOf` を付けると、同じ端末の primary handle に対する代替開始です。成功時は `{ "ok": true, "handle": "...", "model": "primary" | "fallback" }` です。
- `GET /image-analyze/status?handle=` … 画像用の handle を検証してから interaction を1回 GET します。認証と 10 分 600 回の status 制限は動画の status と同じです。

`geminiConsent` が真偽値の `true` でないときは Gemini を呼ばず **403** `consent_required` です。`images` は 1〜4 件です。`mimeType` は `image/jpeg` だけ、`data` は標準の base64（長さが 4 の倍数）です。復号後は 1〜1,500,000 バイト、合計 2,900,000 バイト以下、先頭が JPEG の `FF D8 FF` です。どれかに外れると **400** `invalid_images` です。未知のトップレベル項目は無視します。画像バイトは応答にもログにも出しません。

この経路だけ本文の上限は 4,000,000 バイト、本文の読取は 20 秒です。サイズを超えると **413** `request_too_large`、20 秒の読取が止まったときは **408** `request_timeout` です。他の経路は 4KB と 5 秒のままです。キーが無いときは **503** `gemini_not_configured` で、メッセージは従来どおり「動画解析が未設定です」です。画像の `consent_required` / `quota_exhausted` / `gemini_error` はコードを動画と共有し、文面だけ写真用です（「写真の解析には、このリクエストでの同意が必要です」「写真の解析の利用枠に達しました」「写真の解析に失敗しました」）。

モデルの既定は主系 `gemini-4-hydrogen`、代替 `gemini-3.8-flash` です。`GEMINI_IMAGE_MODEL` と `GEMINI_IMAGE_FALLBACK_MODEL` は、前後の空白を除いた値が `/^[a-z0-9][a-z0-9.-]{0,63}$/` に合うときだけ使います。合わなければ既定です。代替が主系と同じ文字列のときは代替はありません。リクエストに `generation_config` と `resolution` は入れません。background では `store: true` が必須です。作成時に `store: true` を明示して送り、終端で DELETE します。入力は画像パートのあとにプロンプトのテキストパートです。`response_format` は JSON schema です。キーは `x-goog-api-key` ヘッダだけで、URL には付けません。

日次の開始上限は動画とは別のプロセス内メモリです。UTC の日ごとに、1トークン 6 回、全トークン合計 30 回です。画像の枚数に関係なく開始 1 回で 1 です。超えると **429** `rate_limited` です。interaction が作られなかった明確な失敗（`quota_exhausted` と `gemini_error`）だけ枠を返します。タイムアウトと、応答が壊れていて作られたか分からない開始は返しません。同じ画像列（トークンと各画像のハッシュ）は 10 分間同じ handle を返し、その間は Gemini を呼ばず枠も消費しません。主系の interaction を `fallbackOf` または終端の status で削除したときは、その handle を指す冪等エントリも消します。同じ画像の次の開始は、死んだ handle を返さず新しい interaction を作ります。同時に届いた同一の開始は、最初の1回の結果を待ちます。期限の切れた冪等エントリ、前の UTC 日の日次カウント、24 時間を過ぎた代替の記録は、それらのマップを触るたびに捨てます。

主系の作成が失敗したとき（429 や 503、タイムアウトを含む）は、画像がまだメモリにあるので直ちに代替で作ります。作成できたあとは、作成から 12 秒を上限に 2 秒間隔で GET します。各早期 GET の待ちは、その窓の終わりまで（開始期限から代替用の残り約 4 秒を引いた時刻を超えない）です。窓の中で終わらない GET は打ち切り、主系を削除せず主系の handle を返します。早期の GET が 404 のときは通信失敗ではなく主系の失敗です。handle は出さず、ベストエフォートで削除し、間に合えば代替を作り、間に合わなければ `gemini_error` です。それ以外の通信失敗では主系の handle を返します。開始の 25 秒は呼び出しの開始から測り、アップロードの時間を含みます。本文を読み終えた時点で 1 回の作成に足りない（残りが約 4 秒 + 1 秒未満）ときは、日次枠を消費せず interaction も作らず **504** `timeout` です。早期の GET で失敗・未完了・キャンセル・`requires_action`（`errors` の `RESOURCE_EXHAUSTED` を含む）なら、主系を削除して代替を作り、代替の handle を返します。まだ `in_progress`、またはその窓で `completed` なら主系の handle を返します（早期の completed では削除しません）。残り時間が足りない、または代替モデルが無いときは、死んだ主系の handle は返さず、対応するエラーを返します。この失敗では枠を返しません。

`fallbackOf` は同じ端末の primary 用 handle だけを受けます。検証できないもの、期限切れ、fallback の handle、別の端末の handle は **400** `invalid_handle` です（期限切れでも 410 にはしません）。代替モデルが無ければ **409** `no_fallback` です。この判定は「1回だけ」の記録より前です。1つの primary handle につきプロセス内で1回だけで、2回目は **409** `fallback_used` です。日次枠は消費しません。代替の作成と主系の DELETE は、呼ぶ直前に残りの期限を測り直します。期限内に終わらない呼び出しは始めません。interaction id が無い timeout と壊れた応答は「1回だけ」の記録を外します。id が返ったときは fallback の handle を返し、主系の DELETE は残時間だけで行い、残りが 1 秒未満なら DELETE しません。

両方の作成が失敗したとき、両方がクォータ（402、429、`RESOURCE_EXHAUSTED`）なら **429** `quota_exhausted`、どちらかがタイムアウトなら **504** `timeout`、それ以外は **502** `gemini_error` です。

handle は動画とは別の encrypt-then-MAC です。平文は `v1|トークンSHA-256|interactionId|role|modelId|imageCount|issuedAtMs` です。HKDF の info は `recipe-extractor/image-analyze-handle/v1`、salt は `recipe-extractor/image-analyze-handle/v1/salt` です。動画の handle はここでは検証できず **400** `invalid_handle` です。画像の handle を動画の status に渡すと、動画側の規則で **403** `invalid_handle` です。有効期限は 24 時間で、期限切れの status は **410** `expired_handle` です。

status の `in_progress` は `{ "ok": true, "status": "in_progress", "fallbackAvailable": true | false }` です。`fallbackAvailable` は role が primary で、設定上の代替モデルが主系と異なり、発行から 60 秒以上たっているときだけ true です。role が fallback のときは常に false です。失敗のときは 60 秒を待たず、primary かつ代替があれば true です。`completed` は正規化した `recipes` と `model`（role）と `modelId` を返します。終端（完了、失敗、モデル出力が不正）では interaction を DELETE します。status の GET と DELETE は呼び出し開始から 25 秒の一つの期限に収めています。GET は最大 15 秒で、残りから DELETE 用の 5 秒を引いた時間（最短 1 秒）です。DELETE は最大 5 秒で、残りが 1 秒未満なら DELETE せずログは `deleted: false` です。レシピと failed の本文は DELETE の成否に依存しません。DELETE が失敗しても応答は変えません。応答に `deleted` は含めません。ログの `deleted` だけが成否です。モデル出力が無い、またはレシピの形でない completed は `{ "status": "failed", "errorCode": "gemini_failed" }` です。遠隔の `failed` で `error` または `errors[]` の code が `RESOURCE_EXHAUSTED` のときは `errorCode` が `quota_exhausted` です。GET が 404 のときは **410** `result_gone` です。未知の status は **502** `gemini_error` で、削除しません。通信の 5xx は **502**、タイムアウトは **504** です。

正規化では、印刷された `amountText` を換算せず、空文字は null にします。`servings` は `servingsText` が整数 + `人分` または `人前` のときだけ数値にし、`2〜3人分` や `4個分` は null です。`imageIndex` は 0 以上かつ画像枚数未満の整数だけ残します。空のタイトルかつ材料も手順も無いレシピは落とします。落とさなければタイトルは空文字のまま残します。件数と文字数は上限で切り詰め、失敗にはしません。レシピが 0 件でも completed です。

プロンプトは、雑誌・書籍のページが順不同であり得ること、画像番号と `imageIndex`、縦書きと段組みの読み順、同じ料理は1つのレシピにまとめること、分量は印刷のまま、人数表記、材料の小見出し、注記、手順の見出しと本文、記事・店・価格・広告・栄養成分・クレジットを除くこと、見えない内容を補わないこと、不安な箇所を `uncertain` に短い日本語で書くことを指定します。

ログの event は `image_start` と `image_status` です。出すのは status、エラーコード、画像枚数、復号後の合計バイト、model role、fallback（開始では代替を始めたか、status では `fallbackAvailable`）、earlyFallback、完了時のレシピ件数、deleted、durationMs だけです。handle、トークン、キー、画像、モデルの本文は出しません。

画像はディスクに書かず、リクエストを超えてキャッシュせず、ログにも出しません。このプロセスが覚えるのは日次の回数と、ハッシュと handle だけの冪等マップです。Google は background の interaction を、終端の status で DELETE するまで保持します（`store: true` が background に必須なためです）。アプリが最後まで poll しないときは、Google 側の保存期間（無料枠で約 1 日）に従います。完了後の status は **410** `result_gone` になるので、アプリは最初の completed 応答を保持します。25 秒の予算はアップロードの時間を含み、呼び出しの開始から測ります。本文を読み終えたあとから 25 秒を足すことはしません。この変更はデプロイせず、環境変数も設定しません。

無料枠の既定値は 1 日 10,000 ユニットです。`videos.list` は 1 回につき 1 ユニットです。キーは未設定なので、この枠は使っていません。

## 起動（ローカルだけ）

リポジトリのルートで、有効化するとき:

```bash
EXTRACTOR_ENABLED=1 EXTRACTOR_TOKEN_SHA256_LIST=<64桁のhex> YOUTUBE_API_KEY=... PORT=8787 npm run extractor
```

`npm run extractor` は `node services/extractor/start.cjs` です。追加の依存パッケージはありません。キーがまだ無いときは `YOUTUBE_API_KEY` を付けずに起動できます。YouTube 以外の JSON-LD は、上の有効化が済んでいるときだけ動きます。

アプリ側の `EXPO_PUBLIC_EXTRACTOR_URL`（例: `http://192.168.1.10:8787`）は接続先であって秘密ではありません。

- `POST /extract` … `Content-Type: application/json`、本文は 4KB まで（画像解析の start だけ 4,000,000 バイト、読取 20 秒）。本文は `{ "url": "https://..." }`。YouTube Data API を使うときは、その URL 自体が動画 URL であり、かつ `youtubeConsent` が真偽値の `true` である必要があります（例: `{ "url": "https://www.youtube.com/watch?v=...", "youtubeConsent": true }`）。文字列の `"true"` は同意になりません。同意が無い動画 URL は API を呼ばず `youtube_consent_required` です。一般 URL の取得が YouTube へ転送されたときは API を呼ばず `{ "ok": false, "code": "redirected_to_youtube", "videoUrl": "https://www.youtube.com/watch?v=..." }` を返します。同意があっても、元の URL が動画 URL でなければ API は呼びません。アプリはそこで同意を取り、同意したときだけ動画 URL で送り直します。
- それ以外のメソッドは 405、JSON 以外は 415、大きすぎる本文は 413、本文が 5 秒以内に届かないときは 408 `request_timeout`
- 未知のパスは 404 `not_found`
- `GET /health` … `{ "ok": true }` だけ。キーやトークンの有無は返しません
- すべての応答に `Cache-Control: no-store`

成功時は `{ "ok": true, "drafts": [ ... ] }` です。JSON-LD が複数あれば配列のまま返し、材料や手順はまとめません。YouTube は要素が1つの配列です。

`api/extract.ts` は同じ処理を `export default function handler(req, res)` で出します。型は `node:http` です。`@vercel` のパッケージは使いません。

## AIとのレシピ相談（任意・サーバーのみ）

`POST /recipe-chat`（Vercel では `api/recipe-chat.ts`）。アプリの「AIと相談して直す」が使います。

- 本文は `{ "geminiConsent": true, "recipe": {...}, "messages": [{ "role": "user" | "assistant", "text": "..." }] }` です。`geminiConsent` が真偽値の `true` でないときは Gemini を呼ばず **403** `consent_required` です。
- `recipe` はタイトル・説明・人数（不明なら null）・調理時間・材料・手順だけです。メモ・タグ・画像・出典 URL は受け取りません。形と上限は `src/shared/chat/recipeChat.ts`（材料 60、手順 40、会話 20 件など）で、超えると **400** `invalid_recipe` / `invalid_messages` です。この経路だけ本文の上限を 256 KiB にしています。
- Gemini Interactions を **同期・`store: false`** で呼びます（`background` なし）。Google 側に interaction を残しません。会話はアプリが毎回すべて送り、サーバーは何も保存しません。
- 主系は `gemini-4-hydrogen`（`thinking_level: low`。`minimal` は API が 400 を返すので使いません）。Hydrogen は Google 側の待ち行列で 30 秒を超えることがあり、インストール済みアプリの打ち切りは 35 秒（APK 固定）です。30 秒は Gemini を呼び始めた時点（リクエスト本文を読み終えたあと）から測り、その期限内に応答します。主系が 12 秒以内に妥当な返事を返さない（またはそれより前に失敗する）ときは、`gemini-3.5-flash-lite`（`generation_config` なし、同じ `store:false` / schema / 入力）を並行で打ち、先に妥当な返事を返した方を採用して他方を中止します。全体期限は Gemini 開始から 30 秒のままです（`CHAT_GEMINI_TIMEOUT_MS`。フォールバックは残時間だけ。残が約 1 秒未満なら打ちません。`api/recipe-chat.ts` の `maxDuration` 35 秒以内。`vercel.json` は変えません）。
- 構造化出力（`response_format` の JSON schema）で `{ reply, recipe | null }` を受け、サーバーで同じ上限で検査してから `{ "ok": true, "reply": "...", "proposal": {...} | null }` を返します。形の崩れた提案は捨て、返事だけ返します。HTTP の成功・失敗の形は従来どおりです。
- ログは `event`・`status`・エラーコード・会話の件数・提案の有無・所要時間・成功時の `model`（`primary` / `fallback`）・フォールバックを始めたか（`fallback`）だけです。レシピ、会話、返事、キーは出しません。
- キーは動画解析と同じ `RECIPE_GEMINI_API_KEY` です。未設定なら **503** `gemini_not_configured` です。

## レート制限

- `extract`、`plan`、動画の `start`、画像の `start` … 認証済みトークン（一致した SHA-256）ごとに 10 分 30 回。画像の日次 6 回 / 全体 30 回はこれとは別枠で、動画の日次 16 回 / 全体 30 回とも別です
- `status` … 動画も画像も、トークンごとに別枠で 10 分 600 回（8 秒ごとのポーリングを 8 区間同時に行っても足りる量）
- `recipe-chat` … トークンごとに別枠で 10 分 40 回
- 認証の失敗 … 接続元アドレスごとに 10 分 20 回。認証前なのでアドレスしか鍵が無い

Vercel の背後では接続元が Vercel のプロキシになるため、認証後の制限はアドレスではなくトークンで数えます。

どの制限もプロセス内の Map です。**インスタンスごとのベストエフォートであり、全体の制限ではありません。** 再起動や別のサーバーレス実体では共有されません。ユーザー単位で残る制限にするには外部ストア（例: Vercel Marketplace の Upstash Redis 無料プラン）が要ります。そのストアは作っておらず、接続もしていません。

## YouTube データの扱い

- 動画 ID は `watch?v=`、`youtu.be/<id>`、`/shorts/`、`/embed/`、`/live/` のみ。ID は `[A-Za-z0-9_-]{11}`。許可ホストは `youtube.com`、`www.youtube.com`、`m.youtube.com`、`youtu.be` だけです。`music.youtube.com` と `youtube-nocookie.com` は対象外です。
- 偽ホストは動画 ID にしません。YouTube 所有ホストの HTML は取得しません。
- 説明文は見出し（材料 / 【材料】 / Ingredients、作り方 / 手順 / Steps / Instructions / How to make）があるときだけ材料と手順に分けます。見出しが無ければ空です。
- アプリは取得前に同意を取り、端末へ最大 30 日保存します。期限後はオフラインのまま自動削除します。メモと出典 URL は残します。再取得と削除は利用者の明示操作です。
- 字幕・キャプション、音声、文字起こしは取りません。

## 一般 URL と SSRF

JSON-LD の Recipe だけを採用します。接続前に `dns.lookup`（`all: true`）で全アドレスを見て、1つでも非公開なら拒否します。その後の TCP は `node:http` / `node:https` の `lookup` で、検査済みのアドレスだけを返します。Host と TLS の servername は元のホスト名のままです。検査のあとに DNS が変わっても、別のアドレスへは繋がりません。

あわせて次を拒否します。

- プライベート、ループバック、リンクローカル、CGNAT、メタデータ、ドキュメント用アドレス
- `localhost`、`.local`、`.internal`、`googleapis.com`
- URL 内の認証情報
- 80 と 443 以外のポート
- リダイレクトは手動で最大 3 回。4 回目は拒否。毎回 URL と DNS を検査し直す。https から http へのリダイレクトは拒否
- 接続先は検査済みアドレスのうち最初の IPv4、無ければ最初の IPv6。ホストが IP リテラルのときは TLS の servername（SNI）を送らない
- 全ホップ合計の期限は 10 秒。DNS、接続、ヘッダ、本文、展開、リダイレクトを一つの絶対タイマーで打ち切ります。1バイトずつ届いても期限は延びません。切れたときはリクエスト、応答、zlib を破棄します。
- Content-Type は `text/html`、`application/xhtml+xml`、`application/json`、`application/ld+json` のみ
- 圧縮前と展開後のどちらも 2MiB まで。gzip / deflate / br は zlib で途中打ち切り
- Cookie は送らない。ヘッダは固定

テスト用の差し替え（名前解決と、ローカル待受へだけ許すフック）は関数引数です。環境変数では有効になりません。本番のハンドラはその引数を渡しません。

## Vercel（未デプロイ。アカウントは変えていない）

このディレクトリはまだデプロイしていません。置くときの設定は次です。

- Root Directory: `services/extractor`
- Framework Preset: Other
- Node.js Version: 22.x（`package.json` の `engines.node`。ローカルの確認は Node 24 でも可）
- `vercel.json`: 動画系と extract と画像解析は `maxDuration` 30 秒、`api/recipe-chat.ts` だけ 35 秒（Hobby 上限は 300 秒）
- Install Command: 空でよい（`dependencies` は空）
- Build Command: 空でよい。共有コードは `shared-generated/` としてこのディレクトリの中に入れる
- Include Files: 追加なし。`shared-generated` は Root Directory の内側にある
- 関数: `api/extract.ts`、`api/recipe-chat.ts`、`api/video-analyze/plan.ts`、`api/video-analyze/start.ts`、`api/video-analyze/status.ts`、`api/image-analyze/start.ts`、`api/image-analyze/status.ts`（いずれも `export default function handler(req, res)`。型は `node:http`）

Vercel の Root Directory を `services/extractor` にすると、親の `src/shared` はアップロードされません。抽出が使う純モジュールは `services/extractor/shared-generated/` にコピーします。モノレポで `src/shared` を直したあとは、デプロイ前に次を実行します。

```bash
node services/extractor/scripts/sync-shared.cjs
node services/extractor/scripts/sync-shared.cjs --check
node services/extractor/scripts/check-isolated.cjs
# コピーと検査を一度に行うとき（ローカル用）
node services/extractor/scripts/check-isolated.cjs --sync
```

`--check` は `src/shared` と `shared-generated` を比べるだけで、書き込みません。足りない、余分、または古いファイルがあると終了コード 1 です。

`check-isolated` は親があれば `sync-shared.cjs --check` で差分が無いことを確かめ（書き込みはしない。CI で古いコピーを検出するため）、`--sync` を付けたときだけ先にコピーします。そのあと `tsconfig.isolated.json`（`rootDir` はこのサービス）で `tsc --noEmit` します。サービス配下以外のファイルがコンパイルに入っていたら失敗します。環境変数 `EXTRACTOR_ENABLED`、`EXTRACTOR_TOKEN_SHA256_LIST`、必要なときだけ `YOUTUBE_API_KEY` と `RECIPE_GEMINI_API_KEY` は Vercel のプロジェクト設定に置きます。リポジトリには置きません。この変更ではデプロイせず、それらの環境変数も設定しません。耐久のある回数制限は主張しません。

## チェック

```bash
npx tsc --noEmit -p services/extractor/tsconfig.json
node services/extractor/scripts/check-isolated.cjs
npx jest --ci --watchman=false
```

## Vercel パッケージ構成（デプロイ時の前提）

- Vercel の Root Directory は `services/extractor`。このディレクトリだけで完結します（`shared-generated/` を同梱、リポジトリ直下の `node_modules` には依存しない）。
- `package.json`: `engines.node = "22.x"`、`"type"` 指定なし（= CommonJS）。`devDependencies` に `typescript` と `@types/node`（22系）、`package-lock.json` 同梱。Install は既定（`npm ci` / `npm install`）、Build Command は空で可（Vercel が `api/*.ts` を `tsconfig.json` に従って変換）。
- `tsconfig.json`（デプロイ用）: `module`/`moduleResolution` = `nodenext`、`types: ["node"]`、テスト除外。出力は CommonJS なので `import` 文のまま実行される ESM 不一致は起きません。テスト込みの型検査は `tsconfig.test.json`。
- Vercel プロジェクト側の Node.js Version 設定も 22.x にそろえてください（`engines` と食い違うと実行時バージョンが変わる可能性があります）。
- ローカルでの本番相当確認（リポジトリ直下の依存を使わない）:
  1. このディレクトリだけを空の一時ディレクトリへコピー
  2. `npm ci && npm run build && npm run smoke`
  3. 設定が無い状態で `503 not_configured`（`Cache-Control: no-store`）が返れば OK。
- 実際のデプロイで動くかは、無効状態で再デプロイ後に実行時バージョンと 503 応答を確認するまで未確認です。

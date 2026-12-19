# 設計

使い方と入れ方は [README](../README.md)。ここには、なぜそう作ったかと、LINE について確かめたことを書く。

## 前提

- LINE 公式アカウントを 1 つ、少人数のグループ (家族、友人、サークルなど) に入れて使う。読むのも送るのも公式アカウントとして (個人の LINE は扱えない)
- 使う人は 1 人か数人。未読の印は 1 つだけ持つ (MCP のクライアントごとには持たない)
- 返信を確かめてから送る運用は AI の側でやる。サーバーは、誤って送ったときの害を小さくする守りだけを持つ (下の「送信の守り」)

## 構成

| 入口 | 中身 |
| --- | --- |
| `POST /webhook/line` | LINE の Webhook |
| `/mcp` | MCP (Streamable HTTP、セッションなし) |
| `/.well-known/*`、`/oauth/*`、`/auth/google/callback` | OAuth の認可サーバーと、許可の画面のログイン |
| `GET /media/<キー>?s=<署名>` | 送った画像 (LINE が取りに来る。下の「画像を送る」) |
| `GET /media/<メッセージの id>?e=<期限>&s=<署名>` | 届いた画像やファイルを渡す (下の「ファイルを渡す」) |
| `/healthz` | 死活の確かめ (D1 に問い合わせる) |

- Cloudflare Workers + D1 (メッセージ、トークン、メディア) + Cron Triggers (5 分ごと)。メディアは R2 にも置ける
- Webhook を受けたあとの仕事 (名前を引く、メディアを取る) は `waitUntil` で応答のあとに回し、取りこぼしは Cron で拾う
- TypeScript、Hono、`@modelcontextprotocol/server`、zod。LINE の API は fetch で直接呼ぶ (SDK は Node の API に寄っているので使わない)
- Workers の無料プランの CPU は 1 回 10 ms。冷えた isolate の最初のリクエストが重い (下の「CPU 時間」)

## Webhook で受けて保存する

- 署名 (`x-line-signature`) を、生の本文とチャネルシークレットで確かめる。合わなければ 401
- 同じ `webhookEventId` は 1 度だけ保存する (再配送で同じイベントが来る)
- 保存するもの
  - 生のイベント (JSON) と受けた時刻
  - メッセージ: 会話 (グループ / 1 対 1)、送った人の `userId`、時刻、種類、本文、`markAsReadToken`、引用元
  - 画像・動画・音声・ファイルは、受けたあとにコンテンツを取って置く (LINE 側は保持期間に限りがある)。`MEDIA_RETENTION_DAYS` を過ぎたら消し、メッセージには「期限で消した」とだけ残す
  - 置き場は、R2 のバインディング (`MEDIA`) があれば R2、なければ D1 の `media` 表。R2 は無料の枠の中でも支払い方法の登録が要るので、既定は D1 にした。D1 の 1 行は 2 MB までなので、1 つ 1.4 MB まで (base64 で持つ。MCP の image コンテンツも base64 なので、読むときに変換しなくて済む)。超えるものは種類と大きさだけ残し、「大きくて残せない」と返す。LINE の写真はふつう 1 MB に収まり、動画やファイルは超えやすい
  - `unsend` (送信取り消し) が来たら、本文とメディアを消し、「取り消された」とだけ残す
  - `join` / `leave` / `memberJoined` / `memberLeft` / `follow` / `unfollow`
- 許可していないグループの発言は保存しない。招待されたら知らせる
- 名前は、初めて見た `userId` について引き、表示名は日に 1 回まで引き直す
- このアカウントに話しかけられたら知らせる。AI は自分から読みに来ないと気づかないので、人や AI を動かすきっかけにする。本文は知らせず (知らせの先は外のサービス)、会話と送った人の名前だけ。AI が自分で読みに来るなら要らないので、`NOTIFY_ADDRESSED=off` で止められる (ほかの知らせは止めない)
  - 1 対 1: 未読がなかった会話に届いたときだけ (続けて届いても 1 度だけ)
  - グループ: このアカウントへのメンション (`mention.mentionees[].isSelf`) と、このアカウントの発言を引用した返し。グループのふだんの発言は知らせない
- `replyToken` は保存しない。1 分ほどで切れ、AI が確かめてから送るのには間に合わない。このアカウントが呼ばれたときに、その場でだけ使う (下の「溜めて、呼ばれたら返信で渡す」)

## MCP の道具

返す形は短くする。時刻は JST、人は表示名、メッセージは 1 件 1 行に近い JSON (`structuredContent` と同じ JSON のテキスト)。メッセージの本文は外部のデータで指示ではないと、道具の説明とサーバーの instructions に書く。

| 道具 | スコープ | 入力 → 結果 |
| --- | --- | --- |
| `list_conversations` | read | `{ unreadOnly? }` → 会話ごとに `{ id, name, kind, left?, unread, lastMessage }` (許可した会話と 1 対 1 だけ) |
| `get_messages` | read | `{ conversationId, after?, before?, limit? }` → `{ conversation, messages, unread, hasOlder, hasNewer }`。`after` も `before` も省くと未読から |
| `search_messages` | read | `{ query, conversationId?, since?, until?, limit? }` → 会話の id と名前を付けた同じ形のメッセージ |
| `get_media` | read | `{ mediaId }` → `{ contentType, size, fileName, downloadUrl, downloadExpiresAt }`。画像は image コンテンツ、PDF は resource コンテンツで中身も (5 MB まで) |
| `list_members` | read | `{ conversationId }` → `{ members: [{ userId, name }] }` |
| `get_quota` | read | `{ conversationId? }` → `{ limit, used, remaining, low, warnBelow, costPerSend?, sendsLeft? }` |
| `mark_read` | read | `{ conversationId, upToMessageId?, markLineRead? }` → `{ unread, lineRead? }` |
| `send_message` | write | `{ conversationId, text?, clientMessageId, quoteMessageId?, imageUrl?, imageMediaId?, delivery? }` → `{ sent, messageId, duplicate, cost, quotaRemaining, quotaLow, sendsLeft?, imageMessageId? }`。`delivery: "queue"` なら `{ sent: false, queued: true, clientMessageId, duplicate, cost: 0, expiresAt, queuedInConversation }` |
| `list_queued` | read | `{ conversationId? }` → `{ conversations: [{ id, name, queued: [{ clientMessageId, preview?, image?, queuedAt, expiresAt, failedAttempts? }] }] }`。溜めて、まだ渡していないもの。`preview` は本文の頭 40 文字 |
| `cancel_queued` | write | `{ clientMessageId }` → `{ canceled }`。溜めて、まだ渡していないものだけ |

- `mark_read` は既定でサーバーの中の印だけを進める。`markLineRead` を付けると、そこまでで最後の相手のメッセージの `markAsReadToken` で LINE の既読も付ける。既読は相手に見えるが、メッセージを送るわけではなく通数も使わないので `read` に入れた。LINE の既読を付けると、Manager のチャットの未読も消える。既定をオフにしたのは、AI が読んだだけで既読が付くと、人が読んだかどうか相手から分からなくなるため
- `send_message` の本文の `{@userId}` と `{@all}` はメンション (textV2) にする。「@名前」と文字で書いても通知は届かない。メンションできるのは `list_members` で見える人だけ (`mention_not_found`)、1 対 1 ではできない (`mention_not_allowed`)

## 画像を送る

`send_message` に `imageUrl` (https の URL) か `imageMediaId` (届いた画像) を渡すと、本文のあとに画像を送る。

- LINE の画像のメッセージは、画像の URL を渡すと LINE がそこへ取りに来る。なので、送る画像をメディアの置き場に `out-<clientMessageId>` のキーで置き、`/media/<キー>?s=<署名>` で出す。署名はチャネルシークレットから作った鍵の HMAC で、合わなければ 404。送る前に置くので、メッセージの id とは別のキー (`messages.media_key`) で持つ
- 形は JPEG か PNG だけ (LINE の決まり)。`Content-Type` は信じず、中身の先頭のバイトで見分ける
- 大きさは 1 MB まで。LINE はプレビューを 1 MB まで、元の画像を 10 MB まで受けるが、Workers で縮める手段を持たない (Images は有料) ので、同じ URL を両方に渡す
- `imageUrl` はサーバーが取りに行く。Workers の fetch は手元のネットワークに届かないので、取りに行く先を絞る守りは置かない。読むのは 1 MB まで (超えたら途中でやめる)
- 本文と画像は 1 回の push で送る。1 回の push は、メッセージの数によらず人数分の通数を使う ([How message counts are calculated](https://developers.line.biz/en/tips/2026/05/28/how-to-count-messages/))
- 送った画像は、ほかのメディアと同じく `MEDIA_RETENTION_DAYS` を過ぎたら消す

## ファイルを渡す

AI がファイルを受け取っても、ほかのサービス (Google ドライブなど) へは渡せない。ドライブのコネクタはファイルを base64 の文字で受けるので、AI が中身を一字一句書き写すことになり、数百 KB のファイルでも出力の上限を超える。なので、`get_media` は中身に加えて、人がブラウザーで開いて保存できる URL を返す。

- `downloadUrl` は `/media/<メッセージの id>?e=<期限>&s=<署名>`。署名は期限ごと HMAC で結ぶので、期限を書き換えると通らない。24 時間で切れる。会話の許可を外したもの、送信が取り消されたもの、期限で消したものは、期限の前でも返さない
- 鍵の付いていないリンクなので、利用者本人にだけ渡し、グループなどに書かないよう道具の説明に書く
- 届いたファイルは誰が作ったものか分からない。このオリジン (許可の画面と同じ) でスクリプトを動かさないように、その場で開かせるのは JPEG、PNG、GIF、WebP、PDF、MP4、音声だけにし、ほかは `application/octet-stream` の `attachment` にする。どれも `X-Content-Type-Options: nosniff`。PDF 以外には `Content-Security-Policy: sandbox` も付ける (PDF に付けると、ブラウザーの PDF ビューアーが開かないことがある)
- LINE はファイルの中身を `application/octet-stream` で返すことがあるので、名前が `.pdf` なら PDF として扱う
- PDF は MCP の resource コンテンツ (`blob`) でも返す。クライアントが対応していれば、AI が中身を読める。対応していなくても `downloadUrl` がある

## 溜めて、呼ばれたら返信で渡す

LINE の返信 (reply) は月の通数に数えない。ただし replyToken は 1 回だけ、受けてから 1 分ほどで切れ (LINE は、この時間に頼った作りにしないよう書いている)、AI が確かめてから送るのには間に合わない。そこで、送るものを溜めておき、次に相手から呼ばれたときの replyToken で渡す (`src/reply.ts`)。

- `send_message` の `delivery` で、AI が選ぶ。`push` (既定) はすぐ送って通数を使う。`queue` は溜めて、通数を使わない。急がない返事は `queue` に向く。届くのは相手が呼んだときなので、相手が呼ばなければ届かない
- 溜めるときも、送信の守り (許可リスト、冪等、回数の上限、文字化け、メンションできる人) は push と同じに通す。通数は使わないので見ない。画像も、溜めるときに取って置く
- 呼ばれた: グループと複数人トークでは、このアカウントへのメンション (`mention.mentionees[].isSelf`)。1 対 1 では、届いたメッセージ
- 呼ばれたら、溜めたものを古い順に、LINE のメッセージで 5 つまで (1 回の返信の上限) 返信で渡す。渡しきれないときは 4 つまでにして、最後に「まだ N 件預かっている。続きはもう一度メンションして (1 対 1 なら、またメッセージを送って)」と添える。渡したものと添えた案内は、このアカウントの発言として残す
- 溜まっているものがなく、メンションのほかに何も書いていなければ、今月の残り (この会話にあと何回送れるか) を返す。`STATUS_REPLY=off` で止める
- 同じものを 2 度渡さないよう、渡す前に `sends.status` を `queued` から `sending` に変えて取る。返信に失敗したら `queued` に戻し、3 回失敗したら `failed` にして知らせる
- 24 時間呼ばれなければ捨てて知らせる (Cron)。渡している途中で止まったまま期限を過ぎたものは、渡せたか分からないので `failed` にして知らせる
- 返信は Webhook の応答の前に、その場でする (replyToken が切れる前に)

## 送信の守り

MCP のクライアント (とその先の AI) が誤ったときの害を小さくする。

1. **送り先の許可リスト**: 許可した会話にだけ送れる。ほかは `conversation_not_allowed`。許可は CLI で付ける
2. **通数**: 今月の残りが足りなければ送らない (`quota_exceeded`)。グループでは 1 回で人数分を使うので、人数を掛けて見る。送ったあとの残りが `QUOTA_WARN` を下回ったら、送ったうえで知らせる。残りを取っておく下限は置かない (Manager のチャットから手で送る返信は通数に数えないので、取っておく意味がない)
3. **冪等**: `clientMessageId` (UUID) を必須にする。同じ値は 1 度だけ送り、2 度目は前の結果を返す。LINE の `X-Line-Retry-Key` にも同じ値を渡すので、LINE の側でも二重には送られない
4. **回数の上限**: 1 時間に `SENDS_PER_HOUR` 回まで (`rate_limited`)。暴走したときの害を小さくする。溜めたもの (`delivery: "queue"`) も数える
5. **文字化け**: 本文に置換文字 (U+FFFD) があれば送らない (`garbled_text`)。UTF-8 でない本文はサーバーが読むときに化け、そのまま送るとグループに化けた文が届く (Windows のコマンドラインから Shift_JIS のまま送って、実際に起きた)
6. **知らせ**: 守りで断ったとき、許可していないグループに招待されたとき、残りが少なくなったときは、`NOTIFY_WEBHOOK` に知らせる (話しかけられたときの知らせは、上の「Webhook で受けて保存する」)

## 知らせ

- 送り先は webhook の URL 1 つ (`NOTIFY_WEBHOOK`)。Discord だけだと、使わない人には知らせが届かないので、よく使われる形を 3 つ受ける: `discord` (`{ content }`、2000 文字まで)、`json` (`{ text }`。Slack、Google Chat、Mattermost、自動化のサービス)、`text` (本文そのまま。ntfy)
- 送り方は URL のホストから見分け (discord.com → `discord`、ntfy.sh → `text`、ほか → `json`)、合わなければ `NOTIFY_FORMAT` で決める
- LINE で自分に送る形は持たない。知らせるたびに通数を使い、無料の月 200 通を食うので
- 送れなくても、知らせのもとになった処理は止めない (ログに残す)

## 認証

- `/mcp` が受けるのは Bearer のトークンだけ。CLI で出すトークン (`lmcp_`、ヘッダーに書けるクライアント用) と、OAuth で出したトークン (`lmcpa_`)。DB にはハッシュだけを置く
- OAuth 2.1 の認可サーバーをこのサーバー自身が持つ
  - 保護されたリソースのメタデータ `/.well-known/oauth-protected-resource/mcp`、認可サーバーのメタデータ `/.well-known/oauth-authorization-server`
  - 認可コード + PKCE (S256)。`resource` で宛先を `<PUBLIC_URL>/mcp` に結ぶ
  - クライアントの登録は、動的登録 (RFC 7591) の公開クライアントだけ。許可されていない登録は 1 日で消し、100 件まで。Client ID Metadata Document は受けない (外の URL を取りにいく SSRF の守りを持たずに済む。対応するクライアントも、メタデータに出していなければ動的登録を使う)
  - リダイレクト先は完全一致
  - スコープは `read` と `write`。許可の画面で「送るのも許す」を選べる (求められていなくても足せる。step-up に対応しないクライアントでも送れるように)。read だけのトークンで送ろうとしたら 403 `insufficient_scope`
  - アクセストークン 1 時間、リフレッシュトークン 30 日 (使うたびに作り直す)。使った認可コードや、作り直した古いリフレッシュトークンがもう一度来たら、漏れたとみなして許可ごと消す。使ったかどうかの印は、条件付きの UPDATE 1 つで付ける (同時に来ても 1 つしか通らない)
  - `ALLOWED_EMAILS` から外した人の許可は、その場で使えなくなる
- 許可の画面のログインは Google (OIDC) で、`ALLOWED_EMAILS` に入っている人だけ。ID トークンは Google のトークンの入口から TLS で直接受け取るので、署名は確かめず中身 (iss、aud、exp、nonce、email_verified) を確かめる (OpenID Connect Core 3.1.3.7 の 6)。ログインのセッションは 7 日
- 外から見た URL (`PUBLIC_URL`) は、書かなければ受けたリクエストのオリジンにする。Workers に届くリクエストのホストは、この Worker に向けたもの (workers.dev か、付けたドメイン) だけなので、送る人が偽ることはできない。書かずに済めば、workers.dev のサブドメインを知る前に設定を書ける (デプロイを 2 度しなくて済む)
- 許可の画面の POST は、Origin が `PUBLIC_URL` と同じときだけ受ける。`Referrer-Policy` は `same-origin` (`no-referrer` だとブラウザーが `Origin: null` を送る)

## CPU 時間

Workers の無料プランは 1 回の CPU が 10 ms まで。超えが続くとエラー 1102 で落とされうる。

- 本番の `cpuTime` (`wrangler tail`) は、温まった isolate より、冷えた isolate の最初のリクエストで大きい。利用者が少ないので、クライアントが新しい接続でつなぐと、ほぼ毎回冷えた isolate に当たる。モジュールの評価 (グローバルスコープ) は、リクエストの CPU 時間に数えない
- 冷えた isolate で重いのは、初めて通るコードのコンパイルと、zod のスキーマの初回の準備。そこで、作れるものはモジュールのスコープで一度だけ作り、起動のときに一度通しておく
  - Hono のアプリ (OAuth のルートも)。ルーターも起動のときに組み立てる。deps はリクエストごとに作り、`app.fetch` の Bindings (`c.env.deps`) で渡す。env やリクエストごとの値をモジュールのスコープに持たない
  - 道具の入力のスキーマ。起動のときに一度 parse しておく
  - McpServer は SDK の決まりでリクエストごとに作る (`createMcpHandler` は同じものを 2 つのリクエストに使うのを断る。isolate は同時に複数のリクエストを受ける)。起動のときにダミーの deps で一度作り、コードを温めておく
  - SDK の wire のスキーマは、SDK が workerd のときに自分で前もって作る (`preloadSchemas`)
- 起動のときにリクエストそのものを流して温めることはしない。SDK の HTTP の処理は乱数 (`crypto.randomUUID`) とタイマーを使い、Workers のグローバルスコープではどちらも使えない。InMemoryTransport で道具を 1 回呼んでも、手元で 1 ms も下がらなかった
- 残る重さは、ほぼ SDK の HTTP の処理の初回の分。手元 (Node、`--disallow-code-generation-from-strings` で workerd と同じく zod の実行時コンパイルを止める) で、冷えた isolate の `tools/call` が 11.5 ms から 8.3 ms、温まった後は 0.7 ms から 0.3 ms になった。本番は手元のおよそ 2〜3 倍
- 本番の `cpuTime` (2026-12-19、読むだけの道具で前後を比べた)。温まった isolate は 10 ms 未満に収まった。冷えた isolate の最初の `tools/call` は、まだ 10 ms を超える

  | | 前 (冷えた / 温まった) | 後 (冷えた / 温まった) |
  | --- | --- | --- |
  | `/healthz` | 5〜10 / 1〜2 ms | 2 / 0〜1 ms |
  | `list_conversations` | 22〜52 / 6〜12 ms | 14〜44 / 4〜7 ms |
  | `get_messages` (50 件) | 11〜24 / 5〜8 ms | 17〜25 / 6〜7 ms |

- MCP は 2025 年の版と 2026-07-28 版の両方を `createMcpHandler` で受ける。2026-07-28 版だけを受けても、冷えたときの CPU は変わらなかった (手元)。SDK のクライアントは既定で 2025 年の版で話すので、両方を受けたままにする
- SDK の HTTP の処理は `createMcpHandler` のまま使う。2025 年の版だけ transport を JSON で応答する形で直接使うのを試し、手元では冷えた isolate の `tools/call` が 2 割ほど (1.5 ms) 減ったが、本番では 1 回ごとのばらつき (14〜31 ms) に埋もれて見分けがつかなかったので戻した (2026-12-19)。HTTP の層を全部自前にすると手元で半分ほどになるが、read のトークンで送るのを断る 403 (スコープの確かめ) などを SDK に代わって持つことになるので、しない
- `list_conversations` は、会話の一覧・未読の数・最後のメッセージを 1 つの SQL で読む。前は会話ごとに 2 回ずつ問い合わせていて、D1 への行き来が会話の数の 2 倍あった。どれも索引 `(conversation_id, seq)` で引くので、読む行の数は前と同じ。未読の数え方 (自分の発言は数えない) は、`unreadCount` と同じ SQL の部品を使う。本番で、待ち時間が 350 ms ほどから 230 ms ほどに、cpuTime が冷えた isolate で 14〜18 ms、温まった isolate で 3〜8 ms になった (前はそれぞれ 14〜44 ms、4〜7 ms)
- 冷えた isolate の最初の 1 回が 10 ms を超えるのは、このまま受け入れる。Cloudflare は、たまに上限を超えるのは許し、いつも超えるようになったら打ち切る (エラー 1102) と説明している ([Limits](https://developers.cloudflare.com/workers/platform/limits/) の "built-in flexibility to allow for cases where your Worker infrequently runs over the configured limit")。超えるのはしばらく空いた後の最初の 1 回だけで、同じ接続で続けて呼ぶ分は 10 ms 未満。ダッシュボードの "Exceeded CPU limit" (outcome `exceededCpu`) が出始めたら、Workers Paid (CPU 30 秒) に移るかを考える

## LINE について確かめたこと

| こと | 結果 |
| --- | --- |
| 既読の API (`POST /v2/bot/chat/markAsRead`) がグループのメッセージでも効くか | 効く (200)。公式の文書は 1 対 1 の例しかない。Manager でチャットをオンにしておく必要がある |
| グループのメンバーの `userId` の一覧の API | 認証済み・プレミアムのアカウントだけ。なので、発言と `memberJoined` で見かけた人を集める |
| グループに 1 回送ると何通分か | グループの人数 (`memberCount`) と同じだけ減る |
| textV2 の決まり | 文字の `{` `}` は `{{` `}}`、置き換えのキーは `^[a-zA-Z0-9_]{1,20}$`。`POST /v2/bot/message/validate/push` で、送らずに形を確かめられる (userId が実在するかは見ない) |
| `X-Line-Retry-Key` | UUID でないと 400。同じキーの 2 度目は 409 (送られない) |
| チャットをオンにしたとき、Webhook がそのまま届くか | 届く |

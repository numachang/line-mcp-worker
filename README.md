# line-mcp-worker

LINE 公式アカウントの MCP サーバーを、自分の Cloudflare (Workers) で動かす。届いたメッセージを保存し、AI エージェント (Claude など MCP のクライアント) から読んだり、そのアカウントとして送ったりできる。

LINE ヤフーの公式の [line-bot-mcp-server](https://github.com/line/line-bot-mcp-server) は、手元で動かして送る (配信やリッチメニューの管理) ためのもので、届いたメッセージは読めない。line-mcp-worker は、届いたメッセージの保存と読み取り、グループでのメンション、画像やファイルの受け渡し、誤送信の守りを持つ。リモート MCP なので、スマートフォンのアプリやクラウドの AI からもつなげる。LINE ヤフーの公式のものではなく、line-bot-mcp-server の派生でもない。

**Cloudflare と LINE の無料のプランの中で動く。** 月の固定費はかからず、クレジットカードの登録も独自のドメインも要らない (下の「無料で動く」)。

## なぜあるか

LINE のグループでのやりとりを AI に追ってもらい、返事の下書きから送るまでを任せたい。ただ、個人の LINE のトークは API で読めない。

LINE 公式アカウントなら Messaging API が使える。公式アカウントをグループに入れれば、発言が Webhook で届き、そのアカウントとして送れる。ただし、LINE は過去のメッセージを取らせてくれない。届いたその場で受け取って保存しておく場所が要る。line-mcp-worker はその保存先で、保存したものを MCP の道具として AI に渡す。

あわせて、次のことを引き受ける。

- **AI に渡す量を小さくする**: 未読だけを、短い形で返す (時刻は JST、人は表示名、画像やスタンプは 1 語)
- **残す**: 本文に加えて画像も、LINE の側で消える前に取って自分の Cloudflare に置く。送信が取り消されたら、こちらでも消す。JSON に書き出して、ほかへ移すこともできる
- **AI が読んだことを相手に見せない**: 既定では LINE の既読を付けない。人が読んだかどうかが、相手から分かるままになる
- **誤って送ったときの害を小さくする**: 送れる会話の許可リスト、月の通数の確認、同じ送信の二重送りの防止、1 時間の回数の上限、文字化けした本文を断る。読むだけの権限で渡すこともできる
- **人と AI で分けて使える**: Manager のチャットから人が手で返すこともできる (通数を使わない)。AI からは、通知の届くメンションで送れる
- **通数を使わずに返す**: 急がない返事は溜めておき、相手がこのアカウントをメンションしたとき (1 対 1 なら次にメッセージが届いたとき) に返信で渡す。LINE の返信は月の通数に数えない。メンションだけされたら、今月の残りを返す
- **話しかけられたら知らせる**: 1 対 1 のメッセージや、グループでこのアカウントへのメンションや返しがあったら、Discord、Slack、ntfy などに知らせる (本文は送らない)
- **AI からつなぐための認証**: CLI で出すトークンのほか、OAuth 2.1 の認可サーバーを持つ (Google でログインした許可した人だけが、コネクタに許可を出せる)

## 無料で動く

使うものはどれも無料のプランか無料の枠で足りる。少人数のグループで使う量なら、枠には遠く届かない。

| 使うもの | プラン | 無料の枠 | line-mcp-worker での使い方 |
| --- | --- | --- | --- |
| Cloudflare Workers | Free | 1 日 10 万リクエスト、1 回の CPU 10 ms | Webhook と MCP を受ける。温まったあとの 1 回は CPU 数 ms。しばらく空いた後の最初の 1 回は 10 ms を超えることがあり、たまになら許される ([docs/design.md](docs/design.md) の「CPU 時間」) |
| Cron Triggers | Free | アカウントに 5 つ | 1 つ使う (5 分ごと) |
| Cloudflare D1 | Free | 5 GB、1 日に読み 500 万行・書き 10 万行 | メッセージ、トークン、画像などのメディア (1 つ 1.4 MB まで) |
| Cloudflare R2 (使うなら) | 無料枠 | 月 10 GB、書き 100 万回、読み 1,000 万回、転送は無料 | 大きな動画やファイルも残したいとき。メディアの置き場を D1 から R2 に替える |
| workers.dev | 無料 | | `https://line-mcp-worker.<サブドメイン>.workers.dev` で出せる。独自のドメインは好みで |
| LINE 公式アカウント | コミュニケーションプラン (無料) | 月 200 通 | 受け取る、既読を付ける、返信 (溜めて渡すもの)、Manager のチャットから手で返すのは数えない。数えるのは push で送った分だけ |
| Google の OAuth クライアント | 無料 | | OAuth でつなぐときだけ |
| 知らせの webhook (Discord、Slack、ntfy など) | 無料 | | 知らせを受けるときだけ |

気をつけること:

- 既定ではすべて D1 に置くので、支払い方法の登録は要らない。Workers と D1 の Free は、枠を超えてもその日は止まるだけで課金されない
- R2 を使うと、無料の枠の中でも、はじめに支払い方法 (カードか PayPal) の登録を求められ、枠を超えた分は課金される。D1 に入らない 1.4 MB を超える動画やファイルも残したいときだけ使う
- LINE の 200 通は、グループに 1 回送ると人数分を使う (5 人のグループなら 1 回 5 通で、月 40 回)。足りなくなると line-mcp-worker は送らずに断り、少なくなったら知らせる。急がない返事は、溜めておいて呼ばれたときに返信で渡せば、通数を使わない
- 数字は 2026 年 12 月の時点のもの。変わることがあるので、[Workers](https://developers.cloudflare.com/workers/platform/limits/)、[D1](https://developers.cloudflare.com/d1/platform/pricing/)、[R2](https://developers.cloudflare.com/r2/pricing/)、[LINE 公式アカウント](https://www.lycbiz.com/jp/service/line-official-account/plan/) の料金のページで確かめる

## できること (MCP の道具)

| 道具 | スコープ | すること |
| --- | --- | --- |
| `list_conversations` | read | 会話ごとの未読の数と最後のメッセージ |
| `get_messages` | read | 1 つの会話のメッセージ。何も指定しなければ未読から |
| `search_messages` | read | 本文で探す |
| `get_media` | read | 画像と PDF の中身を返す。どのファイルにも、ブラウザーで開いて保存できるリンク (24 時間で切れる) を付ける |
| `list_members` | read | グループで見かけた人の userId と名前 (メンションに使う) |
| `get_quota` | read | 今月送れる残りと、その会話に 1 回送ると何通分か |
| `mark_read` | read | 未読の印を進める。指定すれば LINE の既読も付ける |
| `send_message` | write | このアカウントとして送る。`{@userId}` / `{@all}` でメンション。画像 (URL か、届いた画像) も送れる。すぐ送る (通数を使う) か、溜めておいて次に呼ばれたときに返信で渡す (通数を使わない) かを選べる |
| `list_queued` | read | 溜めて、まだ渡していないものの一覧 (会話ごとに、本文の頭、期限) |
| `cancel_queued` | write | 溜めて、まだ渡していないものを取り消す |

詳しい形と決まりは [docs/design.md](docs/design.md)。

## 構成

```
グループ / 1 対 1 ──(Webhook)──► Worker (line-mcp-worker) ──► D1 (メッセージ、トークン、画像などのメディア)
                                  │  ▲                └► R2 (使うなら。メディアの置き場)
                                  │  └── Cron Triggers (5 分ごと: 名前とメディアを取る、片付け)
AI (MCP + OAuth) ─────────────────┘
                                  └─► LINE Messaging API (push、quota、profile、content、既読)
```

## 使う前に

line-mcp-worker は LINE ヤフーの公式のものではない。使うときは、[LINE公式アカウント利用規約](https://terms2.line.me/official_account_terms_jp)、[LINE Developers Agreement](https://terms2.line.me/LINE_Developers_Agreement) など、LINE ヤフーの規約とガイドラインに従う。自分の使い方が規約に沿うかは、使う人が自分で確かめる。

とくに気をつけること:

- **メンバーの同意**: グループのメッセージは、公式アカウントを使う人だけのものではない。グループに入れる前に、メッセージが保存されて AI のサービスでも処理されることをメンバーに伝え、了承を得ておく。既定では LINE の既読を付けないので、AI が読んでいることは相手から見えない
- **AI のサービスに渡すこと**: 規約は、API で取ったデータをアプリの外で使うことと、許可なく第三者に渡すことを禁じている。AI のサービスに渡すことがこれに当たるかは、規約に書かれていない。気になるなら LINE ヤフーに問い合わせる
- **データの扱い**: 保存したものは、他人が読めないように守る (トークンや OAuth の許可を広く配らない)。使うのをやめたら、D1 (使っていれば R2 も) を消す

## 入れる

要るもの:

- Cloudflare のアカウント (無料。カードの登録は要らない)
- LINE のアカウント (公式アカウントを作るのに使う。公式アカウントは個人でも無料で作れ、認証済みでなくてよい)
- Node.js 24.9 以上と git
- OAuth でつなぐなら Google のアカウント、知らせを受けるなら Discord、Slack、ntfy などの webhook

ここからは、出した Worker の URL を `<URL>` と書く (workers.dev なら `https://line-mcp-worker.<サブドメイン>.workers.dev`)。

### 1. LINE の側

| 画面 | URL |
| --- | --- |
| LINE 公式アカウントを作る | https://entry.line.biz/start/jp/ |
| LINE Official Account Manager | https://manager.line.biz/ |
| LINE Developers Console | https://developers.line.biz/console/ |

1. 公式アカウントを作り、Manager の「設定 → Messaging API」で Messaging API を有効にする (プロバイダーは新しく作ってよい)
2. Developers Console のチャネルの「Messaging API設定」で、「グループトーク・複数人トークへの参加を許可する」をオンにし、チャネルアクセストークン (長期) を発行する。「チャネル基本設定」のチャネルシークレットと一緒に控える
3. Manager の応答設定で、応答メッセージとあいさつメッセージをオフ (自動で送ると通数を使う)、チャットをオンにする (既読を付けるのに要る)

### 2. Cloudflare に置いて、LINE とつなぐ

置き方は 2 つある。手元に Node.js がなくてもよいならボタン、手元から管理のコマンドも使うなら `npm run setup`。

#### ボタンで置く

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/numachang/line-mcp-worker)

1. ボタンを押し、Cloudflare にログインする。GitHub か GitLab をつなぐと、このリポジトリを写したものが自分のアカウントに作られ、そこに push するたびにデプロイされる
2. Worker と D1 の名前 (変えてよい)、チャネルシークレット、チャネルアクセストークン、`ACCOUNT_NAME` (公式アカウントの呼び名。道具の説明と許可の画面に出る) を入れて、デプロイする。D1 が作られ、マイグレーションも当たる
3. `<URL>/healthz` を開いて ok が返るかを確かめる
4. Developers Console の「Messaging API設定」で、Webhook URL に `<URL>/webhook/line` を入れて「検証」する

続きは、下の「続けて、画面で次をする」から。会話の許可などの管理のコマンドは、写したリポジトリを手元に clone して `npm ci` してから使う。

#### npm run setup で置く

```bash
git clone https://github.com/numachang/line-mcp-worker.git
cd line-mcp-worker
npm ci
npm run setup
```

`npm run setup` が、聞きながら次をまとめてする。何度動かしてもよく、済んだところは飛ばす。

1. Cloudflare にログインする (ブラウザーが開く)
2. `wrangler.jsonc` の D1 を (まだなければ) 作る。R2 を使うかを聞く (使わなければ D1 に置く)
3. チャネルアクセストークンとチャネルシークレット (と、使うなら知らせの webhook) を聞き、トークンが使えるかを確かめて、公式アカウントの名前を `ACCOUNT_NAME` に書く
4. マイグレーションを当て、シークレットと一緒にデプロイする。workers.dev のサブドメインがまだなければ、ここで決める
5. LINE の Webhook URL を `<URL>/webhook/line` にして、届くかを確かめる
6. 画面でしかできない設定のうち、まだのものを一覧で示す

続けて、画面で次をする (setup の最後にも出る)。

1. Developers Console の「Messaging API設定」で、「Webhook の利用」と「Webhook の再送」をオンにする
2. Manager の応答設定で、Webhook をオンにする
3. 公式アカウントをグループに招待する。グループは許可するまで発言を保存しない (1 対 1 のトークはいつも保存する)
4. 会話の ID を見て、許可する。送り先にするには、1 対 1 の会話も許可が要る

```bash
npm run admin -- conversations:list
npm run admin -- conversations:allow <id>
```

- **独自のドメインで出す**: Cloudflare で管理しているドメインが要る。`wrangler.jsonc` の `routes` と `workers_dev` のコメントを外してから `npm run setup` (か `npm run deploy`) する。そのドメインにすでに DNS のレコードがあると付けられないので、先に消しておく
- **あとから R2 に替える**: ダッシュボードで R2 を有効にし (支払い方法の登録が要る)、`npm run setup` で「R2 を使う」に答える。それまで D1 に置いたものは D1 に残り、読めなくなる

<details>
<summary>setup を使わずに、手で入れる</summary>

```bash
npx wrangler login
npx wrangler d1 create line-mcp-worker --location apac   # wrangler.jsonc の database_name と同じ名前で作る
# wrangler.jsonc の ACCOUNT_NAME に、公式アカウントの名前を書く (database_id は書かなくてよい)
npx wrangler secret put LINE_CHANNEL_SECRET
npx wrangler secret put LINE_CHANNEL_ACCESS_TOKEN
npm run deploy                                    # D1 のマイグレーションを当ててからデプロイ
curl <URL>/healthz                                # ok が返れば動いている
```

`<URL>` は `npm run deploy` が出す `https://line-mcp-worker.<サブドメイン>.workers.dev`。Developers Console の「Messaging API設定」で、Webhook URL に `<URL>/webhook/line` を入れて「検証」する。

</details>

### 3. AI からつなぐ

つなぎ方は 2 つある。

**ヘッダーにトークンを書けるクライアント** (Claude Code など): CLI でトークンを出し、`Authorization: Bearer <token>` で `<URL>/mcp` に送る。`--write` を付けないトークンは読むだけ。

```bash
npm run admin -- token:create --name claude-code --write
claude mcp add --transport http line <URL>/mcp --header "Authorization: Bearer <token>"
```

**OAuth でつなぐコネクタ** (Claude のカスタムコネクタなど): 許可の画面のログインに Google を使う。

1. [Google Cloud のコンソール](https://console.cloud.google.com/) でプロジェクトを作り、「Google Auth Platform」を開く
2. 「ブランディング」でアプリ名とサポートのメールを入れ、「対象」は「外部」にする。公開のステータスを「テスト中」のままにするなら、ログインする人を「テストユーザー」に足す (使うのは `openid` と `email` だけなので、本番にしても審査は要らない)
3. 「クライアント」で OAuth クライアントを作る。種類は「ウェブ アプリケーション」、承認済みのリダイレクト URI は `<URL>/auth/google/callback`
4. 出たクライアント ID とシークレットを設定して、デプロイし直す

```bash
# wrangler.jsonc の vars の GOOGLE_CLIENT_ID のコメントを外し、クライアント ID を書いてから
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put ALLOWED_EMAILS        # 許可の画面でログインしてよいメール (カンマ区切り)
npm run deploy
```

コネクタに `<URL>/mcp` を渡すと、Google のログインと許可の画面が開く。Claude なら「設定 → コネクタ → カスタムコネクタを追加」で URL を入れる。

### 4. 知らせを受ける (なくてもよい)

このアカウントに話しかけられたとき (1 対 1 のメッセージ、グループでのメンションや、このアカウントの発言への返し)、送信を断ったとき、許可していないグループに招待されたとき、残りの通数が少なくなったときに、webhook で知らせる。話しかけられたときの知らせには、本文は入れず、会話と送った人の名前だけを入れる。知らせの先を設定しなければ、Worker のログに出すだけで、ほかは変わらない。AI が定期的に読みに来るなどで、話しかけられたときの知らせが要らなければ、vars の `NOTIFY_ADDRESSED` を `off` にする。

送り先の webhook の URL を、`npm run setup` で聞かれたときに入れる (あとから入れるなら `npx wrangler secret put NOTIFY_WEBHOOK`)。送り方は URL から見分ける。

| 送り先 | URL の作り方 | 送り方 |
| --- | --- | --- |
| Discord | チャンネルの「連携サービス → ウェブフック」 | `{ "content": ... }` |
| Slack | Slack のアプリの「Incoming Webhooks」 | `{ "text": ... }` |
| Google Chat | スペースの「アプリと統合 → Webhook」 | `{ "text": ... }` |
| ntfy | `https://ntfy.sh/<ほかの人と重ならないトピック名>`。スマートフォンの ntfy のアプリで同じトピックを購読する (アカウントは要らない) | 本文そのまま |
| そのほか | Zapier、Make、n8n などの webhook | `{ "text": ... }` |

見分けが合わないとき (自分で立てた ntfy など) は、`wrangler.jsonc` の vars に `NOTIFY_FORMAT` (`discord`、`json`、`text`) を書く。ntfy.sh のトピックは名前を知る人なら誰でも読めるので、推測されにくい名前にする。

## 設定

| 名前 | 種類 | 中身 |
| --- | --- | --- |
| `PUBLIC_URL` | vars | 外から見た URL (`<URL>`)。OAuth の発行者、MCP の Origin の照合、送る画像の URL に使う。書かなければ、受けたリクエストの URL を使う |
| `ACCOUNT_NAME` | vars | 公式アカウントの呼び名。道具の説明と許可の画面に出る |
| `LINE_CHANNEL_SECRET`、`LINE_CHANNEL_ACCESS_TOKEN` | secret | LINE のチャネルの値 |
| `GOOGLE_CLIENT_ID` | vars | OAuth を使うとき |
| `GOOGLE_CLIENT_SECRET`、`ALLOWED_EMAILS` | secret | OAuth を使うとき。3 つとも設定したときだけ OAuth の入口が開く |
| `NOTIFY_WEBHOOK` | secret | 知らせ (話しかけられた、送信を断った、許可していないグループに招待された、残りが少ない) の送り先の webhook。なければログに出すだけ |
| `NOTIFY_FORMAT` | vars | 知らせの送り方 (`discord`、`json`、`text`)。書かなければ URL から見分ける |
| `NOTIFY_ADDRESSED` | vars | `off` にすると、話しかけられたときだけ知らせない (既定 `on`)。AI が自分で読みに来るなら要らない。ほかの知らせは止めない |
| `QUOTA_WARN` | vars | 送ったあとの今月の残りが、これを下回ったら知らせる (既定 20) |
| `SENDS_PER_HOUR` | vars | 1 時間に送れる回数 (既定 10)。溜めたものも数える |
| `STATUS_REPLY` | vars | `off` にすると、メンションだけされたときに今月の残りを返さない (既定 `on`) |
| `MEDIA_RETENTION_DAYS` | vars | 画像などを残す日数 (既定 365)。本文は消さない |

vars は `wrangler.jsonc` に書いて `npm run deploy`、secret は `npx wrangler secret put <名前>` で入れる (すぐに効く)。

## 管理

`npm run admin -- <コマンド>` で、手元から D1 を操作する (`wrangler.jsonc` と、wrangler のログインか `CLOUDFLARE_API_TOKEN` が要る)。

| コマンド | すること |
| --- | --- |
| `conversations:list` | 会話の一覧 (許可していないグループも) |
| `conversations:allow <id>` / `conversations:disallow <id>` | 送り先・保存の対象にする / やめる |
| `conversations:leave <id>` | グループから退出する (`LINE_CHANNEL_ACCESS_TOKEN` を環境変数で渡す) |
| `token:create --name <名前> [--write]` / `token:list` / `token:revoke <id>` | MCP 用のトークン |
| `oauth:list` / `oauth:revoke <id>` | OAuth で出した許可 |
| `export [--out <file>] [--media <dir>]` | 会話・人・メッセージを JSON に書き出す。`--media` を付けると、残っている画像なども書き出す |

書き出す JSON にはトークンや OAuth の表を入れない。D1 をまるごと残すなら `npx wrangler d1 export DB --remote --output backup.sql`。

新しい版にするときは、`git pull`、`npm ci`、`npm run deploy` (マイグレーションも当たる)。ボタンで置いたなら、写したリポジトリにこのリポジトリの変更を取り込んで push する。

`wrangler.jsonc` を書き換えずに自分の設定を別に持つなら、`wrangler.prod.jsonc` (gitignore 済み) に置き、`:prod` の付いたコマンドを使う。

| コマンド | すること |
| --- | --- |
| `npm run deploy:prod` | `wrangler.prod.jsonc` の Worker に、マイグレーションを当ててからデプロイする |
| `npm run admin:prod -- <コマンド>` | `wrangler.prod.jsonc` の DB に対して、上の管理のコマンドを動かす |
| `npm run secrets:prod` | `.env` (gitignore 済み) のシークレットを、`wrangler.prod.jsonc` の Worker にまとめて送る |

wrangler を直に使うときは `-c wrangler.prod.jsonc` を付ける。

## 知っておくこと

- グループに入れる前の発言は、あとから取れない
- メンションできるのは、公式アカウントが入ってから発言したか、入ってきた人だけ。グループの全員の一覧を返す API は、認証済み・プレミアムのアカウントにしか使えない
- すぐ送るのは push で、通数を使う (上の「無料で動く」)。返信 (replyToken) は 1 分ほどで切れるので、溜めたものを渡すときと、メンションだけされて残りを返すときに、その場でだけ使う
- 1 つのグループに入れる公式アカウントは 1 つだけ
- メッセージは、公式アカウントを使う人と同じグループの全員のもの。入れる前にメンバーに伝えておく (上の「使う前に」)
- `get_media` が返すダウンロードのリンクは、24 時間、知っている人なら誰でも開ける。AI には利用者本人にだけ渡すよう道具の説明に書いてある

## 開発

```bash
npm run check   # 型、lint、テスト (テストは node:sqlite で D1 の代わりをする)
npm run dev     # wrangler dev (手元の D1 には npx wrangler d1 migrations apply DB --local)
```

OAuth と MCP の作りは [sendo](https://github.com/sendo-feed/sendo) (`docs/decisions/mcp.md`) を手本にした。

## ライセンス

[MIT](LICENSE)

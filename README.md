# gsc-mcp

Google Search Console のデータを **読み取り専用** で返す、自分専用のリモート MCP サーバーです。Cloudflare Workers で動かし、Claude（Claude Duet を含む）のカスタムコネクタに URL で登録して使います。

他社のサービスに Search Console の閲覧権限を渡さずに、Claude からインデックス状況や検索パフォーマンスを読めるようにするのが目的です。

## できること

| ツール | 中身 | 使う API |
| - | - | - |
| `list_sites` | 読めるプロパティと権限の一覧 | `sites.list` |
| `search_analytics` | クリック・表示回数・CTR・掲載順位（query / page / date などで分割、絞り込み可） | `searchanalytics.query` |
| `inspect_urls` | URL ごとのインデックス状況、未登録の理由（coverageState）、Google が選んだ canonical、最終クロール日時。1回20件まで | `urlInspection.index.inspect` |
| `list_sitemaps` | 送信済みサイトマップと送信数・エラー数 | `sitemaps.list` |
| `get_sitemap` | 1つのサイトマップの詳細 | `sitemaps.get` |

書き込み系（サイトマップ送信・削除、プロパティ追加など）は実装していません。Google 側の権限も `webmasters.readonly` だけを要求します。

### API で取れないもの

- Search Console 画面の「ページ」レポート（インデックス未登録の理由ごとの件数一覧）は API がありません。代わりに `inspect_urls` で URL を個別に調べます。
- URL 検査はプロパティごとに **1日2,000件・1分600件** までです。
- 検索パフォーマンスのデータは2〜3日遅れます。

## しくみ

```
Claude ──(OAuth のアクセストークン)──▶ Worker /mcp ──(サービスアカウント)──▶ Search Console API
              ▲
              └─ 初回だけ /authorize で自分のパスフレーズを入れる
```

- **Google 側**: 専用のサービスアカウントを作り、Search Console に「制限付き」ユーザーとして追加します。鍵は Worker のシークレットにだけ置きます。
- **Claude 側**: Claude のカスタムコネクタは OAuth か「認証なし」で接続します（固定のトークンをヘッダーに付ける方式は一部の組織向けのベータ）。認証なしだと URL を知る人なら誰でも読めてしまうので、このサーバー自身が小さな OAuth サーバーになります。
  - Claude が接続すると同意画面が開き、**自分だけが知るパスフレーズ** を入れたときだけトークンを出します。
  - トークンを送ってよい先は `claude.ai` だけ（`ALLOWED_REDIRECT_HOSTS`）。
  - パスフレーズを5回間違えた IP は15分受け付けません。
  - OAuth の処理は Cloudflare の [`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider) に任せています。トークンは KV にハッシュで保存されます。

## セットアップ

必要なもの: Google アカウント（Search Console のプロパティの **オーナー**）、Cloudflare アカウント、Node.js と pnpm。

### 1. Google Cloud でサービスアカウントを作る

1. [Google Cloud コンソール](https://console.cloud.google.com/) で新しいプロジェクトを作る（例: `gsc-mcp`）。課金の設定は要りません。
2. 「API とサービス」→「ライブラリ」で **Google Search Console API** を有効にする。
3. 「IAM と管理」→「サービスアカウント」→「サービスアカウントを作成」。名前は `gsc-mcp` など。**ロールは何も付けない**（Search Console の権限は次の手順で付けます）。
4. 作ったサービスアカウントの「鍵」タブ →「鍵を追加」→「新しい鍵を作成」→ JSON。`gsc-mcp-xxxx.json` がダウンロードされます。
   - このファイルは手順3で Worker に入れたら **削除** してください。リポジトリには入れないこと（`.gitignore` 済み）。
5. サービスアカウントのメールアドレス（`gsc-mcp@<プロジェクトID>.iam.gserviceaccount.com`）を控える。

### 2. Search Console にサービスアカウントを追加する

1. [Search Console](https://search.google.com/search-console) で対象のプロパティを開く。
2. 「設定」→「ユーザーと権限」→「ユーザーを追加」。
3. メールにサービスアカウントのアドレス、権限に **制限付き** を選んで追加。

読ませたいプロパティごとに追加してください。ユーザーを追加できるのはプロパティのオーナーだけです。

制限付きで検索パフォーマンスは読めます。URL 検査は、Google のヘルプでは制限付きユーザーは一部の機能だけとされていて、API で使えるかは確かめていません。`inspect_urls` が権限エラーになったら、権限を **フル** に変えてください。フルにしても、このサーバーには書き込みのツールが無く、Google 側にも読み取り専用の権限（`webmasters.readonly`）しか求めないので、書き込みはできません。

`inspect_urls` などの `siteUrl` は、`list_sites` が返す書き方（ドメインプロパティなら `sc-domain:example.com`、URL プレフィックスなら `https://example.com/`）に合わせてください。違うと権限エラーと同じメッセージになります。

### 3. Cloudflare Workers にデプロイする

```sh
pnpm install
npx wrangler login

# OAuth のトークン置き場（KV）を作る。表示された id を wrangler.jsonc の kv_namespaces に書く
npx wrangler kv namespace create OAUTH_KV

# 同意画面のパスフレーズ（24文字以上）。生成したものをパスワードマネージャーに保存しておく
openssl rand -base64 32
npx wrangler secret put OWNER_PASSPHRASE

# サービスアカウントの鍵（ファイルの中身をそのまま入れる）
npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON < ~/Downloads/gsc-mcp-xxxx.json

pnpm run deploy
```

デプロイ先の URL（例: `https://gsc-mcp.<あなたのサブドメイン>.workers.dev`）を開いて、登録用の URL が表示されれば動いています。

読ませるプロパティを絞りたいときは `wrangler.jsonc` の `ALLOWED_SITES` にカンマ区切りで書きます（例: `"sc-domain:example.com"`）。空なら、サービスアカウントが追加されているプロパティすべてです。

### 4. Claude にカスタムコネクタとして登録する

1. Claude の設定でカスタムコネクタを追加する。
2. URL に `https://gsc-mcp.<あなたのサブドメイン>.workers.dev/mcp` を入れる（末尾の `/mcp` まで）。OAuth のクライアント ID・シークレットは **空のまま**。
3. 接続すると同意画面が開くので、手順3のパスフレーズを入れて「許可する」。
4. 会話で「Search Console のプロパティ一覧を見せて」などと頼んで、`list_sites` が動くか確かめる。

## 止めたいとき

- **すぐ止める**: Search Console の「ユーザーと権限」からサービスアカウントを削除する。以降はどのツールも権限エラーになります。
- **Claude の接続を切る**: コネクタを削除し、`npx wrangler kv key list --binding OAUTH_KV --remote` で出てくる `grant:` と `token:` のキーを消す（または KV を作り直す）。パスフレーズを変えても、すでに出したトークンは期限まで有効なので、合わせて行ってください。
- **全部やめる**: `npx wrangler delete` で Worker を消し、Google Cloud でサービスアカウント（または鍵）を削除する。

## 開発

```sh
pnpm test        # 単体テスト（Google API はモック）
pnpm typecheck   # 型チェック
pnpm dev         # ローカルで起動（http://127.0.0.1:8787）
```

`pnpm dev` には `.dev.vars` が要ります（`.gitignore` 済み）。

```
OWNER_PASSPHRASE="ローカル用のパスフレーズを24文字以上"
ALLOWED_REDIRECT_HOSTS="claude.ai,localhost"
GOOGLE_SERVICE_ACCOUNT_JSON='（鍵 JSON を1行で）'
```

起動したまま `node test/e2e-local.mjs http://127.0.0.1:8787 <パスフレーズ>` を実行すると、Claude と同じ手順（クライアント登録 → 同意画面 → トークン → MCP 呼び出し）で一通り確かめられます。

## ファイル

- `src/index.ts`: 入口。OAuth と `/mcp` の振り分け
- `src/authorize.ts`: パスフレーズの同意画面
- `src/mcp.ts`: MCP のツール定義（ステートレスな Streamable HTTP、JSON 応答）
- `src/gsc.ts`: Search Console API の読み取りクライアント
- `src/google-auth.ts`: サービスアカウントの JWT 署名とアクセストークン取得（WebCrypto）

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
Claude ──(OAuth のアクセストークン)──▶ Worker /mcp ──(GSC_GOOGLE バインディング)──▶ Search Console API
              ▲                                          │
              └─ 初回だけ /authorize で                   └─ Cloudflare の OIDC トークンを Google STS で
                 自分のパスフレーズを入れる                    サービスアカウントのトークンに替える（鍵なし）
```

- **Google 側**: 専用のサービスアカウントを作り、Search Console に「制限付き」ユーザーとして追加します。サービスアカウントの **鍵は作りません**。Worker は Cloudflare の [federated credentials](https://developers.cloudflare.com/workers/configuration/federated-credentials/google-cloud/)（オープンベータ）で、Google の Workload Identity 連携を通してこのサービスアカウントになりすまします。トークンの交換と `Authorization` ヘッダーの付与はバインディングが Worker の外で行うので、Worker のコードは鍵もトークンも持ちません。
- **Claude 側**: Claude のカスタムコネクタは OAuth か「認証なし」で接続します（固定のトークンをヘッダーに付ける方式は一部の組織向けのベータ）。認証なしだと URL を知る人なら誰でも読めてしまうので、このサーバー自身が小さな OAuth サーバーになります。
  - Claude が接続すると同意画面が開き、**自分だけが知るパスフレーズ** を入れたときだけトークンを出します。
  - トークンを送ってよい先は `claude.ai` だけ（`ALLOWED_REDIRECT_HOSTS`）。
  - パスフレーズを5回間違えた IP は15分受け付けません。
  - OAuth の処理は Cloudflare の [`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider) に任せています。トークンは KV にハッシュで保存されます。

## セットアップ

必要なもの: Google アカウント（Search Console のプロパティの **オーナー**）、Cloudflare アカウント、Node.js と pnpm、[gcloud CLI](https://cloud.google.com/sdk/docs/install)（コンソールの画面でも同じことができます）。

Workload Identity の条件には Worker の ID を書きますが、この ID は初回デプロイで決まります。そのため「Google Cloud の下準備 → デプロイ → Google Cloud の信頼設定」の順に進めます。

以下の `PROJECT_ID`（英字のプロジェクト ID）、`PROJECT_NUMBER`（数字のプロジェクト番号）、`ACCOUNT_ID`（Cloudflare のアカウント ID）、`WORKER_ID` は自分の値に置き換えてください。

### 1. Google Cloud でサービスアカウントを作る（鍵は作らない）

1. [Google Cloud コンソール](https://console.cloud.google.com/) で新しいプロジェクトを作る（例: `gsc-mcp`）。課金の設定は要りません。
2. プロジェクト番号を控える。

   ```sh
   gcloud projects describe PROJECT_ID --format='value(projectNumber)'
   ```

3. API を4つ有効にする。Search Console API のほかは、トークンの交換となりすましに使います。

   ```sh
   gcloud services enable searchconsole.googleapis.com iam.googleapis.com \
     sts.googleapis.com iamcredentials.googleapis.com --project=PROJECT_ID
   ```

4. サービスアカウントを作る。**ロールは何も付けず、鍵も作りません**（Search Console の権限は次の手順で付けます）。

   ```sh
   gcloud iam service-accounts create gsc-mcp --project=PROJECT_ID
   ```

5. サービスアカウントのメールアドレス（`gsc-mcp@PROJECT_ID.iam.gserviceaccount.com`）を控える。

### 2. Search Console にサービスアカウントを追加する

1. [Search Console](https://search.google.com/search-console) で対象のプロパティを開く。
2. 「設定」→「ユーザーと権限」→「ユーザーを追加」。
3. メールにサービスアカウントのアドレス、権限に **制限付き** を選んで追加。

読ませたいプロパティごとに追加してください。ユーザーを追加できるのはプロパティのオーナーだけです。

制限付きで検索パフォーマンスは読めます。URL 検査は、Google のヘルプでは制限付きユーザーは一部の機能だけとされていて、API で使えるかは確かめていません。`inspect_urls` が権限エラーになったら、権限を **フル** に変えてください。フルにしても、このサーバーには書き込みのツールが無く、Google 側にも読み取り専用の権限（`webmasters.readonly`）しか求めないので、書き込みはできません。

`inspect_urls` などの `siteUrl` は、`list_sites` が返す書き方（ドメインプロパティなら `sc-domain:example.com`、URL プレフィックスなら `https://example.com/`）に合わせてください。違うと権限エラーと同じメッセージになります。

### 3. Cloudflare Workers にデプロイする

`wrangler.jsonc` の `federated_credentials` の `PROJECT_NUMBER` と `PROJECT_ID` を書き換えてから、デプロイします。`workload_identity_provider` は手順4で作るプール `workers` とプロバイダ `cloudflare` を指します（この名前で作れば書き換えは番号だけです）。

```sh
pnpm install
npx wrangler login

# OAuth のトークン置き場（KV）を作る。表示された id を wrangler.jsonc の kv_namespaces に書く
npx wrangler kv namespace create OAUTH_KV

# 同意画面のパスフレーズ（24文字以上）。生成したものをパスワードマネージャーに保存しておく
openssl rand -base64 32
npx wrangler secret put OWNER_PASSPHRASE

pnpm run deploy
```

デプロイ先の URL（例: `https://gsc-mcp.<あなたのサブドメイン>.workers.dev`）を開いて、登録用の URL が表示されれば動いています。この時点ではまだ Google に入れないので、ツールは `gcp_exchange_denied` などのエラーになります。

続けて、手順4で使う2つの ID を控えます。

- `ACCOUNT_ID`: `npx wrangler whoami` で表示されるアカウント ID。
- `WORKER_ID`: `cf workers get gsc-mcp` で表示される Worker の ID（初回デプロイで決まります）。Worker を消して作り直すと ID が変わるので、手順4の条件も直してください。

読ませるプロパティを絞りたいときは `wrangler.jsonc` の `ALLOWED_SITES` にカンマ区切りで書きます（例: `"sc-domain:example.com"`）。空なら、サービスアカウントが追加されているプロパティすべてです。

### 4. Google Cloud で Worker を信頼する（Workload Identity 連携）

1. プールを作る。

   ```sh
   gcloud iam workload-identity-pools create workers --location=global --project=PROJECT_ID
   ```

2. OIDC プロバイダを作る。発行元は **`/federated` 付き** にし、条件でこの Worker の本番デプロイだけに絞ります。

   ```sh
   gcloud iam workload-identity-pools providers create-oidc cloudflare \
     --project=PROJECT_ID --location=global --workload-identity-pool=workers \
     --issuer-uri="https://oidc.cloudflare.com/accounts/ACCOUNT_ID/federated" \
     --attribute-mapping="google.subject=assertion.sub" \
     --attribute-condition="assertion.sub == 'worker:WORKER_ID' && assertion.execution == 'deployed'"
   ```

   `/federated` を付けない発行元を信頼すると、Worker をデプロイできる人が別の仕組み（`oidc_tokens`）で生のトークンを取り出して使えてしまいます。

3. Worker にサービスアカウントへのなりすましを許す。

   ```sh
   gcloud iam service-accounts add-iam-policy-binding gsc-mcp@PROJECT_ID.iam.gserviceaccount.com \
     --project=PROJECT_ID --role=roles/iam.workloadIdentityUser \
     --member="principal://iam.googleapis.com/projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/workers/subject/worker:WORKER_ID"
   ```

IAM の反映には数分かかることがあります。ツールのエラーの先頭にコードが出るので、それで原因を絞れます。

| エラーの先頭 | よくある原因 |
| - | - |
| `gcp_exchange_denied` | 発行元・条件・Worker の ID の不一致、プロバイダの番号違い |
| `gcp_impersonation_denied` | 手順4-3 の付け忘れ、`iamcredentials` API が無効 |
| `gcp_identity_provider_invalid` | `wrangler.jsonc` の `workload_identity_provider` の書き間違い |
| `gcp_unavailable` | Google 側の一時的な障害 |

### 5. Claude にカスタムコネクタとして登録する

1. Claude の設定でカスタムコネクタを追加する。
2. URL に `https://gsc-mcp.<あなたのサブドメイン>.workers.dev/mcp` を入れる（末尾の `/mcp` まで）。OAuth のクライアント ID・シークレットは **空のまま**。
3. 接続すると同意画面が開くので、手順3のパスフレーズを入れて「許可する」。
4. 会話で「Search Console のプロパティ一覧を見せて」などと頼んで、`list_sites` が動くか確かめる。

## 止めたいとき

- **すぐ止める**: Search Console の「ユーザーと権限」からサービスアカウントを削除する。以降はどのツールも権限エラーになります。
- **Google に入れなくする**: Workload Identity のプロバイダを無効にする（`gcloud iam workload-identity-pools providers disable cloudflare --project=PROJECT_ID --location=global --workload-identity-pool=workers`）。Worker は動いたままですが、新しいトークンを取れなくなります（取得済みのトークンは最長1時間有効）。
- **Claude の接続を切る**: コネクタを削除し、`npx wrangler kv key list --binding OAUTH_KV --remote` で出てくる `grant:` と `token:` のキーを消す（または KV を作り直す）。パスフレーズを変えても、すでに出したトークンは期限まで有効なので、合わせて行ってください。
- **全部やめる**: `npx wrangler delete` で Worker を消し、Google Cloud でプールとサービスアカウントを削除する。

## 開発

```sh
pnpm test        # 単体テスト（Google API とバインディングはモック）
pnpm typecheck   # 型チェック
pnpm dev         # ローカルで起動（http://127.0.0.1:8787）
```

`pnpm dev` には `.dev.vars` が要ります（`.gitignore` 済み）。

```
OWNER_PASSPHRASE="ローカル用のパスフレーズを24文字以上"
ALLOWED_REDIRECT_HOSTS="claude.ai,localhost"
```

`federated_credentials` はローカルでは使えません（`wrangler dev` では `GSC_GOOGLE` が「not supported」と表示され、`--remote` でも使えません）。ローカルでは OAuth と MCP の流れだけを確かめ、ツールは「GSC_GOOGLE バインディングがありません」というエラーを返します。Google とのやり取りはデプロイして確かめてください。

起動したまま `node test/e2e-local.mjs http://127.0.0.1:8787 <パスフレーズ>` を実行すると、Claude と同じ手順（クライアント登録 → 同意画面 → トークン → MCP 呼び出し）で一通り確かめられます。

## ファイル

- `src/index.ts`: 入口。OAuth と `/mcp` の振り分け
- `src/authorize.ts`: パスフレーズの同意画面
- `src/mcp.ts`: MCP のツール定義（ステートレスな Streamable HTTP、JSON 応答）
- `src/gsc.ts`: Search Console API の読み取りクライアント
- `src/google-fetch.ts`: `GSC_GOOGLE` バインディング経由で Google API を呼ぶ fetch

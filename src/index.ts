// エントリーポイント。
// - /mcp           : MCP（OAuth のアクセストークンが要る）
// - /authorize     : パスフレーズを入れる同意画面
// - /token, /register, /.well-known/* : workers-oauth-provider が応答

import { OAuthProvider, insufficientScope, type OAuthHelpers, type OAuthResourceContext } from '@cloudflare/workers-oauth-provider';
import { handleAuthorize, SCOPE_READ } from './authorize.js';
import { googleFetch } from './google-fetch.js';
import { GscClient, type GoogleFetch } from './gsc.js';
import { handleMcpRequest } from './mcp.js';

export interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  /** 同意画面で入れるパスフレーズ（24文字以上）。wrangler secret で設定 */
  OWNER_PASSPHRASE?: string;
  /**
   * Google API 用の federated_credentials バインディング（wrangler.jsonc で設定）。
   * Worker の OIDC トークンを Workload Identity 連携でサービスアカウントのトークンに替え、
   * Authorization を付けて送る。鍵は持たない。ローカルの wrangler dev には無い。
   */
  GSC_GOOGLE?: { fetch: GoogleFetch };
  /** トークンを送ってよい送り先ホスト（カンマ区切り）。既定は claude.ai */
  ALLOWED_REDIRECT_HOSTS?: string;
  /** 読ませるプロパティを絞るとき（カンマ区切り）。空ならサービスアカウントが見えるもの全部 */
  ALLOWED_SITES?: string;
}

const MCP_PATH = '/mcp';

const apiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const auth = (ctx as unknown as OAuthResourceContext<{ userId: string }>).auth;
    if (!auth.scope.includes(SCOPE_READ)) return insufficientScope(auth, [SCOPE_READ]);

    // ステートレスなので GET（SSE の待ち受け）と DELETE（セッション終了）は使わない
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
    }

    const sites = (env.ALLOWED_SITES ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    // バインディングが無いときはツールのエラーとして返す（接続自体は通るようにする）
    const gsc = new GscClient(googleFetch(env), new Set(sites));
    return handleMcpRequest(request, gsc);
  },
};

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/authorize') return handleAuthorize(request, env);
    if (url.pathname === '/') {
      return new Response(`gsc-mcp: Claude のカスタムコネクタには ${url.origin}${MCP_PATH} を登録してください。\n`, {
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }
    return new Response('Not Found', { status: 404 });
  },
};

// resource（Claude に登録する URL）はデプロイ先で決まるので、リクエストの origin から作る。
const providers = new Map<string, OAuthProvider<Env>>();

function providerFor(origin: string): OAuthProvider<Env> {
  let provider = providers.get(origin);
  if (!provider) {
    provider = new OAuthProvider<Env>({
      apiRoute: MCP_PATH,
      apiHandler,
      defaultHandler,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/token',
      clientRegistrationEndpoint: '/register',
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: [SCOPE_READ, 'offline_access'],
      requiredScopes: [SCOPE_READ],
      resourceMetadata: { resource: `${origin}${MCP_PATH}` },
      accessTokenTTL: 60 * 60,
    });
    providers.set(origin, provider);
  }
  return provider;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return providerFor(new URL(request.url).origin).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;

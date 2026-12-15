// wrangler dev で立てたサーバーに、Claude と同じ手順（DCR → PKCE → 同意画面 → トークン → MCP）で接続して確かめる。
// 使い方: pnpm dev を動かした状態で
//   node test/e2e-local.mjs http://127.0.0.1:8787 <OWNER_PASSPHRASE>
// .dev.vars の ALLOWED_REDIRECT_HOSTS に localhost を入れておくこと。

import { createHash, randomBytes } from 'node:crypto';

const base = process.argv[2] ?? 'http://127.0.0.1:8787';
const passphrase = process.argv[3];
if (!passphrase) throw new Error('パスフレーズを2つ目の引数に渡してください');

const redirectUri = 'http://localhost:9999/callback';
const b64url = (buf) => buf.toString('base64url');
const cookies = new Map();
const keepCookies = (res) => {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    cookies.set(pair.slice(0, i), pair.slice(i + 1));
  }
};
const cookieHeader = () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');

// 1. 未認証は 401
const first = await fetch(`${base}/mcp`, { method: 'POST' });
console.log('unauthenticated /mcp:', first.status);

// 2. 動的クライアント登録
const reg = await fetch(`${base}/register`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ client_name: 'e2e', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
});
const client = await reg.json();
console.log('register:', reg.status, client.client_id ? 'ok' : client);

// 3. 認可リクエスト（PKCE）
const verifier = b64url(randomBytes(32));
const challenge = b64url(createHash('sha256').update(verifier).digest());
const authUrl = new URL(`${base}/authorize`);
authUrl.search = new URLSearchParams({
  response_type: 'code',
  client_id: client.client_id,
  redirect_uri: redirectUri,
  code_challenge: challenge,
  code_challenge_method: 'S256',
  scope: 'gsc:read offline_access',
  state: 'xyz',
  resource: `${base}/mcp`,
}).toString();
const page = await fetch(authUrl, { redirect: 'manual' });
keepCookies(page);
const pageHtml = await page.text();
const handle = pageHtml.match(/name="handle" value="([^"]+)"/)?.[1];
console.log('consent page:', page.status, handle ? 'has handle' : pageHtml.slice(0, 300));

const post = (pass) =>
  fetch(`${base}/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader() },
    body: new URLSearchParams({ handle, passphrase: pass, decision: 'approve' }).toString(),
  });

// 4. 間違ったパスフレーズは通らない
const wrong = await post('wrong-passphrase');
console.log('wrong passphrase:', wrong.status);

// 5. 正しいパスフレーズでコードが返る
const ok = await post(passphrase);
const location = ok.headers.get('location') ?? '';
const code = new URL(location || 'http://x').searchParams.get('code');
console.log('right passphrase:', ok.status, code ? 'got code' : location);

// 6. トークン
const tok = await fetch(`${base}/token`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: client.client_id,
    code_verifier: verifier,
    resource: `${base}/mcp`,
  }).toString(),
});
const token = await tok.json();
console.log('token:', tok.status, token.access_token ? `ok (scope=${token.scope}, refresh=${Boolean(token.refresh_token)})` : token);

// 7. MCP
const rpc = async (id, method, params) => {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token.access_token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  return { status: res.status, body: await res.json() };
};
const init = await rpc(1, 'initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'e2e', version: '0' },
});
console.log('initialize:', init.status, init.body.result?.serverInfo);
const tools = await rpc(2, 'tools/list', {});
console.log('tools:', tools.status, tools.body.result?.tools.map((t) => t.name));
const call = await rpc(3, 'tools/call', { name: 'list_sites', arguments: {} });
console.log('list_sites:', call.status, JSON.stringify(call.body.result).slice(0, 300));

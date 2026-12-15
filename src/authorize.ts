// /authorize の画面。持ち主だけが知るパスフレーズを入れたときだけ、Claude にトークンを出す。

import { AuthorizationError, CimdFetchError, type ConsentDescription, type OAuthHelpers } from '@cloudflare/workers-oauth-provider';

export interface AuthorizeEnv {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  OWNER_PASSPHRASE?: string;
  ALLOWED_REDIRECT_HOSTS?: string;
}

export const SCOPE_READ = 'gsc:read';
export const MIN_PASSPHRASE_LENGTH = 24;
const MAX_FAILURES = 5;
const LOCK_SECONDS = 15 * 60;

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function allowedRedirectHosts(env: AuthorizeEnv): Set<string> {
  const raw = env.ALLOWED_REDIRECT_HOSTS ?? 'claude.ai';
  return new Set(
    raw
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** SHA-256 してから比べるので、長さや一致位置から推測されにくい。 */
export async function passphraseMatches(given: string, expected: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(given)),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function html(body: string, status = 200, headers = new Headers()): Response {
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
  headers.set('Cache-Control', 'no-store');
  return new Response(
    `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>gsc-mcp</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.6}
input[type=password]{width:100%;padding:.6rem;font-size:1rem;box-sizing:border-box}button{padding:.6rem 1.2rem;font-size:1rem;margin-right:.5rem}
.warn{color:#b00}</style>${body}</html>`,
    { status, headers },
  );
}

function errorPage(message: string, status = 400): Response {
  return html(`<h1>接続できません</h1><p>${escape(message)}</p>`, status);
}

function consentPage(details: ConsentDescription, handle: string): string {
  const name = escape(details.clientName);
  const origin = details.clientDomain
    ? `発行元: <strong>${escape(details.clientDomain)}</strong>`
    : 'このアプリは自分で登録したもので、名前は確認されていません。';
  return `<h1>${name} に Search Console の読み取りを許可しますか</h1>
<p>${origin}<br>許可すると、トークンは <strong>${escape(details.redirectHost)}</strong> に送られます。</p>
${details.redirectIsLoopback ? '<p class="warn"><strong>このパソコン上のアプリに送られます。</strong>自分で接続を始めたときだけ続けてください。</p>' : ''}
<p>読めるのは、サービスアカウントを追加したプロパティの検索データと URL 検査の結果だけです。書き込みはできません。</p>
<form method="post">
  <input type="hidden" name="handle" value="${escape(handle)}">
  <p><label>パスフレーズ<br><input type="password" name="passphrase" autocomplete="current-password" required></label></p>
  <p><button name="decision" value="approve">許可する</button><button name="decision" value="deny" formnovalidate>やめる</button></p>
</form>`;
}

function clientIp(request: Request): string {
  return request.headers.get('CF-Connecting-IP') ?? 'unknown';
}

async function isLocked(env: AuthorizeEnv, ip: string): Promise<boolean> {
  const count = Number((await env.OAUTH_KV.get(`gsc-mcp:fail:${ip}`)) ?? '0');
  return count >= MAX_FAILURES;
}

async function recordFailure(env: AuthorizeEnv, ip: string): Promise<void> {
  const key = `gsc-mcp:fail:${ip}`;
  const count = Number((await env.OAUTH_KV.get(key)) ?? '0') + 1;
  await env.OAUTH_KV.put(key, String(count), { expirationTtl: LOCK_SECONDS });
}

export async function handleAuthorize(request: Request, env: AuthorizeEnv): Promise<Response> {
  const passphrase = env.OWNER_PASSPHRASE ?? '';
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    return errorPage(`サーバー側の OWNER_PASSPHRASE が未設定か、${MIN_PASSPHRASE_LENGTH}文字より短いため、接続を受け付けていません。`, 503);
  }
  const oauth = env.OAUTH_PROVIDER;

  try {
    if (request.method === 'GET') {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const hosts = allowedRedirectHosts(env);
      if (!hosts.has(details.redirectHost.toLowerCase())) {
        // 許可していない送り先には、エラーでもリダイレクトしない
        return errorPage(`送り先 ${details.redirectHost} はこのサーバーで許可されていません（ALLOWED_REDIRECT_HOSTS）。`, 403);
      }
      const consent = await oauth.beginConsent(authRequest);
      return html(consentPage(details, consent.handle), 200, consent.headers);
    }

    if (request.method === 'POST') {
      const form = await request.formData();
      const handle = String(form.get('handle') ?? '');
      if (form.get('decision') !== 'approve') {
        const denied = await oauth.denyConsent(request, handle);
        denied.headers.set('Location', denied.redirectTo);
        return new Response(null, { status: 302, headers: denied.headers });
      }

      const ip = clientIp(request);
      if (await isLocked(env, ip)) {
        return errorPage('パスフレーズの間違いが続いたため、しばらく受け付けません。15分ほどあけてから、Claude から接続し直してください。', 429);
      }
      if (!(await passphraseMatches(String(form.get('passphrase') ?? ''), passphrase))) {
        await recordFailure(env, ip);
        return errorPage('パスフレーズが違います。ブラウザの「戻る」で入力し直してください。', 401);
      }

      const approved = await oauth.approveConsent(request, handle, { scope: GRANTED_SCOPES });
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: 'owner',
        metadata: { label: 'owner' },
        scope: approved.request.scope,
        props: { userId: 'owner' },
      });
      approved.headers.set('Location', redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }

    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, POST' } });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) {
      return Response.redirect(error.redirectTo, 302);
    }
    if (error instanceof AuthorizationError) {
      return errorPage(`${error.description} もう一度 Claude から接続し直してください。`);
    }
    if (error instanceof CimdFetchError) {
      return errorPage('接続してきたアプリの情報を確認できませんでした。');
    }
    throw error;
  }
}

// 承認時に付与するスコープ。読み取りと、ログインし直さずに済むためのリフレッシュトークン。
export const GRANTED_SCOPES = [SCOPE_READ, 'offline_access'];

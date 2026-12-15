// サービスアカウントの鍵で Google のアクセストークンを取る（JWT Bearer, RFC 7523）。
// Workers には Node の crypto が無いので WebCrypto で RS256 署名する。

export const GSC_SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';

export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export function parseServiceAccountKey(json: string | undefined): ServiceAccountKey {
  if (!json) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON が設定されていません');
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    // .dev.vars などで private_key の "\\n" が本物の改行に変わった場合の救済
    try {
      parsed = JSON.parse(json.replace(/\r?\n/g, '\\n'));
    } catch {
      throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON が JSON として読めません');
    }
  }
  const key = parsed as Partial<ServiceAccountKey>;
  if (typeof key.client_email !== 'string' || typeof key.private_key !== 'string') {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON に client_email と private_key がありません');
  }
  // token_uri は鍵ファイルの値を使うが、Google 以外には送らない
  if (key.token_uri !== undefined && key.token_uri !== DEFAULT_TOKEN_URI) {
    throw new Error('token_uri が Google の既定値ではありません');
  }
  return { client_email: key.client_email, private_key: key.private_key, token_uri: DEFAULT_TOKEN_URI };
}

function base64url(data: ArrayBuffer | Uint8Array | string): string {
  const bytes =
    typeof data === 'string' ? new TextEncoder().encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToPkcs8(pem: string): ArrayBuffer {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\\n/g, '')
    .replace(/\s+/g, '');
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export async function signJwt(key: ServiceAccountKey, nowSeconds: number, scope = GSC_SCOPE): Promise<string> {
  const header = { alg: 'RS256', typ: 'JWT' };
  const claims = {
    iss: key.client_email,
    scope,
    aud: key.token_uri ?? DEFAULT_TOKEN_URI,
    iat: nowSeconds,
    exp: nowSeconds + 3600,
  };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    pemToPkcs8(key.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', cryptoKey, new TextEncoder().encode(signingInput));
  return `${signingInput}.${base64url(signature)}`;
}

interface CachedToken {
  email: string;
  token: string;
  expiresAt: number; // ms
}

let cached: CachedToken | undefined;

export function clearTokenCache(): void {
  cached = undefined;
}

/** アクセストークンを返す。期限の1分前までは同じ isolate 内で使い回す。 */
export async function getAccessToken(
  key: ServiceAccountKey,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<string> {
  if (cached && cached.email === key.client_email && cached.expiresAt - 60_000 > now()) {
    return cached.token;
  }
  const assertion = await signJwt(key, Math.floor(now() / 1000));
  const res = await fetchImpl(key.token_uri ?? DEFAULT_TOKEN_URI, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
  });
  if (!res.ok) {
    // エラー本文に鍵は含まれないが、長くなりすぎないよう切る
    const text = (await res.text()).slice(0, 300);
    throw new Error(`Google のトークン取得に失敗しました (${res.status}): ${text}`);
  }
  const body = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!body.access_token) throw new Error('Google のトークン応答に access_token がありません');
  cached = {
    email: key.client_email,
    token: body.access_token,
    expiresAt: now() + (body.expires_in ?? 3600) * 1000,
  };
  return body.access_token;
}

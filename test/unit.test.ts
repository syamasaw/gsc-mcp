import { generateKeyPairSync, createVerify } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearTokenCache, getAccessToken, parseServiceAccountKey, signJwt, GSC_SCOPE } from '../src/google-auth.js';
import { GscClient, summarizeInspection } from '../src/gsc.js';
import { handleMcpRequest } from '../src/mcp.js';
import { passphraseMatches, allowedRedirectHosts } from '../src/authorize.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const keyJson = JSON.stringify({
  type: 'service_account',
  client_email: 'sa@test.iam.gserviceaccount.com',
  private_key: pem,
  token_uri: 'https://oauth2.googleapis.com/token',
});

const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString());

describe('google-auth', () => {
  beforeEach(() => clearTokenCache());

  it('鍵 JSON を読む。本物の改行が混ざっていても読める', () => {
    expect(parseServiceAccountKey(keyJson).client_email).toBe('sa@test.iam.gserviceaccount.com');
    const broken = keyJson.replace(/\\n/g, '\n');
    expect(parseServiceAccountKey(broken).private_key).toContain('BEGIN PRIVATE KEY');
  });

  it('Google 以外の token_uri は拒む', () => {
    const evil = JSON.stringify({ ...JSON.parse(keyJson), token_uri: 'https://evil.example/token' });
    expect(() => parseServiceAccountKey(evil)).toThrow(/token_uri/);
    expect(() => parseServiceAccountKey(undefined)).toThrow(/未設定|設定されていません/);
  });

  it('RS256 の JWT を正しく署名する', async () => {
    const jwt = await signJwt(parseServiceAccountKey(keyJson), 1_700_000_000);
    const [h, p, s] = jwt.split('.');
    expect(decode(h)).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(decode(p)).toMatchObject({
      iss: 'sa@test.iam.gserviceaccount.com',
      scope: GSC_SCOPE,
      aud: 'https://oauth2.googleapis.com/token',
      iat: 1_700_000_000,
      exp: 1_700_003_600,
    });
    const ok = createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(s, 'base64url'));
    expect(ok).toBe(true);
  });

  it('トークンを取り、期限まで使い回す', async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = new URLSearchParams(String(init?.body));
      expect(body.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
      return Response.json({ access_token: 'ya29.test', expires_in: 3600 });
    });
    const key = parseServiceAccountKey(keyJson);
    let now = 1_700_000_000_000;
    expect(await getAccessToken(key, fetchMock as typeof fetch, () => now)).toBe('ya29.test');
    now += 30 * 60 * 1000;
    expect(await getAccessToken(key, fetchMock as typeof fetch, () => now)).toBe('ya29.test');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    now += 29.5 * 60 * 1000; // 期限1分前を過ぎたら取り直す
    await getAccessToken(key, fetchMock as typeof fetch, () => now);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('トークン取得の失敗を伝える', async () => {
    const fetchMock = vi.fn(async () => new Response('{"error":"invalid_grant"}', { status: 400 }));
    await expect(getAccessToken(parseServiceAccountKey(keyJson), fetchMock as typeof fetch)).rejects.toThrow(/400/);
  });
});

function recordingFetch(responder: (url: string, init?: RequestInit) => Response) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return responder(String(url), init);
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

describe('GscClient', () => {
  it('プロパティ名をエンコードして呼ぶ', async () => {
    const { fn, calls } = recordingFetch(() => Response.json({ rows: [] }));
    const gsc = new GscClient(async () => 'tok', fn);
    await gsc.searchAnalytics('sc-domain:example.com', { startDate: '2026-11-01', endDate: '2026-11-30' });
    expect(calls[0].url).toBe(
      'https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.com/searchAnalytics/query',
    );
    expect(calls[0].init?.method).toBe('POST');
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  it('ALLOWED_SITES 外のプロパティは読まない', async () => {
    const { fn, calls } = recordingFetch(() =>
      Response.json({
        siteEntry: [
          { siteUrl: 'sc-domain:a.example', permissionLevel: 'siteRestrictedUser' },
          { siteUrl: 'sc-domain:b.example', permissionLevel: 'siteRestrictedUser' },
        ],
      }),
    );
    const gsc = new GscClient(async () => 'tok', fn, new Set(['sc-domain:a.example']));
    expect((await gsc.listSites()).siteEntry).toHaveLength(1);
    await expect(gsc.listSitemaps('sc-domain:b.example')).rejects.toThrow(/ALLOWED_SITES/);
    expect(calls).toHaveLength(1);
  });

  it('API のエラーメッセージを取り出す', async () => {
    const { fn } = recordingFetch(
      () => new Response(JSON.stringify({ error: { message: 'User does not have sufficient permission' } }), { status: 403 }),
    );
    const gsc = new GscClient(async () => 'tok', fn);
    await expect(gsc.listSitemaps('sc-domain:x')).rejects.toThrow(/403.*sufficient permission/);
  });

  it('URL 検査の要約で canonical のずれを見つける', () => {
    const summary = summarizeInspection('https://x.example/a', {
      inspectionResult: {
        indexStatusResult: {
          verdict: 'NEUTRAL',
          coverageState: 'Duplicate, Google chose different canonical than user',
          googleCanonical: 'https://x.example/b',
          userCanonical: 'https://x.example/a',
        },
      },
    });
    expect(summary.canonicalMismatch).toBe(true);
    expect(summary.coverageState).toMatch(/Duplicate/);
  });
});

async function rpc(gsc: GscClient, id: number, method: string, params: unknown) {
  const res = await handleMcpRequest(
    new Request('https://gsc.example/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    }),
    gsc,
  );
  return { status: res.status, body: (await res.json()) as any };
}

describe('MCP', () => {
  it('ツールが読み取り専用として並ぶ', async () => {
    const gsc = new GscClient(async () => 'tok', recordingFetch(() => Response.json({})).fn);
    const { body } = await rpc(gsc, 1, 'tools/list', {});
    const names = body.result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(['list_sites', 'search_analytics', 'inspect_urls', 'list_sitemaps', 'get_sitemap']);
    for (const tool of body.result.tools) expect(tool.annotations.readOnlyHint).toBe(true);
  });

  it('search_analytics の絞り込みを API の形に直す', async () => {
    const { fn, calls } = recordingFetch(() => Response.json({ rows: [{ keys: ['/a'], clicks: 3 }] }));
    const { body } = await rpc(new GscClient(async () => 'tok', fn), 2, 'tools/call', {
      name: 'search_analytics',
      arguments: {
        siteUrl: 'sc-domain:example.com',
        startDate: '2026-11-01',
        endDate: '2026-11-30',
        dimensions: ['page'],
        filters: [{ dimension: 'page', operator: 'contains', expression: '/voices/' }],
      },
    });
    expect(body.result.isError).toBeFalsy();
    const sent = JSON.parse(String(calls[0].init?.body));
    expect(sent).toMatchObject({
      dimensions: ['page'],
      rowLimit: 100,
      dimensionFilterGroups: [{ groupType: 'and', filters: [{ dimension: 'page', operator: 'contains', expression: '/voices/' }] }],
    });
  });

  it('inspect_urls は1件ずつ検査し、失敗した URL も結果に残す', async () => {
    const { fn, calls } = recordingFetch((_url, init) => {
      const { inspectionUrl } = JSON.parse(String(init?.body));
      if (inspectionUrl.endsWith('/bad')) return new Response('{"error":{"message":"not in property"}}', { status: 400 });
      return Response.json({ inspectionResult: { indexStatusResult: { verdict: 'PASS', coverageState: 'Submitted and indexed' } } });
    });
    const { body } = await rpc(new GscClient(async () => 'tok', fn), 3, 'tools/call', {
      name: 'inspect_urls',
      arguments: { siteUrl: 'sc-domain:x.example', urls: ['https://x.example/ok', 'https://x.example/bad'] },
    });
    const results = JSON.parse(body.result.content[0].text);
    expect(calls).toHaveLength(2);
    expect(results[0]).toMatchObject({ url: 'https://x.example/ok', verdict: 'PASS' });
    expect(results[1].error).toMatch(/not in property/);
  });

  it('入力の誤りはエラーで返す', async () => {
    const gsc = new GscClient(async () => 'tok', recordingFetch(() => Response.json({})).fn);
    const { body } = await rpc(gsc, 4, 'tools/call', {
      name: 'search_analytics',
      arguments: { siteUrl: 'sc-domain:x', startDate: '2026/11/01', endDate: '2026-11-30' },
    });
    expect(body.result?.isError ?? Boolean(body.error)).toBe(true);
  });
});

describe('authorize', () => {
  it('パスフレーズを比べる', async () => {
    expect(await passphraseMatches('correct horse battery staple', 'correct horse battery staple')).toBe(true);
    expect(await passphraseMatches('correct horse battery stapl', 'correct horse battery staple')).toBe(false);
  });

  it('送り先ホストの既定は claude.ai だけ', () => {
    expect([...allowedRedirectHosts({} as never)]).toEqual(['claude.ai']);
    expect([...allowedRedirectHosts({ ALLOWED_REDIRECT_HOSTS: 'claude.ai, Localhost' } as never)]).toEqual([
      'claude.ai',
      'localhost',
    ]);
  });
});

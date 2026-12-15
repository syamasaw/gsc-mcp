// MCP のツール定義と、Streamable HTTP（ステートレス・JSON 応答）での受け口。

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker';
import { z } from 'zod';
import { GscClient, GscError, summarizeInspection } from './gsc.js';

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

const siteUrl = z
  .string()
  .min(1)
  .describe('Search Console のプロパティ。ドメインプロパティは "sc-domain:example.com"、URL プレフィックスは "https://example.com/"（末尾スラッシュあり）');

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD で指定してください');

function json(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] };
}

function toolError(error: unknown) {
  const message = error instanceof GscError || error instanceof Error ? error.message : String(error);
  return { isError: true, content: [{ type: 'text' as const, text: message }] };
}

async function run<T>(fn: () => Promise<T>) {
  try {
    return json(await fn());
  } catch (error) {
    return toolError(error);
  }
}

export function buildServer(gsc: GscClient): McpServer {
  const server = new McpServer(
    { name: 'gsc-mcp', version: '0.1.0' },
    {
      jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
      instructions:
        'Google Search Console を読み取り専用で返すサーバーです。まず list_sites でプロパティの書き方を確かめてから他のツールを使ってください。URL 検査は1日2000件・1分600件まで（プロパティごと）です。',
    },
  );

  server.registerTool(
    'list_sites',
    {
      title: 'プロパティ一覧',
      description: 'このサービスアカウントが読める Search Console のプロパティと権限を返す。',
      annotations: readOnly,
    },
    () => run(() => gsc.listSites()),
  );

  server.registerTool(
    'search_analytics',
    {
      title: '検索パフォーマンス',
      description:
        '検索パフォーマンス（クリック・表示回数・CTR・平均掲載順位）を返す。dimensions で query / page / country / device / date / searchAppearance ごとに分けられる。データは2〜3日遅れ。',
      inputSchema: {
        siteUrl,
        startDate: date.describe('開始日 YYYY-MM-DD（太平洋時間）'),
        endDate: date.describe('終了日 YYYY-MM-DD（太平洋時間）'),
        dimensions: z
          .array(z.enum(['query', 'page', 'country', 'device', 'date', 'searchAppearance', 'hour']))
          .max(5)
          .optional(),
        type: z.enum(['web', 'image', 'video', 'news', 'discover', 'googleNews']).optional().describe('既定は web'),
        filters: z
          .array(
            z.object({
              dimension: z.enum(['query', 'page', 'country', 'device', 'searchAppearance']),
              operator: z
                .enum(['equals', 'notEquals', 'contains', 'notContains', 'includingRegex', 'excludingRegex'])
                .default('equals'),
              expression: z.string(),
            }),
          )
          .max(10)
          .optional()
          .describe('すべて AND で絞り込む'),
        aggregationType: z.enum(['auto', 'byPage', 'byProperty']).optional(),
        rowLimit: z.number().int().min(1).max(25000).default(100),
        startRow: z.number().int().min(0).optional(),
        dataState: z.enum(['final', 'all']).optional().describe('all にすると速報値も含む'),
      },
      annotations: readOnly,
    },
    (args) =>
      run(() =>
        gsc.searchAnalytics(args.siteUrl, {
          startDate: args.startDate,
          endDate: args.endDate,
          dimensions: args.dimensions,
          type: args.type,
          dimensionFilterGroups: args.filters?.length ? [{ groupType: 'and', filters: args.filters }] : undefined,
          aggregationType: args.aggregationType,
          rowLimit: args.rowLimit,
          startRow: args.startRow,
          dataState: args.dataState,
        }),
      ),
  );

  server.registerTool(
    'inspect_urls',
    {
      title: 'URL 検査',
      description:
        'URL 検査 API で、各 URL がインデックスされているか、されていない理由（coverageState）、Google が選んだ canonical、最終クロール日時などを返す。1回に20件まで。',
      inputSchema: {
        siteUrl,
        urls: z.array(z.string().url()).min(1).max(20).describe('検査する URL（プロパティ内のもの）'),
        full: z.boolean().default(false).describe('true でモバイル・リッチリザルト等を含む API の応答をそのまま返す'),
        languageCode: z.string().default('ja'),
      },
      annotations: readOnly,
    },
    async (args) => {
      const results = [];
      for (const url of args.urls) {
        try {
          const res = await gsc.inspectUrl(args.siteUrl, url, args.languageCode);
          results.push(args.full ? { url, ...res } : summarizeInspection(url, res));
        } catch (error) {
          results.push({ url, error: error instanceof Error ? error.message : String(error) });
          // 割り当て超過なら残りを投げても無駄なので止める
          if (error instanceof GscError && error.status === 429) break;
        }
      }
      return json(results);
    },
  );

  server.registerTool(
    'list_sitemaps',
    {
      title: 'サイトマップ一覧',
      description: '送信済みサイトマップと、その送信数・エラー数・警告数・最終取得日時を返す。',
      inputSchema: { siteUrl },
      annotations: readOnly,
    },
    (args) => run(() => gsc.listSitemaps(args.siteUrl)),
  );

  server.registerTool(
    'get_sitemap',
    {
      title: 'サイトマップ詳細',
      description: '1つのサイトマップの詳細を返す。',
      inputSchema: { siteUrl, feedpath: z.string().url().describe('サイトマップの URL') },
      annotations: readOnly,
    },
    (args) => run(() => gsc.getSitemap(args.siteUrl, args.feedpath)),
  );

  return server;
}

/** 1リクエストごとにサーバーとトランスポートを作るステートレス構成。 */
export async function handleMcpRequest(request: Request, gsc: GscClient): Promise<Response> {
  const server = buildServer(gsc);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    // JSON 応答は handleRequest の中で完結しているので閉じてよい
    await server.close();
  }
}

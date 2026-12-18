// Search Console API の読み取り用クライアント。書き込み系のエンドポイントは呼ばない。

const WEBMASTERS = 'https://www.googleapis.com/webmasters/v3';
const INSPECTION = 'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect';

/** Google API へ送る fetch。認証ヘッダーは呼び出し側（Workers の federated_credentials バインディング）が付ける。 */
export type GoogleFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export class GscError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface SearchAnalyticsRequest {
  startDate: string;
  endDate: string;
  dimensions?: string[];
  type?: string;
  dimensionFilterGroups?: unknown[];
  aggregationType?: string;
  rowLimit?: number;
  startRow?: number;
  dataState?: string;
}

export class GscClient {
  constructor(
    private readonly fetchImpl: GoogleFetch,
    private readonly allowedSites?: Set<string>,
  ) {}

  private checkSite(siteUrl: string): void {
    if (this.allowedSites && this.allowedSites.size > 0 && !this.allowedSites.has(siteUrl)) {
      throw new GscError(`このサーバーでは ${siteUrl} は読めない設定です（ALLOWED_SITES）`, 403);
    }
  }

  private async call<T>(url: string, init: RequestInit = {}): Promise<T> {
    const res = await this.fetchImpl(url, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
    });
    const text = await res.text();
    if (!res.ok) {
      let message = text.slice(0, 500);
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string } };
        if (parsed.error?.message) message = parsed.error.message;
      } catch {
        // 本文が JSON でなければそのまま
      }
      throw new GscError(`Search Console API エラー (${res.status}): ${message}`, res.status);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  async listSites(): Promise<{ siteEntry?: { siteUrl: string; permissionLevel: string }[] }> {
    const result = await this.call<{ siteEntry?: { siteUrl: string; permissionLevel: string }[] }>(`${WEBMASTERS}/sites`);
    if (this.allowedSites && this.allowedSites.size > 0) {
      result.siteEntry = (result.siteEntry ?? []).filter((s) => this.allowedSites!.has(s.siteUrl));
    }
    return result;
  }

  async searchAnalytics(siteUrl: string, body: SearchAnalyticsRequest): Promise<unknown> {
    this.checkSite(siteUrl);
    return this.call(`${WEBMASTERS}/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async listSitemaps(siteUrl: string): Promise<unknown> {
    this.checkSite(siteUrl);
    return this.call(`${WEBMASTERS}/sites/${encodeURIComponent(siteUrl)}/sitemaps`);
  }

  async getSitemap(siteUrl: string, feedpath: string): Promise<unknown> {
    this.checkSite(siteUrl);
    return this.call(`${WEBMASTERS}/sites/${encodeURIComponent(siteUrl)}/sitemaps/${encodeURIComponent(feedpath)}`);
  }

  async inspectUrl(siteUrl: string, inspectionUrl: string, languageCode = 'ja'): Promise<InspectionResponse> {
    this.checkSite(siteUrl);
    return this.call<InspectionResponse>(INSPECTION, {
      method: 'POST',
      body: JSON.stringify({ inspectionUrl, siteUrl, languageCode }),
    });
  }
}

export interface InspectionResponse {
  inspectionResult?: {
    inspectionResultLink?: string;
    indexStatusResult?: {
      verdict?: string;
      coverageState?: string;
      robotsTxtState?: string;
      indexingState?: string;
      lastCrawlTime?: string;
      pageFetchState?: string;
      googleCanonical?: string;
      userCanonical?: string;
      sitemap?: string[];
      referringUrls?: string[];
      crawledAs?: string;
    };
    [key: string]: unknown;
  };
}

/** URL 検査の結果から、インデックス原因の調査に要る項目だけを抜き出す。 */
export function summarizeInspection(url: string, res: InspectionResponse) {
  const s = res.inspectionResult?.indexStatusResult ?? {};
  return {
    url,
    verdict: s.verdict ?? null,
    coverageState: s.coverageState ?? null,
    indexingState: s.indexingState ?? null,
    robotsTxtState: s.robotsTxtState ?? null,
    pageFetchState: s.pageFetchState ?? null,
    lastCrawlTime: s.lastCrawlTime ?? null,
    googleCanonical: s.googleCanonical ?? null,
    userCanonical: s.userCanonical ?? null,
    canonicalMismatch: Boolean(s.googleCanonical && s.userCanonical && s.googleCanonical !== s.userCanonical),
    sitemaps: s.sitemap ?? [],
    referringUrls: (s.referringUrls ?? []).slice(0, 5),
  };
}

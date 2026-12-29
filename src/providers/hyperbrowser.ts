import type {
  BrowserProvider,
  BrowserSession,
  CreateSessionOptions,
  ScrapeResult,
  ScrapeOptions,
  ScreenshotResult,
  ScreenshotOptions,
  EvaluateResult,
  CrawlResult,
  CrawlOptions,
  CrawlPage,
  ResumeCrawlOptions,
  WebSearchResult,
  WebSearchOptions,
  ExtractResult,
  ExtractOptions,
  ProviderConfig,
  BrowserProviderFactory,
  ProviderCapabilities,
} from "../core/types.ts";
import { rejectBlockPage } from "../core/block-page.ts";
import { defaultClient } from "../core/client.ts";
import type { Client } from "../core/client.ts";
import { AuthError, BrowserError, InvalidInputError, normalizeError } from "../core/errors.ts";
import {
  assertUrl,
  JOB_TIMEOUT,
  assertNoSelector,
  assertNoWaitFor,
  assertNoScrapeWaitFor,
  isNotFoundError,
  notSupportedViaRest,
  waitForJob,
} from "../core/utils.ts";

interface HyperbrowserSessionResponse {
  readonly id: string;
  readonly wsEndpoint?: string;
  readonly status?: string;
  readonly createdAt?: string;
  readonly [key: string]: unknown;
}

interface HyperbrowserSessionListResponse {
  readonly sessions: readonly HyperbrowserSessionResponse[];
}

interface HyperbrowserFetchResponse {
  readonly jobId?: string;
  readonly status?: string;
  readonly error?: string;
  readonly data?: {
    readonly screenshot?: string;
    readonly [key: string]: unknown;
  };
}

/**
 * Hyperbrowser has no screenshot route: fetch renders the page and stores the image at a URL.
 *
 * @param {ScreenshotOptions} options Screenshot options.
 * @returns {Record<string, unknown>} Fetch request body asking for one screenshot.
 */
function createScreenshotBody(options: ScreenshotOptions): Record<string, unknown> {
  if (options.url === undefined) {
    throw new InvalidInputError("hyperbrowser screenshot requires a URL");
  }
  assertUrl(options.url);
  assertNoSelector(options.selector, "hyperbrowser");
  assertNoWaitFor(options.waitFor, "hyperbrowser");
  const body: Record<string, unknown> = {
    url: options.url,
    outputs: {
      formats: [
        { type: "screenshot", fullPage: options.fullPage ?? true, format: options.format ?? "png" },
      ],
    },
  };
  if (options.viewport) body.browser = { screen: options.viewport };
  return body;
}

/**
 * Builds the search body. The route filters by one `site` and has no result count.
 *
 * @param {string} query Search query.
 * @param {WebSearchOptions} [options] Search options.
 * @returns {Record<string, unknown>} Search request body.
 */
function createSearchBody(query: string, options?: WebSearchOptions): Record<string, unknown> {
  const maxResults = options?.maxResults;
  if (maxResults !== undefined && (!Number.isInteger(maxResults) || maxResults < 1)) {
    throw new InvalidInputError("maxResults must be a positive integer.");
  }
  const domains = options?.includeDomains ?? [];
  if (domains.length > 1) {
    throw new InvalidInputError(
      `Hyperbrowser filters one domain per search, got ${domains.length}. Pass one in includeDomains.`,
    );
  }
  return domains.length === 1 ? { query, filters: { site: domains[0] } } : { query };
}

/**
 * Rejects a fetch that did not complete. The route answers HTTP 200 with `status: "failed"` for a
 * page it could not load, and the empty `data` of that answer would pass for an empty page.
 *
 * @param {HyperbrowserFetchResponse} res Fetch response.
 */
function assertFetched(res: HyperbrowserFetchResponse): void {
  if (res.status === "completed") return;
  const job = res.jobId ? ` ${res.jobId}` : "";
  if (res.status === "failed") {
    throw new BrowserError(
      `Hyperbrowser fetch job${job} failed${res.error ? `: ${res.error}` : ""}`,
    );
  }
  throw new BrowserError(
    `Hyperbrowser fetch job${job} did not finish (status: ${res.status ?? "unknown"}); try again`,
  );
}

function createSessionBody(options?: CreateSessionOptions): Record<string, unknown> {
  if (!options) return {};
  const body: Record<string, unknown> = {
    region: options.region,
    useStealth: options.stealth,
    solveCaptchas: options.captchaSolving,
    profile: options.profileId ? { id: options.profileId } : undefined,
    timeoutMinutes: options.timeout === undefined ? undefined : Math.ceil(options.timeout / 60_000),
    screen: options.viewport,
  };
  if (options.proxy) {
    body.useProxy = true;
    body.proxyServer = options.proxy.server;
    body.proxyServerUsername = options.proxy.username;
    body.proxyServerPassword = options.proxy.password;
  }
  if (options.extra) Object.assign(body, options.extra);
  return body;
}

function mapSession(response: HyperbrowserSessionResponse): BrowserSession {
  return {
    id: response.id,
    cdpUrl: response.wsEndpoint,
    provider: "hyperbrowser",
    createdAt: response.createdAt ? new Date(response.createdAt).getTime() : Date.now(),
    metadata: response.status ? { status: response.status } : undefined,
  };
}

interface HyperbrowserCrawlPage {
  readonly url?: string;
  readonly status?: string;
  readonly markdown?: string;
  readonly html?: string;
  readonly metadata?: { readonly title?: string | readonly string[] };
}

interface HyperbrowserCrawlBatch {
  readonly status?: string;
  readonly totalPageBatches?: number;
  readonly data?: readonly HyperbrowserCrawlPage[];
}

/** Job states after which Hyperbrowser adds no more pages. */
const FINISHED_CRAWL_STATUSES = new Set(["completed", "failed", "stopped"]);

interface HyperbrowserExtractJob {
  readonly status?: string;
  readonly data?: unknown;
  readonly error?: string;
}

/** Job states after which an extract job has its answer. */
const FINISHED_EXTRACT_STATUSES = new Set(["completed", "failed"]);

/**
 * Turns the last read of an extract job into a result, or an error when the job failed.
 *
 * @param {string} url Page the job extracts from.
 * @param {string} jobId Job ID the extract started.
 * @param {HyperbrowserExtractJob} job Last read of the job.
 * @returns {ExtractResult} The extracted data, or the job ID of a job still running.
 */
function extractResult(url: string, jobId: string, job: HyperbrowserExtractJob): ExtractResult {
  if (job.status === "failed") {
    throw new BrowserError(
      `Hyperbrowser extract job ${jobId} failed${job.error ? `: ${job.error}` : ""}`,
    );
  }
  if (job.status !== "completed") {
    return { url, data: { jobId, status: job.status ?? "pending" } };
  }
  return { url, data: job.data };
}

function crawlPage(page: HyperbrowserCrawlPage): CrawlPage {
  const title = page.metadata?.title;
  return {
    url: page.url ?? "",
    title: typeof title === "string" ? title : title?.[0],
    markdown: page.markdown,
    html: page.html,
  };
}

function createCrawlBody(url: string, options?: CrawlOptions): Record<string, unknown> {
  return {
    url,
    outputs: { formats: options?.formats ?? ["markdown"] },
    crawlOptions: { maxPages: options?.maxPages ?? 10 },
  };
}

class HyperbrowserProvider implements BrowserProvider {
  private readonly client: Client;
  private readonly baseURL: string;
  private readonly apiKey: string;

  constructor(config: ProviderConfig) {
    if (!config.apiKey) {
      throw new AuthError(
        "Missing API key for Hyperbrowser. Set HYPERBROWSER_API_KEY",
        "hyperbrowser",
      );
    }
    this.client = defaultClient();
    this.baseURL = (config.baseURL ?? "https://api.hyperbrowser.ai").replace(/\/+$/, "");
    this.apiKey = config.apiKey;
  }

  name(): string {
    return "hyperbrowser";
  }

  capabilities(): ProviderCapabilities {
    return {
      scrape: true,
      screenshot: true,
      navigate: false,
      evaluate: false,
      sessions: true,
      cdp: true,
      statelessScrape: true,
      statelessScreenshot: true,
      elementScreenshot: false,
      screenshotWaitFor: false,
      scrapeWaitFor: false,
      crawl: true,
      pdf: false,
      links: false,
      search: true,
      extract: true,
    };
  }

  private headers(): Record<string, string> {
    return {
      "x-api-key": this.apiKey,
      "Content-Type": "application/json",
    };
  }

  async createSession(options?: CreateSessionOptions): Promise<BrowserSession> {
    try {
      const res = await this.client.postJSON<HyperbrowserSessionResponse>({
        url: `${this.baseURL}/api/session`,
        body: createSessionBody(options),
        headers: this.headers(),
      });

      return mapSession(res);
    } catch (error) {
      throw normalizeError(error, "hyperbrowser");
    }
  }

  async getSession(sessionId: string): Promise<BrowserSession | null> {
    try {
      const res = await this.client.getJSON<HyperbrowserSessionResponse>(
        `${this.baseURL}/api/session/${sessionId}`,
        this.headers(),
      );
      return mapSession(res);
    } catch (error: unknown) {
      if (isNotFoundError(error)) return null;
      throw normalizeError(error, "hyperbrowser");
    }
  }

  async listSessions(): Promise<BrowserSession[]> {
    try {
      const res = await this.client.getJSON<HyperbrowserSessionListResponse>(
        `${this.baseURL}/api/sessions`,
        this.headers(),
      );
      return res.sessions.map(mapSession);
    } catch {
      return [];
    }
  }

  async releaseSession(sessionId: string): Promise<void> {
    try {
      await this.client.putJSON(`${this.baseURL}/api/session/${sessionId}/stop`, this.headers());
    } catch (error) {
      throw normalizeError(error, "hyperbrowser");
    }
  }

  async scrape(
    url: string,
    options?: ScrapeOptions,
    _session?: BrowserSession,
  ): Promise<ScrapeResult> {
    assertUrl(url);
    try {
      assertNoScrapeWaitFor(options?.waitFor, "hyperbrowser");
      const body: Record<string, unknown> = {
        url,
        outputs: { formats: ["markdown"] },
      };

      const res = await this.client.postJSON<HyperbrowserFetchResponse>({
        url: `${this.baseURL}/api/web/fetch`,
        body,
        headers: this.headers(),
        signal: options?.signal,
      });
      assertFetched(res);

      const data = res.data as Record<string, unknown> | undefined;
      return rejectBlockPage(
        {
          url,
          title: data?.metadata ? (data.metadata as Record<string, string>).title : undefined,
          markdown: data?.markdown as string | undefined,
          html: data?.html as string | undefined,
          statusCode: res.status === "completed" ? 200 : undefined,
        },
        "hyperbrowser",
      );
    } catch (error) {
      throw normalizeError(error, "hyperbrowser");
    }
  }

  async screenshot(
    options: ScreenshotOptions,
    _session?: BrowserSession,
  ): Promise<ScreenshotResult> {
    try {
      const res = await this.client.postJSON<HyperbrowserFetchResponse>({
        url: `${this.baseURL}/api/web/fetch`,
        body: createScreenshotBody(options),
        headers: this.headers(),
      });
      const location = res.data?.screenshot;
      if (!location) {
        throw new BrowserError(
          `Hyperbrowser returned no screenshot${res.error ? `: ${res.error}` : ""}`,
        );
      }

      const image = Buffer.from(await this.client.getRaw(location));
      const mimeType = `image/${options.format ?? "png"}`;
      return {
        data: `data:${mimeType};base64,${image.toString("base64")}`,
        mimeType,
      };
    } catch (error) {
      throw normalizeError(error, "hyperbrowser");
    }
  }

  async navigate(_url: string, _session: BrowserSession): Promise<void> {
    notSupportedViaRest("hyperbrowser", "navigate");
  }

  async evaluate(_script: string, _session: BrowserSession): Promise<EvaluateResult> {
    notSupportedViaRest("hyperbrowser", "evaluate");
  }

  getCdpUrl(session: BrowserSession): string | undefined {
    return session.cdpUrl;
  }

  async crawl(
    url: string,
    options?: CrawlOptions,
    _session?: BrowserSession,
  ): Promise<CrawlResult> {
    assertUrl(url);
    try {
      const { jobId } = await this.client.postJSON<{ jobId: string }>({
        url: `${this.baseURL}/api/web/crawl`,
        body: createCrawlBody(url, options),
        headers: this.headers(),
        signal: options?.signal,
      });
      return await this.finishCrawl(jobId, options);
    } catch (error) {
      throw normalizeError(error, "hyperbrowser");
    }
  }

  async resumeCrawl(jobId: string, options?: ResumeCrawlOptions): Promise<CrawlResult> {
    try {
      return await this.finishCrawl(jobId, options);
    } catch (error) {
      throw normalizeError(error, "hyperbrowser");
    }
  }

  /**
   * Waits for a crawl job and reads the pages it completed. Hyperbrowser has no endpoint that
   * stops a crawl or extract job, so cancelling ends the wait while the job runs out on its own.
   *
   * @param {string} jobId Job ID the crawl started.
   * @param {ResumeCrawlOptions} [options] How long to wait for the job, and its cancellation.
   * @returns {Promise<CrawlResult>} The pages, or none while the job still runs.
   */
  private async finishCrawl(
    jobId: string,
    options?: Readonly<ResumeCrawlOptions>,
  ): Promise<CrawlResult> {
    const signal = options?.signal;
    const job = await waitForJob(
      () =>
        this.client.getJSON<{ status?: string }>(
          this.crawlURL(jobId, "/status"),
          this.headers(),
          signal,
        ),
      (current) => FINISHED_CRAWL_STATUSES.has(current.status ?? ""),
      { timeout: options?.timeout ?? JOB_TIMEOUT, signal },
    );
    if (!FINISHED_CRAWL_STATUSES.has(job.status ?? "")) {
      return { pages: [], totalFound: 0, jobId, status: "running" };
    }

    const pages = (await this.crawlPages(jobId, signal))
      .filter((page) => page.status === "completed")
      .map(crawlPage);
    return {
      pages,
      totalFound: pages.length,
      jobId,
      status: job.status === "completed" ? "completed" : "failed",
    };
  }

  private crawlURL(jobId: string, path = ""): string {
    return `${this.baseURL}/api/web/crawl/${encodeURIComponent(jobId)}${path}`;
  }

  /**
   * Reads every batch of a finished job. Batches count from 1; the API rejects 0.
   *
   * @param {string} jobId Job ID the crawl started.
   * @param {AbortSignal} [signal] Cancellation.
   * @returns {Promise<HyperbrowserCrawlPage[]>} Pages in batch order.
   */
  private async crawlPages(jobId: string, signal?: AbortSignal): Promise<HyperbrowserCrawlPage[]> {
    const pages: HyperbrowserCrawlPage[] = [];
    let batches = 1;
    for (let batch = 1; batch <= batches; batch += 1) {
      const res = await this.client.getJSON<HyperbrowserCrawlBatch>(
        `${this.crawlURL(jobId)}?page=${batch}`,
        this.headers(),
        signal,
      );
      pages.push(...(res.data ?? []));
      batches = res.totalPageBatches ?? batch;
    }
    return pages;
  }

  async search(query: string, options?: WebSearchOptions): Promise<WebSearchResult[]> {
    try {
      const res = await this.client.postJSON<Record<string, unknown>>({
        url: `${this.baseURL}/api/web/search`,
        body: createSearchBody(query, options),
        headers: this.headers(),
        signal: options?.signal,
      });

      const data = res.data as Record<string, unknown> | undefined;
      const results = (data?.results ?? res.results ?? []) as Array<Record<string, unknown>>;
      return results.slice(0, options?.maxResults).map((r) => ({
        url: (r.url ?? "") as string,
        title: (r.title ?? "") as string,
        snippet: (r.description ?? r.snippet ?? "") as string,
      }));
    } catch (error) {
      throw normalizeError(error, "hyperbrowser");
    }
  }

  async extract(
    url: string,
    options?: ExtractOptions,
    _session?: BrowserSession,
  ): Promise<ExtractResult> {
    assertUrl(url);
    const signal = options?.signal;
    try {
      const body: Record<string, unknown> = { urls: [url] };
      if (options?.schema) body.schema = options.schema;
      if (options?.prompt) body.prompt = options.prompt;

      const { jobId } = await this.client.postJSON<{ jobId: string }>({
        url: `${this.baseURL}/api/extract`,
        body,
        headers: this.headers(),
        signal,
      });
      const job = await waitForJob(
        () =>
          this.client.getJSON<HyperbrowserExtractJob>(
            `${this.baseURL}/api/extract/${encodeURIComponent(jobId)}`,
            this.headers(),
            signal,
          ),
        (current) => FINISHED_EXTRACT_STATUSES.has(current.status ?? ""),
        { timeout: options?.timeout ?? JOB_TIMEOUT, signal },
      );
      return extractResult(url, jobId, job);
    } catch (error) {
      throw normalizeError(error, "hyperbrowser");
    }
  }

  async checkAvailability(): Promise<void> {
    try {
      await this.client.getJSON<HyperbrowserSessionListResponse>(
        `${this.baseURL}/api/sessions`,
        this.headers(),
      );
    } catch (error) {
      throw normalizeError(error, "hyperbrowser");
    }
  }
}

export const factory: BrowserProviderFactory = (config) => new HyperbrowserProvider(config);

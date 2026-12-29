import type {
  AbortOptions,
  AccessibilityNode,
  AccessibilityTreeOptions,
  AccessibilityTreeResult,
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
  PdfResult,
  PdfOptions,
  LinksResult,
  ExtractResult,
  ExtractOptions,
  ProviderConfig,
  BrowserProviderFactory,
  ProviderCapabilities,
  CloudflareBrowser,
  WebMcpCallOptions,
  WebMcpCallResult,
  WebMcpToolsResult,
} from "../core/types.ts";
import type { CdpSocket, WebMcpPage } from "../core/webmcp.ts";
import { rejectBlockPage } from "../core/block-page.ts";
import { Client } from "../core/client.ts";
import {
  type CloudflareConfig,
  type CloudflareCredentials,
  isUnauthorized,
  resolveCloudflareCredentials,
} from "../core/cloudflare.ts";
import {
  BrowserError,
  HTTPError,
  InvalidInputError,
  RateLimitError,
  TimeoutError,
  TransportError,
  normalizeError,
} from "../core/errors.ts";
import {
  assertUrl,
  assertUrlOrSession,
  JOB_TIMEOUT,
  notSupportedViaRest,
  resolveCloudflareBrowser,
  waitForJob,
} from "../core/utils.ts";

/**
 * Client timeout for Browser Run requests. The page load and a `waitForSelector` each get 30
 * seconds there, so waiting only 30 seconds here hides the 422 that names the missing selector.
 */
const REQUEST_TIMEOUT = 90_000;

/** Cloudflare scopes a Kitesurf browser to one CDP socket, and its session route answers with Chromium. */
const KITESURF_SESSIONS =
  'Kitesurf has no sessions: Cloudflare ties each Kitesurf browser to one CDP socket, and its session route starts Chromium. Leave out browser for a Chromium session. Scrape, screenshot and the other page tools take browser: "kitesurf" and start their own.';

interface CfEnvelope<T = unknown> {
  readonly success: boolean;
  readonly result: T;
  readonly errors?: readonly { readonly code: number; readonly message: string }[];
  readonly messages?: readonly string[];
}

interface CfCrawlRecord {
  readonly url?: string;
  readonly status?: string;
  readonly markdown?: string;
  readonly html?: string;
  readonly metadata?: { readonly title?: string; readonly status?: number };
}

interface CfCrawlJob {
  readonly status?: string;
  readonly records?: readonly CfCrawlRecord[];
  readonly cursor?: number | string | null;
}

/** One read of a crawl job: which slice of it, and what cancels the read. */
interface CrawlRead {
  readonly query?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

interface CfSessionResult {
  readonly sessionId?: string;
  readonly sessionId2?: string;
  readonly closeReason?: string;
  readonly connectionStartTime?: number;
  readonly connectionEndTime?: number;
  readonly connectionId?: string;
  readonly webSocketDebuggerUrl?: string;
  readonly [key: string]: unknown;
}

interface CfContentResult {
  readonly content?: string;
  readonly [key: string]: unknown;
}

interface CfPageMeta {
  readonly status?: number;
  readonly title?: string;
}

/** Envelope of a quick action that loads one page and reports it in `meta`. */
interface CfPageResponse<T> extends CfEnvelope<T> {
  readonly meta?: CfPageMeta;
}

type CfAccessibilityTreeResponse = CfPageResponse<{
  readonly accessibilityTree?: AccessibilityNode | null;
}>;

/** Outputs `/snapshot` renders, keyed by the format that asked for them. */
type CfSnapshotFormat = "content" | "markdown" | "screenshot" | "links";

interface CfSnapshotResult {
  readonly content?: string;
  readonly markdown?: string;
  readonly screenshot?: string;
  readonly links?: readonly string[];
}

/** What `Client.postResponse` hands back for a `/screenshot` call. */
type CfScreenshotResponse = Awaited<ReturnType<Client["postResponse"]>>;

/** What a scrape rendered, and the page meta when a route sends it. */
interface CfRender {
  readonly outputs: CfSnapshotResult;
  readonly meta?: CfPageMeta;
}

interface CfScreenshotResult {
  readonly image?: string;
  readonly [key: string]: unknown;
}

/**
 * Builds the scrape body. Browser Run takes Puppeteer's shapes, so network idle is `networkidle0`.
 *
 * @param {string} url Page to read.
 * @param {ScrapeOptions} [options] Options from the caller.
 * @returns {Record<string, unknown>} The request body.
 */
function createScrapeBody(url: string, options?: ScrapeOptions): Record<string, unknown> {
  const body: Record<string, unknown> = { url };
  if (!options) return body;
  if (options.waitFor) body.waitForSelector = { selector: options.waitFor };
  if (options.waitForNetworkIdle) body.gotoOptions = { waitUntil: "networkidle0" };
  if (options.headers) body.setExtraHTTPHeaders = options.headers;
  if (options.script) body.addScriptTag = [{ content: options.script }];
  return body;
}

/**
 * Picks the outputs a scrape asks for, HTML when none has a Cloudflare output.
 *
 * @param {ScrapeOptions} [options] Options from the caller.
 * @returns {CfSnapshotFormat[]} The outputs, a page format first.
 */
function scrapeFormats(options: ScrapeOptions = {}): CfSnapshotFormat[] {
  const requested = options.formats ?? [];
  const formats: CfSnapshotFormat[] = [];
  if (requested.includes("html")) formats.push("content");
  if (requested.includes("markdown")) formats.push("markdown");
  if (formats.length === 0) formats.push("content");
  if (options.screenshot) formats.push("screenshot");
  if (options.links) formats.push("links");
  return formats;
}

/**
 * Copies the status and title Browser Run reports for the loaded page.
 *
 * @param {CfPageMeta} [meta] The response's `meta`.
 * @returns {Pick<ScrapeResult, "title" | "statusCode">} The fields Cloudflare filled.
 */
function pageMeta(meta?: CfPageMeta): Pick<ScrapeResult, "title" | "statusCode"> {
  return {
    ...(meta?.title ? { title: meta.title } : {}),
    ...(meta?.status === undefined ? {} : { statusCode: meta.status }),
  };
}

type PageOutput = "html" | "markdown" | "screenshot" | "links";

/**
 * The outputs a scrape got back, each only when Cloudflare sent it.
 *
 * @param {CfSnapshotResult} outputs Rendered outputs by format.
 * @returns {Pick<ScrapeResult, PageOutput>} The fields Cloudflare filled.
 */
function pageOutputs(outputs: CfSnapshotResult): Pick<ScrapeResult, PageOutput> {
  return {
    ...(outputs.content === undefined ? {} : { html: outputs.content }),
    ...(outputs.markdown === undefined ? {} : { markdown: outputs.markdown }),
    ...(outputs.screenshot === undefined
      ? {}
      : { screenshot: `data:image/png;base64,${outputs.screenshot}` }),
    ...(outputs.links === undefined ? {} : { links: [...new Set(outputs.links)] }),
  };
}

// Cloudflare rejects these at the top level of the body.
function createScreenshotOptions(options: ScreenshotOptions): Record<string, unknown> {
  const screenshotOptions: Record<string, unknown> = {};
  if (options.fullPage !== undefined) screenshotOptions.fullPage = options.fullPage;
  if (options.format !== undefined) screenshotOptions.type = options.format;
  if (options.quality !== undefined && options.format !== undefined && options.format !== "png") {
    screenshotOptions.quality = options.quality;
  }
  return screenshotOptions;
}

function createScreenshotBody(
  options: ScreenshotOptions,
  session?: BrowserSession,
): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (options.url) body.url = options.url;
  if (session?.id) body.sessionId = session.id;
  if (options.selector !== undefined) body.selector = options.selector;
  if (options.waitFor !== undefined) body.waitForSelector = { selector: options.waitFor };
  const screenshotOptions = createScreenshotOptions(options);
  if (Object.keys(screenshotOptions).length > 0) body.screenshotOptions = screenshotOptions;
  return body;
}

function createCrawlBody(url: string, options?: CrawlOptions): Record<string, unknown> {
  const formats = (options?.formats ?? ["markdown"]).filter((format) => format !== "text");
  const body: Record<string, unknown> = {
    url,
    formats: formats.length > 0 ? formats : ["markdown"],
  };
  if (options?.maxDepth) body.depth = options.maxDepth;
  if (options?.maxPages) body.limit = options.maxPages;
  return body;
}

function crawlPage(record: CfCrawlRecord): CrawlPage {
  return {
    url: record.url ?? "",
    title: record.metadata?.title,
    markdown: record.markdown,
    html: record.html,
    statusCode: record.metadata?.status,
  };
}

function createPdfBody(url: string, options?: PdfOptions): Record<string, unknown> {
  const body: Record<string, unknown> = { url };
  if (!options) return body;
  if (options.format) body.format = options.format;
  if (options.landscape !== undefined) body.landscape = options.landscape;
  if (options.printBackground !== undefined) body.printBackground = options.printBackground;
  if (options.css) body.css = options.css;
  return body;
}

/**
 * Headers of every Browser Run request.
 *
 * @param {CloudflareCredentials} credentials Token for this request.
 * @returns {Record<string, string>} Authorization and JSON content type.
 */
function authHeaders(credentials: Readonly<CloudflareCredentials>): Record<string, string> {
  return { Authorization: `Bearer ${credentials.token}`, "Content-Type": "application/json" };
}

/**
 * Maps a failure for the caller without the account ID that every request path carries:
 * the status, the path and Cloudflare's reason explain the failure, the account does not.
 *
 * @param {unknown} error Failure from a Cloudflare request.
 * @param {string} accountId Account the request went to.
 * @returns {BrowserError} The normalized error.
 */
function redactAccount(error: unknown, accountId: string): BrowserError {
  const account = `/accounts/${encodeURIComponent(accountId)}/`;
  if (error instanceof HTTPError && error.url.includes(account)) {
    const url = error.url.replace(account, "/accounts/[account]/");
    const body = error.body.replaceAll(accountId, "[account]");
    return normalizeError(new HTTPError(error.statusCode, url, body), "cloudflare");
  }
  if (error instanceof RateLimitError && error.url.includes(account)) {
    const url = error.url.replace(account, "/accounts/[account]/");
    const body = error.body.replaceAll(accountId, "[account]");
    return new RateLimitError({
      retryAfter: error.retryAfter,
      url,
      body,
      provider: error.provider,
    });
  }
  if (error instanceof TimeoutError && error.url.includes(account)) {
    return new TimeoutError(error.timeout, error.url.replace(account, "/accounts/[account]/"));
  }
  if (error instanceof TransportError && error.url.includes(account)) {
    const url = error.url.replace(account, "/accounts/[account]/");
    return new TransportError({ url, reason: error.reason, code: error.code, cause: error.cause });
  }
  return normalizeError(error, "cloudflare");
}

/** One Browser Run request: its URL for an account, and the request itself. */
interface CfCall<T> {
  readonly url: (accountId: string) => string;
  readonly send: (url: string, headers: Readonly<Record<string, string>>) => Promise<T>;
}

class CloudflareProvider implements BrowserProvider {
  private readonly client: Client;
  private readonly config: CloudflareConfig;
  private readonly browser?: CloudflareBrowser;
  /** Account of the last request, kept to scrub it from errors and to build CDP URLs. */
  private account?: string;

  constructor(config: ProviderConfig) {
    this.client = new Client({ timeout: REQUEST_TIMEOUT });
    this.config = { token: config.apiKey, accountId: config.accountID };
    this.account = config.accountID || undefined;
    this.browser = resolveCloudflareBrowser("cloudflare", config.browser);
  }

  name(): string {
    return "cloudflare";
  }

  capabilities(): ProviderCapabilities {
    return {
      scrape: true,
      screenshot: true,
      navigate: false,
      evaluate: false,
      sessions: this.browser === undefined,
      cdp: this.browser === undefined,
      statelessScrape: true,
      statelessScreenshot: true,
      elementScreenshot: true,
      screenshotWaitFor: true,
      scrapeWaitFor: true,
      crawl: true,
      pdf: true,
      links: true,
      search: false,
      extract: true,
      accessibilityTree: true,
      webmcp: true,
    };
  }

  private base(accountId: string): string {
    const product = this.browser ? "browser-run" : "browser-rendering";
    return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/${product}`;
  }

  /**
   * The URL of a Browser Run route, as a function of the account the request resolves.
   *
   * @param {string} path Route under the product, such as `/content`.
   * @param {Record<string, string>} [params] Query parameters. The browser engine joins them.
   * @returns {(accountId: string) => string} The route's URL for an account.
   */
  private browserEndpoint(
    path: string,
    params: Readonly<Record<string, string>> = {},
  ): (accountId: string) => string {
    const query = new URLSearchParams(params);
    if (this.browser) query.set("browser", this.browser);
    const search = query.size > 0 ? `?${query.toString()}` : "";
    return (accountId) => `${this.base(accountId)}${path}${search}`;
  }

  /**
   * Send once, and once more with a fresh cf token when Cloudflare refuses the first with 401.
   * A 401 means the request was not applied (RFC 9110, section 15.5.2), so a write is safe to
   * resend. A configured or exported token fails at once, since a lookup hands it back unchanged.
   *
   * @param {CfCall<T>} call The route and the request.
   * @returns {Promise<T>} Whatever the request returns.
   */
  private async request<T>(call: Readonly<CfCall<T>>): Promise<T> {
    const first = await this.credentials(false);
    try {
      return await call.send(call.url(first.accountId), authHeaders(first));
    } catch (error) {
      if (!first.renewable || !isUnauthorized(error)) throw error;
    }
    const renewed = await this.credentials(true);
    return call.send(call.url(renewed.accountId), authHeaders(renewed));
  }

  private async credentials(refresh: boolean): Promise<CloudflareCredentials> {
    const credentials = await resolveCloudflareCredentials(this.config, refresh);
    this.account = credentials.accountId;
    return credentials;
  }

  /**
   * Maps a failure for the caller, without the account once a request has resolved one.
   *
   * @param {unknown} error Failure from a Cloudflare request.
   * @returns {BrowserError} The normalized error.
   */
  private fail(error: unknown): BrowserError {
    if (this.account === undefined) return normalizeError(error, "cloudflare");
    return redactAccount(error, this.account);
  }

  private unwrap<T>(response: CfEnvelope<T> | T): T {
    if (
      typeof response !== "object" ||
      response === null ||
      !("success" in response) ||
      !("result" in response)
    ) {
      return response as T;
    }
    const envelope = response as CfEnvelope<T>;
    if (!envelope.success) {
      const msg = envelope.errors?.map((e) => e.message).join("; ") ?? "Unknown Cloudflare error";
      throw new BrowserError(msg);
    }
    return envelope.result;
  }

  async createSession(options?: CreateSessionOptions): Promise<BrowserSession> {
    if (this.browser === "kitesurf") throw new InvalidInputError(KITESURF_SESSIONS);
    try {
      const params: Record<string, string> = options?.timeout
        ? { keep_alive: String(options.timeout) }
        : {};
      const res = await this.request({
        url: this.browserEndpoint("/devtools/browser", params),
        send: (url, headers) =>
          this.client.postJSON<CfEnvelope<CfSessionResult> | CfSessionResult>({
            url,
            body: {},
            headers,
          }),
      });
      const result = this.unwrap(res);

      return {
        id: result.sessionId ?? "",
        provider: "cloudflare",
        createdAt: Date.now(),
        ...(result.webSocketDebuggerUrl ? { cdpUrl: result.webSocketDebuggerUrl } : {}),
        metadata: { connectionId: result.connectionId },
      };
    } catch (error) {
      throw this.fail(error);
    }
  }

  async getSession(sessionId: string): Promise<BrowserSession | null> {
    if (this.browser === "kitesurf") return null;
    try {
      const res = await this.request({
        url: this.browserEndpoint(`/devtools/browser/${sessionId}`),
        send: (url, headers) =>
          this.client.getJSON<CfEnvelope<CfSessionResult> | CfSessionResult>(url, headers),
      });
      const result = this.unwrap(res);
      return {
        id: sessionId,
        provider: "cloudflare",
        createdAt: result.connectionStartTime ?? Date.now(),
        ...(result.webSocketDebuggerUrl ? { cdpUrl: result.webSocketDebuggerUrl } : {}),
        metadata: result,
      };
    } catch {
      return null;
    }
  }

  async listSessions(): Promise<BrowserSession[]> {
    if (this.browser === "kitesurf") return [];
    try {
      const res = await this.request({
        url: this.browserEndpoint("/devtools/session"),
        send: (url, headers) =>
          this.client.getJSON<CfEnvelope<CfSessionResult[]> | CfSessionResult[]>(url, headers),
      });
      const sessions = this.unwrap(res);
      return (Array.isArray(sessions) ? sessions : []).map((s) => ({
        id: s.sessionId ?? "",
        provider: "cloudflare",
        createdAt: s.connectionStartTime ?? Date.now(),
        ...(s.webSocketDebuggerUrl ? { cdpUrl: s.webSocketDebuggerUrl } : {}),
        metadata: s,
      }));
    } catch {
      return [];
    }
  }

  async releaseSession(sessionId: string): Promise<void> {
    if (this.browser === "kitesurf") throw new InvalidInputError(KITESURF_SESSIONS);
    try {
      await this.request({
        url: this.browserEndpoint(`/devtools/browser/${sessionId}`),
        send: (url, headers) => this.client.deleteJSON(url, headers),
      });
    } catch (error) {
      throw this.fail(error);
    }
  }

  /**
   * Several outputs share one `/snapshot` render. A single one goes to its own endpoint, which
   * `/snapshot` refuses, and `/markdown` spends a fraction of the characters `/content` does.
   * Kitesurf's `/snapshot` refuses every body with a 422, so each output takes its own route.
   *
   * @param {string} url Page to read.
   * @param {ScrapeOptions} [options] Formats, screenshot, links and wait options.
   * @param {BrowserSession} [_session] Unused, scrape needs no session.
   * @returns {Promise<ScrapeResult>} The outputs asked for, with the page's status and title.
   */
  async scrape(
    url: string,
    options?: ScrapeOptions,
    _session?: BrowserSession,
  ): Promise<ScrapeResult> {
    assertUrl(url);
    try {
      const formats = scrapeFormats(options);
      const body = createScrapeBody(url, options);
      const signal = options?.signal;
      const render =
        formats.length > 1 && this.browser !== "kitesurf"
          ? await this.renderSnapshot(formats, body, signal)
          : await this.renderEach(formats, body, signal);

      return rejectBlockPage(
        { url, ...pageOutputs(render.outputs), ...pageMeta(render.meta) },
        "cloudflare",
      );
    } catch (error) {
      throw this.fail(error);
    }
  }

  /**
   * All outputs from one `/snapshot` render.
   *
   * @param {readonly CfSnapshotFormat[]} formats Outputs to render.
   * @param {Readonly<Record<string, unknown>>} body Scrape body without formats.
   * @param {AbortSignal} [signal] Cancellation signal.
   * @returns {Promise<CfRender>} The outputs and the page's meta.
   */
  private async renderSnapshot(
    formats: readonly CfSnapshotFormat[],
    body: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<CfRender> {
    const res = await this.request({
      url: this.browserEndpoint("/snapshot"),
      send: (target, headers) =>
        this.client.postJSON<CfPageResponse<CfSnapshotResult>>({
          url: target,
          body: { ...body, formats },
          headers,
          signal,
        }),
    });
    return { outputs: this.unwrap(res), meta: res.meta };
  }

  /**
   * Each output from its own route, side by side, with the first route's meta.
   *
   * @param {readonly CfSnapshotFormat[]} formats Outputs to render, a page format first.
   * @param {Readonly<Record<string, unknown>>} body Scrape body.
   * @param {AbortSignal} [signal] Cancellation signal.
   * @returns {Promise<CfRender>} The outputs merged, and the first route's meta.
   */
  private async renderEach(
    formats: readonly CfSnapshotFormat[],
    body: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<CfRender> {
    const renders = await Promise.all(
      formats.map((format) =>
        format === "screenshot"
          ? this.renderScreenshot(body, signal)
          : this.renderRoute(format, body, signal),
      ),
    );
    return {
      outputs: Object.assign({}, ...renders.map((render) => render.outputs)) as CfSnapshotResult,
      meta: renders[0]?.meta,
    };
  }

  /**
   * One output from the route of the same name.
   *
   * @param {Exclude<CfSnapshotFormat, "screenshot">} format Output to render.
   * @param {Readonly<Record<string, unknown>>} body Scrape body.
   * @param {AbortSignal} [signal] Cancellation signal.
   * @returns {Promise<CfRender>} The output and the route's meta.
   */
  private async renderRoute(
    format: Exclude<CfSnapshotFormat, "screenshot">,
    body: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<CfRender> {
    const res = await this.request({
      url: this.browserEndpoint(`/${format}`),
      send: (target, headers) =>
        this.client.postJSON<CfPageResponse<CfContentResult | string | string[]>>({
          url: target,
          body,
          headers,
          signal,
        }),
    });
    const result = this.unwrap(res);
    const output = typeof result === "string" || Array.isArray(result) ? result : result.content;
    return { outputs: { [format]: output }, meta: res.meta };
  }

  /**
   * The image from `/screenshot`, as base64 like `/snapshot` sends it.
   *
   * @param {Readonly<Record<string, unknown>>} body Scrape body.
   * @param {AbortSignal} [signal] Cancellation signal.
   * @returns {Promise<CfRender>} The screenshot, without meta.
   */
  private async renderScreenshot(
    body: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<CfRender> {
    const res = await this.request({
      url: this.browserEndpoint("/screenshot"),
      send: (target, headers) => this.client.postResponse({ url: target, body, headers, signal }),
    });
    const { data } = await this.readScreenshot(res, "png");
    return { outputs: { screenshot: data.replace(/^data:[^,]*,/, "") } };
  }

  /**
   * The `/screenshot` reply, raw image bytes or a JSON envelope.
   *
   * @param {CfScreenshotResponse} res Response from `/screenshot`.
   * @param {string} format Image type for an envelope.
   * @returns {Promise<ScreenshotResult>} The image and its type.
   */
  private async readScreenshot(
    res: Readonly<CfScreenshotResponse>,
    format: string,
  ): Promise<ScreenshotResult> {
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("image")) {
      const mimeType = contentType.split(";")[0]!.trim();
      const buf = await res.arrayBuffer();
      return {
        data: `data:${mimeType};base64,${Buffer.from(buf).toString("base64")}`,
        mimeType,
      };
    }

    const data = (await res.json()) as CfEnvelope<CfScreenshotResult>;
    const result = this.unwrap(data);
    return { data: result.image ?? "", mimeType: `image/${format}` };
  }

  async screenshot(
    options: ScreenshotOptions,
    session?: BrowserSession,
  ): Promise<ScreenshotResult> {
    try {
      assertUrlOrSession({
        url: options.url,
        session,
        provider: "cloudflare",
        operation: "screenshot",
      });

      const body = createScreenshotBody(options, session);
      const res = await this.request({
        url: this.browserEndpoint("/screenshot"),
        send: (url, headers) => this.client.postResponse({ url, body, headers }),
      });
      return await this.readScreenshot(res, options.format ?? "png");
    } catch (error) {
      throw this.fail(error);
    }
  }

  async navigate(_url: string, _session: BrowserSession): Promise<void> {
    notSupportedViaRest("cloudflare", "navigate");
  }

  async evaluate(_script: string, _session: BrowserSession): Promise<EvaluateResult> {
    notSupportedViaRest("cloudflare", "evaluate");
  }

  /**
   * The session's CDP WebSocket, built from the account when Cloudflare didn't send one.
   * Without one, the account is known only after a request resolved it. Connecting needs the
   * `Authorization: Bearer` header with the API token.
   *
   * @param {BrowserSession} session Session to connect to.
   * @returns {string | undefined} The WebSocket URL, or undefined without a session ID.
   */
  getCdpUrl(session: BrowserSession): string | undefined {
    if (session.cdpUrl) return session.cdpUrl;
    if (!session.id || this.account === undefined) return undefined;
    return `${this.base(this.account).replace(/^https:/, "wss:")}/devtools/browser/${session.id}`;
  }

  /**
   * The create goes out without the signal: a cut answer would leave a job with no ID to cancel.
   *
   * @param {string} url Page to start from.
   * @param {CrawlOptions} [options] Depth, page limit, formats, timeout and cancellation.
   * @param {BrowserSession} [_session] Unused, the job needs no session.
   * @returns {Promise<CrawlResult>} The pages, or the job ID while it still runs.
   */
  async crawl(
    url: string,
    options?: CrawlOptions,
    _session?: BrowserSession,
  ): Promise<CrawlResult> {
    assertUrl(url);
    try {
      const body = createCrawlBody(url, options);
      const jobId = this.unwrap(
        await this.request({
          url: this.browserEndpoint("/crawl"),
          send: (target, headers) =>
            this.client.postJSON<CfEnvelope<string>>({ url: target, body, headers }),
        }),
      );
      return await this.finishCrawl(jobId, options).catch(async (error: unknown) => {
        if (options?.signal?.aborted) await this.cancelCrawl(jobId);
        throw error;
      });
    } catch (error) {
      throw this.fail(error);
    }
  }

  async resumeCrawl(jobId: string, options?: ResumeCrawlOptions): Promise<CrawlResult> {
    try {
      return await this.finishCrawl(jobId, options);
    } catch (error) {
      throw this.fail(error);
    }
  }

  /**
   * Stops a job whose ID died with the cancelled call. A refusal for a finished job is ignored.
   *
   * @param {string} jobId Job ID the crawl started.
   * @returns {Promise<void>} Resolves once Cloudflare answered or the request failed.
   */
  private async cancelCrawl(jobId: string): Promise<void> {
    await this.request({
      url: this.browserEndpoint(`/crawl/${encodeURIComponent(jobId)}`),
      send: (url, headers) => this.client.deleteJSON(url, headers),
    }).catch(() => undefined);
  }

  /**
   * Waits for a crawl job and reads the pages it completed.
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
      () => this.crawlJob(jobId, { query: { limit: "1" }, signal }),
      (current) => current.status !== "running",
      { timeout: options?.timeout ?? JOB_TIMEOUT, signal },
    );
    if (job.status === "running") return { pages: [], totalFound: 0, jobId, status: "running" };

    const records = await this.crawlRecords(jobId, signal);
    const pages = records.filter((record) => record.status === "completed").map(crawlPage);
    return {
      pages,
      totalFound: pages.length,
      jobId,
      status: job.status === "completed" ? "completed" : "failed",
    };
  }

  /**
   * Reads one crawl job.
   *
   * @param {string} jobId Job ID the crawl started.
   * @param {CrawlRead} [read] Query parameters such as `limit` or `cursor`, and cancellation.
   * @returns {Promise<CfCrawlJob>} The job with its status and records.
   */
  private async crawlJob(jobId: string, read: Readonly<CrawlRead> = {}): Promise<CfCrawlJob> {
    const signal = read.signal;
    return this.unwrap(
      await this.request({
        url: this.browserEndpoint(`/crawl/${encodeURIComponent(jobId)}`, read.query),
        send: (url, headers) => this.client.getJSON<CfEnvelope<CfCrawlJob>>(url, headers, signal),
      }),
    );
  }

  /**
   * Reads every record of a finished job, following the cursor Cloudflare adds past 10 MB.
   *
   * @param {string} jobId Job ID the crawl started.
   * @param {AbortSignal} [signal] Cancellation.
   * @returns {Promise<CfCrawlRecord[]>} Records in crawl order.
   */
  private async crawlRecords(jobId: string, signal?: AbortSignal): Promise<CfCrawlRecord[]> {
    const records: CfCrawlRecord[] = [];
    let cursor: string | undefined;
    do {
      const query: Record<string, string> = cursor === undefined ? {} : { cursor };
      const job = await this.crawlJob(jobId, { query, signal });
      records.push(...(job.records ?? []));
      const next = job.cursor === undefined || job.cursor === null ? undefined : String(job.cursor);
      cursor = next === cursor ? undefined : next;
    } while (cursor !== undefined);
    return records;
  }

  async pdf(url: string, options?: PdfOptions, _session?: BrowserSession): Promise<PdfResult> {
    assertUrl(url);
    try {
      const body = createPdfBody(url, options);
      const res = await this.request({
        url: this.browserEndpoint("/pdf"),
        send: (target, headers) => this.client.postResponse({ url: target, body, headers }),
      });

      const contentType = res.headers.get("content-type") ?? "";
      if (contentType.includes("pdf")) {
        const buf = await res.arrayBuffer();
        return {
          data: `data:application/pdf;base64,${Buffer.from(buf).toString("base64")}`,
          mimeType: "application/pdf",
        };
      }
      const data = (await res.json()) as CfEnvelope<Record<string, unknown>>;
      const result = this.unwrap(data);
      return { data: (result.data ?? result.content ?? "") as string, mimeType: "application/pdf" };
    } catch (error) {
      throw this.fail(error);
    }
  }

  async links(
    url: string,
    _session?: BrowserSession,
    options?: Readonly<AbortOptions>,
  ): Promise<LinksResult> {
    assertUrl(url);
    try {
      const signal = options?.signal;
      const res = await this.request({
        url: this.browserEndpoint("/links"),
        send: (target, headers) =>
          this.client.postJSON<CfEnvelope<string[]>>({
            url: target,
            body: { url },
            headers,
            signal,
          }),
      });
      const result = this.unwrap(res);
      const rawLinks = Array.isArray(result) ? result : [];
      return {
        url,
        links: rawLinks.map((href) => ({ href })),
      };
    } catch (error) {
      throw this.fail(error);
    }
  }

  async accessibilityTree(
    url: string,
    options?: Readonly<AccessibilityTreeOptions>,
    _session?: BrowserSession,
  ): Promise<AccessibilityTreeResult> {
    assertUrl(url);
    try {
      const signal = options?.signal;
      // JSON drops the options left undefined, so Cloudflare applies its own defaults.
      const body = { url, root: options?.root, interestingOnly: options?.interestingOnly };
      const res = await this.request({
        url: this.browserEndpoint("/accessibilityTree"),
        send: (target, headers) =>
          this.client.postJSON<CfAccessibilityTreeResponse>({ url: target, body, headers, signal }),
      });
      return {
        url,
        ...pageMeta(res.meta),
        tree: this.unwrap(res).accessibilityTree ?? null,
      };
    } catch (error) {
      throw this.fail(error);
    }
  }

  async extract(
    url: string,
    options?: ExtractOptions,
    _session?: BrowserSession,
  ): Promise<ExtractResult> {
    assertUrl(url);
    try {
      const body: Record<string, unknown> = { url };
      if (options?.prompt) body.prompt = options.prompt;
      if (options?.schema)
        body.response_format = { type: "json_schema", json_schema: options.schema };

      const signal = options?.signal;
      const res = await this.request({
        url: this.browserEndpoint("/json"),
        send: (target, headers) =>
          this.client.postJSON<CfEnvelope<Record<string, unknown>>>({
            url: target,
            body,
            headers,
            signal,
          }),
      });
      const result = this.unwrap(res);
      return {
        url,
        data: result.data ?? result,
        markdown: result.markdown as string | undefined,
      };
    } catch (error) {
      throw this.fail(error);
    }
  }

  async webmcpTools(url: string, options?: Readonly<AbortOptions>): Promise<WebMcpToolsResult> {
    assertUrl(url);
    const tools = await this.withWebMcpPage({ url, signal: options?.signal }, async (page) =>
      page.tools(),
    );
    return { url, tools };
  }

  async webmcpCall(url: string, call: Readonly<WebMcpCallOptions>): Promise<WebMcpCallResult> {
    assertUrl(url);
    if (typeof call.tool !== "string" || call.tool.trim() === "") {
      throw new InvalidInputError("tool must name one of the page's WebMCP tools.");
    }
    const input = call.input ?? {};
    const { output, text } = await this.withWebMcpPage({ url, signal: call.signal }, async (page) =>
      page.call(call.tool, input),
    );
    return { url, tool: call.tool, output, text };
  }

  /**
   * Opens `url` in a browser of its own for `use`, closed after or on cancel, even mid setup.
   *
   * @param {object} target - Page to open, and its cancellation.
   * @param {string} target.url - Page to open.
   * @param {AbortSignal} [target.signal] - Cancellation.
   * @param {(page: WebMcpPage) => Promise<T>} use - What to do with the page.
   * @returns {Promise<T>} Whatever `use` returns.
   */
  private async withWebMcpPage<T>(
    target: Readonly<{ url: string; signal?: AbortSignal }>,
    use: (page: WebMcpPage) => Promise<T>,
  ): Promise<T> {
    const { url, signal } = target;
    signal?.throwIfAborted();
    const { WebMcpPage: Page } = await import("../core/webmcp.ts");
    const browser = await this.webmcpBrowser().catch((error: unknown) => {
      throw this.fail(error);
    });
    const stop = (): void => browser.socket.close();
    signal?.addEventListener("abort", stop, { once: true });
    try {
      signal?.throwIfAborted();
      return await use(await Page.open(browser.socket, { url, provider: "cloudflare" }));
    } catch (error) {
      signal?.throwIfAborted();
      throw this.fail(error);
    } finally {
      signal?.removeEventListener("abort", stop);
      browser.socket.close();
      await browser.release();
    }
  }

  /**
   * A browser socket. Kitesurf answers only when the socket URL asks, never on a REST session.
   *
   * @returns {Promise<{ socket: CdpSocket; release: () => Promise<void> }>} Socket and cleanup.
   */
  private async webmcpBrowser(): Promise<{
    socket: CdpSocket;
    release: () => Promise<void>;
  }> {
    if (this.browser === "kitesurf") {
      const socket = await this.openCdp((accountId) =>
        this.browserEndpoint("/devtools/browser")(accountId).replace(/^https:/, "wss:"),
      );
      return { socket, release: async () => {} };
    }
    const session = await this.createSession();
    const release = async (): Promise<void> => {
      await this.releaseSession(session.id).catch(() => undefined);
    };
    try {
      const socket = await this.openCdp(
        (accountId) =>
          `${this.base(accountId).replace(/^https:/, "wss:")}/devtools/browser/${encodeURIComponent(session.id)}`,
      );
      return { socket, release };
    } catch (error) {
      await release();
      throw error;
    }
  }

  /**
   * Connects, and like `request` once more with a fresh cf token when the upgrade is refused.
   *
   * @param {(accountId: string) => string} url - The socket's address for an account.
   * @returns {Promise<CdpSocket>} The open socket.
   */
  private async openCdp(url: (accountId: string) => string): Promise<CdpSocket> {
    const { CdpSocket: Socket } = await import("../core/webmcp.ts");
    const first = await this.credentials(false);
    const auth = (credentials: Readonly<CloudflareCredentials>): Record<string, string> => ({
      Authorization: `Bearer ${credentials.token}`,
    });
    try {
      return await Socket.open(url(first.accountId), auth(first));
    } catch (error) {
      if (!first.renewable) throw error;
    }
    const renewed = await this.credentials(true);
    return Socket.open(url(renewed.accountId), auth(renewed));
  }

  async checkAvailability(): Promise<void> {
    try {
      this.unwrap(
        await this.request({
          url: (accountId) => `${this.base(accountId)}/devtools/session`,
          send: (url, headers) =>
            this.client.getJSON<CfEnvelope<unknown[]> | unknown[]>(url, headers),
        }),
      );
    } catch (error) {
      throw this.fail(error);
    }
  }
}

export const factory: BrowserProviderFactory = (config) => new CloudflareProvider(config);

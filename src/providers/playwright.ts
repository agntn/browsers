import type {
  AbortOptions,
  BrowserProvider,
  BrowserSession,
  CreateSessionOptions,
  ScrapeResult,
  ScrapeOptions,
  ScreenshotResult,
  ScreenshotOptions,
  EvaluateResult,
  ProviderConfig,
  BrowserProviderFactory,
  CrawlResult,
  CrawlPage,
  CrawlOptions,
  PdfResult,
  PdfOptions,
  ProviderCapabilities,
  LinksResult,
} from "../core/types.ts";
import { rejectBlockPage } from "../core/block-page.ts";
import {
  BrowserError,
  InvalidInputError,
  SessionNotFoundError,
  navigationFailure,
  normalizeError,
  responseReason,
} from "../core/errors.ts";
import { assertUrl, assertUrlOrSession, waitForMissMessage } from "../core/utils.ts";
import { dropProcessSession, holdProcessSession } from "../core/process-sessions.ts";
import { randomUUID } from "node:crypto";
import { execSync } from "node:child_process";
import type { Browser, Frame, Page } from "playwright-core";

function resolveSystemChromium(): string | undefined {
  const candidates = [
    "google-chrome-stable",
    "google-chrome",
    "chromium",
    "chromium-browser",
    "microsoft-edge",
  ];
  for (const name of candidates) {
    try {
      const path = execSync(`which ${name}`, {
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "ignore"],
      }).trim();
      if (path) return path;
    } catch {
      // not found
    }
  }
  return undefined;
}

interface PlaywrightSessionRecord {
  readonly session: BrowserSession;
  readonly browser: Browser;
  readonly page: Page;
}

/**
 * Live Chromium sessions keyed by session ID, shared by every provider
 * instance the way the Browserless store is: agent tools build a new provider
 * per call, so an instance field stranded the browser process on release.
 */
const playwrightSessions = new Map<string, PlaywrightSessionRecord>();

interface PageLease {
  readonly page: Page;
  readonly browser?: Browser;
}

/** The page an operation runs on: the session's, or a fresh browser's when there is none. */
interface PageTarget {
  readonly session?: BrowserSession;
  /** Closes the fresh browser, which stops its page; a session's browser is the caller's. */
  readonly signal?: AbortSignal;
}

/**
 * Closes the browser a lease launched, if any, after a failure that already says what went wrong.
 *
 * @param {PageLease} [lease] Page and the browser launched for it.
 * @returns {Promise<void>} Resolves once the browser is closed or failed to close.
 */
async function closeQuietly(lease?: Readonly<PageLease>): Promise<void> {
  await lease?.browser?.close().catch(() => {});
}

/**
 * Closes the lease's own browser when the signal aborts.
 *
 * @param {PageLease} lease Page and the browser launched for it, if any.
 * @param {AbortSignal} [signal] Cancellation.
 * @returns {() => void} Removes the listener once the operation settles.
 */
function closeOnAbort(lease: Readonly<PageLease>, signal?: AbortSignal): () => void {
  const browser = lease.browser;
  if (!browser || !signal) return () => {};
  const close = (): void => {
    void browser.close().catch(() => {});
  };
  signal.addEventListener("abort", close, { once: true });
  return () => signal.removeEventListener("abort", close);
}

/** Playwright's refusal to start a browser file that isn't there, with the path it tried. */
const MISSING_EXECUTABLE = /executable doesn't exist at (\S+)/i;

/** The executable in the launch log's `<launching>` line. */
const LAUNCHED_EXECUTABLE = /^<launching> (\S+)/m;

/** How the browser process ended, from the launch log. */
const BROWSER_EXIT = /<process did exit: exitCode=([^,]+), signal=([^>]+)>/;

/** Browser stderr in the launch log; the call log below repeats it indented, so `^` skips that. */
const BROWSER_STDERR = /^\[pid=\d+\]\[err\] (.+)$/gm;

/** Stderr lines a crash keeps: the first ones say why, the rest is the crash reporter's fallout. */
const STDERR_LINES = 3;

/**
 * Says how the browser process ended, from the launch log.
 *
 * @param {string} log Playwright's launch error message.
 * @returns {string} ` (SIGTRAP)`, ` (exit code 1)`, or nothing when the log doesn't say.
 */
function exitNote(log: string): string {
  const exit = BROWSER_EXIT.exec(log);
  if (!exit) return "";
  const [, code, signal] = exit;
  return signal && signal !== "null" ? ` (${signal})` : ` (exit code ${code ?? "unknown"})`;
}

/**
 * Picks the reason a launch failed: the browser's first stderr lines, or Playwright's own line.
 *
 * @param {string} log Playwright's launch error message.
 * @returns {string} One line, cut by `responseReason`.
 */
function crashReason(log: string): string {
  const stderr = Array.from(log.matchAll(BROWSER_STDERR), ([, line = ""]) => line.trim());
  const lines = [...new Set(stderr.filter(Boolean))].slice(0, STDERR_LINES);
  const headline = log.split("\n", 1)[0]?.replace(/^browserType\.launch: /, "") ?? "";
  return responseReason(lines.length > 0 ? lines.join("; ") : headline) ?? "no reason given";
}

/**
 * One line for a failed launch; the install hint is only for a browser that isn't there.
 *
 * @param {unknown} error What `chromium.launch` threw.
 * @returns {BrowserError} The error, with Playwright's own as `cause`.
 */
function launchFailure(error: unknown): BrowserError {
  const log = error instanceof Error ? error.message : String(error);
  const missing = MISSING_EXECUTABLE.exec(log)?.[1];
  if (missing) {
    return new BrowserError(
      `Playwright browser not found at ${missing}. Run: npx playwright-core install chromium`,
      { cause: error },
    );
  }
  const executable = LAUNCHED_EXECUTABLE.exec(log)?.[1] ?? "the browser";
  return new BrowserError(
    `Playwright couldn't start ${executable}${exitNote(log)}: ${crashReason(log)}`,
    { cause: error },
  );
}

/**
 * Starts Chrome or Chromium from `PATH`, or Playwright's own download when there is none.
 *
 * @param {boolean} headless Whether the browser runs without a window.
 * @returns {Promise<Browser>} The running browser.
 * @throws {BrowserError} From `launchFailure` when the browser won't start.
 */
async function launch(headless: boolean): Promise<Browser> {
  const { chromium } = await import("playwright-core");
  try {
    return await chromium.launch({ headless, executablePath: resolveSystemChromium() });
  } catch (error) {
    throw launchFailure(error);
  }
}

function truncateText(text: string | undefined, maxChars: number | undefined): string | undefined {
  if (!maxChars || !text || text.length <= maxChars) return text;
  return text.slice(0, maxChars);
}

/**
 * `page.goto` that throws `NavigationError` when Chrome couldn't load the page.
 * It first waits for Chrome's error page, which would interrupt the next `goto`.
 *
 * @param page - Page to navigate.
 * @param url - Address to open.
 * @param options - When the navigation counts as done, and how long to wait for it.
 */
async function goto(
  page: Page,
  url: string,
  options: {
    readonly waitUntil: "load" | "domcontentloaded" | "networkidle";
    readonly timeout?: number;
  },
): Promise<void> {
  const errorPage = Promise.withResolvers<void>();
  const onNavigated = (frame: Frame): void => {
    if (frame === page.mainFrame() && frame.url().startsWith("chrome-error:")) errorPage.resolve();
  };
  page.on("framenavigated", onNavigated);
  try {
    await page.goto(url, options);
  } catch (error) {
    const failure = navigationFailure(error, "playwright");
    if (failure && failure.reason !== "ERR_ABORTED")
      await waitForErrorPage(errorPage.promise, 5000);
    throw failure ?? error;
  } finally {
    page.off("framenavigated", onNavigated);
  }
}

/**
 * Waits for `committed`, giving up after `timeout` ms if Chrome commits no error page.
 *
 * @param committed - Resolves when the error page commits.
 * @param timeout - Milliseconds to wait before giving up.
 */
async function waitForErrorPage(
  committed: Readonly<Promise<void>>,
  timeout: number,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([committed, new Promise((resolve) => (timer = setTimeout(resolve, timeout)))]);
  clearTimeout(timer);
}

/**
 * Waits for a `waitFor` selector and reports a miss by name, not as Playwright's call log.
 *
 * @param page - Page to watch.
 * @param selector - CSS selector the caller waits for.
 * @param timeout - Milliseconds to wait before giving up.
 * @throws {BrowserError} When the selector doesn't show up in time.
 */
async function waitForSelector(page: Page, selector: string, timeout = 25000): Promise<void> {
  try {
    await page.waitForSelector(selector, { timeout });
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
    throw new BrowserError(waitForMissMessage(selector, timeout), { cause: error });
  }
}

/**
 * Brings the page to the state the screenshot asks for: loaded, then `waitFor` present.
 *
 * @param page - Page to shoot.
 * @param options - Screenshot options with the URL and the selector to wait for.
 */
async function prepareShot(
  page: Page,
  options: Readonly<Pick<ScreenshotOptions, "url" | "waitFor">>,
): Promise<void> {
  if (options.url) await goto(page, options.url, { waitUntil: "load" });
  if (options.waitFor !== undefined) await waitForSelector(page, options.waitFor);
}

async function scrapePage(page: Page, url: string, options?: ScrapeOptions): Promise<ScrapeResult> {
  await goto(page, url, {
    waitUntil: options?.waitForNetworkIdle ? "networkidle" : "domcontentloaded",
  });
  if (options?.waitFor) await waitForSelector(page, options.waitFor, options.timeout);

  const [title, html, text, links] = await Promise.all([
    page.title(),
    page.content(),
    page.evaluate(() => document.body?.innerText || "").catch(() => undefined),
    page
      .evaluate(() =>
        Array.from(document.querySelectorAll("a[href]")).map(
          (anchor) => (anchor as HTMLAnchorElement).href,
        ),
      )
      .catch(() => []),
  ]);

  return {
    url,
    title,
    html,
    text: truncateText(text, options?.maxChars),
    links: [...new Set(links)],
  };
}

async function renderPdf(
  page: Page,
  {
    url,
    options,
    hasSession,
  }: Readonly<{
    url: string;
    options: PdfOptions | undefined;
    hasSession: boolean;
  }>,
): Promise<PdfResult> {
  if (!hasSession || url !== page.url()) {
    await goto(page, url, { waitUntil: "networkidle" });
  }
  const buffer = await page.pdf({
    format: options?.format ?? "A4",
    landscape: options?.landscape ?? false,
    printBackground: options?.printBackground ?? true,
  });
  return {
    data: buffer.toString("base64"),
    mimeType: "application/pdf",
  };
}

async function readLinks(page: Page, url: string): Promise<LinksResult> {
  await goto(page, url, { waitUntil: "load", timeout: 15000 });
  const links = await page.evaluate(() =>
    Array.from(document.querySelectorAll("a[href]")).map((anchor) => {
      const element = anchor as HTMLAnchorElement;
      return {
        href: element.href,
        text: element.textContent?.trim() || undefined,
        rel: element.rel || undefined,
      };
    }),
  );
  return { url, links };
}

async function readCrawlPage(page: Page, url: string, depth: number): Promise<CrawlPage> {
  await goto(page, url, { waitUntil: "load", timeout: 15000 });
  const [title, html, text, links] = await Promise.all([
    page.title().catch(() => undefined),
    page.content().catch(() => undefined),
    page.evaluate(() => document.body?.innerText || "").catch(() => undefined),
    page
      .evaluate(() =>
        Array.from(document.querySelectorAll("a[href]")).map(
          (anchor) => (anchor as HTMLAnchorElement).href,
        ),
      )
      .catch(() => []),
  ]);
  return { url, title, html, text, links, depth };
}

interface CrawlSettings {
  readonly maxPages: number;
  readonly maxDepth: number;
  readonly sameDomain: boolean;
  readonly signal?: AbortSignal;
}

function resolveCrawlSettings(options?: CrawlOptions): CrawlSettings {
  return {
    maxPages: options?.maxPages ?? 10,
    maxDepth: options?.maxDepth ?? 2,
    sameDomain: options?.sameDomain ?? true,
    signal: options?.signal,
  };
}

async function crawlPage(
  page: Page,
  {
    url,
    baseHostname,
    options,
  }: Readonly<{
    url: string;
    baseHostname: string;
    options: CrawlOptions | undefined;
  }>,
): Promise<CrawlResult> {
  const { maxPages, maxDepth, sameDomain, signal } = resolveCrawlSettings(options);
  const visited = new Set<string>();
  const pages: CrawlPage[] = [];
  const queue: Array<{ url: string; depth: number }> = [{ url, depth: 0 }];

  function enqueueLinks(links: readonly string[], currentUrl: string, depth: number): void {
    if (depth >= maxDepth) return;
    for (const link of links) {
      try {
        const parsed = new URL(link, currentUrl);
        const normalized = parsed.toString();
        if (visited.has(normalized)) continue;
        if (sameDomain && parsed.hostname !== baseHostname) continue;
        queue.push({ url: normalized, depth: depth + 1 });
      } catch {}
    }
  }

  while (queue.length > 0 && visited.size < maxPages) {
    signal?.throwIfAborted();
    const next = queue.shift();
    if (!next) break;
    if (visited.has(next.url) || next.depth > maxDepth) continue;
    try {
      const crawled = await readCrawlPage(page, next.url, next.depth);
      visited.add(next.url);
      pages.push(crawled);
      enqueueLinks(crawled.links ?? [], next.url, next.depth);
    } catch {}
  }

  return { pages, totalFound: visited.size };
}

class PlaywrightProvider implements BrowserProvider {
  constructor(_config: ProviderConfig) {
    // Playwright is local; no API key required.
  }

  name(): string {
    return "playwright";
  }

  capabilities(): ProviderCapabilities {
    return {
      scrape: true,
      screenshot: true,
      navigate: true,
      evaluate: true,
      sessions: true,
      cdp: false,
      statelessScrape: true,
      statelessScreenshot: false,
      elementScreenshot: true,
      screenshotWaitFor: true,
      scrapeWaitFor: true,
      crawl: true,
      pdf: true,
      links: true,
      search: false,
      extract: false,
    };
  }

  private getSessionData(sessionId: string): PlaywrightSessionRecord {
    const record = playwrightSessions.get(sessionId);
    if (!record) throw new SessionNotFoundError(sessionId, "playwright");
    return record;
  }

  private getPage(session: BrowserSession): Page {
    return this.getSessionData(session.id).page;
  }

  private async acquirePage(session?: BrowserSession): Promise<PageLease> {
    if (session) return { page: this.getPage(session) };
    const browser = await launch(true);
    return { browser, page: await browser.newPage() };
  }

  /**
   * Runs `operation` on a page and closes the browser it launched. An abort fails the call even
   * when the operation swallowed the closed page, as a crawl does, instead of passing it as done.
   *
   * @param {PageTarget} target The session to use, or none for a fresh browser, and cancellation.
   * @param {(page: Page) => Promise<T>} operation Work on the page.
   * @returns {Promise<T>} What the operation returned.
   */
  private async withPage<T>(
    target: Readonly<PageTarget>,
    operation: (page: Page) => Promise<T>,
  ): Promise<T> {
    const { session, signal } = target;
    let lease: PageLease | undefined;
    let release = (): void => {};
    try {
      signal?.throwIfAborted();
      lease = await this.acquirePage(session);
      signal?.throwIfAborted();
      release = closeOnAbort(lease, signal);
      const result = await operation(lease.page);
      signal?.throwIfAborted();
      if (lease.browser) await lease.browser.close();
      return result;
    } catch (error) {
      await closeQuietly(lease);
      throw normalizeError(signal?.aborted ? signal.reason : error, "playwright");
    } finally {
      release();
    }
  }

  async createSession(options?: CreateSessionOptions): Promise<BrowserSession> {
    let browser: Browser | undefined;
    try {
      browser = await launch(options?.headless ?? true);
      const context = await browser.newContext({
        viewport: options?.viewport ?? { width: 1280, height: 720 },
      });
      const page = await context.newPage();
      const session: BrowserSession = {
        id: randomUUID(),
        provider: "playwright",
        createdAt: Date.now(),
        metadata: { headless: options?.headless ?? true },
      };
      playwrightSessions.set(session.id, { session, browser, page });
      holdProcessSession(session.id, {
        provider: "playwright",
        release: async () => this.releaseSession(session.id),
      });
      return { ...session };
    } catch (error) {
      await browser?.close().catch(() => {});
      throw normalizeError(error, "playwright");
    }
  }

  async getSession(sessionId: string): Promise<BrowserSession | null> {
    const record = playwrightSessions.get(sessionId);
    return record ? { ...record.session } : null;
  }

  async listSessions(): Promise<BrowserSession[]> {
    return Array.from(playwrightSessions.values(), ({ session }) => ({ ...session }));
  }

  async releaseSession(sessionId: string): Promise<void> {
    const record = this.getSessionData(sessionId);
    playwrightSessions.delete(sessionId);
    dropProcessSession(sessionId);
    await record.browser.close().catch(() => {});
  }

  async scrape(
    url: string,
    options?: ScrapeOptions,
    session?: BrowserSession,
  ): Promise<ScrapeResult> {
    assertUrl(url);
    return this.withPage({ session, signal: options?.signal }, async (page) =>
      rejectBlockPage(await scrapePage(page, url, options), "playwright"),
    );
  }

  async screenshot(
    options: ScreenshotOptions,
    session?: BrowserSession,
  ): Promise<ScreenshotResult> {
    if (!session) {
      throw new InvalidInputError(
        "Playwright screenshot requires a session. Create one first with createSession().",
      );
    }

    assertUrlOrSession({
      url: options.url,
      session,
      provider: "playwright",
      operation: "screenshot",
    });
    try {
      const page = this.getPage(session);
      await prepareShot(page, options);

      const type = options.format === "jpeg" ? "jpeg" : "png";
      const screenshotOptions: { type: "png" | "jpeg"; quality?: number } = { type };
      if (type === "jpeg" && options.quality) {
        screenshotOptions.quality = options.quality;
      }

      const buffer =
        options.selector !== undefined
          ? await page.locator(options.selector).first().screenshot(screenshotOptions)
          : await page.screenshot({ ...screenshotOptions, fullPage: options.fullPage ?? false });
      return {
        data: buffer.toString("base64"),
        mimeType: `image/${type}`,
      };
    } catch (error) {
      throw normalizeError(error, "playwright");
    }
  }

  async navigate(url: string, session: BrowserSession): Promise<void> {
    assertUrl(url);
    try {
      const page = this.getPage(session);
      await goto(page, url, { waitUntil: "load" });
    } catch (error) {
      throw normalizeError(error, "playwright");
    }
  }

  async evaluate(script: string, session: BrowserSession): Promise<EvaluateResult> {
    try {
      const page = this.getPage(session);
      const value: unknown = await page.evaluate((source): unknown => {
        /* oxlint-disable-next-line no-eval -- evaluating the caller's script in the page is the operation */
        const result: unknown = globalThis.eval(source);
        return result;
      }, script);
      return { value };
    } catch (error) {
      throw normalizeError(error, "playwright");
    }
  }

  async pdf(url: string, options?: PdfOptions, session?: BrowserSession): Promise<PdfResult> {
    assertUrl(url);
    return this.withPage({ session }, (page) =>
      renderPdf(page, { url, options, hasSession: session !== undefined }),
    );
  }

  async links(
    url: string,
    session?: BrowserSession,
    options?: Readonly<AbortOptions>,
  ): Promise<LinksResult> {
    assertUrl(url);
    return this.withPage({ session, signal: options?.signal }, (page) => readLinks(page, url));
  }

  async crawl(url: string, options?: CrawlOptions, session?: BrowserSession): Promise<CrawlResult> {
    assertUrl(url);
    const baseHostname = new URL(url).hostname;
    return this.withPage({ session, signal: options?.signal }, (page) =>
      crawlPage(page, { url, baseHostname, options }),
    );
  }

  async checkAvailability(): Promise<void> {
    try {
      const browser = await launch(true);
      await browser.close();
    } catch (error) {
      throw normalizeError(error, "playwright");
    }
  }
}

export const factory: BrowserProviderFactory = (config) => new PlaywrightProvider(config);

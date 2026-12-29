import type {
  BrowserProvider,
  BrowserSession,
  CreateSessionOptions,
  ScrapeResult,
  ScrapeOptions,
  ScreenshotResult,
  ScreenshotOptions,
  EvaluateResult,
  PdfResult,
  PdfOptions,
  ProviderConfig,
  BrowserProviderFactory,
  ProviderCapabilities,
} from "../core/types.ts";
import { rejectBlockPage } from "../core/block-page.ts";
import { Client, defaultClient } from "../core/client.ts";
import type { Browser, Page } from "playwright-core";
import { AuthError, BrowserError, normalizeError, SessionNotFoundError } from "../core/errors.ts";
import { assertUrl, assertUrlOrSession } from "../core/utils.ts";

interface BrowserlessSessionResponse {
  readonly id?: string;
  readonly connect?: string;
  readonly stop?: string;
}

interface BrowserlessConnection {
  readonly browser: Browser;
  readonly page: Page;
}

interface BrowserlessSessionRecord {
  readonly session: BrowserSession;
  readonly stopUrl: string;
}

const browserlessSessionStores = new Map<string, Map<string, BrowserlessSessionRecord>>();

/** Milliseconds Browserless waits for `waitFor` once the page has loaded. */
const WAIT_FOR_TIMEOUT = 25_000;

/** Room for a 30 s page load plus the wait, so Browserless answers before the client gives up. */
const WAIT_CLIENT_TIMEOUT = 65_000;

/**
 * The CDP connection navigate and evaluate share, per session. Browserless
 * refuses a second client while it still counts the first, so one connection
 * stays open until the session is released.
 */
const browserlessConnections = new WeakMap<
  BrowserlessSessionRecord,
  Promise<BrowserlessConnection>
>();

async function connect(cdpUrl: string): Promise<BrowserlessConnection> {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.connectOverCDP(cdpUrl);
  const context = browser.contexts()[0] ?? (await browser.newContext());
  const page = context.pages()[0] ?? (await context.newPage());
  return { browser, page };
}

function sessionPage(record: Readonly<BrowserlessSessionRecord>, cdpUrl: string): Promise<Page> {
  let connection = browserlessConnections.get(record);
  if (!connection) {
    const opened = connect(cdpUrl);
    const forget = (): void => {
      if (browserlessConnections.get(record) === opened) browserlessConnections.delete(record);
    };
    opened.then(({ browser }) => browser.on("disconnected", forget), forget);
    browserlessConnections.set(record, opened);
    connection = opened;
  }
  return connection.then(({ page }) => page);
}

async function disconnect(record: Readonly<BrowserlessSessionRecord>): Promise<void> {
  const connection = browserlessConnections.get(record);
  browserlessConnections.delete(record);
  if (!connection) return;
  const { browser } = await connection.catch(() => ({ browser: undefined }));
  await browser?.close().catch(() => {});
}

function createSessionBody(options?: CreateSessionOptions): Record<string, unknown> {
  const body: Record<string, unknown> = { ttl: options?.timeout ?? 300_000 };
  if (options?.proxy) body.proxy = options.proxy.server;
  if (options?.stealth) body.stealth = true;
  if (options?.extra) Object.assign(body, options.extra);
  return body;
}

class BrowserlessProvider implements BrowserProvider {
  private readonly client: Client;
  /** One try per waiting call: a 408 is Browserless giving up on the selector, not a blip. */
  private readonly waitClient = new Client({ timeout: WAIT_CLIENT_TIMEOUT, maxRetries: 0 });
  private readonly baseURL: string;
  private readonly apiKey: string;
  private readonly sessionStoreKey: string;

  constructor(config: ProviderConfig) {
    if (!config.apiKey) {
      throw new AuthError(
        "Missing API key for Browserless. Set BROWSERLESS_API_KEY",
        "browserless",
      );
    }
    this.client = defaultClient();
    this.baseURL = (config.baseURL ?? "https://chrome.browserless.io").replace(/\/+$/, "");
    this.apiKey = config.apiKey;
    this.sessionStoreKey = `${this.baseURL}\0${this.apiKey}`;
  }

  name(): string {
    return "browserless";
  }

  capabilities(): ProviderCapabilities {
    return {
      scrape: true,
      screenshot: true,
      navigate: true,
      evaluate: true,
      sessions: true,
      cdp: true,
      statelessScrape: true,
      statelessScreenshot: true,
      elementScreenshot: true,
      screenshotWaitFor: true,
      scrapeWaitFor: true,
      crawl: false,
      pdf: true,
      links: false,
      search: false,
      extract: false,
    };
  }

  private tokenParam(): string {
    return `token=${this.apiKey}`;
  }

  async createSession(options?: CreateSessionOptions): Promise<BrowserSession> {
    try {
      const res = await this.client.postJSON<BrowserlessSessionResponse>({
        url: `${this.baseURL}/session?${this.tokenParam()}`,
        body: createSessionBody(options),
        headers: { "Content-Type": "application/json" },
      });
      if (!res.id || !res.connect || !res.stop) {
        throw new BrowserError("Browserless session response is missing lifecycle URLs");
      }

      const session: BrowserSession = {
        id: res.id,
        cdpUrl: res.connect,
        provider: "browserless",
        createdAt: Date.now(),
      };
      const sessionStore =
        browserlessSessionStores.get(this.sessionStoreKey) ??
        new Map<string, BrowserlessSessionRecord>();
      sessionStore.set(res.id, { session, stopUrl: res.stop });
      browserlessSessionStores.set(this.sessionStoreKey, sessionStore);
      return { ...session };
    } catch (error) {
      throw normalizeError(error, "browserless");
    }
  }

  async getSession(sessionId: string): Promise<BrowserSession | null> {
    const record = browserlessSessionStores.get(this.sessionStoreKey)?.get(sessionId);
    return record ? { ...record.session } : null;
  }

  async listSessions(): Promise<BrowserSession[]> {
    const sessionStore = browserlessSessionStores.get(this.sessionStoreKey);
    return sessionStore ? Array.from(sessionStore.values(), ({ session }) => ({ ...session })) : [];
  }

  async releaseSession(sessionId: string): Promise<void> {
    const sessionStore = browserlessSessionStores.get(this.sessionStoreKey);
    if (!sessionStore) throw new SessionNotFoundError(sessionId, "browserless");
    const record = sessionStore.get(sessionId);
    if (!record) throw new SessionNotFoundError(sessionId, "browserless");

    try {
      await disconnect(record);
      await this.client.deleteJSON(record.stopUrl);
      sessionStore.delete(sessionId);
      if (sessionStore.size === 0) browserlessSessionStores.delete(this.sessionStoreKey);
    } catch (error) {
      throw normalizeError(error, "browserless");
    }
  }

  async scrape(
    url: string,
    options?: ScrapeOptions,
    _session?: BrowserSession,
  ): Promise<ScrapeResult> {
    assertUrl(url);
    try {
      const body: Record<string, unknown> = { url };
      if (options?.waitFor !== undefined) {
        body.waitForSelector = { selector: options.waitFor, timeout: WAIT_FOR_TIMEOUT };
      }
      const html = await this.clientFor(options?.waitFor).postText({
        url: `${this.baseURL}/content?${this.tokenParam()}`,
        body,
        headers: { "Content-Type": "application/json" },
        signal: options?.signal,
      });
      return rejectBlockPage({ url, html }, "browserless");
    } catch (error) {
      throw normalizeError(error, "browserless");
    }
  }

  async screenshot(
    options: ScreenshotOptions,
    session?: BrowserSession,
  ): Promise<ScreenshotResult> {
    try {
      assertUrlOrSession({
        url: options.url,
        session,
        provider: "browserless",
        operation: "screenshot",
      });

      const body: Record<string, unknown> = {};
      if (options.url) body.url = options.url;
      if (options.selector !== undefined) body.selector = options.selector;
      if (options.waitFor !== undefined) {
        body.waitForSelector = { selector: options.waitFor, timeout: WAIT_FOR_TIMEOUT };
      }

      const png = await this.clientFor(options.waitFor).postRaw({
        url: `${this.baseURL}/screenshot?${this.tokenParam()}`,
        body,
        headers: { "Content-Type": "application/json" },
      });

      return {
        data: `data:image/png;base64,${Buffer.from(png).toString("base64")}`,
        mimeType: "image/png",
      };
    } catch (error) {
      throw normalizeError(error, "browserless");
    }
  }

  private clientFor(waitFor: string | undefined): Client {
    return waitFor === undefined ? this.client : this.waitClient;
  }

  private async page(session: BrowserSession): Promise<Page> {
    const record = browserlessSessionStores.get(this.sessionStoreKey)?.get(session.id);
    if (!record?.session.cdpUrl) throw new SessionNotFoundError(session.id, "browserless");
    return sessionPage(record, record.session.cdpUrl);
  }

  async navigate(url: string, session: BrowserSession): Promise<void> {
    assertUrl(url);
    try {
      const page = await this.page(session);
      await page.goto(url, { waitUntil: "load" });
    } catch (error) {
      throw normalizeError(error, "browserless");
    }
  }

  async evaluate(script: string, session: BrowserSession): Promise<EvaluateResult> {
    try {
      const page = await this.page(session);
      const value: unknown = await page.evaluate((source): unknown => {
        /* oxlint-disable-next-line no-eval -- evaluating the caller's script in the page is the operation */
        const result: unknown = globalThis.eval(source);
        return result;
      }, script);
      return { value };
    } catch (error) {
      throw normalizeError(error, "browserless");
    }
  }

  getCdpUrl(session: BrowserSession): string {
    if (session.cdpUrl) return session.cdpUrl;
    return `wss://chrome.browserless.io?token=${this.apiKey}`;
  }

  async pdf(url: string, options?: PdfOptions, _session?: BrowserSession): Promise<PdfResult> {
    assertUrl(url);
    try {
      const body: Record<string, unknown> = { url };
      if (options?.landscape !== undefined) body.landscape = options.landscape;
      if (options?.printBackground !== undefined) body.printBackground = options.printBackground;

      const pdf = await this.client.postRaw({
        url: `${this.baseURL}/pdf?${this.tokenParam()}`,
        body,
        headers: {
          "Content-Type": "application/json",
        },
      });
      return {
        data: `data:application/pdf;base64,${Buffer.from(pdf).toString("base64")}`,
        mimeType: "application/pdf",
      };
    } catch (error) {
      throw normalizeError(error, "browserless");
    }
  }

  async checkAvailability(): Promise<void> {
    try {
      await this.client.getJSON(`${this.baseURL}/meta?${this.tokenParam()}`);
    } catch (error) {
      throw normalizeError(error, "browserless");
    }
  }
}

export const factory: BrowserProviderFactory = (config) => new BrowserlessProvider(config);

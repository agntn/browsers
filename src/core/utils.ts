import type { HTTPError } from "./errors.ts";
import { EmptyUrlError, InvalidInputError, UnsupportedOperationError } from "./errors.ts";
import type {
  AbortOptions,
  BrowserProvider,
  CloudflareBrowser,
  ScrapeOptions,
  ScrapeResult,
  ScreenshotOptions,
  ScreenshotResult,
} from "./types.ts";

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = new Uint8Array([0xff, 0xd8, 0xff]);
const RIFF_SIGNATURE = new TextEncoder().encode("RIFF");
const WEBP_SIGNATURE = new TextEncoder().encode("WEBP");

/**
 * Checks whether the bytes at `offset` spell the signature.
 *
 * @param {ArrayLike<number>} image Screenshot bytes.
 * @param {ArrayLike<number>} signature Bytes to look for.
 * @param {number} [offset] Position of the signature in the image.
 * @returns {boolean} Whether the signature is there.
 */
function hasSignature(image: ArrayLike<number>, signature: ArrayLike<number>, offset = 0): boolean {
  for (let index = 0; index < signature.length; index += 1) {
    if (image[offset + index] !== signature[index]) return false;
  }
  return true;
}

/**
 * Reads the image type from the bytes. Screenshot labels are not reliable:
 * Anchor declares `image/png` and sends JPEG for most of them.
 *
 * @param {ArrayLike<number>} image Screenshot bytes.
 * @param {string} declared Content type the response declared.
 * @returns {string} MIME type of the bytes.
 */
export function imageMimeType(image: ArrayLike<number>, declared: string): string {
  if (hasSignature(image, JPEG_SIGNATURE)) return "image/jpeg";
  if (hasSignature(image, PNG_SIGNATURE)) return "image/png";
  if (hasSignature(image, RIFF_SIGNATURE) && hasSignature(image, WEBP_SIGNATURE, 8)) {
    return "image/webp";
  }
  const declaredType = declared.split(";")[0]?.trim() ?? "";
  return declaredType.startsWith("image/") ? declaredType : "image/png";
}

/**
 * Check whether an error is an HTTP 404 from the provider API.
 *
 * @param {unknown} error Candidate error.
 * @returns {boolean} Whether the error reports HTTP 404.
 */
export function isNotFoundError(error: unknown): boolean {
  return error instanceof Error && "statusCode" in error && (error as HTTPError).statusCode === 404;
}

/**
 * Assert that a session ID is present.
 *
 * @param {string | undefined} sessionId Session identifier.
 * @param {string} provider Provider name.
 * @param {string} operation Operation requiring a session.
 * @returns {void}
 */
export function assertSessionId(
  sessionId: string | undefined,
  provider: string,
  operation: string,
): asserts sessionId is string {
  if (!sessionId) {
    throw new InvalidInputError(
      `${provider} ${operation} requires a session. Create one first with createSession().`,
    );
  }
}

/**
 * Rejects an element screenshot on a provider whose API would capture the whole page instead.
 *
 * @param {string | undefined} selector Requested element selector.
 * @param {string} provider Provider name.
 * @returns {void}
 */
export function assertNoSelector(selector: string | undefined, provider: string): void {
  if (selector === undefined) return;
  throw new UnsupportedOperationError(
    `${provider} cannot screenshot a single element. Use cloudflare, browserless or playwright, or drop selector.`,
    provider,
  );
}

/**
 * Rejects `waitFor` on a provider that would shoot right away, before the page reaches that state.
 *
 * @param {string | undefined} waitFor Requested selector to wait for.
 * @param {string} provider Provider name.
 * @returns {void}
 */
export function assertNoWaitFor(waitFor: string | undefined, provider: string): void {
  if (waitFor === undefined) return;
  throw new UnsupportedOperationError(
    `${provider} cannot wait for a selector before a screenshot. Use cloudflare, browserless or playwright, or drop waitFor.`,
    provider,
  );
}

/**
 * Rejects `waitFor` on a provider whose scrape reads the page without waiting for anything.
 *
 * @param {string | undefined} waitFor Requested selector to wait for.
 * @param {string} provider Provider name.
 * @returns {void}
 */
export function assertNoScrapeWaitFor(waitFor: string | undefined, provider: string): void {
  if (waitFor === undefined) return;
  throw new UnsupportedOperationError(
    `${provider} cannot wait for a selector before a scrape. Use kernel, browserless, cloudflare, playwright or lightpanda, or drop waitFor.`,
    provider,
  );
}

/**
 * Why a `waitFor` selector failed, worded the same on Playwright and Kernel.
 *
 * @param {string} selector CSS selector the caller waited for.
 * @param {number} timeout Milliseconds the wait lasted.
 * @returns {string} A message that names the selector and the wait.
 */
export function waitForMissMessage(selector: string, timeout: number): string {
  return `waitFor ${JSON.stringify(selector)} didn't show up within ${timeout / 1000}s. Check the selector against the page, or drop waitFor.`;
}

/** The operation that needs a target and where to find it. */
export interface UrlOrSessionOptions {
  readonly provider: string;
  readonly operation: string;
  readonly url?: string;
  readonly session?: { readonly id: string };
}

/**
 * A session won't rescue a blank URL.
 *
 * @param target - Provider, operation, URL or session.
 * @returns {void}
 */
export function assertUrlOrSession(target: UrlOrSessionOptions): void {
  if (typeof target?.provider !== "string" || typeof target.operation !== "string") {
    throw new TypeError("Use assertUrlOrSession({ provider, operation, url, session })");
  }
  const { url, session, provider, operation } = target;
  if (url !== undefined) assertUrl(url);
  else if (!session?.id) {
    throw new InvalidInputError(`${provider} ${operation} requires either a URL or a session`);
  }
}

/**
 * Refuse a blank URL here, where it's cheap, not at a vendor or inside Chromium.
 *
 * @param {string} url Target URL.
 * @returns {void}
 * @throws {EmptyUrlError} When the URL is empty or only whitespace.
 */
export function assertUrl(url: string): void {
  if (!url.trim()) throw new EmptyUrlError();
}

/**
 * Scrape one URL, opening a temporary session when the provider cannot scrape statelessly.
 * The create gets no signal: a cut one can leave a browser with no ID to release.
 *
 * @param {BrowserProvider} provider Resolved provider.
 * @param {string} url Page to scrape.
 * @param {ScrapeOptions} [options] Scrape options.
 * @returns {Promise<ScrapeResult>} Scrape result.
 */
export async function scrapeWithSessionWhenNeeded(
  provider: Readonly<BrowserProvider>,
  url: string,
  options?: ScrapeOptions,
): Promise<ScrapeResult> {
  assertUrl(url);
  if (options?.waitFor === "") {
    throw new InvalidInputError("waitFor is empty. Pass a CSS selector or leave it out.");
  }
  const capabilities = provider.capabilities();
  if (!capabilities.scrapeWaitFor) assertNoScrapeWaitFor(options?.waitFor, provider.name());
  if (!capabilities.scrape || capabilities.statelessScrape) {
    return provider.scrape(url, options);
  }

  const session = await provider.createSession();
  try {
    options?.signal?.throwIfAborted();
    return await provider.scrape(url, options, session);
  } finally {
    await provider.releaseSession(session.id).catch(() => undefined);
  }
}

/**
 * Refuses screenshot options the provider would drop or misread, before any request.
 *
 * @param {BrowserProvider} provider Resolved provider.
 * @param {ScreenshotOptions} options Screenshot options, including the page URL.
 * @returns {void}
 */
function assertScreenshotOptions(
  provider: Readonly<BrowserProvider>,
  options: Readonly<Pick<ScreenshotOptions, "url" | "selector" | "waitFor">>,
): void {
  assertUrl(options.url ?? "");
  if (options.selector === "") {
    throw new InvalidInputError("selector is empty. Pass a CSS selector or leave it out.");
  }
  if (options.waitFor === "") {
    throw new InvalidInputError("waitFor is empty. Pass a CSS selector or leave it out.");
  }
  const capabilities = provider.capabilities();
  if (!capabilities.elementScreenshot) assertNoSelector(options.selector, provider.name());
  if (!capabilities.screenshotWaitFor) assertNoWaitFor(options.waitFor, provider.name());
}

/**
 * Screenshot one URL, opening a temporary session when the provider cannot screenshot statelessly.
 *
 * @param {BrowserProvider} provider Resolved provider.
 * @param {ScreenshotOptions} options Screenshot options, including the page URL.
 * @param {AbortOptions} [cancellation] Wait for the session ID so even a cancelled shot can release it.
 * @returns {Promise<ScreenshotResult>} Screenshot result.
 */
export async function screenshotWithSessionWhenNeeded(
  provider: Readonly<BrowserProvider>,
  options: ScreenshotOptions,
  cancellation?: Readonly<AbortOptions>,
): Promise<ScreenshotResult> {
  assertScreenshotOptions(provider, options);
  const capabilities = provider.capabilities();
  if (!capabilities.screenshot || capabilities.statelessScreenshot) {
    return provider.screenshot(options);
  }

  const signal = cancellation?.signal;
  const session = await provider.createSession();
  try {
    signal?.throwIfAborted();
    if (capabilities.navigate && options.url) {
      await provider.navigate(options.url, session).catch(() => undefined);
      signal?.throwIfAborted();
    }
    return await provider.screenshot(options, session);
  } finally {
    await provider.releaseSession(session.id).catch(() => undefined);
  }
}

/**
 * Keeps Kitesurf on Cloudflare and rejects bad values before a request.
 *
 * @param {string} provider Resolved provider name.
 * @param {string} browser Requested browser engine.
 * @returns {CloudflareBrowser | undefined} The validated Cloudflare browser engine.
 */
export function resolveCloudflareBrowser(
  provider: string,
  browser?: string,
): CloudflareBrowser | undefined {
  if (browser === undefined) return undefined;
  if (browser !== "kitesurf") {
    throw new InvalidInputError(`Unsupported Cloudflare browser: ${JSON.stringify(browser)}`);
  }
  if (provider !== "cloudflare") {
    throw new InvalidInputError("The Kitesurf browser is only available with Cloudflare");
  }
  return browser;
}

/**
 * Reject an operation that requires a direct browser connection.
 *
 * @param {string} provider Provider name.
 * @param {string} operation Unsupported operation.
 * @returns {never} This function always throws.
 */
export function notSupportedViaRest(provider: string, operation: string): never {
  throw new UnsupportedOperationError(
    `${provider} does not support ${operation} via REST. Connect via CDP for full automation.`,
    provider,
  );
}

/** How long a crawl or extract waits for its provider job by default. */
export const JOB_TIMEOUT = 120_000;

/** Pause between two reads of a running provider job. */
export const JOB_POLL_INTERVAL = 2_000;

/**
 * Waits `ms`, or rejects with the signal's reason. Global timers, so fake timers still apply.
 *
 * @param {number} ms Milliseconds to wait.
 * @param {AbortSignal} [signal] Cancellation.
 * @returns {Promise<void>} Resolves once the time is up.
 */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const stop = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** How long a job is awaited and what stops the wait early. */
export interface JobWait {
  /** Milliseconds to wait in total. */
  readonly timeout: number;
  /** Ends the pause between two reads too, not only a read in flight. */
  readonly signal?: AbortSignal;
}

/**
 * Reads a job until `done` accepts it or the timeout leaves no room for another read.
 *
 * @param {() => Promise<T>} read Reads the job once.
 * @param {(job: T) => boolean} done Whether the job has finished.
 * @param {JobWait} wait Timeout and cancellation.
 * @returns {Promise<T>} The last job read, finished or not.
 */
export async function waitForJob<T>(
  read: () => Promise<T>,
  done: (job: T) => boolean,
  wait: Readonly<JobWait>,
): Promise<T> {
  const deadline = Date.now() + wait.timeout;
  let job = await read();
  while (!done(job) && Date.now() + JOB_POLL_INTERVAL <= deadline) {
    await pause(JOB_POLL_INTERVAL, wait.signal);
    job = await read();
  }
  return job;
}

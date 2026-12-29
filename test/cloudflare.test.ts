import { sanitizeLine } from "@agntn/tools";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { resetDefaultClientForTests } from "../src/core/client";
import {
  EmptyUrlError,
  HTTPError,
  InvalidInputError,
  RateLimitError,
  TimeoutError,
  TransportError,
} from "../src/core/errors";
import { create } from "../src/core/registry";
import { browserAccessibility, browserScrape, browserScreenshot } from "../src/tool-operations";
import type { BrowserProvider } from "../src/core/types";

const previousToken = process.env.CLOUDFLARE_API_TOKEN;
const previousAccountID = process.env.CLOUDFLARE_ACCOUNT_ID;

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    headers: { "Content-Type": "application/json" },
  });
}

function cloudflareResponse(url: string): Response {
  if (url.includes("/screenshot")) {
    return new Response(Uint8Array.from([137, 80, 78, 71]), {
      headers: { "Content-Type": "image/png" },
    });
  }
  if (url.includes("/pdf")) {
    return new Response(Uint8Array.from([37, 80, 68, 70]), {
      headers: { "Content-Type": "application/pdf" },
    });
  }
  if (url.includes("/devtools/browser")) {
    return jsonResponse({
      sessionId: "session-1",
      webSocketDebuggerUrl: "wss://example.test/session-1",
    });
  }
  if (url.includes("/devtools/session")) return jsonResponse([]);

  const results: readonly (readonly [string, unknown])[] = [
    ["/markdown", "# Kitesurf"],
    ["/content", "<html>Kitesurf</html>"],
    ["/crawl", "crawl-1"],
    ["/links", ["https://example.test/about"]],
    ["/json", { title: "Example" }],
  ];
  const result = results.find(([path]) => url.includes(path))?.[1] ?? {};
  return jsonResponse({ success: true, result });
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetDefaultClientForTests();
  if (previousToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
  else process.env.CLOUDFLARE_API_TOKEN = previousToken;
  if (previousAccountID === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID;
  else process.env.CLOUDFLARE_ACCOUNT_ID = previousAccountID;
});

describe("cloudflare browser selection", () => {
  it("routes Kitesurf calls through the documented Browser Run endpoints", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        urls.push(url);
        return cloudflareResponse(url);
      }),
    );
    resetDefaultClientForTests();

    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
      browser: "kitesurf",
    });

    await provider.scrape("https://example.test");
    await provider.screenshot({ url: "https://example.test" });
    await provider.crawl?.("https://example.test");
    await provider.pdf?.("https://example.test");
    await provider.links?.("https://example.test");
    await provider.extract?.("https://example.test", { prompt: "Extract the title" });

    expect(urls).toEqual([
      "https://api.cloudflare.com/client/v4/accounts/test-account/browser-run/content?browser=kitesurf",
      "https://api.cloudflare.com/client/v4/accounts/test-account/browser-run/screenshot?browser=kitesurf",
      "https://api.cloudflare.com/client/v4/accounts/test-account/browser-run/crawl?browser=kitesurf",
      "https://api.cloudflare.com/client/v4/accounts/test-account/browser-run/crawl/crawl-1?limit=1&browser=kitesurf",
      "https://api.cloudflare.com/client/v4/accounts/test-account/browser-run/crawl/crawl-1?browser=kitesurf",
      "https://api.cloudflare.com/client/v4/accounts/test-account/browser-run/pdf?browser=kitesurf",
      "https://api.cloudflare.com/client/v4/accounts/test-account/browser-run/links?browser=kitesurf",
      "https://api.cloudflare.com/client/v4/accounts/test-account/browser-run/json?browser=kitesurf",
    ]);
  });

  /* The session route answers `?browser=kitesurf` with Chromium, so Kitesurf refuses before it. */
  it("refuses Kitesurf sessions before network I/O", async () => {
    const fetch = vi.fn(async () => jsonResponse({ sessionId: "session-1" }));
    vi.stubGlobal("fetch", fetch);
    resetDefaultClientForTests();

    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
      browser: "kitesurf",
    });

    await expect(provider.createSession({ timeout: 60_000 })).rejects.toThrow(InvalidInputError);
    await expect(provider.releaseSession("session-1")).rejects.toThrow(
      "Kitesurf has no sessions: Cloudflare ties each Kitesurf browser to one CDP socket",
    );
    expect(await provider.listSessions()).toEqual([]);
    expect(await provider.getSession("session-1")).toBeNull();
    expect(provider.capabilities()).toMatchObject({ sessions: false, cdp: false, webmcp: true });
    expect(fetch).not.toHaveBeenCalled();
  });

  /* Kitesurf's `/snapshot` answers 422 to every body, even `{ url }` alone. */
  it("sends each Kitesurf output to its own route", async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        requests.push({ url, body: JSON.parse(init?.body as string) });
        if (url.includes("/markdown")) {
          return jsonResponse({
            success: true,
            result: "# Kitesurf",
            meta: { status: 200, title: "Kite" },
          });
        }
        if (url.includes("/links")) {
          return jsonResponse({
            success: true,
            result: ["https://example.test/a", "https://example.test/a"],
            meta: { status: 200, title: "" },
          });
        }
        return cloudflareResponse(url);
      }),
    );
    resetDefaultClientForTests();
    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
      browser: "kitesurf",
    });

    const page = await provider.scrape("https://example.test", {
      formats: ["html", "markdown"],
      screenshot: true,
      links: true,
      waitForNetworkIdle: true,
    });

    expect(page).toEqual({
      url: "https://example.test",
      html: "<html>Kitesurf</html>",
      markdown: "# Kitesurf",
      screenshot: "data:image/png;base64,iVBORw==",
      links: ["https://example.test/a"],
    });
    const body = { url: "https://example.test", gotoOptions: { waitUntil: "networkidle0" } };
    const route = "https://api.cloudflare.com/client/v4/accounts/test-account/browser-run";
    expect(requests).toEqual([
      { url: `${route}/content?browser=kitesurf`, body },
      { url: `${route}/markdown?browser=kitesurf`, body },
      { url: `${route}/screenshot?browser=kitesurf`, body },
      { url: `${route}/links?browser=kitesurf`, body },
    ]);
  });

  it("unwraps a Kitesurf screenshot sent as a JSON envelope", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        const result = url.includes("/screenshot") ? { image: "AAAA" } : "# Kitesurf";
        return jsonResponse({ success: true, result });
      }),
    );
    resetDefaultClientForTests();
    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
      browser: "kitesurf",
    });

    const page = await provider.scrape("https://example.test", {
      formats: ["markdown"],
      screenshot: true,
    });

    expect(page).toEqual({
      url: "https://example.test",
      markdown: "# Kitesurf",
      screenshot: "data:image/png;base64,AAAA",
    });
  });

  it("takes the Kitesurf title and status from the page route", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        const result = url.includes("/links") ? ["https://example.test/a"] : "# Kitesurf";
        const title = url.includes("/links") ? "" : "Kite";
        return jsonResponse({ success: true, result, meta: { status: 200, title } });
      }),
    );
    resetDefaultClientForTests();
    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
      browser: "kitesurf",
    });

    const page = await provider.scrape("https://example.test", {
      formats: ["markdown"],
      links: true,
    });

    expect(page).toEqual({
      url: "https://example.test",
      markdown: "# Kitesurf",
      links: ["https://example.test/a"],
      title: "Kite",
      statusCode: 200,
    });
  });

  it("selects Cloudflare automatically when an agent requests Kitesurf", async () => {
    const urls: string[] = [];
    process.env.CLOUDFLARE_API_TOKEN = "test-token";
    process.env.CLOUDFLARE_ACCOUNT_ID = "test-account";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        urls.push(input instanceof Request ? input.url : String(input));
        return new Response(JSON.stringify({ success: true, result: "<html>Kitesurf</html>" }), {
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    resetDefaultClientForTests();

    const result = await browserScrape({
      browser: "kitesurf",
      url: "https://example.test",
    });

    expect(result.details.provider).toBe("cloudflare");
    expect(urls).toEqual([
      "https://api.cloudflare.com/client/v4/accounts/test-account/browser-run/markdown?browser=kitesurf",
    ]);
  });

  it("keeps Chromium as the Cloudflare default", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        urls.push(input instanceof Request ? input.url : String(input));
        return new Response(JSON.stringify({ success: true, result: "<html>Chromium</html>" }), {
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    resetDefaultClientForTests();

    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
    });
    await provider.scrape("https://example.test");

    expect(urls).toEqual([
      "https://api.cloudflare.com/client/v4/accounts/test-account/browser-rendering/content",
    ]);
  });

  it("rejects undocumented browser engines before network I/O", async () => {
    await expect(
      create("cloudflare", {
        apiKey: "test-token",
        accountID: "test-account",
        browser: "firefox" as never,
      }),
    ).rejects.toThrow('Unsupported Cloudflare browser: "firefox"');
  });
});

describe("cloudflare scrape", () => {
  function recordRequests(): string[] {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        urls.push(url);
        return cloudflareResponse(url);
      }),
    );
    resetDefaultClientForTests();
    return urls;
  }

  it("reads markdown when the caller asks for it", async () => {
    const urls = recordRequests();
    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
    });

    const page = await provider.scrape("https://example.test", { formats: ["markdown"] });

    expect(page).toEqual({ url: "https://example.test", markdown: "# Kitesurf" });
    expect(urls).toEqual([
      "https://api.cloudflare.com/client/v4/accounts/test-account/browser-rendering/markdown",
    ]);
  });

  it("keeps HTML as the default", async () => {
    const urls = recordRequests();
    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
    });

    const page = await provider.scrape("https://example.test");

    expect(page).toEqual({ url: "https://example.test", html: "<html>Kitesurf</html>" });
    expect(urls).toEqual([
      "https://api.cloudflare.com/client/v4/accounts/test-account/browser-rendering/content",
    ]);
  });

  it("reads the status and title Browser Run reports", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ success: true, result: "# Gone", meta: { status: 404, title: "Gone" } }),
      ),
    );
    resetDefaultClientForTests();
    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
    });

    const page = await provider.scrape("https://example.test", { formats: ["markdown"] });

    expect(page).toEqual({
      url: "https://example.test",
      markdown: "# Gone",
      title: "Gone",
      statusCode: 404,
    });
  });

  it("renders once for several outputs", async () => {
    const requests: { url: string; body: unknown }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: input instanceof Request ? input.url : String(input),
          body: JSON.parse(init?.body as string),
        });
        return jsonResponse({
          success: true,
          result: { content: "<h1>Hi</h1>", markdown: "# Hi", screenshot: "iVBORw0KGgo=" },
          meta: { status: 200, title: "Hi" },
        });
      }),
    );
    resetDefaultClientForTests();
    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
    });

    const page = await provider.scrape("https://example.test", {
      formats: ["html", "markdown"],
      screenshot: true,
      waitFor: "h1",
    });

    expect(page).toEqual({
      url: "https://example.test",
      html: "<h1>Hi</h1>",
      markdown: "# Hi",
      screenshot: "data:image/png;base64,iVBORw0KGgo=",
      title: "Hi",
      statusCode: 200,
    });
    expect(requests).toEqual([
      {
        url: "https://api.cloudflare.com/client/v4/accounts/test-account/browser-rendering/snapshot",
        body: {
          url: "https://example.test",
          waitForSelector: { selector: "h1" },
          formats: ["content", "markdown", "screenshot"],
        },
      },
    ]);
  });

  it("takes the screenshot in the same render as the markdown", async () => {
    let body: unknown;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        body = JSON.parse(init?.body as string);
        return jsonResponse({ success: true, result: { markdown: "# Hi", screenshot: "AAAA" } });
      }),
    );
    resetDefaultClientForTests();
    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
    });

    const page = await provider.scrape("https://example.test", {
      formats: ["markdown"],
      screenshot: true,
    });

    expect(page).toEqual({
      url: "https://example.test",
      markdown: "# Hi",
      screenshot: "data:image/png;base64,AAAA",
    });
    expect(body).toEqual({ url: "https://example.test", formats: ["markdown", "screenshot"] });
  });

  it("reads the links in the same render as the markdown", async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: input instanceof Request ? input.url : String(input),
          body: JSON.parse(init?.body as string),
        });
        return jsonResponse({
          success: true,
          result: {
            markdown: "# Hi",
            links: ["https://example.test/a", "https://example.test/b", "https://example.test/a"],
          },
          meta: { status: 200, title: "Hi" },
        });
      }),
    );
    resetDefaultClientForTests();
    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
    });

    const page = await provider.scrape("https://example.test", {
      formats: ["markdown"],
      links: true,
    });

    expect(page).toEqual({
      url: "https://example.test",
      markdown: "# Hi",
      links: ["https://example.test/a", "https://example.test/b"],
      title: "Hi",
      statusCode: 200,
    });
    expect(requests).toEqual([
      {
        url: "https://api.cloudflare.com/client/v4/accounts/test-account/browser-rendering/snapshot",
        body: { url: "https://example.test", formats: ["markdown", "links"] },
      },
    ]);
  });

  it("sends scrape options in the shape Browser Run accepts", async () => {
    let body: unknown;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        body = JSON.parse(init?.body as string);
        return cloudflareResponse(input instanceof Request ? input.url : String(input));
      }),
    );
    resetDefaultClientForTests();
    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
    });

    await provider.scrape("https://example.test", {
      waitFor: "h1",
      waitForNetworkIdle: true,
      script: "document.title = 'x'",
      headers: { "X-Probe": "1" },
    });

    expect(body).toEqual({
      url: "https://example.test",
      waitForSelector: { selector: "h1" },
      gotoOptions: { waitUntil: "networkidle0" },
      addScriptTag: [{ content: "document.title = 'x'" }],
      setExtraHTTPHeaders: { "X-Probe": "1" },
    });
  });

  it("gives the agent tool markdown", async () => {
    process.env.CLOUDFLARE_API_TOKEN = "test-token";
    process.env.CLOUDFLARE_ACCOUNT_ID = "test-account";
    recordRequests();

    const result = await browserScrape({ url: "https://example.test", provider: "cloudflare" });

    expect(result.content).toEqual([
      { type: "text", text: "[provider=cloudflare] https://example.test\n\n# Kitesurf" },
    ]);
  });
});

describe("cloudflare screenshot", () => {
  async function screenshot(
    options: Parameters<BrowserProvider["screenshot"]>[0],
    contentType = "image/png",
  ): Promise<{ body: unknown; mimeType: string; data: string }> {
    let body: unknown;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        body = JSON.parse(init?.body as string);
        return new Response(Uint8Array.from([1, 2, 3]), {
          headers: { "Content-Type": contentType },
        });
      }),
    );
    resetDefaultClientForTests();
    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
    });
    const result = await provider.screenshot(options);
    return { body, mimeType: result.mimeType, data: result.data };
  }

  it("sends fullPage inside screenshotOptions", async () => {
    const { body } = await screenshot({ url: "https://example.test", fullPage: true });

    expect(body).toEqual({ url: "https://example.test", screenshotOptions: { fullPage: true } });
  });

  it("sends the requested format and labels the image with the type Cloudflare returned", async () => {
    const { body, mimeType, data } = await screenshot(
      { url: "https://example.test", format: "jpeg", quality: 80, fullPage: false },
      "image/jpeg",
    );

    expect(body).toEqual({
      url: "https://example.test",
      screenshotOptions: { fullPage: false, type: "jpeg", quality: 80 },
    });
    expect(mimeType).toBe("image/jpeg");
    expect(data.startsWith("data:image/jpeg;base64,")).toBe(true);
  });

  it("leaves quality out of a png, which Cloudflare refuses", async () => {
    const { body } = await screenshot({ url: "https://example.test", quality: 80 });

    expect(body).toEqual({ url: "https://example.test" });
  });

  it("waits for the waitFor selector the way scrape does", async () => {
    const { body } = await screenshot({ url: "https://example.test", waitFor: "#ready" });

    expect(body).toEqual({ url: "https://example.test", waitForSelector: { selector: "#ready" } });
  });
});

describe("cloudflare errors", () => {
  const accountID = "account-8f3c2a";

  function failWith(status: number, message: string): void {
    process.env.CLOUDFLARE_API_TOKEN = "cf-token";
    process.env.CLOUDFLARE_ACCOUNT_ID = accountID;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ success: false, errors: [{ code: 1000, message }] }), {
            status,
            headers: { "Content-Type": "application/json" },
          }),
      ),
    );
  }

  it.for([
    ["scrape", 422, "Invalid URL", "/browser-rendering/markdown"],
    ["screenshot", 400, "Bad viewport", "/browser-rendering/screenshot"],
    ["scrape", 403, "Plan limit reached", "/browser-rendering/markdown"],
  ] as const)(
    "keeps the account ID out of a failed %s (HTTP %i)",
    async ([tool, status, reason, path]) => {
      failWith(status, reason);
      const run =
        tool === "scrape"
          ? browserScrape({ url: "https://example.com", provider: "cloudflare" })
          : browserScreenshot({ url: "https://example.com", provider: "cloudflare" });
      const error = await run.then(
        () => undefined,
        (failure: unknown) => failure,
      );

      const text = sanitizeLine((error as Error).message);
      expect(text).toContain(`HTTP ${status}`);
      expect(text).toContain(reason);
      expect(text).toContain(path);
      expect(text).not.toContain(accountID);
    },
  );

  it("keeps the account ID out of a rate limit", async () => {
    failWith(429, "Rate limit exceeded");
    const error = await browserScrape({ url: "https://example.com", provider: "cloudflare" }).then(
      () => undefined,
      (failure: unknown) => failure,
    );

    const text = sanitizeLine((error as Error).message);
    expect(text).toContain("Rate limited by");
    expect(text).toContain("/accounts/[account]/browser-rendering/markdown");
    expect(text).toContain("Rate limit exceeded");
    expect(text).not.toContain(accountID);
  });

  it("keeps the account ID out of Cloudflare's reason for a path it can't route", async () => {
    failWith(
      404,
      `Could not route to /client/v4/accounts/${accountID}/browser-rendering/markdown, perhaps your object identifier is invalid?`,
    );
    const error = await browserScrape({ url: "https://example.com", provider: "cloudflare" }).then(
      () => undefined,
      (failure: unknown) => failure,
    );

    expect(sanitizeLine((error as Error).message)).toBe(
      "HTTP 404 from https://api.cloudflare.com/client/v4/accounts/[account]/browser-rendering/markdown: Could not route to /client/v4/accounts/[account]/browser-rendering/markdown, perhaps your object identifier is invalid?",
    );
    expect((error as HTTPError).body).not.toContain(accountID);
  });

  it("keeps the account ID out of a rate limit's reason", async () => {
    failWith(429, `Too many requests for account ${accountID}`);
    const error = await browserScrape({ url: "https://example.com", provider: "cloudflare" }).then(
      () => undefined,
      (failure: unknown) => failure,
    );

    expect(error).toBeInstanceOf(RateLimitError);
    expect(sanitizeLine((error as Error).message)).toContain(
      "Too many requests for account [account]",
    );
    expect((error as RateLimitError).body).not.toContain(accountID);
  });

  it("waits past Browser Run's own 30 second waits and names the timeout", async () => {
    process.env.CLOUDFLARE_API_TOKEN = "cf-token";
    process.env.CLOUDFLARE_ACCOUNT_ID = accountID;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }),
    );
    const error = await browserScrape({
      url: "https://example.com",
      provider: "cloudflare",
      waitFor: "h1",
    }).then(
      () => undefined,
      (failure: unknown) => failure,
    );

    expect(error).toBeInstanceOf(TimeoutError);
    expect(sanitizeLine((error as Error).message)).toBe(
      "Timed out after 90s with no response from https://api.cloudflare.com/client/v4/accounts/[account]/browser-rendering/markdown",
    );
  });

  it("keeps the account ID out of a request with no response", async () => {
    process.env.CLOUDFLARE_API_TOKEN = "cf-token";
    process.env.CLOUDFLARE_ACCOUNT_ID = accountID;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("getaddrinfo EAI_AGAIN api.cloudflare.com"), {
            code: "EAI_AGAIN",
          }),
        });
      }),
    );
    const error = await browserScrape({ url: "https://example.com", provider: "cloudflare" }).then(
      () => undefined,
      (failure: unknown) => failure,
    );

    expect(error).toBeInstanceOf(TransportError);
    expect(sanitizeLine((error as Error).message)).toBe(
      "No response from https://api.cloudflare.com/client/v4/accounts/[account]/browser-rendering/markdown: getaddrinfo EAI_AGAIN api.cloudflare.com",
    );
  });
});

describe("cloudflare accessibility tree", () => {
  it("reads the tree with the page status and title from meta", async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: input instanceof Request ? input.url : String(input),
          body: JSON.parse(init?.body as string),
        });
        // Shape of a live /accessibilityTree answer for https://httpbin.org/forms/post, trimmed.
        return jsonResponse({
          success: true,
          result: {
            accessibilityTree: {
              role: "RootWebArea",
              name: "",
              children: [{ role: "radio", name: " Small", checked: false }],
            },
          },
          meta: { status: 200, title: "", finalUrl: "https://httpbin.org/forms/post" },
        });
      }),
    );
    resetDefaultClientForTests();
    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
      browser: "kitesurf",
    });

    const result = await provider.accessibilityTree?.("https://httpbin.org/forms/post", {
      root: "form",
      interestingOnly: false,
    });

    expect(provider.capabilities().accessibilityTree).toBe(true);
    expect(requests).toEqual([
      {
        url: "https://api.cloudflare.com/client/v4/accounts/test-account/browser-run/accessibilityTree?browser=kitesurf",
        body: { url: "https://httpbin.org/forms/post", root: "form", interestingOnly: false },
      },
    ]);
    expect(result).toEqual({
      url: "https://httpbin.org/forms/post",
      statusCode: 200,
      tree: {
        role: "RootWebArea",
        name: "",
        children: [{ role: "radio", name: " Small", checked: false }],
      },
    });
  });

  it("tells the agent when root matches no element", async () => {
    process.env.CLOUDFLARE_API_TOKEN = "test-token";
    process.env.CLOUDFLARE_ACCOUNT_ID = "test-account";
    const bodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(init?.body as string));
        // Cloudflare answers 200 with a null tree when root matches nothing.
        return jsonResponse({
          success: true,
          result: { accessibilityTree: null },
          meta: { status: 200, title: "Example Domain" },
        });
      }),
    );
    resetDefaultClientForTests();

    const call = browserAccessibility({ url: "https://example.com/", root: "#nope" });

    await expect(call).rejects.toThrow(
      'root "#nope" matches no element on https://example.com/. Pass another selector or leave root out to read the whole page.',
    );
    expect(bodies).toEqual([{ url: "https://example.com/", root: "#nope" }]);
  });
});

describe("cloudflare CDP URL", () => {
  const session = { id: "abc", provider: "cloudflare", createdAt: 0 };

  it("returns the URL Cloudflare gave the session", async () => {
    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
    });

    expect(provider.getCdpUrl?.({ ...session, cdpUrl: "wss://example.test/abc" })).toBe(
      "wss://example.test/abc",
    );
  });

  it("builds webSocketDebuggerUrl for a session without one", async () => {
    const chromium = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
    });
    const kitesurf = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
      browser: "kitesurf",
    });

    expect(chromium.getCdpUrl?.(session)).toBe(
      "wss://api.cloudflare.com/client/v4/accounts/test-account/browser-rendering/devtools/browser/abc",
    );
    expect(kitesurf.getCdpUrl?.(session)).toBe(
      "wss://api.cloudflare.com/client/v4/accounts/test-account/browser-run/devtools/browser/abc",
    );
    expect(kitesurf.getCdpUrl?.({ ...session, id: "" })).toBeUndefined();
  });
});

describe("cloudflare availability", () => {
  it("reads the bare session list as an answer", async () => {
    const responses = [
      jsonResponse([]),
      jsonResponse({
        success: false,
        errors: [{ code: 10000, message: "Authentication error" }],
        messages: [],
        result: null,
      }),
      new Response("Forbidden", { status: 403 }),
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => responses.shift() ?? jsonResponse([])),
    );
    resetDefaultClientForTests();
    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
    });

    await expect(provider.checkAvailability?.()).resolves.toBeUndefined();
    await expect(provider.checkAvailability?.()).rejects.toThrow("Authentication error");
    await expect(provider.checkAvailability?.()).rejects.toThrow(
      "HTTP 403 from https://api.cloudflare.com/client/v4/accounts/[account]/browser-rendering/devtools/session: Forbidden",
    );
  });
});

/* A WebSocket that records where it went and with which headers, then refuses the upgrade. */
class RefusedSocket extends EventTarget {
  static opened: { url: string; headers: Record<string, string> | undefined }[] = [];
  readonly readyState = 3;

  constructor(url: string, init?: { readonly headers?: Record<string, string> }) {
    super();
    RefusedSocket.opened.push({ url, headers: init?.headers });
    queueMicrotask(() => this.dispatchEvent(new Event("error")));
  }

  close(): void {}
}

describe("cloudflare WebMCP sockets", () => {
  afterEach(() => {
    RefusedSocket.opened = [];
  });

  it("asks for Kitesurf in the socket URL and opens no REST session", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        urls.push(input instanceof Request ? input.url : String(input));
        return jsonResponse({});
      }),
    );
    vi.stubGlobal("WebSocket", RefusedSocket);
    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
      browser: "kitesurf",
    });

    await expect(provider.webmcpTools?.("https://shop.test")).rejects.toThrow(
      "The browser refused the CDP connection.",
    );
    expect(RefusedSocket.opened).toEqual([
      {
        url: "wss://api.cloudflare.com/client/v4/accounts/test-account/browser-run/devtools/browser?browser=kitesurf",
        headers: { Authorization: "Bearer test-token" },
      },
    ]);
    expect(urls).toEqual([]);
  });

  it("releases the Chromium session when its socket never opens", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        calls.push(`${init?.method ?? "GET"} ${url}`);
        return cloudflareResponse(url);
      }),
    );
    vi.stubGlobal("WebSocket", RefusedSocket);
    resetDefaultClientForTests();
    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
    });

    await expect(
      provider.webmcpCall?.("https://shop.test", { tool: "search", input: { query: "socks" } }),
    ).rejects.toThrow("The browser refused the CDP connection.");
    expect(RefusedSocket.opened.map(({ url }) => url)).toEqual([
      "wss://api.cloudflare.com/client/v4/accounts/test-account/browser-rendering/devtools/browser/session-1",
    ]);
    expect(calls).toEqual([
      "POST https://api.cloudflare.com/client/v4/accounts/test-account/browser-rendering/devtools/browser",
      "DELETE https://api.cloudflare.com/client/v4/accounts/test-account/browser-rendering/devtools/browser/session-1",
    ]);
  });

  it("refuses a blank tool name or URL and a cancelled call before any request", async () => {
    vi.stubGlobal("fetch", vi.fn());
    vi.stubGlobal("WebSocket", RefusedSocket);
    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
    });
    const controller = new AbortController();
    controller.abort(new Error("stop"));

    await expect(provider.webmcpCall?.("https://shop.test", { tool: " " })).rejects.toThrow(
      "tool must name one of the page's WebMCP tools.",
    );
    await expect(provider.webmcpCall?.(" ", { tool: "search" })).rejects.toBeInstanceOf(
      EmptyUrlError,
    );
    await expect(
      provider.webmcpTools?.("https://shop.test", { signal: controller.signal }),
    ).rejects.toThrow("stop");
    expect(fetch).not.toHaveBeenCalled();
    expect(RefusedSocket.opened).toEqual([]);
  });
});

/* A WebSocket that opens, records each command and refuses it, and closes when told. */
class OpenSocket extends EventTarget {
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static sent: string[] = [];
  readyState = 0;

  constructor() {
    super();
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    });
  }

  send(data: string): void {
    OpenSocket.sent.push(data);
    const { id } = JSON.parse(data) as { readonly id: number };
    const reply = JSON.stringify({ id, error: { code: -32_000, message: "refused" } });
    queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: reply })));
  }

  close(): void {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
}

describe("cloudflare WebMCP cancellation", () => {
  it("drops a call cancelled while its session opens, and releases that session", async () => {
    OpenSocket.sent = [];
    const controller = new AbortController();
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        const method = init?.method ?? "GET";
        calls.push(`${method} ${url}`);
        if (method === "POST") controller.abort(new Error("cancelled during setup"));
        return cloudflareResponse(url);
      }),
    );
    vi.stubGlobal("WebSocket", OpenSocket);
    resetDefaultClientForTests();
    const provider = await create("cloudflare", {
      apiKey: "test-token",
      accountID: "test-account",
    });

    await expect(
      provider.webmcpCall?.("https://shop.test", { tool: "book", signal: controller.signal }),
    ).rejects.toThrow("cancelled during setup");
    expect(OpenSocket.sent).toEqual([]);
    expect(calls).toEqual([
      "POST https://api.cloudflare.com/client/v4/accounts/test-account/browser-rendering/devtools/browser",
      "DELETE https://api.cloudflare.com/client/v4/accounts/test-account/browser-rendering/devtools/browser/session-1",
    ]);
  });
});

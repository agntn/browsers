import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { BrowserProvider } from "../src/core/types";
import { register } from "../src/core/registry";
import { InvalidInputError } from "../src/core/errors";
import {
  accessibilityOutline,
  browserAccessibility,
  browserCapabilities,
  browserCrawl,
  browserLinks,
  browserPdf,
  browserScrape,
  browserSession,
  browserScreenshot,
  browserSearch,
  browserWebMcpCall,
  browserWebMcpTools,
  listBrowserProviders,
  listBrowserSessions,
  releaseBrowserSession,
  sanitizeField,
} from "../src/tool-operations";

const previousApiKey = process.env.TOOLTEST_API_KEY;
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const PDF_BYTES = Buffer.from("%PDF-1.7\n%%EOF\n");
let statelessScrape = true;
let statelessScreenshot = true;
const createSession = vi.fn<BrowserProvider["createSession"]>().mockResolvedValue({
  id: "session-1",
  provider: "tooltest",
  createdAt: 1_000,
  cdpUrl: "wss://example.test?token=secret",
  metadata: { token: "secret" },
});
const releaseSession = vi.fn<(sessionId: string) => Promise<void>>().mockResolvedValue(undefined);
const listSessions = vi.fn<BrowserProvider["listSessions"]>().mockResolvedValue([]);
const scrape = vi.fn<BrowserProvider["scrape"]>();
const screenshot = vi.fn<BrowserProvider["screenshot"]>();
const links = vi.fn<NonNullable<BrowserProvider["links"]>>();
const pdf = vi.fn<NonNullable<BrowserProvider["pdf"]>>();
const crawl = vi.fn<NonNullable<BrowserProvider["crawl"]>>();
const resumeCrawl = vi.fn<NonNullable<BrowserProvider["resumeCrawl"]>>();
const accessibilityTree = vi.fn<NonNullable<BrowserProvider["accessibilityTree"]>>();
const search = vi.fn<NonNullable<BrowserProvider["search"]>>();
const webmcpTools = vi.fn<NonNullable<BrowserProvider["webmcpTools"]>>();
const webmcpCall = vi.fn<NonNullable<BrowserProvider["webmcpCall"]>>();

function toolTestProvider(): BrowserProvider {
  return {
    name: () => "tooltest",
    capabilities: () => ({
      scrape: true,
      screenshot: true,
      navigate: false,
      evaluate: false,
      sessions: true,
      cdp: true,
      statelessScrape,
      statelessScreenshot,
      elementScreenshot: true,
      screenshotWaitFor: true,
      crawl: true,
      pdf: true,
      links: true,
      search: false,
      extract: false,
      accessibilityTree: true,
      webmcp: true,
    }),
    createSession,
    getSession: vi.fn().mockResolvedValue(null),
    listSessions,
    releaseSession,
    scrape,
    screenshot,
    navigate: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn().mockResolvedValue({ value: undefined }),
    links,
    pdf,
    crawl,
    resumeCrawl,
    accessibilityTree,
    webmcpTools,
    webmcpCall,
  };
}

/* Stands in for Hyperbrowser, the provider browserSearch always calls. */
function searchTestProvider(): BrowserProvider {
  const provider = toolTestProvider();
  return {
    ...provider,
    name: () => "hyperbrowser",
    capabilities: () => ({ ...provider.capabilities(), search: true }),
    search,
  };
}

beforeAll(() => {
  register("tooltest", "https://example.test", () => toolTestProvider());
  register("hyperbrowser", "https://example.test", () => searchTestProvider());
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  releaseSession.mockReset().mockResolvedValue(undefined);
  statelessScrape = true;
  statelessScreenshot = true;
  listSessions.mockReset().mockResolvedValue([]);
  if (previousApiKey === undefined) delete process.env.TOOLTEST_API_KEY;
  else process.env.TOOLTEST_API_KEY = previousApiKey;
});

describe("browser tool operations", () => {
  it("bounds normalized scrape content once", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    scrape.mockResolvedValueOnce({ url: "https://example.test", text: "abcdefgh" });

    const result = await browserScrape({
      provider: "tooltest",
      url: "https://example.test",
      maxChars: 5,
    });

    expect(result.content).toEqual([
      {
        type: "text",
        text: "[provider=tooltest] https://example.test\n\nabcde\n\n[truncated 3 of 8 characters]",
      },
    ]);
    expect(result.details).toEqual({
      url: "https://example.test",
      provider: "tooltest",
      contentLength: 8,
    });
    expect(JSON.stringify(result).split("abcde")).toHaveLength(2);
    expect(createSession).not.toHaveBeenCalled();
    expect(releaseSession).not.toHaveBeenCalled();
  });

  it("gives scrapers that need a session a temporary session", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    statelessScrape = false;
    scrape.mockResolvedValueOnce({ url: "https://example.test", text: "content" });

    await browserScrape({ provider: "tooltest", url: "https://example.test" });

    expect(createSession).toHaveBeenCalledOnce();
    expect(scrape).toHaveBeenCalledWith(
      "https://example.test",
      { formats: ["markdown"], waitFor: undefined, maxChars: 20_000 },
      expect.objectContaining({ id: "session-1" }),
    );
    expect(releaseSession).toHaveBeenCalledWith("session-1");
  });

  it("releases temporary scrape sessions without replacing the scrape error", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    statelessScrape = false;
    scrape.mockRejectedValueOnce(new Error("scrape failed"));
    releaseSession.mockRejectedValueOnce(new Error("release failed"));

    await expect(
      browserScrape({ provider: "tooltest", url: "https://example.test" }),
    ).rejects.toThrow("scrape failed");
    expect(releaseSession).toHaveBeenCalledWith("session-1");
  });

  it("rejects an invalid scrape limit before provider I/O", async () => {
    process.env.TOOLTEST_API_KEY = "test";

    const call = browserScrape({
      provider: "tooltest",
      url: "https://example.test",
      maxChars: 200_001,
    });

    await expect(call).rejects.toBeInstanceOf(InvalidInputError);
    await expect(call).rejects.toThrow("maxChars must be an integer between 1 and 200000");
    expect(scrape).not.toHaveBeenCalled();
  });

  it("rejects Kitesurf with providers other than Cloudflare before I/O", async () => {
    process.env.TOOLTEST_API_KEY = "test";

    await expect(
      browserScrape({
        provider: "tooltest",
        browser: "kitesurf",
        url: "https://example.test",
      }),
    ).rejects.toThrow("The Kitesurf browser is only available with Cloudflare");
    expect(scrape).not.toHaveBeenCalled();
  });

  it("keeps session credentials out of the shared result", async () => {
    process.env.TOOLTEST_API_KEY = "test";

    const result = await browserSession({ provider: "tooltest", region: "eu-west-1" });

    expect(result.content).toEqual([
      { type: "text", text: "[provider=tooltest] Session created: session-1" },
    ]);
    expect(result.details).toEqual({
      session: { id: "session-1", provider: "tooltest", createdAt: 1_000 },
    });
    expect(JSON.stringify(result)).not.toContain("token=secret");
  });

  it.each(["succeeds", "fails"])(
    "keeps the abort reason when releasing a late session %s",
    async (release) => {
      vi.stubEnv("TOOLTEST_API_KEY", "test");
      const controller = new AbortController();
      const reason = new Error("stop");
      createSession.mockImplementationOnce(async () => {
        controller.abort(reason);
        return { id: "late", provider: "tooltest", createdAt: 0 };
      });
      if (release === "fails") releaseSession.mockRejectedValueOnce(new Error("release failed"));

      const call = browserSession({ provider: "tooltest" }, { signal: controller.signal });
      await expect(call).rejects.toBe(reason);
      expect(releaseSession).toHaveBeenCalledExactlyOnceWith("late");
    },
  );

  it("releases sessions through the same executor used by every surface", async () => {
    process.env.TOOLTEST_API_KEY = "test";

    const result = await releaseBrowserSession({
      provider: "tooltest",
      sessionId: "session-1",
    });

    expect(releaseSession).toHaveBeenCalledWith("session-1");
    expect(result.details).toEqual({ released: true });
  });

  it("lists active sessions by ID, without their connection URLs", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    listSessions.mockResolvedValueOnce([
      {
        id: "session-1",
        provider: "tooltest",
        createdAt: 1_000,
        cdpUrl: "wss://example.test?token=secret",
      },
      { id: "session-2\u001B[31m", provider: "tooltest", createdAt: 2_000 },
    ]);

    const result = await listBrowserSessions({ provider: "tooltest" });

    expect(result.content).toEqual([
      {
        type: "text",
        text: "[provider=tooltest] 2 active sessions:\nsession-1\nsession-2 [31m",
      },
    ]);
    expect(result.details.sessions.map((session) => session.id)).toEqual([
      "session-1",
      "session-2\u001B[31m",
    ]);
    expect(JSON.stringify(result)).not.toContain("token=secret");
  });

  it("says so when a provider has no active session", async () => {
    process.env.TOOLTEST_API_KEY = "test";

    const result = await listBrowserSessions({ provider: "tooltest" });

    expect(result.content).toEqual([
      { type: "text", text: "[provider=tooltest] No active sessions." },
    ]);
    expect(result.details).toEqual({ sessions: [] });
  });

  it("returns every crawled page with its content under one budget", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    crawl.mockResolvedValueOnce({
      pages: [
        { url: "https://example.test/", title: "Home", text: "abcdef" },
        { url: "https://example.test/a", markdown: "# ghijkl" },
        { url: "https://example.test/b", title: "B\u001B[31m", html: "<p>mn</p>" },
      ],
      totalFound: 3,
    });

    const result = await browserCrawl({
      provider: "tooltest",
      url: "https://example.test/",
      maxPages: 3,
      maxChars: 10,
    });

    expect(crawl).toHaveBeenCalledWith("https://example.test/", { maxPages: 3 });
    expect(result.content).toEqual([
      {
        type: "text",
        text: [
          "[provider=tooltest] Crawled 3 pages.",
          "",
          "--- https://example.test/ (Home)",
          "abcdef",
          "",
          "--- https://example.test/a",
          "# gh",
          "",
          "--- https://example.test/b (B [31m)",
          "",
          "[truncated 13 of 23 page content characters]",
        ].join("\n"),
      },
    ]);
    expect(result.details).toEqual({ jobId: undefined, pages: 3 });
  });

  it("reports an async crawl job that has no pages yet", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    crawl.mockResolvedValueOnce({ pages: [], totalFound: 0, jobId: "job-1", status: "running" });

    const result = await browserCrawl({ provider: "tooltest", url: "https://example.test/" });

    expect(result.content).toEqual([
      {
        type: "text",
        text: [
          "[provider=tooltest] Crawled 0 pages.",
          "Job ID: job-1 (status: running)",
          "The job is still running. Call browsers_crawl with this jobId and provider tooltest to wait for it again.",
        ].join("\n"),
      },
    ]);
    expect(result.details).toEqual({ jobId: "job-1", pages: 0 });
  });

  it("reads a crawl job by ID under the same budget without starting a crawl", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    resumeCrawl.mockResolvedValueOnce({
      pages: [
        { url: "https://example.test/", text: "abcdef" },
        { url: "https://example.test/a", text: "ghij" },
      ],
      totalFound: 2,
      jobId: "job-1",
      status: "failed",
    });

    const result = await browserCrawl({ provider: "tooltest", jobId: "job-1", maxChars: 8 });

    expect(crawl).not.toHaveBeenCalled();
    expect(resumeCrawl).toHaveBeenCalledWith("job-1", { timeout: undefined });
    expect(result.content).toEqual([
      {
        type: "text",
        text: [
          "[provider=tooltest] Crawled 2 pages.",
          "Job ID: job-1 (status: failed)",
          "",
          "--- https://example.test/",
          "abcdef",
          "",
          "--- https://example.test/a",
          "gh",
          "",
          "[truncated 2 of 10 page content characters]",
        ].join("\n"),
      },
    ]);
    expect(result.details).toEqual({ jobId: "job-1", pages: 2 });
  });

  it.each([
    [{ provider: "tooltest" }, "Pass a URL to start a crawl or a job ID to read one."],
    [
      { provider: "tooltest", url: "https://example.test/", jobId: "job-1" },
      "Pass a URL to start a crawl or a job ID to read one, not both.",
    ],
    [{ provider: "tooltest", jobId: "" }, "The job ID must not be empty."],
    [{ jobId: "job-1" }, "Pass the provider whose crawl returned the job ID."],
  ])("rejects crawl arguments %j before provider I/O", async (params, message) => {
    process.env.TOOLTEST_API_KEY = "test";

    await expect(browserCrawl(params)).rejects.toThrow(message);
    expect(crawl).not.toHaveBeenCalled();
    expect(resumeCrawl).not.toHaveBeenCalled();
  });

  it("rejects an invalid crawl limit before provider I/O", async () => {
    process.env.TOOLTEST_API_KEY = "test";

    await expect(
      browserCrawl({ provider: "tooltest", url: "https://example.test/", maxChars: 0 }),
    ).rejects.toThrow("maxChars must be an integer between 1 and 200000");
    expect(crawl).not.toHaveBeenCalled();
  });

  it("deduplicates links in order of first appearance across visible and structured output", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    links.mockResolvedValue({
      url: "https://example.test",
      links: [
        { href: "https://example.test/first" },
        { href: "https://example.test/second" },
        { href: "https://example.test/first" },
      ],
    });

    const result = await browserLinks({ provider: "tooltest", url: "https://example.test" });

    expect(result.content).toEqual([
      {
        type: "text",
        text: "[provider=tooltest] 2 links:\nhttps://example.test/first\nhttps://example.test/second",
      },
    ]);
    expect(result.details.links).toEqual([
      "https://example.test/first",
      "https://example.test/second",
    ]);
  });

  it("bounds the default links answer and reports the total and next offset", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    const hrefs = Array.from({ length: 1200 }, (_, index) => `https://example.test/${index}`);
    links.mockResolvedValue({
      url: "https://example.test",
      links: hrefs.map((href) => ({ href })),
    });

    const result = await browserLinks({ provider: "tooltest", url: "https://example.test" });
    const [block] = result.content;

    expect(result.details).toEqual({
      url: "https://example.test",
      links: hrefs.slice(0, 500),
      total: 1200,
      offset: 0,
      nextOffset: 500,
    });
    expect(block?.type === "text" ? block.text.split("\n") : []).toEqual([
      "[provider=tooltest] Links 1-500 of 1200:",
      ...hrefs.slice(0, 500),
      "",
      "[700 more links; call again with offset 500]",
    ]);
  });

  it("pages through every link in order without a gap or a repeat", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    const hrefs = Array.from({ length: 23 }, (_, index) => `https://example.test/${index}`);
    links.mockResolvedValue({
      url: "https://example.test",
      links: [...hrefs, ...hrefs].map((href) => ({ href })),
    });

    const read: string[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const result = await browserLinks({
        provider: "tooltest",
        url: "https://example.test",
        limit: 10,
        offset,
      });
      expect(result.details).toMatchObject({ total: 23, offset });
      read.push(...result.details.links);
      offset = result.details.nextOffset;
    }

    expect(read).toEqual(hrefs);
    expect(links).toHaveBeenCalledTimes(3);
  });

  it("names the last page and an offset past the end", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    links.mockResolvedValue({
      url: "https://example.test",
      links: ["a", "b", "c"].map((path) => ({ href: `https://example.test/${path}` })),
    });

    const last = await browserLinks({
      provider: "tooltest",
      url: "https://example.test",
      offset: 2,
    });
    const past = await browserLinks({
      provider: "tooltest",
      url: "https://example.test",
      offset: 3,
    });

    expect(last.content).toEqual([
      { type: "text", text: "[provider=tooltest] Links 3-3 of 3:\nhttps://example.test/c" },
    ]);
    expect(last.details).toEqual({
      url: "https://example.test",
      links: ["https://example.test/c"],
      total: 3,
      offset: 2,
    });
    expect(past.content).toEqual([
      { type: "text", text: "[provider=tooltest] No links at offset 3; the page has 3." },
    ]);
    expect(past.details.links).toEqual([]);
  });

  it.each([
    [{ limit: 0 }, "limit must be an integer between 1 and 5000."],
    [{ limit: 5001 }, "limit must be an integer between 1 and 5000."],
    [{ limit: 1.5 }, "limit must be an integer between 1 and 5000."],
    [{ offset: -1 }, "offset must be a non-negative integer."],
    [{ offset: 0.5 }, "offset must be a non-negative integer."],
  ])("rejects links bounds %j before reading the page", async (bounds, message) => {
    process.env.TOOLTEST_API_KEY = "test";

    const call = browserLinks({ provider: "tooltest", url: "https://example.test", ...bounds });

    await expect(call).rejects.toBeInstanceOf(InvalidInputError);
    await expect(call).rejects.toThrow(message);
    expect(links).not.toHaveBeenCalled();
  });

  it("returns the screenshot as an image block, typed by its bytes", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    screenshot.mockResolvedValue({
      data: `data:image/png;base64,${JPEG_BYTES.toString("base64")}`,
      mimeType: "image/png",
    });

    const result = await browserScreenshot({
      provider: "tooltest",
      url: "https://example.test",
      fullPage: true,
    });

    expect(result.content).toEqual([
      {
        type: "text",
        text: "[provider=tooltest] Stateless screenshot of https://example.test: image/jpeg, 6 bytes.",
      },
      { type: "image", data: JPEG_BYTES.toString("base64"), mimeType: "image/jpeg" },
    ]);
    expect(result.details).toEqual({
      url: "https://example.test",
      provider: "tooltest",
      mimeType: "image/jpeg",
      bytes: 6,
      saved: false,
    });
  });

  it("gives providers that need a session for a screenshot a temporary one", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    statelessScreenshot = false;
    screenshot.mockResolvedValue({ data: PNG_BYTES.toString("base64"), mimeType: "image/png" });

    const result = await browserScreenshot({ provider: "tooltest", url: "https://example.test" });

    expect(createSession).toHaveBeenCalledOnce();
    expect(screenshot).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://example.test" }),
      expect.objectContaining({ id: "session-1" }),
    );
    expect(releaseSession).toHaveBeenCalledWith("session-1");
    expect(result.details).toMatchObject({ mimeType: "image/png", saved: false });
  });

  it("closes a temporary session that opens too late for the screenshot", async () => {
    vi.stubEnv("TOOLTEST_API_KEY", "test");
    statelessScreenshot = false;
    const controller = new AbortController();
    const reason = new Error("stop");
    createSession.mockImplementationOnce(async () => {
      controller.abort(reason);
      return { id: "temporary", provider: "tooltest", createdAt: 0 };
    });
    screenshot.mockResolvedValue({ data: PNG_BYTES.toString("base64"), mimeType: "image/png" });

    const call = browserScreenshot(
      { provider: "tooltest", url: "https://example.test" },
      { signal: controller.signal },
    );
    await expect(call).rejects.toBe(reason);
    expect(screenshot).not.toHaveBeenCalled();
    expect(releaseSession).toHaveBeenCalledExactlyOnceWith("temporary");
  });

  it("releases the temporary screenshot session when the capture fails", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    statelessScreenshot = false;
    screenshot.mockRejectedValueOnce(new Error("capture failed"));

    await expect(
      browserScreenshot({ provider: "tooltest", url: "https://example.test" }),
    ).rejects.toThrow("capture failed");
    expect(releaseSession).toHaveBeenCalledWith("session-1");
  });

  it("asks for the full page when fullPage is left out", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    screenshot.mockResolvedValue({ data: PNG_BYTES.toString("base64"), mimeType: "image/png" });

    await browserScreenshot({ provider: "tooltest", url: "https://example.test" });

    expect(screenshot).toHaveBeenCalledWith({
      url: "https://example.test",
      fullPage: true,
      selector: undefined,
      format: undefined,
    });
  });

  it("keeps an explicit viewport capture", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    screenshot.mockResolvedValue({ data: PNG_BYTES.toString("base64"), mimeType: "image/png" });

    await browserScreenshot({ provider: "tooltest", url: "https://example.test", fullPage: false });

    expect(screenshot).toHaveBeenCalledWith(expect.objectContaining({ fullPage: false }));
  });

  it("passes a selector to the provider", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    screenshot.mockResolvedValue({ data: PNG_BYTES.toString("base64"), mimeType: "image/png" });

    await browserScreenshot({ provider: "tooltest", url: "https://example.test", selector: "h1" });

    expect(screenshot).toHaveBeenCalledWith({
      url: "https://example.test",
      fullPage: undefined,
      selector: "h1",
      format: undefined,
    });
  });

  it("passes waitFor to the provider", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    screenshot.mockResolvedValue({ data: PNG_BYTES.toString("base64"), mimeType: "image/png" });

    await browserScreenshot({ provider: "tooltest", url: "https://example.test", waitFor: "#ok" });

    expect(screenshot).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://example.test", waitFor: "#ok" }),
    );
  });

  it("rejects a selector together with a full page", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    await expect(
      browserScreenshot({
        provider: "tooltest",
        url: "https://example.test",
        selector: "h1",
        fullPage: true,
      }),
    ).rejects.toThrow("Pass selector or fullPage, not both.");
    expect(screenshot).not.toHaveBeenCalled();
  });

  it.each([
    {
      file: "page.png",
      call: browserScreenshot,
      render: screenshot,
      bytes: PNG_BYTES,
      mimeType: "image/png",
    },
    {
      file: "page.pdf",
      call: browserPdf,
      render: pdf,
      bytes: PDF_BYTES,
      mimeType: "application/pdf",
    },
  ])(
    "does not save $file when cancelled during rendering",
    async ({ file, call, render, bytes, mimeType }) => {
      vi.stubEnv("TOOLTEST_API_KEY", "test");
      const controller = new AbortController();
      const reason = new Error("stop");
      render.mockImplementationOnce(async () => {
        controller.abort(reason);
        return { data: bytes.toString("base64"), mimeType };
      });
      const directory = await mkdtemp(join(tmpdir(), "browsers-cancel-"));
      const path = join(directory, "nested", file);

      try {
        const params = { provider: "tooltest", url: "https://example.test", path };
        await expect(call(params, { signal: controller.signal })).rejects.toBe(reason);
        await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("writes the screenshot to path instead of returning it", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    screenshot.mockResolvedValue({ data: PNG_BYTES.toString("base64"), mimeType: "image/png" });
    const directory = await mkdtemp(join(tmpdir(), "browsers-screenshot-"));
    const path = join(directory, "nested", "page.png");

    try {
      const result = await browserScreenshot({
        provider: "tooltest",
        url: "https://example.test",
        path,
      });

      expect(await readFile(path)).toEqual(PNG_BYTES);
      expect(result.content).toEqual([
        {
          type: "text",
          text: `[provider=tooltest] Stateless screenshot of https://example.test: image/png, 12 bytes, saved to ${path}.`,
        },
      ]);
      expect(result.details).toEqual({
        url: "https://example.test",
        provider: "tooltest",
        mimeType: "image/png",
        bytes: 12,
        saved: true,
        path,
      });
      await expect(
        browserScreenshot({ provider: "tooltest", url: "https://example.test", path }),
      ).rejects.toThrow("EEXIST");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["an empty payload", "", "tooltest returned an empty screenshot"],
    ["an empty data URL", "data:image/png;base64,", "tooltest returned an empty screenshot"],
    [
      "a hosted URL",
      "https://images.example.test/shot.png",
      "tooltest returned a screenshot that is not base64 image data",
    ],
  ])("fails on %s instead of reporting a screenshot", async (_case, data, message) => {
    process.env.TOOLTEST_API_KEY = "test";
    screenshot.mockResolvedValue({ data, mimeType: "image/png" });

    await expect(
      browserScreenshot({ provider: "tooltest", url: "https://example.test" }),
    ).rejects.toThrow(message);
  });

  it("asks for path when the screenshot is too large to return", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    const large = Buffer.concat([PNG_BYTES, Buffer.alloc(4 * 1024 * 1024)]);
    screenshot.mockResolvedValue({ data: large.toString("base64"), mimeType: "image/png" });

    await expect(
      browserScreenshot({ provider: "tooltest", url: "https://example.test" }),
    ).rejects.toThrow(
      `Screenshot is ${large.length} bytes, too large to return inline. Pass path to save it to a file.`,
    );
  });

  it("writes the PDF to path and returns only the file", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    pdf.mockResolvedValue({
      data: `data:application/pdf;base64,${PDF_BYTES.toString("base64")}`,
      mimeType: "application/pdf",
    });
    const directory = await mkdtemp(join(tmpdir(), "browsers-pdf-"));
    const path = join(directory, "nested", "page.pdf");

    try {
      const result = await browserPdf({ provider: "tooltest", url: "https://example.test", path });

      expect(await readFile(path)).toEqual(PDF_BYTES);
      expect(result.content).toEqual([
        {
          type: "text",
          text: `[provider=tooltest] PDF of https://example.test: ${PDF_BYTES.length} bytes, saved to ${path}.`,
        },
      ]);
      expect(result.details).toEqual({
        url: "https://example.test",
        provider: "tooltest",
        bytes: PDF_BYTES.length,
        path,
      });
      await expect(
        browserPdf({ provider: "tooltest", url: "https://example.test", path }),
      ).rejects.toThrow("EEXIST");
      expect(await readFile(path)).toEqual(PDF_BYTES);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["an empty payload", "", "tooltest returned an empty PDF"],
    [
      "a hosted URL",
      "https://files.example.test/page.pdf",
      "tooltest returned a PDF that is not base64 PDF data",
    ],
    [
      "base64 that is not a PDF",
      PNG_BYTES.toString("base64"),
      "tooltest returned a PDF that does not start with %PDF-",
    ],
  ])("fails on %s instead of writing a file", async (_case, data, message) => {
    process.env.TOOLTEST_API_KEY = "test";
    pdf.mockResolvedValue({ data, mimeType: "application/pdf" });
    const directory = await mkdtemp(join(tmpdir(), "browsers-pdf-"));
    const path = join(directory, "page.pdf");

    try {
      await expect(
        browserPdf({ provider: "tooltest", url: "https://example.test", path }),
      ).rejects.toThrow(message);
      await expect(readFile(path)).rejects.toThrow("ENOENT");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps maxResults search results, ten by default, when the provider returns more", async () => {
    vi.stubEnv("HYPERBROWSER_API_KEY", "test");
    search.mockResolvedValue(
      Array.from({ length: 12 }, (_, index) => ({
        url: `https://example.test/${index + 1}`,
        title: `Result ${index + 1}`,
        snippet: `Snippet ${index + 1}`,
      })),
    );

    const three = await browserSearch({ query: "browser agents", maxResults: 3 });
    const whole = await browserSearch({ query: "browser agents" });
    const [block] = three.content;

    expect(search.mock.calls).toEqual([
      ["browser agents", { maxResults: 3 }],
      ["browser agents", { maxResults: 10 }],
    ]);
    expect(three.details.results.map(({ url }) => url)).toEqual([
      "https://example.test/1",
      "https://example.test/2",
      "https://example.test/3",
    ]);
    expect(block?.type === "text" ? block.text.split("\n")[0] : "").toBe(
      "[provider=hyperbrowser] 3 results:",
    );
    expect(whole.details.results).toHaveLength(10);
  });

  it("rejects a search maxResults outside 1-10 before provider I/O", async () => {
    vi.stubEnv("HYPERBROWSER_API_KEY", "test");

    for (const maxResults of [0, 11, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const call = browserSearch({ query: "browser agents", maxResults });
      await expect(call).rejects.toBeInstanceOf(InvalidInputError);
      await expect(call).rejects.toThrow("maxResults must be an integer between 1 and 10.");
    }
    expect(search).not.toHaveBeenCalled();
  });

  it("lists registered providers and reports capabilities consistently", async () => {
    process.env.TOOLTEST_API_KEY = "test";

    const listing = await listBrowserProviders();
    const capabilities = await browserCapabilities({ provider: "tooltest" });

    expect(listing.details.providers).toContainEqual(
      expect.objectContaining({ name: "tooltest", configured: true }),
    );
    expect(capabilities.details).toMatchObject({
      provider: "tooltest",
      capabilities: { scrape: true, statelessScrape: true },
    });
  });

  it("writes the accessibility tree as an outline with the page's states", () => {
    // Chromium's tree of https://httpbin.org/forms/post, trimmed.
    const lines = accessibilityOutline({
      role: "RootWebArea",
      name: "",
      children: [
        { role: "StaticText", name: "Customer name: " },
        { role: "textbox", name: "Customer name: " },
        { role: "StaticText", name: "Pizza Size" },
        { role: "radio", name: " Small", checked: false },
        {
          role: "heading",
          name: "Delivery",
          level: 2,
          children: [{ role: "StaticText", name: "Delivery" }],
        },
        { role: "button", name: "Submit order", focused: true, disabled: undefined },
      ],
    });

    expect(lines).toEqual([
      "- RootWebArea",
      '  - StaticText "Customer name:"',
      '  - textbox "Customer name:"',
      '  - StaticText "Pizza Size"',
      '  - radio "Small" checked=false',
      '  - heading "Delivery" level=2',
      '  - button "Submit order" focused',
    ]);
  });

  it("joins text split into single characters without gluing separate texts", () => {
    // Chromium's tree of https://example.com/ has one StaticText per character.
    const lines = accessibilityOutline({
      role: "RootWebArea",
      name: "Example Domain",
      children: [
        ..."Use it.".split("").map((name) => ({ role: "StaticText", name })),
        { role: "StaticText", name: "Login" },
        { role: "StaticText", name: "username:" },
        { role: "StaticText", name: " " },
        {
          role: "link",
          name: "Learn more",
          children: [{ role: "StaticText", name: "Learn more" }],
        },
      ],
    });

    expect(lines).toEqual([
      '- RootWebArea "Example Domain"',
      '  - StaticText "Use it."',
      '  - StaticText "Login"',
      '  - StaticText "username:"',
      '  - link "Learn more"',
    ]);
  });

  it("keeps a paragraph apart from the split run before and after it", () => {
    // Chromium's tree of https://example.com/: the Arabic paragraph comes split into words
    // between the English and Chinese ones, which come split into characters.
    const lines = accessibilityOutline({
      role: "RootWebArea",
      children: [
        ..."purposes.".split("").map((name) => ({ role: "StaticText", name })),
        { role: "StaticText", name: "هذا" },
        { role: "StaticText", name: " النطاق" },
        { role: "StaticText", name: " والمراقبة." },
        ..."该域名".split("").map((name) => ({ role: "StaticText", name })),
      ],
    });

    expect(lines).toEqual([
      "- RootWebArea",
      '  - StaticText "purposes."',
      '  - StaticText "هذا النطاق والمراقبة."',
      '  - StaticText "该域名"',
    ]);
  });

  it("joins text split into words and punctuation that ends longer text", () => {
    // Chromium's tree of https://en.wikipedia.org/wiki/Accessibility, trimmed.
    const lines = accessibilityOutline({
      role: "RootWebArea",
      children: [
        { role: "StaticText", name: "about 30" },
        { role: "StaticText", name: " " },
        { role: "StaticText", name: "dB for a single frequency" },
        { role: "StaticText", name: "November 12," },
        { role: "StaticText", name: " 2012" },
        { role: "StaticText", name: "." },
        { role: "link", name: "Retrieved" },
        { role: "StaticText", name: "2018-07-02" },
        { role: "StaticText", name: "." },
        { role: "link", name: "hatnote" },
        { role: "StaticText", name: "." },
        { role: "StaticText", name: "For the guideline, see" },
        { role: "StaticText", name: "Rights, law, support" },
        { role: "StaticText", name: "Rights" },
      ],
    });

    expect(lines).toEqual([
      "- RootWebArea",
      '  - StaticText "about 30 dB for a single frequency"',
      '  - StaticText "November 12, 2012."',
      '  - link "Retrieved"',
      '  - StaticText "2018-07-02."',
      '  - link "hatnote"',
      '  - StaticText "."',
      '  - StaticText "For the guideline, see"',
      '  - StaticText "Rights, law, support"',
      '  - StaticText "Rights"',
    ]);
  });

  it("keeps terminal controls and quotes out of outline lines", () => {
    const lines = accessibilityOutline({
      role: "link",
      name: 'Say "hi"\u001B[31m\nnow',
      description: "\u0007bell",
    });

    expect(lines).toEqual(['- link "Say \\"hi\\" [31m now" description="bell"']);
  });

  it("drops bidi overrides, tag characters and line separators from a field", () => {
    const field = "a \u202Eb\u2066c\u2069\u200Fd\uFEFFe\u2028f\u2029g \u{E0069}\u{E0067}h";

    expect(sanitizeField(field)).toBe("a b c d e f g h");
  });

  it("keeps the joiners that Persian words and emoji sequences need", () => {
    const field = "می\u200Cخواهم 👩\u200D💻";

    expect(sanitizeField(field)).toBe(field);
  });

  it("returns the accessibility outline with page metadata and cuts it at a line", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    accessibilityTree.mockResolvedValue({
      url: "https://example.test",
      title: "Order",
      statusCode: 200,
      tree: {
        role: "RootWebArea",
        name: "Order",
        children: [
          { role: "textbox", name: "Name" },
          { role: "button", name: "Submit" },
        ],
      },
    });

    const full = await browserAccessibility({ provider: "tooltest", url: "https://example.test" });
    const cut = await browserAccessibility({
      provider: "tooltest",
      url: "https://example.test",
      root: "form",
      interestingOnly: false,
      maxChars: 40,
    });

    expect(full.content).toEqual([
      {
        type: "text",
        text: '[provider=tooltest] https://example.test (status 200, "Order"): 3 nodes\n\n- RootWebArea "Order"\n  - textbox "Name"\n  - button "Submit"',
      },
    ]);
    expect(full.details).toEqual({
      url: "https://example.test",
      provider: "tooltest",
      title: "Order",
      statusCode: 200,
      nodes: 3,
      contentLength: 60,
    });
    expect(cut.content).toEqual([
      {
        type: "text",
        text: '[provider=tooltest] https://example.test (status 200, "Order"): 3 nodes\n\n- RootWebArea "Order"\n  - textbox "Name"\n\n[truncated 20 of 60 characters]',
      },
    ]);
    expect(accessibilityTree).toHaveBeenLastCalledWith("https://example.test", {
      root: "form",
      interestingOnly: false,
    });
  });

  it("reports an unknown screenshot format as an input error", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    const call = browserScreenshot({
      provider: "tooltest",
      url: "https://example.test",
      format: "gif",
    });

    await expect(call).rejects.toBeInstanceOf(InvalidInputError);
    await expect(call).rejects.toThrow('Unsupported screenshot format: "gif"');
    expect(screenshot).not.toHaveBeenCalled();
  });

  it("reports a root selector that matches nothing as an input error", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    accessibilityTree.mockResolvedValue({ url: "https://example.test", tree: null });

    const call = browserAccessibility({
      provider: "tooltest",
      url: "https://example.test",
      root: "#missing",
    });

    await expect(call).rejects.toBeInstanceOf(InvalidInputError);
    await expect(call).rejects.toThrow(
      'root "#missing" matches no element on https://example.test. Pass another selector or leave root out to read the whole page.',
    );
  });

  it("does not blame the selector when interestingOnly may have dropped the root", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    accessibilityTree.mockResolvedValue({ url: "https://example.test", tree: null });

    await expect(
      browserAccessibility({
        provider: "tooltest",
        url: "https://example.test",
        root: "form",
        interestingOnly: true,
      }),
    ).rejects.toThrow(
      'root "form" gave no tree on https://example.test: it matches no element, or interestingOnly dropped that element, as it does a form. Leave interestingOnly out to read the whole subtree.',
    );
  });

  it("rejects an accessibility maxChars outside the accepted range", async () => {
    process.env.TOOLTEST_API_KEY = "test";

    await expect(
      browserAccessibility({ provider: "tooltest", url: "https://example.test", maxChars: 0 }),
    ).rejects.toThrow("maxChars must be an integer between 1 and 200000.");
    expect(accessibilityTree).not.toHaveBeenCalled();
  });
});

describe("browser WebMCP tools", () => {
  const search = {
    name: "search",
    description: "Search the shop.\u001B[31m Red\u2028line",
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
    annotations: { readOnly: true, untrustedContent: true, consequential: false },
  };

  it("lists each tool with its hints, description and input schema on single lines", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    webmcpTools.mockResolvedValueOnce({
      url: "https://shop.test",
      tools: [search, { name: "book", description: "", annotations: { consequential: true } }],
    });

    const result = await browserWebMcpTools({ provider: "tooltest", url: "https://shop.test" });

    expect(result.content[0]?.text).toBe(
      [
        "[provider=tooltest] https://shop.test: 2 WebMCP tools",
        "",
        "search (read-only, untrusted content)",
        "  Search the shop. [31m Red line",
        '  input: {"type":"object","properties":{"query":{"type":"string"}}}',
        "",
        "book (consequential)",
      ].join("\n"),
    );
    expect(result.details.tools).toHaveLength(2);
    expect(webmcpTools).toHaveBeenLastCalledWith("https://shop.test", { signal: undefined });
  });

  it("says when a page registers no tools", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    webmcpTools.mockResolvedValueOnce({ url: "https://plain.test", tools: [] });

    const result = await browserWebMcpTools({ provider: "tooltest", url: "https://plain.test" });

    expect(result.content[0]?.text).toBe(
      "[provider=tooltest] https://plain.test: no WebMCP tools. The page registered none once it loaded.",
    );
  });

  it("cuts a long listing between two tools and says how much went", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    webmcpTools.mockResolvedValueOnce({
      url: "https://shop.test",
      tools: [
        { name: "first", description: "a".repeat(40) },
        { name: "second", description: "b".repeat(40) },
      ],
    });

    const result = await browserWebMcpTools({
      provider: "tooltest",
      url: "https://shop.test",
      maxChars: 60,
    });

    expect(result.content[0]?.text).toBe(
      `[provider=tooltest] https://shop.test: 2 WebMCP tools\n\nfirst\n  ${"a".repeat(40)}\n\n[truncated 51 of 99 characters]`,
    );
    expect(result.details.contentLength).toBe(99);
  });

  it("returns a tool's answer without escape sequences or forged line breaks", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    const output = { content: [{ type: "text", text: "x" }] };
    webmcpCall.mockResolvedValueOnce({
      url: "https://shop.test",
      tool: "search",
      output,
      text: "head\u001B[31mred\u001B[0m\r\n\tindent\u2028line\u202Edrop 👩\u200D💻 می\u200Cخواهم",
    });

    const result = await browserWebMcpCall({
      provider: "tooltest",
      url: "https://shop.test",
      tool: "search",
      input: { query: "socks" },
    });

    expect(result.content[0]?.text).toBe(
      "[provider=tooltest] https://shop.test search:\n\nheadred\n\tindent linedrop 👩\u200D💻 می\u200Cخواهم",
    );
    expect(result.details).toEqual({
      url: "https://shop.test",
      provider: "tooltest",
      tool: "search",
      output,
      contentLength: 39,
    });
    expect(webmcpCall).toHaveBeenLastCalledWith("https://shop.test", {
      tool: "search",
      input: { query: "socks" },
      signal: undefined,
    });
  });

  it("cuts a long answer and marks an empty one", async () => {
    process.env.TOOLTEST_API_KEY = "test";
    webmcpCall
      .mockResolvedValueOnce({
        url: "https://shop.test",
        tool: "t",
        output: "",
        text: "0123456789",
      })
      .mockResolvedValueOnce({ url: "https://shop.test", tool: "t", output: "", text: "" });

    const long = await browserWebMcpCall({
      provider: "tooltest",
      url: "https://shop.test",
      tool: "t",
      maxChars: 4,
    });
    const empty = await browserWebMcpCall({
      provider: "tooltest",
      url: "https://shop.test",
      tool: "t",
    });

    expect(long.content[0]?.text).toBe(
      "[provider=tooltest] https://shop.test t:\n\n0123\n\n[truncated 6 of 10 characters]",
    );
    expect(empty.content[0]?.text).toBe(
      "[provider=tooltest] https://shop.test t:\n\n(the tool returned no text)",
    );
  });

  it.each([[[1]], [null], ["query"]])(
    "refuses input %j before opening a browser",
    async (input) => {
      process.env.TOOLTEST_API_KEY = "test";

      await expect(
        browserWebMcpCall({
          provider: "tooltest",
          url: "https://shop.test",
          tool: "search",
          input: input as unknown as Record<string, unknown>,
        }),
      ).rejects.toThrow(
        new InvalidInputError("input must be a JSON object of the tool's arguments."),
      );
      expect(webmcpCall).not.toHaveBeenCalled();
    },
  );
});

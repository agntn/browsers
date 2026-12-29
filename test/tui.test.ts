import stringWidth from "string-width";
import { describe, expect, it } from "vite-plus/test";
import {
  renderToolCall,
  renderToolResult,
  sanitizeTerminalText,
} from "../extensions/shared/tui.ts";

const plainTheme = {};

function controlCharacter(codePoint: number): string {
  return String.fromCodePoint(codePoint);
}

describe("shared browser tool TUI", () => {
  it("keeps call subjects bounded and safe for the terminal", () => {
    const escape = controlCharacter(0x1b);
    const bell = controlCharacter(0x07);
    const bidiOverride = controlCharacter(0x202e);
    const text = sanitizeTerminalText(
      `${escape}]8;;https://evil.test${bell}https://example.test${escape}]8;;${bell}${bidiOverride}${"x".repeat(200)}`,
    );

    expect(text.startsWith("https://example.test")).toBe(true);
    expect(text.endsWith("…")).toBe(true);
    expect(text).not.toContain(escape);
    expect(text).not.toContain("evil.test");
    expect(text).not.toContain(bidiOverride);
    expect(Array.from(text)).toHaveLength(72);
  });

  it("clips CJK, combining marks, and emoji by terminal width", () => {
    const cases = [
      { input: "界".repeat(20), expected: "界界界界…" },
      { input: "é".repeat(20), expected: "ééééééééé…" },
      { input: "👨‍👩‍👧‍👦".repeat(20), expected: "👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦…" },
    ];

    for (const { input, expected } of cases) {
      const clipped = sanitizeTerminalText(input, 10);
      expect(clipped).toBe(expected);
      expect(stringWidth(clipped)).toBeLessThanOrEqual(10);
    }
  });

  it("shows the scrape target and options without raw argument noise", () => {
    const line = renderToolCall({
      tool: "browsers_scrape",
      args: {
        url: "https://example.test/products",
        provider: "cloudflare",
        browser: "kitesurf",
        waitFor: "#catalog",
        maxChars: 50_000,
      },
      state: { executionStarted: true, isPartial: true },
      theme: plainTheme,
    });

    expect(line).toBe(
      "◌ 🌐 Browser Scrape https://example.test/products cloudflare · kitesurf · wait #catalog · 50,000 chars",
    );
  });

  it("maps both harness state contracts onto readable call status", () => {
    const call = { tool: "browsers_providers", args: {}, theme: plainTheme } as const;
    expect(renderToolCall({ ...call, state: undefined })).toBe("· 🔌 Browser Providers");
    expect(renderToolCall({ ...call, state: {} })).toBe("· 🔌 Browser Providers");
    expect(renderToolCall({ ...call, state: { isPartial: true, spinnerFrame: 2 } })).toBe(
      "⠹ 🔌 Browser Providers",
    );
    expect(renderToolCall({ ...call, state: { isPartial: false } })).toBe("✓ 🔌 Browser Providers");
  });

  it("summarizes provider and collection results in the collapsed row", () => {
    const providers = renderToolResult({
      tool: "browsers_providers",
      result: {
        content: [{ type: "text", text: "provider rows" }],
        details: {
          providers: [
            { name: "steel", configured: true },
            { name: "kernel", configured: false },
            { name: "playwright", configured: true },
          ],
        },
      },
      state: {},
      theme: plainTheme,
    });
    const links = renderToolResult({
      tool: "browsers_links",
      result: {
        content: [{ type: "text", text: "https://a.test\nhttps://b.test" }],
        details: { links: ["https://a.test", "https://b.test"] },
      },
      state: {},
      theme: plainTheme,
    });

    const linksPage = renderToolResult({
      tool: "browsers_links",
      result: {
        content: [{ type: "text", text: "https://a.test\nhttps://b.test" }],
        details: { links: ["https://a.test", "https://b.test"], total: 1200 },
      },
      state: {},
      theme: plainTheme,
    });

    expect(providers).toBe("✓ 2/3 configured (expand to view)");
    expect(links).toBe("✓ 2 links (expand to view)");
    expect(linksPage).toBe("✓ 2 of 1,200 links (expand to view)");
  });

  it("uses structured browser facts instead of repeating the output", () => {
    const crawl = renderToolResult({
      tool: "browsers_crawl",
      result: {
        content: [{ type: "text", text: "Crawled 3 pages.\nJob ID: job-1" }],
        details: { pages: 3, jobId: "job-1" },
      },
      state: {},
      theme: plainTheme,
    });
    const capabilities = renderToolResult({
      tool: "browsers_capabilities",
      result: {
        content: [{ type: "text", text: "capabilities" }],
        details: {
          provider: "playwright",
          capabilities: { scrape: true, screenshot: true, cdp: false },
        },
      },
      state: {},
      theme: plainTheme,
    });

    expect(crawl).toBe("✓ 3 pages · job job-1 (expand to view)");
    expect(capabilities).toBe("✓ playwright · 2/3 supported (expand to view)");
  });

  it("sanitizes hostile multiline output without losing meaningful layout", () => {
    const tab = controlCharacter(0x09);
    const c1Csi = controlCharacter(0x9b);
    const zwnj = controlCharacter(0x200c);
    const lineSeparator = controlCharacter(0x2028);
    const bidiOverride = controlCharacter(0x202e);
    const text = `row\r\n${tab}indented 👨‍👩‍👧‍👦 فارسی${zwnj}text\n${c1Csi}31mred${c1Csi}0m\n${bidiOverride}safe${lineSeparator}next`;

    const expanded = renderToolResult({
      tool: "browsers_links",
      result: {
        content: [{ type: "text", text }],
        details: { links: ["https://a.test", "https://b.test"] },
      },
      state: { expanded: true },
      theme: plainTheme,
    });

    expect(expanded).toBe(
      `✓ 2 links\n  row\n  ${tab}indented 👨‍👩‍👧‍👦 فارسی${zwnj}text\n  red\n   safe next`,
    );
    expect(expanded).not.toContain(c1Csi);
    expect(expanded).not.toContain(lineSeparator);
    expect(expanded).not.toContain(bidiOverride);
  });

  it("bounds expanded output and repairs malformed surrogates", () => {
    const malformed = "\uD800";
    const expanded = renderToolResult({
      tool: "browsers_scrape",
      result: { content: [{ type: "text", text: `${malformed}${"x".repeat(20_000)}` }] },
      state: { expanded: true },
      theme: plainTheme,
    });

    expect(expanded).toContain("�");
    expect(expanded).not.toContain(malformed);
    expect(expanded.endsWith("… output truncated")).toBe(true);
    expect(expanded.length).toBeLessThan(16_100);
  });

  it("puts a safe failure message in the result row", () => {
    const escape = controlCharacter(0x1b);
    const line = renderToolResult({
      tool: "browsers_scrape",
      result: { content: [{ type: "text", text: `Unknown${escape}[31m provider\nbad` }] },
      isError: true,
      state: {},
      theme: plainTheme,
    });

    expect(line).toBe("✗ Unknown provider (failed)");
  });
});

import oxfmt from "@agntn/ox/oxfmt";
import oxlint from "@agntn/ox/oxlint";
import { defineConfig } from "vite-plus";

const [severity, options] = oxlint.rules["typescript/prefer-readonly-parameter-types"];

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup.ts"],
  },
  fmt: { ...oxfmt, ignorePatterns: ["docs"] },
  /** Keep mutable public request types source-compatible while applying the shared policy elsewhere. */
  lint: {
    ...oxlint,
    rules: {
      ...oxlint.rules,
      "typescript/prefer-readonly-parameter-types": [
        severity,
        {
          ...options,
          allow: [
            ...options.allow,
            { from: "lib", name: "ErrorOptions" },
            {
              from: "file",
              name: [
                "BrowserProviderFactory",
                "BrowserSession",
                "CdpSocket",
                "ClientOptions",
                "CreateSessionOptions",
                "CrawlOptions",
                "ExtractOptions",
                "PdfOptions",
                "ProviderConfig",
                "ScrapeOptions",
                "ScreenshotOptions",
                "WebMcpPage",
                "WebSearchOptions",
              ],
            },
            {
              from: "package",
              name: ["Browser", "BrowserContext", "Frame", "Page"],
              package: "playwright",
            },
            {
              from: "package",
              name: ["Browser", "BrowserContext", "Frame", "Page"],
              package: "playwright-core",
            },
            {
              from: "package",
              name: "ToolDefinition",
              package: "@earendil-works/pi-coding-agent",
            },
          ],
        },
      ],
    },
    overrides: [
      {
        files: ["test/**"],
        rules: {
          "typescript/prefer-readonly-parameter-types": "off",
        },
      },
    ],
    ignorePatterns: ["docs"],
  },
});

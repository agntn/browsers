import { invokeTool } from "@agntn/tools";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { pdfTool, releaseTool, screenshotTool, sessionTool, webmcpCallTool } from "../src/tools";

const { controller, reason, write } = vi.hoisted(() => ({
  controller: new AbortController(),
  reason: new Error("cancelled while loading the provider"),
  write: vi.fn(),
}));

vi.mock("../src/providers/cloudflare", () => {
  controller.abort(reason);
  return {
    factory: () => ({
      name: () => "cloudflare",
      capabilities: () => ({ sessions: true, screenshot: true, statelessScreenshot: true }),
      createSession: write,
      releaseSession: write,
      screenshot: write,
      pdf: write,
      webmcpCall: write,
    }),
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it("skips cancelled writes when the provider loads but still releases the live caller's session", async () => {
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "account");
  const context = { signal: controller.signal };
  const provider = "cloudflare";
  const page = { provider, url: "https://example.test/" };
  const cancelled = Promise.allSettled([
    invokeTool(sessionTool, { provider }, context),
    invokeTool(releaseTool, { provider, sessionId: "keep" }, context),
    invokeTool(screenshotTool, page, context),
    invokeTool(pdfTool, { ...page, path: "page.pdf" }, context),
    invokeTool(webmcpCallTool, { ...page, tool: "submit" }, context),
  ]);
  const live = invokeTool(releaseTool, { provider, sessionId: "release" });

  await expect(live).resolves.toMatchObject({ details: { released: true } });
  expect(write).toHaveBeenCalledExactlyOnceWith("release");
  for (const result of await cancelled) {
    expect(result).toEqual({ status: "rejected", reason });
  }
});

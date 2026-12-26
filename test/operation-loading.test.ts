import { invokeTool } from "@agntn/tools";
import { expect, it, vi } from "vite-plus/test";
import { pdfTool, releaseTool, screenshotTool, sessionTool, webmcpCallTool } from "../src/tools";

const { controller, reason, write } = vi.hoisted(() => ({
  controller: new AbortController(),
  reason: new Error("caller left"),
  write: vi.fn(() => ({ text: "opened" })),
}));

vi.mock("../src/tool-operations", () => {
  controller.abort(reason);
  return {
    browserSession: write,
    releaseBrowserSession: write,
    browserScreenshot: write,
    browserPdf: write,
    browserWebMcpCall: write,
  };
});

it("runs only the uncancelled write after a shared first import", async () => {
  const context = { signal: controller.signal };
  const page = { url: "https://example.test/" };
  const cancelled = Promise.allSettled([
    invokeTool(sessionTool, {}, context),
    invokeTool(releaseTool, { sessionId: "old" }, context),
    invokeTool(screenshotTool, page, context),
    invokeTool(pdfTool, { ...page, path: "page.pdf" }, context),
    invokeTool(webmcpCallTool, { ...page, tool: "submit" }, context),
  ]);
  const signal = new AbortController().signal;
  const live = invokeTool(sessionTool, { region: "eu-west-1" }, { signal });

  await expect(live).resolves.toEqual({ text: "opened" });
  for (const result of await cancelled) {
    expect(result).toEqual({ status: "rejected", reason });
  }
  expect(write).toHaveBeenCalledExactlyOnceWith({ region: "eu-west-1" }, { signal });
});

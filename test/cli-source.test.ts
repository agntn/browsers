import { spawnSync } from "node:child_process";
import {
  cpSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import { browserToolNames } from "../src/tool-contract.ts";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const bin = join(repoRoot, "dist/cli.mjs");
const hook = fileURLToPath(new URL("./record-loads.mjs", import.meta.url));
const sourceRoot = pathToFileURL(join(repoRoot, "src/")).href;
/** The chunk `dist/cli.mjs` imports for `mcp` when it keeps the bundle. */
const bundledCommand = pathToFileURL(join(repoRoot, "dist/_chunks/mcp.mjs")).href;
/** `--no-strip-types` turns stripping off, in `NODE_OPTIONS` too; the bin keeps the bundle there. */
const stripsTypes = Boolean(process.features.typescript);

interface Run {
  status: number | null;
  stderr: string;
  loaded: string[];
}

/**
 * Runs plain Node, without tsx, under the load hook and reads back every module it loaded.
 *
 * @param args - Node arguments after the hook import.
 * @param env - Extra environment; `BROWSERS_DIST` from the parent is dropped first.
 * @returns {Run} Exit status, stderr and the recorded module URLs.
 */
function run(args: readonly string[], env: Record<string, string> = {}): Run {
  const { BROWSERS_DIST: _inherited, ...environment } = process.env;
  const child = spawnSync(process.execPath, ["--import", hook, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...environment, ...env },
    input: "",
    timeout: 60_000,
  });
  const line = child.stderr.split("\n").find((entry) => entry.startsWith("@loaded "));
  if (!line) throw new Error(`no @loaded line on stderr:\n${child.stderr}`);
  return {
    status: child.status,
    stderr: child.stderr,
    loaded: JSON.parse(line.slice("@loaded ".length)) as string[],
  };
}

describe("source under plain Node", () => {
  it.skipIf(!stripsTypes)("every module in src imports without a loader", () => {
    const modules = globSync("src/**/*.ts", { cwd: repoRoot }).filter(
      (file) => file !== join("src", "cli.ts"),
    );
    const script = modules
      .map((file) => `await import(${JSON.stringify(pathToFileURL(join(repoRoot, file)).href)});`)
      .join("\n");
    const result = run(["--input-type=module", "-e", script]);

    expect(result.stderr).not.toMatch(/ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED/);
    expect(result.status).toBe(0);
    expect(modules.length).toBeGreaterThan(0);
  });
});

describe("browsers mcp from the built bin", () => {
  it.each(["0", "1"])(
    "keeps MCP 2026 after a bare roots notification (BROWSERS_DIST=%s)",
    (dist) => {
      const params = {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
        },
      };
      const input = [
        { id: 1, method: "server/discover", params },
        { method: "notifications/roots/list_changed", params: {} },
        { id: 2, method: "tools/list", params },
      ]
        .map((message) => JSON.stringify({ jsonrpc: "2.0", ...message }))
        .join("\n");
      const child = spawnSync(process.execPath, [bin, "mcp"], {
        encoding: "utf8",
        env: { ...process.env, BROWSERS_DIST: dist },
        input: `${input}\n`,
        timeout: 60_000,
      });

      expect(child.status, child.stderr).toBe(0);
      const replies = new Map<number, unknown>();
      for (const line of child.stdout.trim().split("\n")) {
        const { id, result } = JSON.parse(line) as { id: number; result: unknown };
        replies.set(id, result);
      }
      expect(replies.get(1)).toMatchObject({ resultType: "complete" });
      expect(replies.get(2)).toMatchObject({
        resultType: "complete",
        tools: browserToolNames.map((name) => ({ name })),
      });
    },
  );

  it.skipIf(!stripsTypes)("runs the live source in a checkout", () => {
    const live = run([bin, "mcp"]);

    expect(live.status).toBe(0);
    expect(live.loaded).toContain(`${sourceRoot}mcp.ts`);
    expect(live.loaded).not.toContain(bundledCommand);
  });

  it.each([
    { name: "under BROWSERS_DIST=1", args: [bin, "mcp"], env: { BROWSERS_DIST: "1" } },
    {
      name: "on a Node that does not strip types",
      args: ["--no-experimental-strip-types", bin, "mcp"],
      env: {},
    },
  ])("keeps the bundle $name", ({ args, env }) => {
    const bundled = run(args, env);

    expect(bundled.status).toBe(0);
    expect(bundled.loaded).toContain(bundledCommand);
    expect(bundled.loaded.filter((url) => url.startsWith(sourceRoot))).toEqual([]);
  });

  it("keeps the bundle when the package sits under node_modules", () => {
    const cache = join(repoRoot, "node_modules/.cache");
    mkdirSync(cache, { recursive: true });
    const copy = mkdtempSync(join(cache, "browsers-cli-"));
    try {
      for (const entry of ["dist", "src", "package.json"]) {
        cpSync(join(repoRoot, entry), join(copy, entry), { recursive: true });
      }
      const result = run([join(copy, "dist/cli.mjs"), "mcp"]);
      const copiedSource = pathToFileURL(join(copy, "src/")).href;

      expect(result.status).toBe(0);
      expect(result.loaded).toContain(pathToFileURL(join(copy, "dist/_chunks/mcp.mjs")).href);
      expect(result.loaded.filter((url) => url.startsWith(copiedSource))).toEqual([]);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  it.skipIf(!stripsTypes)("runs the source in a checkout with runtime dependencies only", () => {
    const copy = mkdtempSync(join(tmpdir(), "browsers-prod-"));
    try {
      for (const entry of ["dist", "src", "package.json"]) {
        cpSync(join(repoRoot, entry), join(copy, entry), { recursive: true });
      }
      const manifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
        dependencies?: Record<string, string>;
      };
      const dependencies = Object.keys(manifest.dependencies ?? {});
      for (const name of dependencies) {
        mkdirSync(join(copy, "node_modules", name, ".."), { recursive: true });
        symlinkSync(join(repoRoot, "node_modules", name), join(copy, "node_modules", name));
      }
      const result = run([join(copy, "dist/cli.mjs"), "mcp"]);
      const copiedSource = pathToFileURL(join(copy, "src/")).href;

      expect(result.status).toBe(0);
      expect(result.loaded).toContain(`${copiedSource}mcp.ts`);
      expect(result.loaded).not.toContain(pathToFileURL(join(copy, "dist/_chunks/mcp.mjs")).href);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});

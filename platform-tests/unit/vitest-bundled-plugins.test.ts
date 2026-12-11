/**
 * Guards against the two synchronous event-loop blockers in platform-tests that
 * starve Vitest 3's 60 s `onTaskUpdate` worker RPC timer and fail teardown with
 * exit 1 after every test passes (T-1204):
 *
 * 1. Bundled extensions loaded through `loadPlayerOnePlugins` via jiti instead
 *    of pre-registered Vitest modules (`helpers/vitest-bundled-plugins.ts`).
 * 2. Synchronous `execFileSync("bash", ...check-landing.sh...)` calls in
 *    `unit/check-landing.test.ts`.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { resolveVitestBundledPluginModule } from "../../runtime/src/plugins/vitest-source-plugin-load.js";
import { useVitestBundledPlugins } from "../helpers/vitest-bundled-plugins.js";

useVitestBundledPlugins(["openai-codex"]);

describe("useVitestBundledPlugins (T-1204)", () => {
  it("resolves registered bundled extensions from globalThis without jiti, even after vi.resetModules()", async () => {
    const source = fileURLToPath(new URL("../../runtime/extensions/openai-codex/index.ts", import.meta.url));
    const beforeReset = resolveVitestBundledPluginModule(source);
    expect(beforeReset).toBeDefined();

    vi.resetModules();
    const { resolveVitestBundledPluginModule: resolveFresh } = await import(
      "../../runtime/src/plugins/vitest-source-plugin-load.js"
    );
    expect(resolveFresh(source)).toBe(beforeReset);
  });
});

describe("check-landing.test.ts keeps check-landing.sh invocations async (T-1204)", () => {
  it("never runs scripts/check-landing.sh through synchronous execFileSync", () => {
    const testPath = fileURLToPath(new URL("./check-landing.test.ts", import.meta.url));
    const source = readFileSync(testPath, "utf8");
    expect(source).not.toMatch(/\bexecFileSync\(\s*["']bash["']\s*,\s*\[[^\]]*(?:SCRIPT|check-landing\.sh)/);
  });
});

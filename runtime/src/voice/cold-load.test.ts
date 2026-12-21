import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";

/**
 * Cold-load smoke for modules that previously threw ESM TDZ ReferenceErrors
 * when imported first in a fresh process:
 *
 * - `voice/gateway-install.ts` and `agents/subagent-spawn.ts` tripped
 *   `SUBAGENT_SPAWN_MODES` before initialization via `sessions-spawn-tool.ts`.
 * - `voice/tool/voice-tool.ts` and `sessions/session-subtree.ts` tripped
 *   `MAX_SUBTREE_DEPTH` before initialization via `subagents-tool.ts`, and
 *   `voice/tool/voice-tool.ts` then tripped `readArcTeamEntryFromStore` before
 *   initialization via module-scope `DEFAULT_DEPS` in `start-harness.ts`.
 *
 * Each case runs in a fresh Node ESM process (`node --import tsx`) so the
 * Vitest worker's already-loaded module graph cannot mask load-order cycles.
 */

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const RUNTIME_ROOT = resolve(HERE, "..", "..");
const TSX_IMPORT = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

const COLD_LOAD_TIMEOUT_MS = scaleTestTimeout(45_000);
const TEST_TIMEOUT_MS = scaleTestTimeout(50_000);

async function coldLoadModule(relativePath: string): Promise<void> {
  const targetUrl = pathToFileURL(resolve(RUNTIME_ROOT, relativePath)).href;
  await execFileAsync(
    process.execPath,
    ["--import", TSX_IMPORT, "--input-type=module", "-e", `await import(${JSON.stringify(targetUrl)});`],
    {
      cwd: RUNTIME_ROOT,
      timeout: COLD_LOAD_TIMEOUT_MS,
    },
  );
}

describe("voice and subagent cold-load smoke", () => {
  for (const mod of [
    "src/voice/gateway-install.ts",
    "src/voice/tool/voice-tool.ts",
    "src/agents/subagent-spawn.ts",
    "src/sessions/session-subtree.ts",
  ]) {
    it(
      `loads ${mod} first in a fresh ESM process without TDZ errors`,
      async () => {
        await expect(coldLoadModule(mod)).resolves.toBeUndefined();
      },
      TEST_TIMEOUT_MS,
    );
  }
});

// The auth single-store auto-detects ON from the machine's real ~/.1p store, so
// a temp agentDir's profiles would never resolve. Set before the first path
// resolution: module scope, above the imports.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { takeBusiestLoopHolderSinceLastRead } from "../infra/loop-holders.js";
import { mediaKindOrder } from "../media-understanding/media-kind.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensuredAuthProfileStoreLoadCount,
  isAuthProfileStoreReadScopeOpen,
  saveAuthProfileStore,
} from "./auth-profiles/store.js";
import "./test-helpers/fast-core-tools.js";
import { createPlayerOneTools } from "./player-one-tools.js";
import { resolveImageModelConfigForTool } from "./tools/image-tool.js";
import { pdfReadingKindOrder } from "./tools/pdf-kind.js";

async function withTempAgentDir<T>(prefix: string, run: (agentDir: string) => Promise<T>): Promise<T> {
  const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await run(agentDir);
  } finally {
    await fs.rm(agentDir, { recursive: true, force: true });
  }
}

const CFG: PlayerOneConfig = { agents: { defaults: { model: { primary: "openai/gpt-5-mini" } } } };

afterEach(() => {
  vi.restoreAllMocks();
  clearRuntimeAuthProfileStoreSnapshots();
  takeBusiestLoopHolderSinceLastRead();
});

describe("Step 1 tool-build read scope and provider memoization", () => {
  it("memoizes provider checks and loads the auth store once inside pdfReadingKindOrder", async () => {
    await withTempAgentDir("pdf-kind-perf-", async (agentDir) => {
      saveAuthProfileStore(
        {
          version: 1,
          profiles: { "openai:default": { type: "api_key", provider: "openai", key: "fixture-openai-key" } }, // secret-scan-ok: inert fixture
        },
        agentDir,
      );

      // Counting blockOf must run at most once per unique provider, not once per row (~200 rows).
      const counts = new Map<string, number>();
      const orderWithCustomBlock = pdfReadingKindOrder({
        cfg: CFG,
        agentDir,
        blockOf: (provider) => {
          counts.set(provider, (counts.get(provider) ?? 0) + 1);
          return provider === "openai" ? undefined : "not-connected";
        },
      });
      const totalRows =
        orderWithCustomBlock.routable.length +
        orderWithCustomBlock.notRoutable.length +
        orderWithCustomBlock.off.length;
      expect(totalRows).toBeGreaterThan(counts.size);
      for (const [provider, calls] of counts) {
        expect(calls, `pdfReadingKindOrder called blockOf(${provider}) ${calls} times`).toBe(1);
      }

      // Default blockOf opens a read scope so ensureAuthProfileStore loads the agentDir store once, not per row.
      const loadsBefore = ensuredAuthProfileStoreLoadCount();
      const order = pdfReadingKindOrder({ cfg: CFG, agentDir });
      const loadsDelta = ensuredAuthProfileStoreLoadCount() - loadsBefore;
      expect(order.candidates.some((row) => row.provider === "openai")).toBe(true);
      expect(loadsDelta).toBeLessThanOrEqual(2);
      expect(isAuthProfileStoreReadScopeOpen()).toBe(false);
    });
  });

  it("memoizes provider checks and loads the auth store once inside mediaKindOrder", async () => {
    await withTempAgentDir("media-kind-perf-", async (agentDir) => {
      saveAuthProfileStore(
        {
          version: 1,
          profiles: { "openai:default": { type: "api_key", provider: "openai", key: "fixture-openai-key" } }, // secret-scan-ok: inert fixture
        },
        agentDir,
      );

      const counts = new Map<string, number>();
      const orderWithCustomBlock = mediaKindOrder("image-description", {
        cfg: CFG,
        agentDir,
        blockOf: (provider) => {
          counts.set(provider, (counts.get(provider) ?? 0) + 1);
          return provider === "openai" ? undefined : "not-connected";
        },
      });
      const totalRows =
        orderWithCustomBlock.routable.length +
        orderWithCustomBlock.notRoutable.length +
        orderWithCustomBlock.off.length;
      expect(totalRows).toBeGreaterThan(counts.size);
      for (const [provider, calls] of counts) {
        expect(calls, `mediaKindOrder called blockOf(${provider}) ${calls} times`).toBe(1);
      }

      const loadsBefore = ensuredAuthProfileStoreLoadCount();
      const order = mediaKindOrder("image-description", { cfg: CFG, agentDir });
      const loadsDelta = ensuredAuthProfileStoreLoadCount() - loadsBefore;
      expect(order.candidates.some((row) => row.provider === "openai")).toBe(true);
      expect(loadsDelta).toBeLessThanOrEqual(2);
      expect(isAuthProfileStoreReadScopeOpen()).toBe(false);
    });
  });

  it("scopes auth-store reads across createPlayerOneTools and keeps agents isolated", async () => {
    await withTempAgentDir("tools-agent-a-", async (agentADir) => {
      await withTempAgentDir("tools-agent-b-", async (agentBDir) => {
        saveAuthProfileStore(
          {
            version: 1,
            profiles: { "openai:default": { type: "api_key", provider: "openai", key: "fixture-agent-a-key" } }, // secret-scan-ok: inert fixture
          },
          agentADir,
        );
        saveAuthProfileStore({ version: 1, profiles: {} }, agentBDir);

        const loadsBefore = ensuredAuthProfileStoreLoadCount();
        const toolsA = createPlayerOneTools({
          config: CFG,
          agentDir: agentADir,
          agentSessionKey: "agent:alpha:main",
        });
        const loadsDelta = ensuredAuthProfileStoreLoadCount() - loadsBefore;
        expect(isAuthProfileStoreReadScopeOpen()).toBe(false);
        expect(toolsA.some((tool) => tool.name === "oc_pdf")).toBe(true);
        expect(toolsA.some((tool) => tool.name === "oc_image")).toBe(true);
        // One scoped load for agentADir (plus at most one for any secondary default-dir lookup if present).
        expect(loadsDelta).toBeLessThanOrEqual(2);

        // Agent B has no credentials: nothing from Agent A's read scope or local provider memo may cross over.
        const toolsB = createPlayerOneTools({
          config: CFG,
          agentDir: agentBDir,
          agentSessionKey: "agent:beta:main",
        });
        expect(isAuthProfileStoreReadScopeOpen()).toBe(false);
        expect(toolsB.some((tool) => tool.name === "oc_pdf")).toBe(false);
        expect(
          toolsB.some((tool) => tool.name === "oc_image"),
          `unexpected oc_image for agentB: ${JSON.stringify(resolveImageModelConfigForTool({ cfg: CFG, agentDir: agentBDir }))}`,
        ).toBe(false);

        // Clearing Agent A's store between calls must take effect immediately on the next call.
        saveAuthProfileStore({ version: 1, profiles: {} }, agentADir);
        const toolsAAfter = createPlayerOneTools({
          config: CFG,
          agentDir: agentADir,
          agentSessionKey: "agent:alpha:main",
        });
        expect(toolsAAfter.some((tool) => tool.name === "oc_pdf")).toBe(false);
        expect(toolsAAfter.some((tool) => tool.name === "oc_image")).toBe(false);
      });
    });
  });

  it("attributes createPlayerOneTools synchronous time to tools:create-player-one", async () => {
    await withTempAgentDir("tools-loop-holder-", async (agentDir) => {
      saveAuthProfileStore({ version: 1, profiles: {} }, agentDir);
      takeBusiestLoopHolderSinceLastRead();

      let tick = 10_000;
      vi.spyOn(Date, "now").mockImplementation(() => {
        tick += 5;
        return tick;
      });

      createPlayerOneTools({ config: CFG, agentDir });
      const busiest = takeBusiestLoopHolderSinceLastRead();
      expect(busiest?.name).toBe("tools:create-player-one");
      expect(busiest?.holds).toBe(1);
      expect(busiest?.ms).toBeGreaterThanOrEqual(5);
    });
  });
});

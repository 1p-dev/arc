// The auth single-store auto-detects ON from the dev box's real
// ~/.1p auth-profiles.json, so a test using a temp agentDir silently
// reads and writes the canonical HOME store: seeded profiles never resolve and
// the real store accumulates leaks. The decision is memoised per process, so
// this must run before the first path resolution -- module scope, above the
// imports.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import fs from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { resolvePlayerOneCodingAgentDir } from "./agent-paths.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import { installModelsConfigTestHooks, withModelsTempHome as withTempHome } from "./models-config.e2e-harness.js";
import { ensurePlayerOneModelsJson } from "./models-config.js";
import { readGeneratedModelsJson } from "./models-config.test-utils.js";

installModelsConfigTestHooks();

type ModelEntry = {
  id: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
};

type ModelsJson = {
  providers: Record<string, { models?: ModelEntry[] }>;
};

const MINIMAX_MODEL_ID = "MiniMax-M2.7";
const MINIMAX_TEST_KEY = "sk-minimax-test"; // secret-scan-ok: inert fixture

const baseMinimaxProvider = {
  baseUrl: "https://api.minimax.io/anthropic",
  api: "anthropic-messages",
} as const;

// MiniMax connected through the credential store, the only connection a
// provider has (plan one-provider-connection, phase 7): the built-in catalog
// rows merge in only for a connected provider.
async function withMinimaxConnection(run: () => Promise<void>) {
  const agentDir = resolvePlayerOneCodingAgentDir();
  await fs.mkdir(agentDir, { recursive: true });
  saveAuthProfileStore(
    { version: 1, profiles: { "minimax:default": { type: "api_key", provider: "minimax", key: MINIMAX_TEST_KEY } } },
    agentDir,
  );
  await run();
}

async function generateAndReadMinimaxModel(cfg: PlayerOneConfig): Promise<ModelEntry | undefined> {
  await ensurePlayerOneModelsJson(cfg);
  const parsed = await readGeneratedModelsJson<ModelsJson>();
  return parsed.providers.minimax?.models?.find((model) => model.id === MINIMAX_MODEL_ID);
}

describe("models-config: explicit reasoning override", () => {
  it("preserves user reasoning:false when built-in catalog has reasoning:true (MiniMax-M2.7)", async () => {
    // MiniMax-M2.7 has reasoning:true in the built-in catalog.
    // User explicitly sets reasoning:false to avoid message-ordering conflicts.
    await withTempHome(async () => {
      await withMinimaxConnection(async () => {
        const cfg: PlayerOneConfig = {
          models: {
            providers: {
              minimax: {
                ...baseMinimaxProvider,
                models: [
                  {
                    id: MINIMAX_MODEL_ID,
                    name: "MiniMax M2.7",
                    reasoning: false, // explicit override: user wants to disable reasoning
                    input: ["text"],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: 1000000,
                    maxTokens: 8192,
                  },
                ],
              },
            },
          },
        };

        const m25 = await generateAndReadMinimaxModel(cfg);
        expect(m25).toBeDefined();
        // Must honour the explicit false — built-in true must NOT win.
        expect(m25?.reasoning).toBe(false);
      });
    });
  });

  it("falls back to built-in reasoning:true when user omits the field (MiniMax-M2.7)", async () => {
    // When the user does not set reasoning at all, the built-in catalog value
    // (true for MiniMax-M2.7) should be used so the model works out of the box.
    await withTempHome(async () => {
      await withMinimaxConnection(async () => {
        // Omit 'reasoning' to simulate a user config that doesn't set it.
        const modelWithoutReasoning = {
          id: MINIMAX_MODEL_ID,
          name: "MiniMax M2.7",
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 1_000_000,
          maxTokens: 8192,
        };
        const cfg: PlayerOneConfig = {
          models: {
            providers: {
              minimax: {
                ...baseMinimaxProvider,
                // @ts-expect-error Intentional: emulate user config omitting reasoning.
                models: [modelWithoutReasoning],
              },
            },
          },
        };

        const m25 = await generateAndReadMinimaxModel(cfg);
        expect(m25).toBeDefined();
        // Built-in catalog has reasoning:true — should be applied as default.
        expect(m25?.reasoning).toBe(true);
      });
    });
  });
});

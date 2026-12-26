/**
 * A sandboxed session's walk rewords a failed run's error, so no account id is read there. The error still ends the
 * walk on the account a person picked, also when the account store can't be read as it is reworded.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import { EXTENSION_STATE_UNREADABLE_ERROR_CODE } from "./auth-profiles/extension-ready.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { FailoverError } from "./failover-error.js";
import { isModelFallbackFailureError } from "./model-fallback-failure.js";
import { runWithModelFallback } from "./model-fallback.js";
import { makeModelFallbackCfg, resetModelFallbackFixture } from "./test-helpers/model-fallback-config-fixture.js";

const storeRead = vi.hoisted(() => ({ fails: false, failed: 0 }));
vi.mock("./auth-profiles/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles/store.js")>();
  return {
    ...actual,
    loadAuthProfileStoreForRuntime: (...args: Parameters<typeof actual.loadAuthProfileStoreForRuntime>) => {
      if (storeRead.fails) {
        storeRead.failed += 1;
        throw new Error("the account store can't be read");
      }
      return actual.loadAuthProfileStoreForRuntime(...args);
    },
  };
});

const PICK = "anthropic:sam-example.org";
const OTHER = "openai:key";

function accounts(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [PICK]: { type: "api_key", provider: "anthropic", key: "sk-ant" }, // secret-scan-ok: test fixture
      [OTHER]: { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok: test fixture
    },
    accountPlace: { [PICK]: "routable", [OTHER]: "routable" },
  };
}

describe("a sandboxed session's turn on a picked account whose extension can't be read", () => {
  beforeEach(() => {
    storeRead.fails = false;
    storeRead.failed = 0;
  });
  afterEach(() => {
    resetModelFallbackFixture();
  });

  it.each([{ storeUnreadable: false }, { storeUnreadable: true }])(
    "ends on the pick and names no account (the account store unreadable by then: $storeUnreadable)",
    async ({ storeUnreadable }) => {
      const asked: string[] = [];
      const failure = await withStateDirEnv("sandboxed-pick-hold-", async ({ stateDir }) => {
        const agentDir = path.join(stateDir, "agent");
        fs.mkdirSync(agentDir, { recursive: true });
        saveAuthProfileStore(accounts(), agentDir);
        return runWithModelFallback({
          cfg: makeModelFallbackCfg({
            agents: { defaults: { model: { primary: "anthropic/claude-opus-5" } } },
          } as never),
          provider: "anthropic",
          model: "claude-opus-5",
          agentDir,
          pickedProfileId: PICK,
          fallbacksOverride: ["openai/gpt-4.1-mini"],
          turnContext: { outside: false, unattended: false },
          sandboxed: true,
          run: async (provider, model) => {
            asked.push(`${provider}/${model}`);
            if (provider !== "anthropic") {
              return "answered";
            }
            storeRead.fails = storeUnreadable;
            throw new FailoverError(`${PICK} can't run`, {
              reason: "no_usable_account",
              code: EXTENSION_STATE_UNREADABLE_ERROR_CODE,
              provider,
              model,
              profileId: PICK,
            });
          },
        }).then(
          () => undefined,
          (error: unknown) => error,
        );
      });

      expect(asked).toEqual(["anthropic/claude-opus-5"]);
      expect(storeRead.failed > 0).toBe(storeUnreadable);
      if (!isModelFallbackFailureError(failure)) {
        throw new Error(`the walk did not end on the pick: ${String(failure)}`);
      }
      expect(failure.attempts).toMatchObject([
        { code: EXTENSION_STATE_UNREADABLE_ERROR_CODE, reason: "no_usable_account" },
      ]);
      expect(failure.attempts[0]?.error).toMatch(/^anthropic:acct-[0-9a-f]{10} can't run$/u);
      expect(`${failure.message}\n${failure.presentation.message}`).not.toContain("sam-example.org");
    },
  );
});

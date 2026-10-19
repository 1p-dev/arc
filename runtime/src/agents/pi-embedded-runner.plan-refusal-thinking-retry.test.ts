import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearModelAccountRefusals } from "../canon/model-account-refusal.js";
import {
  buildAssistant,
  installRefusingFetch,
  loadEmbeddedRunner,
  makeAttempt,
  makeConfig,
  resetHarnessMocks,
  runEmbeddedAttemptMock,
  runEmbeddedPiAgentInline,
  withAgentWorkspace,
  writeAuthStore,
} from "./test-helpers/embedded-rotation-harness.js";

/**
 * A model refused by the account's plan is asked of each account once (#70).
 *
 * The refusal names its own cause, and the cause is the plan, not the thinking
 * level. It still says "not supported", which the thinking-level fallback read
 * as a rejected level: the same account was asked again with thinking off and
 * gave the same answer before the walk moved on. A request the provider could
 * not accept as shaped, or one no classifier placed, keeps that retry.
 */

/** A provider's refusal, word for word. */
const PLAN_REFUSAL = "The 'gpt-6-sol' model is not supported when using Codex with a ChatGPT account.";
/** Classified `format`, and says the level is not supported. */
const FORMAT_REJECTION = "Invalid request format: reasoning effort 'high' is not supported for this model.";
/** No classifier places it, so the dispatch seam calls it `unknown`. */
const UNCLASSIFIED_REJECTION = '400 think value "high" is not supported for this model';

type Dispatch = { profile?: string; thinking?: string };

const originalFetch = globalThis.fetch;

beforeAll(async () => {
  await loadEmbeddedRunner();
});

beforeEach(() => {
  resetHarnessMocks();
  clearModelAccountRefusals();
  globalThis.fetch = installRefusingFetch();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelAccountRefusals();
});

function recordDispatch(params: unknown, seen: Dispatch[]): void {
  const { authProfileId, thinkLevel } = params as { authProfileId?: string; thinkLevel?: string };
  seen.push({ profile: authProfileId, thinking: thinkLevel });
}

/** Every dispatch fails the same way, on the stage the case names. */
function failEveryDispatch(stage: "assistant" | "prompt", message: string, seen: Dispatch[]): void {
  runEmbeddedAttemptMock.mockImplementation(async (params) => {
    recordDispatch(params, seen);
    return stage === "prompt"
      ? makeAttempt({ promptError: new Error(message) })
      : makeAttempt({ lastAssistant: buildAssistant({ stopReason: "error", errorMessage: message }) });
  });
}

/** The first dispatch fails as given; any later one answers. */
function failFirstDispatch(stage: "assistant" | "prompt", message: string, seen: Dispatch[]): void {
  runEmbeddedAttemptMock.mockImplementation(async (params) => {
    recordDispatch(params, seen);
    if (seen.length > 1) {
      return makeAttempt({
        assistantTexts: ["ok"],
        lastAssistant: buildAssistant({ stopReason: "stop", content: [{ type: "text", text: "ok" }] }),
      });
    }
    return stage === "prompt"
      ? makeAttempt({ promptError: new Error(message) })
      : makeAttempt({ lastAssistant: buildAssistant({ stopReason: "error", errorMessage: message }) });
  });
}

/**
 * The harness's p1 alone. A prompt-stage failure rotates to a sibling account
 * before the thinking fallback is consulted, so a case about the same-account
 * retry on that stage needs an account with no sibling.
 */
async function writeSingleAccountStore(agentDir: string): Promise<void> {
  await fs.writeFile(
    path.join(agentDir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: { "openai:p1": { type: "api_key", provider: "openai", key: "sk-one" } },
      usageStats: { "openai:p1": { lastUsed: 1 } },
    }),
  );
}

/** One turn on openai/mock-1 at thinking=high, across the harness's two accounts unless told otherwise. */
async function runHighThinkingTurn(runId: string, accounts: "two" | "one" = "two"): Promise<void> {
  await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
    if (accounts === "one") {
      await writeSingleAccountStore(agentDir);
    } else {
      await writeAuthStore(agentDir);
    }
    await runEmbeddedPiAgentInline({
      sessionId: "session:test",
      sessionKey: `agent:main:${runId}`,
      sessionFile: path.join(workspaceDir, "session.jsonl"),
      workspaceDir,
      agentDir,
      config: makeConfig(),
      prompt: "hello",
      provider: "openai",
      model: "mock-1",
      authProfileId: "openai:p1",
      authProfileIdSource: "auto",
      thinkLevel: "high",
      timeoutMs: 5_000,
      runId,
    }).catch(() => undefined);
  });
}

describe("a plan refusal is not retried with thinking off (#70)", () => {
  it("asks each account once when the refusal arrives as the assistant's error", async () => {
    const seen: Dispatch[] = [];
    failEveryDispatch("assistant", PLAN_REFUSAL, seen);

    await runHighThinkingTurn("run-plan-refusal-assistant");

    expect(seen).toEqual([
      { profile: "openai:p1", thinking: "high" },
      { profile: "openai:p2", thinking: "high" },
    ]);
  });

  it("asks each account once when the refusal arrives as a prompt error", async () => {
    const seen: Dispatch[] = [];
    failEveryDispatch("prompt", PLAN_REFUSAL, seen);

    await runHighThinkingTurn("run-plan-refusal-prompt");

    expect(seen).toEqual([
      { profile: "openai:p1", thinking: "high" },
      { profile: "openai:p2", thinking: "high" },
    ]);
  });
});

describe("a rejected thinking level is still retried with thinking off", () => {
  it("retries a format error on the same account with thinking off", async () => {
    const seen: Dispatch[] = [];
    failFirstDispatch("assistant", FORMAT_REJECTION, seen);

    await runHighThinkingTurn("run-format-rejection");

    expect(seen).toEqual([
      { profile: "openai:p1", thinking: "high" },
      { profile: "openai:p1", thinking: "off" },
    ]);
  });

  it("retries an unclassified prompt rejection on the same account with thinking off", async () => {
    const seen: Dispatch[] = [];
    failFirstDispatch("prompt", UNCLASSIFIED_REJECTION, seen);

    await runHighThinkingTurn("run-unclassified-rejection", "one");

    expect(seen).toEqual([
      { profile: "openai:p1", thinking: "high" },
      { profile: "openai:p1", thinking: "off" },
    ]);
  });
});

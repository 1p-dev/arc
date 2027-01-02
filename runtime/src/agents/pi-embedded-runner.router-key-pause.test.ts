import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import {
  buildAssistant,
  loadEmbeddedRunner,
  makeAttempt,
  resetHarnessMocks,
  runEmbeddedAttemptMock,
  runEmbeddedPiAgentInline,
  seedLegacyModelRouting,
  withAgentWorkspace,
} from "./test-helpers/embedded-rotation-harness.js";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const MODEL = "mock-1";
const FALLBACK = "openai:p1";
/** A router key at its spend cap, as the router words it: a reset so far off that Arc rests the key 31 days. */
const CAP_REFUSAL =
  '429 {"error":{"type":"rate_limit_error","code":"rate_limit_exceeded","message":"API key subscription quota exhausted: \\"cap\\" 100% of $1. Quota resets at 2311-01-01T00:00:00Z."}}';

type Stats = {
  usageCooldownUntil?: number;
  usageCooldownReason?: string;
  usageCooldownStartedAt?: number;
  lastFailureAt?: number;
};
/** Who starts the turn: the owner unless said otherwise. */
type Turn = { unattended?: boolean; contact?: boolean };
type Chat = {
  /** One message: the walk and the real run loop, on the accounts as the disk holds them. Returns what is read. */
  say: (over?: Turn) => Promise<string>;
  stats: () => Promise<Stats | undefined>;
};

let runWithModelFallback: typeof import("./model-fallback.js").runWithModelFallback;
let failures: typeof import("./model-fallback-failure.js");

beforeAll(async () => {
  await loadEmbeddedRunner();
  ({ runWithModelFallback } = await import("./model-fallback.js"));
  failures = await import("./model-fallback-failure.js");
});
beforeEach(() => resetHarnessMocks());
afterEach(() => resetHarnessMocks());

async function withPausedKey(
  account: { provider?: string; stats: Stats; off?: true; fallback?: true },
  check: (chat: Chat) => Promise<void>,
): Promise<void> {
  const provider = account.provider ?? "cliproxy";
  const id = `${provider}:default`;
  await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
    const storePath = path.join(agentDir, "auth-profiles.json");
    await fs.writeFile(
      storePath,
      JSON.stringify({
        version: 1,
        profiles: {
          [id]: { type: "api_key", provider, key: "sk-one" }, // secret-scan-ok: inert fixture
          ...(account.fallback ? { [FALLBACK]: { type: "api_key", provider: "openai", key: "sk-two" } } : {}), // secret-scan-ok: inert fixture
        },
        accountPlace: { [id]: "routable", ...(account.fallback ? { [FALLBACK]: "routable" } : {}) },
        arcUse: { [id]: { allowed: true, by: "operator", at: "2026-12-09T22:00:00Z" } },
        ...(account.off ? { operatorDisabled: { [id]: { setAt: 1 } } } : {}),
        usageStats: { [id]: account.stats },
      }),
    );
    const fallbacks = account.fallback ? [`openai/${MODEL}`] : [];
    const config = seedLegacyModelRouting({
      agents: { defaults: { model: { primary: `${provider}/${MODEL}`, fallbacks } } },
    } as PlayerOneConfig);
    let turns = 0;
    await check({
      stats: async () => JSON.parse(await fs.readFile(storePath, "utf-8")).usageStats?.[id],
      say: async (over = {}) => {
        const runId = `run:router-key-pause-${++turns}`;
        return await runWithModelFallback({
          cfg: config,
          fallbacksOverride: fallbacks,
          provider,
          model: MODEL,
          agentDir,
          runId,
          ownMessage: !over.unattended && !over.contact,
          turnContext: { unattended: over.unattended === true, outside: over.contact === true },
          run: async (runProvider, model, options) =>
            await runEmbeddedPiAgentInline({
              sessionId: `session:${runId}`,
              sessionKey: "agent:test:main",
              sessionFile: path.join(workspaceDir, `${turns}.jsonl`),
              workspaceDir,
              agentDir,
              config,
              prompt: "hello",
              provider: runProvider,
              model,
              trigger: over.unattended ? "cron" : "user",
              ...(over.contact
                ? { senderIsOwner: false, inputProvenance: { kind: "external_user" as const } }
                : { senderIsOwner: true, ownerAuthoritySource: "connection" as const }),
              callerHasFallbacks: fallbacks.length > 0,
              allowedProfileIds: options?.allowedProfileIds,
              authProfileIdSource: "auto",
              allowTransientCooldownProbe: options?.allowTransientCooldownProbe,
              timeoutMs: 5_000,
              runId,
            }),
        }).then(
          ({ result }) => (result as { payloads?: Array<{ text?: string }> }).payloads?.[0]?.text ?? "",
          (error: unknown) =>
            failures.isModelFallbackFailureError(error)
              ? failures.formatTerminalModelFailureForUser(error)
              : String(error),
        );
      },
    });
  });
}

/** A pause of the whole key, written when it last refused. */
const pausedSince = (minutes: number, over: Stats = {}): Stats => {
  const refusedAt = Date.now() - minutes * MINUTE_MS;
  return {
    usageCooldownUntil: refusedAt + 31 * DAY_MS,
    usageCooldownReason: "plan-limit",
    usageCooldownStartedAt: refusedAt,
    lastFailureAt: refusedAt,
    ...over,
  };
};

const answers = () =>
  runEmbeddedAttemptMock.mockResolvedValueOnce(
    makeAttempt({
      assistantTexts: ["back again"],
      lastAssistant: buildAssistant({
        provider: "cliproxy",
        stopReason: "stop",
        content: [{ type: "text", text: "back again" }],
      }),
    }),
  );
const refuses = () =>
  runEmbeddedAttemptMock.mockResolvedValueOnce(
    makeAttempt({
      lastAssistant: buildAssistant({ provider: "cliproxy", stopReason: "error", errorMessage: CAP_REFUSAL }),
    }),
  );

describe("a router key whose whole allowance is used up", () => {
  it("is not asked within the hour after its refusal", async () => {
    await withPausedKey({ stats: pausedSince(58) }, async ({ say }) => {
      await say();
      expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
    });
  });

  it.each<[string, Turn]>([
    ["the owner's message", {}],
    ["a scheduled job", { unattended: true }],
    ["a contact's message", { contact: true }],
  ])("is asked again after an hour by %s, and an answer ends the pause", async (_name, turn) => {
    await withPausedKey({ stats: pausedSince(61) }, async ({ say, stats }) => {
      answers();
      expect(await say(turn)).toContain("back again");
      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      const after = await stats();
      expect(after?.usageCooldownUntil).toBeUndefined();
      expect(after?.usageCooldownReason).toBeUndefined();
    });
  });

  it("rests another hour when it refuses again, with the same words to the owner", async () => {
    const paused = pausedSince(61);
    await withPausedKey({ stats: paused }, async ({ say, stats }) => {
      refuses();
      const asked = await say();
      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      const after = await stats();
      expect(after?.usageCooldownReason).toBe("plan-limit");
      expect(after?.usageCooldownUntil).toBeGreaterThanOrEqual(paused.usageCooldownUntil!);
      expect(after?.lastFailureAt).toBeGreaterThan(paused.lastFailureAt!);

      const resting = await say();
      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      expect(resting).toContain(new Date(after!.usageCooldownUntil!).toISOString().slice(0, 10));
      expect(asked.replace(/^⚠️ /, "")).toBe(resting.replace(/^⚠️ /, ""));
    });
  });

  it("is asked once with a fallback model behind it, which then answers", async () => {
    await withPausedKey({ stats: pausedSince(61), fallback: true }, async ({ say }) => {
      const asked = () =>
        runEmbeddedAttemptMock.mock.calls.map(([attempt]) => (attempt as { provider?: string }).provider);
      refuses();
      answers();
      expect(await say()).toContain("back again");
      expect(asked()).toEqual(["cliproxy", "openai"]);
      answers();
      await say();
      expect(asked()).toEqual(["cliproxy", "openai", "openai"]);
    });
  });

  it("is asked again when an older version stored the pause without the refusal's time", async () => {
    const stats = { usageCooldownUntil: Date.now() + 20 * DAY_MS, usageCooldownReason: "plan-limit" };
    await withPausedKey({ stats }, async ({ say }) => {
      answers();
      expect(await say()).toContain("back again");
    });
  });

  // Without a pause both are asked here, so the cases below fail for the pause and nothing else.
  it.each(["player-one-provider", "kimi"])("control: a %s key without a pause is asked", async (provider) => {
    await withPausedKey({ provider, stats: {} }, async ({ say }) => {
      answers();
      await say();
      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
    });
  });

  it.each<[string, Parameters<typeof withPausedKey>[0]]>([
    ["a key that is turned off", { stats: pausedSince(61), off: true }],
    ["a Player One key, whose allowance is read", { provider: "player-one-provider", stats: pausedSince(61) }],
    [
      "a plan whose reading showed the limit",
      { provider: "kimi", stats: pausedSince(61, { usageCooldownReason: "weekly-limit" }) },
    ],
  ])("changes nothing for %s", async (_name, account) => {
    await withPausedKey(account, async ({ say, stats }) => {
      await say();
      expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
      expect(await stats()).toMatchObject(account.stats);
    });
  });
});

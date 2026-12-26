import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildAssistant,
  loadEmbeddedRunner,
  makeAttempt,
  makeConfig,
  mockSingleSuccessfulAttempt,
  resetHarnessMocks,
  runEmbeddedAttemptMock,
  runEmbeddedPiAgentInline,
  withAgentWorkspace,
} from "./test-helpers/embedded-rotation-harness.js";

/**
 * What a turn does when the router is resting its account after a provider overload: the next account or an allowed
 * fallback answers, exactly as when the 503 was read as a limit, and nothing is cooled.
 */

// Passes through to the real placer; the spy only says it was asked.
type PlaceMovingSession = typeof import("./auth-profiles/place-moving-session.js").placeMovingSession;
const placer = vi.hoisted(() => ({ placeMovingSession: vi.fn<PlaceMovingSession>() }));
vi.mock("./auth-profiles/place-moving-session.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles/place-moving-session.js")>();
  placer.placeMovingSession.mockImplementation(actual.placeMovingSession);
  return { ...actual, placeMovingSession: placer.placeMovingSession };
});

const FIRST = "openai:via:cliproxy:a6";
const SECOND = "openai:via:cliproxy:a7";
const GROQ = "groq:p1";
const OVERLOADED_503 = `OpenAI API error (503): ${JSON.stringify({
  message:
    "auth_unavailable: no auth available (providers=codex, model=a6/mock-1; last upstream error: server_is_overloaded: Our servers are currently overloaded. Please try again later.)",
  type: "server_error",
})}`;
const ARC_USE_ON = { allowed: true, by: "operator", at: "2026-12-06T00:00:00Z" };

type StoredUsage = Record<string, { cooldownUntil?: number; modelCooldowns?: Record<string, unknown> } | undefined>;

function viaAccount(prefix: string) {
  return {
    type: "api_key",
    provider: "openai",
    key: "router-client-test-value", // secret-scan-ok
    accountKind: "subscription",
    servedModels: ["mock-1"],
    servedKinds: ["chat"],
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix,
      ref: `${prefix}.json`,
      label: "CLIProxyAPI",
    },
  };
}

async function writeStore(agentDir: string, accounts: readonly string[]): Promise<void> {
  const all: Record<string, unknown> = {
    [FIRST]: viaAccount("a6"),
    [SECOND]: viaAccount("a7"),
    [GROQ]: { type: "api_key", provider: "groq", key: "sk-groq" }, // secret-scan-ok
  };
  await fs.writeFile(
    path.join(agentDir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "router-client-test-value" }, // secret-scan-ok
        ...Object.fromEntries(accounts.map((id) => [id, all[id]])),
      },
      arcUse: Object.fromEntries(accounts.map((id) => [id, ARC_USE_ON])),
      usageStats: { [FIRST]: { lastUsed: 1 }, [SECOND]: { lastUsed: 2 } },
    }),
  );
}

async function readUsage(agentDir: string): Promise<StoredUsage> {
  const stored = JSON.parse(await fs.readFile(path.join(agentDir, "auth-profiles.json"), "utf-8")) as {
    usageStats?: StoredUsage;
  };
  return stored.usageStats ?? {};
}

function failOnceWithTheOverload(): void {
  runEmbeddedAttemptMock.mockImplementationOnce(async (rawParams) => {
    (rawParams as { onTurnPersisted?: () => void }).onTurnPersisted?.();
    return makeAttempt({ lastAssistant: buildAssistant({ stopReason: "error", errorMessage: OVERLOADED_503 }) });
  });
}

const attemptedAccounts = () =>
  runEmbeddedAttemptMock.mock.calls.map(([params]) => (params as { authProfileId?: string }).authProfileId);

function turn(
  ctx: { agentDir: string; workspaceDir: string },
  overrides: {
    source: "auto" | "user";
    provider?: string;
    model?: string;
    authProfileId?: string;
    config?: ReturnType<typeof makeConfig>;
  },
) {
  return runEmbeddedPiAgentInline({
    sessionId: "session:test",
    sessionKey: "agent:test:router-overload",
    sessionFile: path.join(ctx.workspaceDir, "session.jsonl"),
    workspaceDir: ctx.workspaceDir,
    agentDir: ctx.agentDir,
    config: overrides.config ?? makeConfig(),
    prompt: "hello",
    provider: overrides.provider ?? "openai",
    model: overrides.model ?? "mock-1",
    authProfileId: overrides.authProfileId,
    authProfileIdSource: overrides.source,
    timeoutMs: 5_000,
    runId: "run:router-overload",
  });
}

describe("a turn whose account the router is resting after a provider overload", () => {
  let runWithModelFallback: typeof import("./model-fallback.js").runWithModelFallback;
  let clearAdapters: () => void;
  let rests: typeof import("./auth-profiles/account-rest.js");
  let events: typeof import("../infra/agent-events.js");
  const previousAgentDir = process.env.PLAYER_ONE_AGENT_DIR;

  beforeAll(async () => {
    await loadEmbeddedRunner();
    // From the graph the runner was loaded in: the harness resets the modules.
    const registry = await import("./providers/virtual-account-adapter.js");
    const { createCliProxyVirtualAccountAdapter } =
      await import("../../extensions/cliproxy/src/virtual-account-adapter.js");
    registry.registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
    clearAdapters = registry.clearVirtualAccountAdaptersForTests;
    ({ runWithModelFallback } = await import("./model-fallback.js"));
    rests = await import("./auth-profiles/account-rest.js");
    events = await import("../infra/agent-events.js");
  });

  afterAll(() => {
    clearAdapters?.();
    if (previousAgentDir === undefined) {
      delete process.env.PLAYER_ONE_AGENT_DIR;
    } else {
      process.env.PLAYER_ONE_AGENT_DIR = previousAgentDir;
    }
  });

  beforeEach(() => {
    resetHarnessMocks();
    placer.placeMovingSession.mockClear();
    rests.clearRestingAccountsForTests();
  });

  it.each(["auto", "user"] as const)(
    "is answered by the second account, with no cooldown on the first (%s pick)",
    async (source) => {
      await withAgentWorkspace(async (ctx) => {
        process.env.PLAYER_ONE_AGENT_DIR = ctx.agentDir;
        await writeStore(ctx.agentDir, [FIRST, SECOND]);
        failOnceWithTheOverload();
        mockSingleSuccessfulAttempt();

        await turn(ctx, { source, authProfileId: FIRST });

        expect(attemptedAccounts()).toEqual([FIRST, SECOND]);
        // The placer chooses the sibling, so a reserved account and the room left on each still count.
        expect(placer.placeMovingSession).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ provider: "openai", among: [SECOND] }),
        );
        const usage = await readUsage(ctx.agentDir);
        expect(usage[FIRST]?.modelCooldowns).toBeUndefined();
        expect(usage[FIRST]?.cooldownUntil).toBeUndefined();
      });
    },
  );

  it.each(["auto", "user"] as const)(
    "starts the next turn on the account that can answer (%s pick)",
    async (source) => {
      await withAgentWorkspace(async (ctx) => {
        process.env.PLAYER_ONE_AGENT_DIR = ctx.agentDir;
        await writeStore(ctx.agentDir, [FIRST, SECOND]);
        failOnceWithTheOverload();
        mockSingleSuccessfulAttempt();
        mockSingleSuccessfulAttempt();
        const notices: unknown[] = [];
        const stopListening = events.onAgentEvent((event) => {
          if (event.stream === "lifecycle" && event.data.phase === "account_failover") {
            notices.push(event.data.text);
          }
        });

        await turn(ctx, { source, authProfileId: FIRST });
        await turn(ctx, { source, authProfileId: FIRST });
        stopListening();

        expect(attemptedAccounts()).toEqual([FIRST, SECOND, SECOND]);
        // A pinned chat is told in both turns, and never in words the pages use for an account at its limit.
        const told = expect.stringMatching(/^(?!.*(?:cooling|limit)).*'s provider is overloaded; moved this turn to /i);
        expect(notices).toEqual(source === "user" ? [told, told] : []);
        expect((await readUsage(ctx.agentDir))[FIRST]?.modelCooldowns).toBeUndefined();
      });
    },
  );

  it("says the service is overloaded, not that a limit was reached, when nothing else can answer", async () => {
    await withAgentWorkspace(async (ctx) => {
      process.env.PLAYER_ONE_AGENT_DIR = ctx.agentDir;
      await writeStore(ctx.agentDir, [FIRST]);
      failOnceWithTheOverload();

      const result = await turn(ctx, { source: "user", authProfileId: FIRST });

      expect(attemptedAccounts()).toEqual([FIRST]);
      expect(result.payloads?.map((payload) => payload.text)).toEqual([
        "The AI service is temporarily overloaded. Please try again in a moment.",
      ]);
      expect((await readUsage(ctx.agentDir))[FIRST]?.modelCooldowns).toBeUndefined();
    });
  });

  it("is answered by an allowed fallback model when there is no second account", async () => {
    await withAgentWorkspace(async (ctx) => {
      process.env.PLAYER_ONE_AGENT_DIR = ctx.agentDir;
      await writeStore(ctx.agentDir, [FIRST, GROQ]);
      const config = makeConfig({ fallbacks: ["groq/mock-2"] });
      failOnceWithTheOverload();
      mockSingleSuccessfulAttempt();

      const result = await runWithModelFallback({
        cfg: config,
        provider: "openai",
        model: "mock-1",
        agentDir: ctx.agentDir,
        fallbacksOverride: ["groq/mock-2"],
        run: (provider, model) => turn(ctx, { source: "auto", provider, model, config }),
      });

      expect(result).toMatchObject({ provider: "groq", model: "mock-2" });
      expect(result.attempts).toEqual([expect.objectContaining({ provider: "openai", reason: "overloaded" })]);
      expect(attemptedAccounts()).toEqual([FIRST, GROQ]);
      expect((await readUsage(ctx.agentDir))[FIRST]?.modelCooldowns).toBeUndefined();
    });
  });
});

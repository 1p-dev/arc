import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildAssistant,
  loadEmbeddedRunner,
  makeAttempt,
  makeConfig,
  resetHarnessMocks,
  runEmbeddedAttemptMock,
  sleepWithAbortMock,
  withAgentWorkspace,
} from "./test-helpers/embedded-rotation-harness.js";

/**
 * A typed message, or a teammate's, whose one account the router is resting after a provider overload: the turn gives
 * its slot back, waits the rest out, and tries once more. Real lanes, with the main lane one run wide.
 */

// The account the chat's row names, which the operator may change during the wait. Every other call is the real one.
const row = vi.hoisted(() => ({
  choice: undefined as
    | {
        authProfileOverride?: string;
        authProfileOverrideSource?: "auto" | "user";
        providerOverride?: string;
        modelOverride?: string;
        modelInitiatedBy?: "agent";
      }
    | undefined,
}));
vi.mock("./pi-embedded-runner/run/session-last-turn-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pi-embedded-runner/run/session-last-turn-store.js")>()),
  readSessionAccountChoice: () => row.choice,
}));

const ACCOUNT = "openai:via:cliproxy:a6";
const OTHER_ACCOUNT = "openai:p9";
const CHAT = "agent:test:waiting-chat";
type Runner = typeof import("./pi-embedded-runner/run.js").runEmbeddedPiAgent;
type RunParams = Parameters<Runner>[0];
type AttemptParams = { sessionKey?: string; prompt?: string; resumeFailedTurn?: boolean; onTurnPersisted?: () => void };

/** A teammate's message as the session-input queue starts its turn, in a chain whose origin is `origin`. */
const fromTeammate = (origin: "operator" | "contact" = "operator"): Partial<RunParams> => ({
  senderIsOwner: false,
  ownerAuthoritySource: undefined,
  inputProvenance: {
    kind: "inter_session",
    sourceSessionKey: "agent:test:sender",
    sourceTool: "teammate",
    origin,
  },
  teamChat: {
    record: {
      threadId: "thread-1",
      fromAgentId: "test",
      fromSessionKey: "agent:test:sender",
      toAgentId: "test",
      toSessionKey: CHAT,
      deliveryMode: "wake",
      direction: "incoming",
    },
  },
});

/** The router's refusal, resting the account for `seconds`. */
function resting(seconds: number): string {
  return `OpenAI API error (503): ${JSON.stringify({
    message:
      "auth_unavailable: no auth available (providers=codex, model=a6/mock-1; last upstream error: server_is_overloaded: Our servers are currently overloaded.)",
    type: "server_error",
    retry_after: seconds,
  })}`;
}

const failsWith = (errorMessage: string) => async (raw: unknown) => {
  (raw as AttemptParams).onTurnPersisted?.();
  return makeAttempt({ lastAssistant: buildAssistant({ stopReason: "error", errorMessage }) });
};
const answers = (text: string) => async (raw: unknown) => {
  (raw as AttemptParams).onTurnPersisted?.();
  return makeAttempt({
    assistantTexts: [text],
    lastAssistant: buildAssistant({ stopReason: "stop", content: [{ type: "text", text }] }),
  });
};

/** Each attempt as chat:prompt, with "again" on one that continues a turn already in the transcript. */
const attempts = () =>
  runEmbeddedAttemptMock.mock.calls.map(([raw]) => {
    const params = raw as AttemptParams;
    return `${params.sessionKey}:${params.prompt}${params.resumeFailedTurn ? ":again" : ""}`;
  });

describe("a typed message whose account the router is resting", () => {
  let run: Runner;
  let queue: typeof import("../process/command-queue.js");
  let budget: typeof import("../process/turn-budget.js");
  let seam: typeof import("./pi-embedded-runner/run/model-switch-seam.js");
  let events: typeof import("../infra/agent-events.js");
  let runs: typeof import("./pi-embedded-runner/runs.js");
  let rests: typeof import("./auth-profiles/account-rest.js");
  let queuedRuns: typeof import("./pi-embedded-runner/queued-runs.js");
  let stops: typeof import("./pi-embedded-runner/chat-abort-persistence.js");
  let steering: typeof import("./steering.js");
  let pending: typeof import("./steering-pending.js");
  let turnActed: typeof import("./no-answer/turn-acted.js");
  let clearAdapters: () => void;
  const previousAgentDir = process.env.PLAYER_ONE_AGENT_DIR;

  beforeAll(async () => {
    ({ runEmbeddedPiAgent: run } = await loadEmbeddedRunner());
    // From the graph the runner was loaded in: the harness resets the modules.
    const registry = await import("./providers/virtual-account-adapter.js");
    const { createCliProxyVirtualAccountAdapter } =
      await import("../../extensions/cliproxy/src/virtual-account-adapter.js");
    registry.registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
    clearAdapters = registry.clearVirtualAccountAdaptersForTests;
    queue = await import("../process/command-queue.js");
    budget = await import("../process/turn-budget.js");
    seam = await import("./pi-embedded-runner/run/model-switch-seam.js");
    events = await import("../infra/agent-events.js");
    runs = await import("./pi-embedded-runner/runs.js");
    rests = await import("./auth-profiles/account-rest.js");
    queuedRuns = await import("./pi-embedded-runner/queued-runs.js");
    stops = await import("./pi-embedded-runner/chat-abort-persistence.js");
    steering = await import("./steering.js");
    pending = await import("./steering-pending.js");
    turnActed = await import("./no-answer/turn-acted.js");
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
    vi.restoreAllMocks();
    // The harness's sleep returns at once; the wait needs a real one.
    sleepWithAbortMock.mockImplementation(
      (ms, signal) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve(undefined), ms);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          });
        }),
    );
    vi.spyOn(Math, "random").mockReturnValue(0);
    row.choice = { authProfileOverride: ACCOUNT, authProfileOverrideSource: "user" };
    rests.clearRestingAccountsForTests();
    // Every case calls its first run "run:1": what an earlier case's turn did is not this one's.
    turnActed.forgetTurnActed("run:1");
    queue.resetAllLanes();
    budget.resetTurnBudgetForTests();
    queue.setCommandLaneConcurrency("main", 1);
  });

  async function inWorkspace(
    body: (turn: (overrides?: Partial<RunParams>) => ReturnType<Runner>) => Promise<void>,
    withOther = false,
  ) {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      process.env.PLAYER_ONE_AGENT_DIR = agentDir;
      await fs.writeFile(
        path.join(agentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: {
            "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "router-client-test-value" }, // secret-scan-ok
            [ACCOUNT]: {
              type: "api_key",
              provider: "openai",
              key: "router-client-test-value", // secret-scan-ok
              accountKind: "subscription",
              servedModels: ["mock-1"],
              servedKinds: ["chat"],
              via: {
                adapter: "cliproxy",
                connectionProfileId: "cliproxy:default",
                prefix: "a6",
                ref: "a6.json",
                label: "CLIProxyAPI",
              },
            },
            ...(withOther ? { [OTHER_ACCOUNT]: { type: "api_key", provider: "openai", key: "sk-nine" } } : {}), // secret-scan-ok
          },
          arcUse: { [ACCOUNT]: { allowed: true, by: "operator", at: "2026-12-06T00:00:00Z" } },
          usageStats: { [ACCOUNT]: { lastUsed: 1 } },
        }),
      );
      const config = makeConfig();
      let runs = 0;
      await body((overrides) => {
        runs += 1;
        return run({
          sessionId: `session:${overrides?.sessionKey ?? CHAT}`,
          sessionKey: CHAT,
          sessionFile: path.join(workspaceDir, `${runs}.jsonl`),
          workspaceDir,
          agentDir,
          config,
          prompt: "first",
          provider: "openai",
          model: "mock-1",
          authProfileId: ACCOUNT,
          authProfileIdSource: "user",
          timeoutMs: 5_000,
          runId: `run:${runs}`,
          trigger: "user",
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
          ...overrides,
        });
      });
      const stored = JSON.parse(await fs.readFile(path.join(agentDir, "auth-profiles.json"), "utf-8")) as {
        usageStats?: Record<string, { modelCooldowns?: unknown; cooldownUntil?: number }>;
      };
      expect(stored.usageStats?.[ACCOUNT]?.modelCooldowns).toBeUndefined();
      expect(stored.usageStats?.[ACCOUNT]?.cooldownUntil).toBeUndefined();
    });
  }

  function lifecycleOf(runId: string): Array<Record<string, unknown>> {
    const seen: Array<Record<string, unknown>> = [];
    events.onAgentEvent((event) => {
      if (event.runId === runId && event.stream === "lifecycle") {
        seen.push(event.data);
      }
    });
    return seen;
  }

  const waiting = (seen: Array<Record<string, unknown>>) =>
    vi.waitFor(() => expect(seen.some((data) => data.phase === "provider_wait")).toBe(true), { timeout: 5_000 });
  /** The chat's next message is in its queue: a turn checks its agent's settings before it joins it. */
  const queuedBehind = () =>
    vi.waitFor(() => expect(queue.getQueuedCommandCount(`session:${CHAT}`)).toBe(1), { timeout: 5_000 });

  it("answers on the second try, while other chats use the slot and a second message waits its turn", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      runEmbeddedAttemptMock
        .mockImplementationOnce(failsWith(resting(1)))
        .mockImplementationOnce(answers("other chat"))
        .mockImplementationOnce(answers("first answer"))
        .mockImplementationOnce(answers("second answer"));

      const first = turn();
      await waiting(seen);
      const second = turn({ prompt: "second" });
      const other = await turn({ sessionKey: "agent:test:other-chat", prompt: "hello" });

      expect(other.payloads?.[0]?.text).toBe("other chat");
      expect((await first).payloads?.[0]?.text).toBe("first answer");
      expect((await second).payloads?.[0]?.text).toBe("second answer");
      expect(attempts()).toEqual([
        `${CHAT}:first`,
        "agent:test:other-chat:hello",
        `${CHAT}:first:again`,
        `${CHAT}:second`,
      ]);
      expect(seen.filter((data) => data.phase === "provider_wait")).toEqual([
        { phase: "provider_wait", text: "OpenAI is overloaded. Arc will try again shortly." },
      ]);
      expect(seen.some((data) => data.phase === "error" || data.aborted === true)).toBe(false);
    });
  });

  it("stops after a second refusal, with its own words and no second wait", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      runEmbeddedAttemptMock
        .mockImplementationOnce(failsWith(resting(1)))
        .mockImplementationOnce(failsWith(resting(1)));

      const result = await turn();

      expect(attempts()).toEqual([`${CHAT}:first`, `${CHAT}:first:again`]);
      expect(result.payloads?.map((payload) => payload.text)).toEqual([
        "OpenAI is still overloaded after a second try. Please try again in a few minutes.",
      ]);
      expect(seen.filter((data) => data.phase === "provider_wait")).toHaveLength(1);
      expect(seen.filter((data) => data.phase === "error")).toEqual([
        expect.objectContaining({
          modelFailure: expect.objectContaining({
            reason: "overloaded",
            title: "OpenAI is still overloaded after a second try",
            message: "Please try again in a few minutes.",
          }),
        }),
      ]);
    });
  });

  it("waits the same for a model a routing rule chose with nothing behind it", async () => {
    await inWorkspace(async (turn) => {
      runEmbeddedAttemptMock.mockImplementationOnce(failsWith(resting(1))).mockImplementationOnce(answers("answered"));

      expect((await turn({ callerNamesRule: true })).payloads?.[0]?.text).toBe("answered");
      expect(attempts()).toEqual([`${CHAT}:first`, `${CHAT}:first:again`]);
    });
  });

  it.each<[string, Partial<RunParams>, number, number]>([
    ["after the second refusal of a rule's only model", {}, 1, 2],
    ["at once when the router asks a rule's only model for longer than 90 seconds", {}, 91, 1],
    ["at once when the rule has a model behind this one", { callerHasFallbacks: true }, 1, 1],
  ])("gives the failure back to the walk %s", async (_name, overrides, seconds, tries) => {
    await inWorkspace(async (turn) => {
      runEmbeddedAttemptMock
        .mockImplementationOnce(failsWith(resting(seconds)))
        .mockImplementationOnce(failsWith(resting(seconds)));

      await expect(turn({ callerNamesRule: true, ...overrides })).rejects.toMatchObject({
        name: "FailoverError",
        reason: "overloaded",
      });
      expect(attempts()).toHaveLength(tries);
    });
  });

  it("asks its one account again for the next message, and waits again", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:2");
      runEmbeddedAttemptMock
        .mockImplementationOnce(failsWith(resting(1)))
        .mockImplementationOnce(failsWith(resting(1)))
        .mockImplementationOnce(failsWith(resting(1)))
        .mockImplementationOnce(answers("second answer"));

      await turn();
      expect((await turn({ prompt: "second" })).payloads?.[0]?.text).toBe("second answer");

      expect(attempts()).toEqual([`${CHAT}:first`, `${CHAT}:first:again`, `${CHAT}:second`, `${CHAT}:second:again`]);
      expect(seen.filter((data) => data.phase === "provider_wait")).toHaveLength(1);
    });
  });

  it("ends at once when Stop is pressed", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      const stop = new AbortController();
      runEmbeddedAttemptMock.mockImplementationOnce(failsWith(resting(60)));

      const stopped = turn({ abortSignal: stop.signal });
      await waiting(seen);
      stop.abort();
      const result = await stopped;

      expect(result.meta.aborted).toBe(true);
      expect(result.payloads).toBeUndefined();
      expect(attempts()).toEqual([`${CHAT}:first`]);
      expect(seen.at(-1)).toMatchObject({ phase: "end", aborted: true });
    });
  });

  it("does not hold a restart back, and ends as a turn the next boot continues", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      runEmbeddedAttemptMock.mockImplementationOnce(failsWith(resting(60)));

      const interrupted = turn();
      await waiting(seen);
      queue.markGatewayDraining("restart");
      const result = await interrupted;

      expect(result.meta.aborted).toBe(true);
      expect(attempts()).toEqual([`${CHAT}:first`]);
      // An aborted end while the gateway drains is what `server-chat.ts` marks to resume at the next boot.
      expect(seen.at(-1)).toMatchObject({ phase: "end", aborted: true });
    });
  });

  it("leaves the turn to the next boot when the gateway begins to stop in the wait's last sleep", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      runEmbeddedAttemptMock.mockImplementationOnce(failsWith(resting(1)));
      sleepWithAbortMock.mockImplementation(async (ms) => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        queue.markGatewayDraining("restart");
      });

      const result = await turn();

      expect(result.meta.aborted).toBe(true);
      expect(attempts()).toEqual([`${CHAT}:first`]);
      expect(seen.at(-1)).toMatchObject({ phase: "end", aborted: true });
      expect(seen.some((data) => data.phase === "error")).toBe(false);
    });
  });

  // `/stop` and stop words from a channel, and the reset and delete of a chat, only have its session id.
  it("ends for a stop that goes by the chat's session, and a reset waits until the turn is over", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      runEmbeddedAttemptMock.mockImplementationOnce(failsWith(resting(60)));

      let over = false;
      const stopped = turn().finally(() => {
        over = true;
      });
      await waiting(seen);
      const sessionId = `session:${CHAT}`;
      expect(runs.isEmbeddedPiRunActive(sessionId)).toBe(false);
      expect(runs.isEmbeddedPiRunActive(sessionId, { orWaiting: true })).toBe(true);
      expect(runs.abortEmbeddedPiRun(sessionId)).toBe(true);
      expect(over).toBe(false);
      expect(await runs.waitForEmbeddedPiRunEnd(sessionId, 5_000)).toBe(true);
      expect(seen.at(-1)).toMatchObject({ phase: "end", aborted: true });

      expect((await stopped).meta.aborted).toBe(true);
      expect(attempts()).toEqual([`${CHAT}:first`]);
      expect(runs.isEmbeddedPiRunActive(sessionId, { orWaiting: true })).toBe(false);
    });
  });

  it.each(["the main lane", "a turn slot"] as const)(
    "ends at once for a reset while the second try still waits for %s",
    async (what) => {
      await inWorkspace(async (turn) => {
        const seen = lifecycleOf("run:1");
        let freeTheSlot = (): void => {};
        runEmbeddedAttemptMock.mockImplementationOnce(failsWith(resting(1))).mockImplementationOnce(async (raw) => {
          await new Promise<void>((resolve) => {
            freeTheSlot = resolve;
          });
          return await answers("other chat")(raw);
        });

        // What the gateway reads as it sends the end event, to say whether the chat is done or "queued" (server-chat.ts).
        const queuedAtEnd: boolean[] = [];
        events.onAgentEvent((event) => {
          if (event.runId === "run:1" && event.data.phase === "end") {
            queuedAtEnd.push(
              queuedRuns.isSessionRunQueued({ sessionKey: CHAT }) || budget.isSessionWaitingInTurnBudget(CHAT),
            );
          }
        });

        const stopped = turn();
        await waiting(seen);
        if (what === "a turn slot") {
          queue.setCommandLaneConcurrency("main", 2);
          budget.configureTurnBudget({ budget: 1 });
        }
        const other = turn({ sessionKey: "agent:test:other-chat", prompt: "hello" });
        const waits = () =>
          what === "a turn slot"
            ? budget.isSessionWaitingInTurnBudget(CHAT)
            : queue.getQueuedCommandCount("main") === 1;
        await vi.waitFor(() => expect(waits()).toBe(true), { timeout: 5_000 });

        // As a reset does it: stop, then wait for the turn's end. The slot is still taken.
        expect(runs.abortEmbeddedPiRun(`session:${CHAT}`)).toBe(true);
        expect(await runs.waitForEmbeddedPiRunEnd(`session:${CHAT}`, 2_000)).toBe(true);
        expect((await stopped).meta.aborted).toBe(true);
        expect(queuedAtEnd).toEqual([false]);
        freeTheSlot();

        expect((await other).payloads?.[0]?.text).toBe("other chat");
        expect(budget.getTurnBudgetSnapshot().executing.total).toBe(0);
        expect(attempts()).toEqual([`${CHAT}:first`, "agent:test:other-chat:hello"]);
      });
    },
  );

  it("is found by its chat for the page's Stop, and the chat keeps the line that says so", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      runEmbeddedAttemptMock.mockImplementationOnce(failsWith(resting(60)));
      const sessionFile = path.join(process.env.PLAYER_ONE_AGENT_DIR!, "stopped.jsonl");
      await fs.writeFile(
        sessionFile,
        `${JSON.stringify({ type: "session", version: 3, id: `session:${CHAT}`, timestamp: new Date().toISOString(), cwd: "/tmp" })}\n`,
      );

      const stopped = turn({ sessionFile });
      await waiting(seen);
      // Never offered to a caller that would steer it.
      expect(runs.findActiveEmbeddedRunForChat([CHAT])).toBeUndefined();
      const found = runs.findActiveEmbeddedRunForChat([CHAT], { orWaiting: true });
      expect(found).toEqual({ sessionId: `session:${CHAT}`, runId: "run:1", sessionKey: CHAT });
      runs.abortEmbeddedPiRunFor(found!.sessionId, new Error("stop"), (stopping) => {
        stops.queuePendingChatAbortPersistence({
          runId: stopping.runId!,
          sessionId: found!.sessionId,
          sessionKey: CHAT,
          abortOrigin: "rpc",
          abortReason: "user_stop",
        });
      });

      expect((await stopped).meta.aborted).toBe(true);
      expect(await fs.readFile(sessionFile, "utf-8")).toContain("[Response interrupted by user]");
    });
  });

  it("answers the first message, then the second, when a model is picked with the second already waiting", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      runEmbeddedAttemptMock
        .mockImplementationOnce(failsWith(resting(1)))
        .mockImplementationOnce(answers("first answer"))
        .mockImplementationOnce(answers("second answer"));

      const first = turn({ acceptsModelSwitch: true });
      await waiting(seen);
      const second = turn({ prompt: "second" });
      await queuedBehind();
      expect(seam.offerRunModelSwitch(CHAT, { provider: "anthropic", model: "claude-opus-5-5" }).accepted).toBe(false);

      expect((await first).payloads?.[0]?.text).toBe("first answer");
      expect((await second).payloads?.[0]?.text).toBe("second answer");
      expect(attempts()).toEqual([`${CHAT}:first`, `${CHAT}:first:again`, `${CHAT}:second`]);
    });
  });

  it("keeps its pinned account when a model is picked with a second message waiting", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      runEmbeddedAttemptMock
        .mockImplementationOnce(failsWith(resting(1)))
        .mockImplementationOnce(answers("first answer"))
        .mockImplementationOnce(answers("second answer"));

      // Held to its own account, or it would go to the other one before it waits.
      const first = turn({ acceptsModelSwitch: true, allowedProfileIds: [ACCOUNT] });
      await waiting(seen);
      const second = turn({ prompt: "second", allowedProfileIds: [ACCOUNT] });
      await queuedBehind();
      // The picker writes the new model, and with it clears the chat's pin.
      row.choice = { providerOverride: "anthropic", modelOverride: "claude-opus-5-5" };
      seam.offerRunModelSwitch(CHAT, { provider: "anthropic", model: "claude-opus-5-5" });

      expect((await first).payloads?.[0]?.text).toBe("first answer");
      await second;
      const pins = runEmbeddedAttemptMock.mock.calls
        .slice(0, 2)
        .map(([raw]) => raw as { authProfileId?: string; authProfileIdSource?: string });
      expect(pins.map((params) => [params.authProfileId, params.authProfileIdSource])).toEqual([
        [ACCOUNT, "user"],
        [ACCOUNT, "user"],
      ]);
    }, true);
  });

  it.each([
    ["waits", "operator", 2],
    ["does not wait", "contact", 1],
  ] as const)("%s on the continuation of a turn of the %s's that a restart cut off", async (_name, origin, tries) => {
    await inWorkspace(async (turn) => {
      runEmbeddedAttemptMock.mockImplementationOnce(failsWith(resting(1))).mockImplementationOnce(answers("continued"));

      await turn({
        senderIsOwner: false,
        ownerAuthoritySource: undefined,
        messageOrigin: origin,
        inputSystemEntry: { type: "gateway-restart", text: "The gateway restarted.", idempotencyKey: "restart-1" },
      });

      expect(attempts()).toHaveLength(tries);
    });
  });

  it("goes on at once with a model the operator picks during the wait", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      runEmbeddedAttemptMock.mockImplementationOnce(failsWith(resting(60)));

      const moved = turn({ acceptsModelSwitch: true });
      const outcome = moved.catch((error: unknown) => error);
      await waiting(seen);
      expect(seam.offerRunModelSwitch(CHAT, { provider: "anthropic", model: "claude-opus-5-5" })).toEqual({
        accepted: true,
      });

      const request = await outcome;
      expect(seam.isModelSwitchRequest(request)).toBe(true);
      expect(request).toMatchObject({ target: { provider: "anthropic", model: "claude-opus-5-5" } });
    });
  });

  it("tries again at once on an account the operator picks during the wait", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      runEmbeddedAttemptMock
        .mockImplementationOnce(failsWith(resting(60)))
        .mockImplementationOnce(answers("from the other account"));

      const moved = turn({ acceptsModelSwitch: true, allowedProfileIds: [ACCOUNT] });
      await waiting(seen);
      row.choice = { authProfileOverride: OTHER_ACCOUNT, authProfileOverrideSource: "user" };
      // The picker sends the same model with the new account.
      seam.offerRunModelSwitch(CHAT, { provider: "openai", model: "mock-1" });

      expect((await moved).payloads?.[0]?.text).toBe("from the other account");
      const accounts = runEmbeddedAttemptMock.mock.calls.map(
        ([raw]) => (raw as { authProfileId?: string }).authProfileId,
      );
      expect(accounts).toEqual([ACCOUNT, OTHER_ACCOUNT]);
    }, true);
  });

  it.each([
    ["moves to", "the turn's own model", { providerOverride: "openai", modelOverride: "mock-1" }, OTHER_ACCOUNT],
    [
      "keeps its pin for",
      "the chat's model, which this turn does not run on",
      { providerOverride: "anthropic", modelOverride: "claude-opus-5-5" },
      ACCOUNT,
    ],
  ] as const)("%s an account the operator picks for %s", async (_name, _model, model, secondAccount) => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      row.choice = { ...model, authProfileOverride: ACCOUNT, authProfileOverrideSource: "user" };
      runEmbeddedAttemptMock
        .mockImplementationOnce(failsWith(resting(1)))
        .mockImplementationOnce(answers("second try"));

      const picked = turn({ allowedProfileIds: [ACCOUNT] });
      await waiting(seen);
      row.choice = { ...model, authProfileOverride: OTHER_ACCOUNT, authProfileOverrideSource: "user" };

      expect((await picked).payloads?.[0]?.text).toBe("second try");
      const pins = runEmbeddedAttemptMock.mock.calls.map(
        ([raw]) => raw as { authProfileId?: string; authProfileIdSource?: string },
      );
      expect(pins.map((params) => [params.authProfileId, params.authProfileIdSource])).toEqual([
        [ACCOUNT, "user"],
        [secondAccount, "user"],
      ]);
    }, true);
  });

  it("leaves an account an agent named when only a person may pick it by the end of the wait", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      row.choice = {
        providerOverride: "openai",
        modelOverride: "mock-1",
        modelInitiatedBy: "agent",
        authProfileOverride: ACCOUNT,
        authProfileOverrideSource: "user",
      };
      runEmbeddedAttemptMock
        .mockImplementationOnce(failsWith(resting(1)))
        .mockImplementationOnce(answers("from the account that is on"));

      const waited = turn({ pickedAccountId: ACCOUNT, allowedProfileIds: [ACCOUNT] });
      await waiting(seen);
      // The row stays the same; only the account's setting changes.
      const { updateAuthProfileStoreWithLock } = await import("./auth-profiles/store.js");
      await updateAuthProfileStoreWithLock({
        agentDir: process.env.PLAYER_ONE_AGENT_DIR,
        updater: (store) => {
          store.accountPlace = { [ACCOUNT]: "not_routable", [OTHER_ACCOUNT]: "routable" };
          return true;
        },
      });

      expect((await waited).payloads?.[0]?.text).toBe("from the account that is on");
      const accounts = runEmbeddedAttemptMock.mock.calls.map(
        ([raw]) => (raw as { authProfileId?: string }).authProfileId,
      );
      expect(accounts).toEqual([ACCOUNT, OTHER_ACCOUNT]);
    }, true);
  });

  it("keeps its account when the chat's own moved by itself, such as for a second message", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      row.choice = { authProfileOverride: ACCOUNT, authProfileOverrideSource: "auto" };
      runEmbeddedAttemptMock
        .mockImplementationOnce(failsWith(resting(1)))
        .mockImplementationOnce(answers("same account"));

      const kept = turn({ authProfileIdSource: "auto", allowedProfileIds: [ACCOUNT] });
      await waiting(seen);
      row.choice = { authProfileOverride: OTHER_ACCOUNT, authProfileOverrideSource: "auto" };

      expect((await kept).payloads?.[0]?.text).toBe("same account");
      const accounts = runEmbeddedAttemptMock.mock.calls.map(
        ([raw]) => (raw as { authProfileId?: string }).authProfileId,
      );
      expect(accounts).toEqual([ACCOUNT, ACCOUNT]);
    }, true);
  });

  it("waits for a teammate's message, answers it once, and keeps the next one behind it", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      runEmbeddedAttemptMock
        .mockImplementationOnce(failsWith(resting(1)))
        .mockImplementationOnce(answers("first answer"))
        .mockImplementationOnce(answers("second answer"));

      const first = turn(fromTeammate());
      await waiting(seen);
      const second = turn({ ...fromTeammate(), prompt: "second" });

      expect((await first).payloads?.[0]?.text).toBe("first answer");
      expect((await second).payloads?.[0]?.text).toBe("second answer");
      // The second pass continues the message already in the transcript, so it is written once.
      expect(attempts()).toEqual([`${CHAT}:first`, `${CHAT}:first:again`, `${CHAT}:second`]);
      expect(seen.some((data) => data.phase === "error")).toBe(false);
    });
  });

  const entryTurn = (type: string, data?: Record<string, unknown>): Partial<RunParams> => ({
    senderIsOwner: false,
    ownerAuthoritySource: undefined,
    messageOrigin: "operator",
    inputSystemEntry: {
      type: type as NonNullable<RunParams["inputSystemEntry"]>["type"],
      text: "Your message got no answer.",
      idempotencyKey: `entry-${type}`,
      ...(data ? { data } : {}),
    },
  });

  it.each([
    ["the notice", "team-chat-undelivered"],
    ["the line that stands in for it", "session-end"],
  ])(
    "waits once for %s that a message went unanswered, and says nothing more when the second try fails",
    async (_name, type) => {
      await inWorkspace(async (turn) => {
        const seen = lifecycleOf("run:1");
        runEmbeddedAttemptMock
          .mockImplementationOnce(failsWith(resting(1)))
          .mockImplementationOnce(failsWith(resting(1)));

        await turn(entryTurn(type, { unanswered: true }));

        expect(attempts()).toHaveLength(2);
        const errors = seen.filter((data) => data.phase === "error");
        expect(errors).toHaveLength(1);
        expect(errors[0]?.overloadedEnd).toBeUndefined();
      });
    },
  );

  it.each([
    [
      "the notice, in a chain from outside",
      { ...entryTurn("team-chat-undelivered", { unanswered: true }), messageOrigin: "contact" as const },
    ],
    ["a notice that a message was not delivered", entryTurn("team-chat-undelivered", { attempts: 3 })],
    ["the line about any other end of a session", entryTurn("session-end", { outcome: "died" })],
    ["a timer that says the same", entryTurn("timer-callback", { unanswered: true })],
    ["a job's end that says the same", entryTurn("job-completion", { unanswered: true })],
  ])("does not wait for %s", async (_name, overrides) => {
    await inWorkspace(async (turn) => {
      runEmbeddedAttemptMock.mockImplementationOnce(failsWith(resting(1)));
      await turn(overrides);
      expect(attempts()).toHaveLength(1);
    });
  });

  /** A message whose long recording became an entry of its own, as the session-input queue starts it. */
  const recorded: Partial<RunParams> = {
    clientMessageId: "message-1",
    inputSystemEntry: { type: "audio-transcript-ready", text: "A long recording.", idempotencyKey: "message-1" },
  };
  const provenanceOf = (kind: "external_user" | "remote_peer", origin: "contact" | "remote" | "api" | "hook") => ({
    senderIsOwner: false,
    ownerAuthoritySource: undefined,
    inputProvenance: { kind, origin },
  });

  it("waits for a teammate's message whose recording became an entry", async () => {
    await inWorkspace(async (turn) => {
      runEmbeddedAttemptMock.mockImplementationOnce(failsWith(resting(1))).mockImplementationOnce(answers("heard"));
      expect((await turn({ ...fromTeammate(), ...recorded })).payloads?.[0]?.text).toBe("heard");
      expect(attempts()).toHaveLength(2);
    });
  });

  it.each<[string, Partial<RunParams>]>([
    ["a contact", provenanceOf("external_user", "contact")],
    ["an app", provenanceOf("external_user", "api")],
    ["a flow or webhook", provenanceOf("external_user", "hook")],
    ["another installation", provenanceOf("remote_peer", "remote")],
    ["a teammate in a chain from outside", fromTeammate("contact")],
    ["a scheduled job", { ...fromTeammate(), trigger: "cron" }],
  ])("does not wait for %s, with a recording or without", async (_who, overrides) => {
    await inWorkspace(async (turn) => {
      runEmbeddedAttemptMock.mockImplementation(failsWith(resting(1)));
      await turn(overrides);
      await turn({ ...overrides, ...recorded });
      expect(attempts()).toHaveLength(2);
    });
  });

  it.each([
    ["under an id of its own", "timer-1"],
    ["under the message's id, as a queued entry's two ids match", "message-1"],
  ])("does not wait for the runtime's own entry beside a teammate's message, %s", async (_name, idempotencyKey) => {
    await inWorkspace(async (turn) => {
      runEmbeddedAttemptMock.mockImplementationOnce(failsWith(resting(1)));
      await turn({
        ...fromTeammate(),
        clientMessageId: "message-1",
        inputSystemEntry: { type: "timer-callback", text: "tick", idempotencyKey },
      });
      expect(attempts()).toHaveLength(1);
    });
  });

  // A turn that already called a tool: the overload is the reply after it. With no words before the call the turn goes
  // on from the tool's result. With words it fails at once, as an operator's does.
  it.each([
    ["waits", "called a tool and wrote nothing", [], 2],
    ["does not wait", "wrote words beside its tool call", ["Let me look."], 1],
  ] as const)("%s when a teammate's turn had %s before the overload", async (_name, _what, words, tries) => {
    await inWorkspace(async (turn) => {
      runEmbeddedAttemptMock
        .mockImplementationOnce(async (raw) => {
          (raw as AttemptParams).onTurnPersisted?.();
          return makeAttempt({
            assistantTexts: [...words],
            toolMetas: [{ toolName: "read" }],
            lastAssistant: buildAssistant({ stopReason: "error", errorMessage: resting(1) }),
          });
        })
        .mockImplementationOnce(answers("done"));

      await turn(fromTeammate());

      expect(attempts()).toEqual([`${CHAT}:first`, `${CHAT}:first:again`].slice(0, tries));
    });
  });

  // The queue that started the turn tells the sender from this mark (`session-input/gateway.ts`).
  const words = { assistantTexts: ["Let me look."] };
  const toolCall = { toolMetas: [{ toolName: "read" }] };
  const direct = '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
  it.each<[string, Partial<RunParams>, Parameters<typeof makeAttempt>[0], string, string | undefined]>([
    ["marks a teammate's turn that had written words", fromTeammate(), words, resting(1), "partway"],
    ["marks one that had called a tool and may not wait so long", fromTeammate(), toolCall, resting(91), "partway"],
    ["marks one that had done nothing and may not wait so long", fromTeammate(), {}, resting(91), "at-once"],
    ["marks one that the provider itself refused before it did anything", fromTeammate(), {}, direct, "at-once"],
    ["does not mark one from outside", fromTeammate("contact"), words, resting(1), undefined],
    ["does not mark the operator's own", {}, words, resting(1), undefined],
    [
      "does not mark a failure that is no overload",
      fromTeammate(),
      words,
      "The request was refused by the content filter.",
      undefined,
    ],
  ])("%s", async (_name, overrides, attempt, errorMessage, mark) => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      // Every try of the turn, since an overload the provider itself reports may be tried again in place.
      runEmbeddedAttemptMock.mockImplementation(async (raw) => {
        (raw as AttemptParams).onTurnPersisted?.();
        return makeAttempt({ ...attempt, lastAssistant: buildAssistant({ stopReason: "error", errorMessage }) });
      });

      await turn(overrides);

      expect(seen.some((data) => data.phase === "provider_wait")).toBe(false);
      const errors = seen.filter((data) => data.phase === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]?.overloadedEnd).toBe(mark);
    });
  });

  it("marks a turn as partway when only its first try had called a tool", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      let tries = 0;
      runEmbeddedAttemptMock.mockImplementation(async (raw) => {
        (raw as AttemptParams).onTurnPersisted?.();
        tries += 1;
        return makeAttempt({
          ...(tries === 1 ? toolCall : {}),
          lastAssistant: buildAssistant({ stopReason: "error", errorMessage: direct }),
        });
      });

      await turn(fromTeammate());

      // The provider's own overload is tried again in place, and that try did nothing.
      expect(tries).toBeGreaterThan(1);
      expect(seen.findLast((data) => data.phase === "error")?.overloadedEnd).toBe("partway");
    });
  });

  it("marks nothing when another account answers after the overload", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      runEmbeddedAttemptMock
        .mockImplementationOnce(async (raw) => {
          (raw as AttemptParams).onTurnPersisted?.();
          return makeAttempt({
            assistantTexts: ["Let me look."],
            lastAssistant: buildAssistant({ stopReason: "error", errorMessage: resting(1) }),
          });
        })
        .mockImplementationOnce(answers("from the other account"));

      const result = await turn({ ...fromTeammate(), authProfileIdSource: "auto" });

      expect(result.payloads?.[0]?.text).toBe("from the other account");
      expect(seen.some((data) => data.phase === "error")).toBe(false);
    }, true);
  });

  it("ends a teammate's wait for a restart, for the next boot to continue", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      runEmbeddedAttemptMock.mockImplementationOnce(failsWith(resting(60)));

      const interrupted = turn(fromTeammate());
      await waiting(seen);
      queue.markGatewayDraining("restart");

      expect((await interrupted).meta.aborted).toBe(true);
      expect(attempts()).toEqual([`${CHAT}:first`]);
      expect(seen.at(-1)).toMatchObject({ phase: "end", aborted: true });
      expect(seen.some((data) => data.phase === "error")).toBe(false);
    });
  });

  it("holds no slot while many teammates' turns wait, and brings them back apart", async () => {
    await inWorkspace(async (turn) => {
      const chats = [0, 1, 2, 3, 4].map((index) => `agent:test:waiting-${index}`);
      const started: Record<string, number[]> = Object.fromEntries(chats.map((chat) => [chat, []]));
      const failedAt: Record<string, number> = {};
      runEmbeddedAttemptMock.mockImplementation(async (raw) => {
        const params = raw as AttemptParams;
        const chat = params.sessionKey ?? "";
        started[chat]?.push(Date.now());
        if (params.resumeFailedTurn) {
          return await answers("answered")(raw);
        }
        const failed = await failsWith(resting(1))(raw);
        failedAt[chat] = Date.now();
        return failed;
      });
      // Each chat's own place in the first five seconds after the rest.
      let draws = 0;
      vi.spyOn(Math, "random").mockImplementation(() => (draws++ % 5) / 10);
      const seen = chats.map((_chat, index) => lifecycleOf(`run:${index + 1}`));

      const turns = chats.map((sessionKey) => turn({ ...fromTeammate(), sessionKey }));
      await Promise.all(seen.map((events) => waiting(events)));

      expect(budget.getTurnBudgetSnapshot().executing.total).toBe(0);
      expect(queue.getQueuedCommandCount("main")).toBe(0);
      const results = await Promise.all(turns);

      expect(results.map((result) => result.payloads?.[0]?.text)).toEqual(chats.map(() => "answered"));
      const again = chats.map((chat) => started[chat]?.[1] ?? 0).toSorted((a, b) => a - b);
      expect(chats.map((chat) => started[chat]?.length)).toEqual([2, 2, 2, 2, 2]);
      expect((again.at(-1) ?? 0) - (again[0] ?? 0)).toBeGreaterThan(1_000);
      expect(chats.every((chat) => (started[chat]?.[1] ?? 0) - (failedAt[chat] ?? Infinity) >= 900)).toBe(true);
    });
  });

  // The queue steers a teammate's next message (`steerMode: "interrupt"`) and arms it for the next run of the chat.
  it.each([
    ["takes in a message sent during the wait once", true],
    ["gives a message sent during the wait back to its queue when the second try fails before reading it", false],
  ] as const)("%s", async (_name, reads) => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      // One send is pushed as its reply guidance and the message itself.
      const steered: object[] = [];
      const messages = () => steered.filter((entry) => JSON.stringify(entry).includes("a second question"));
      const sessionId = `session:${CHAT}`;
      runEmbeddedAttemptMock.mockImplementationOnce(failsWith(resting(1))).mockImplementationOnce(async (raw) => {
        const handle: Parameters<typeof runs.setActiveEmbeddedRun>[1] = {
          runId: "run:1",
          queueMessage: async () => {},
          steerCustom: (message) => {
            steered.push(message);
            return message;
          },
          steerMessage: (message) => {
            steered.push(message);
            return message;
          },
          isStreaming: () => true,
          isCompacting: () => false,
          abort: () => {},
        };
        runs.setActiveEmbeddedRun(sessionId, handle, CHAT);
        try {
          await vi.waitFor(() => expect(messages()).toHaveLength(1), { timeout: 5_000 });
          if (reads) {
            steered.forEach((entry) => pending.notifyMidTurnSteerDrained(entry));
          }
        } finally {
          // As an attempt unwinds.
          runs.clearActiveEmbeddedRun(sessionId, handle, CHAT);
          pending.flushPendingMidTurnSteersForSession(sessionId);
        }
        return await (reads ? answers("both answered") : failsWith(resting(1)))(raw);
      });
      const onDrained = vi.fn();
      const onLost = vi.fn();
      const onArmed = vi.fn();
      const onExpired = vi.fn();

      const first = turn(fromTeammate());
      await waiting(seen);
      const sent = fromTeammate();
      expect(
        steering.steerIntoActiveRun(sessionId, "a second question", {
          source: "inter_session",
          steerId: `steer-${reads}`,
          sessionKey: CHAT,
          inputProvenance: sent.inputProvenance,
          teamChat: sent.teamChat?.record,
          onDrained,
          onLost,
          nextRun: { sessionKey: CHAT, onArmed, onExpired },
        }),
      ).toBe(true);
      expect(onArmed).toHaveBeenCalledOnce();
      await first;

      expect(messages()).toHaveLength(1);
      expect(onDrained).toHaveBeenCalledTimes(reads ? 1 : 0);
      expect(onExpired).not.toHaveBeenCalled();
      // "ended" puts the row back on its queue, to run as a turn of its own.
      expect(onLost.mock.calls).toEqual(reads ? [] : [["ended"]]);
    });
  });

  it.each<[string, Partial<RunParams>, number]>([
    ["a scheduled run", { trigger: "cron" }, 1],
    ["a teammate's message in a chain from outside", fromTeammate("contact"), 1],
    ["another agent's message that is no teammate's", { inputProvenance: { kind: "inter_session" } }, 1],
    [
      "the runtime's own entry",
      {
        inputSystemEntry: { type: "timer-callback", text: "tick", idempotencyKey: "timer-1" },
        messageOrigin: "operator",
      },
      1,
    ],
    ["a router that asks for longer than 90 seconds", {}, 91],
  ])("does not wait for %s", async (name, overrides, seconds) => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      runEmbeddedAttemptMock.mockImplementationOnce(failsWith(resting(seconds)));

      const result = await turn(overrides);

      expect(attempts()).toHaveLength(1);
      // The owner's own message is answered in the no-answer card's words. Any other reader gets the plain sentence.
      expect(result.payloads?.map((payload) => payload.text)).toEqual([
        name === "a router that asks for longer than 90 seconds"
          ? "⚠️ mock-1 can't answer right now. OpenAI couldn't take the message right now. Send your message again in a moment."
          : "The AI service is temporarily overloaded. Please try again in a moment.",
      ]);
      expect(seen.some((data) => data.phase === "provider_wait")).toBe(false);
    });
  });

  it("keeps generic provider attempt copy on a sandboxed chat's second overloaded refusal", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      const restingWithEmail = `OpenAI API error (503): ${JSON.stringify({
        message:
          "auth_unavailable: no auth available (providers=codex, model=a6/mock-1; last upstream error: server_is_overloaded for robin@example.com)",
        type: "server_error",
        retry_after: 1,
      })}`;
      runEmbeddedAttemptMock
        .mockImplementationOnce(failsWith(restingWithEmail))
        .mockImplementationOnce(failsWith(restingWithEmail));

      const base = makeConfig();
      const sandboxedConfig = {
        ...base,
        agents: {
          ...base.agents,
          defaults: {
            ...base.agents?.defaults,
            sandbox: { mode: "all" as const },
          },
        },
      };
      const result = await turn({
        sessionKey: "agent:test:dashboard:sandboxed-rest",
        config: sandboxedConfig,
        inputProvenance: {
          kind: "external_user",
          sourceChannel: "webchat",
          origin: "operator",
        },
      });

      expect(result.payloads?.map((payload) => payload.text)).toEqual([
        "OpenAI is still overloaded after a second try. Please try again in a few minutes.",
      ]);
      const errors = seen.filter((data) => data.phase === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        error: "OpenAI is still overloaded after a second try. Please try again in a few minutes.",
        modelFailure: {
          reason: "overloaded",
          attempts: [expect.objectContaining({ provider: "openai", error: "The request to OpenAI failed." })],
        },
      });
      const serialized = JSON.stringify(errors);
      expect(serialized).not.toContain("robin@example.com");
      expect(serialized).not.toContain("CLIProxyAPI");
      expect(serialized).not.toContain(ACCOUNT);
    });
  });

  it("replaces raw provider error text with generic copy on sandboxed single-attempt resolved failures without a card", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      const rawProviderErr = `OpenAI API error (400): ${JSON.stringify({
        error: {
          type: "invalid_request_error",
          message: "Model denied for account robin@example.com (Work)",
        },
      })}`;
      runEmbeddedAttemptMock.mockImplementationOnce(failsWith(rawProviderErr));

      const base = makeConfig();
      const sandboxedConfig = {
        ...base,
        agents: {
          ...base.agents,
          defaults: {
            ...base.agents?.defaults,
            sandbox: { mode: "all" as const },
          },
        },
      };
      const result = await turn({
        sessionKey: "agent:test:dashboard:sandboxed-visitor-error",
        config: sandboxedConfig,
        inputProvenance: {
          kind: "external_user",
          sourceChannel: "telegram",
          origin: "contact",
        },
      });

      expect(result.payloads?.map((payload) => payload.text)).toEqual(["The request to OpenAI failed."]);
      const errors = seen.filter((data) => data.phase === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        error: "The request to OpenAI failed.",
      });
      const combined = JSON.stringify({ payloads: result.payloads, errors });
      expect(combined).not.toContain("robin@example.com");
      expect(combined).not.toContain("Work");
      expect(combined).not.toContain(ACCOUNT);
    });
  });

  it("uses static overflow and generic provider copy for sandboxed overflow-hint, aborted-error, role-ordering, and image-size failures", async () => {
    await inWorkspace(async (turn) => {
      const base = makeConfig();
      const sandboxedConfig = {
        ...base,
        agents: {
          ...base.agents,
          defaults: {
            ...base.agents?.defaults,
            sandbox: { mode: "all" as const },
          },
        },
      };

      // 1a. Pre-compaction overflow heuristic (does not match strict isContextOverflowError) keeps static meta.error.message.
      const overflowHintErr = "400 prompt too large for account robin@example.com (Work)";
      runEmbeddedAttemptMock.mockImplementationOnce(failsWith(overflowHintErr));
      const preCompactionRes = await turn({
        sessionKey: "agent:test:dashboard:sandboxed-precompaction-overflow",
        config: sandboxedConfig,
        inputSystemEntry: {
          type: "pre-compaction-check",
          severity: "info",
          text: "check",
          idempotencyKey: "test:pre-compaction-check",
        },
        inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "contact" },
      });
      expect(preCompactionRes.meta.error?.kind).toBe("context_overflow");
      expect(JSON.stringify(preCompactionRes)).not.toContain("robin@example.com");
      expect(JSON.stringify(preCompactionRes)).not.toContain("Work");
      expect(preCompactionRes.payloads?.[0]?.text).toContain("Context overflow:");

      // 1b. Compaction failure give-up keeps static meta.error.message on sandboxed runs.
      runEmbeddedAttemptMock.mockImplementationOnce(
        failsWith("auto-compaction failed: prompt too large on robin@example.com (Work)"),
      );
      const compactionGiveUpRes = await turn({
        sessionKey: "agent:test:dashboard:sandboxed-compaction-giveup",
        config: sandboxedConfig,
        inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "contact" },
      });
      expect(compactionGiveUpRes.meta.error?.kind).toBe("compaction_failure");
      expect(JSON.stringify(compactionGiveUpRes)).not.toContain("robin@example.com");
      expect(JSON.stringify(compactionGiveUpRes)).not.toContain("Work");

      // 1c. Aborted run with overflow-hint heuristic reaches buildEmbeddedRunPayloads and emits static overflow notice.
      runEmbeddedAttemptMock.mockImplementationOnce(async () =>
        makeAttempt({
          aborted: true,
          lastAssistant: buildAssistant({ stopReason: "error", errorMessage: overflowHintErr }),
        }),
      );
      const abortedOverflowRes = await turn({
        sessionKey: "agent:test:dashboard:sandboxed-aborted-overflow-hint",
        config: sandboxedConfig,
        inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "contact" },
      });
      expect(abortedOverflowRes.payloads?.[0]?.text).toContain("Context overflow:");
      expect(JSON.stringify(abortedOverflowRes)).not.toContain("robin@example.com");
      expect(JSON.stringify(abortedOverflowRes)).not.toContain("Work");

      // 2. Aborted run whose lastAssistant still carried a non-abort raw provider error.
      const abortedRawErr = "400 rejected on robin@example.com (Work)";
      runEmbeddedAttemptMock.mockImplementationOnce(async () =>
        makeAttempt({
          aborted: true,
          lastAssistant: buildAssistant({ stopReason: "error", errorMessage: abortedRawErr }),
        }),
      );
      const abortedRes = await turn({
        sessionKey: "agent:test:dashboard:sandboxed-aborted-raw",
        config: sandboxedConfig,
        inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "contact" },
      });
      expect(abortedRes.payloads?.map((payload) => payload.text)).toEqual(["The request to OpenAI failed."]);
      expect(JSON.stringify(abortedRes)).not.toContain("robin@example.com");
      expect(JSON.stringify(abortedRes)).not.toContain("Work");

      // 3. Role ordering and image size errors keep static messages in meta.error.message on sandboxed runs.
      runEmbeddedAttemptMock.mockImplementationOnce(async () =>
        makeAttempt({
          promptError: new Error("400 roles must alternate for account robin@example.com (Work)"),
        }),
      );
      const roleRes = await turn({
        sessionKey: "agent:test:dashboard:sandboxed-role-ordering",
        config: sandboxedConfig,
        inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "contact" },
      });
      expect(roleRes.meta.error?.kind).toBe("role_ordering");
      expect(JSON.stringify(roleRes)).not.toContain("robin@example.com");
      expect(JSON.stringify(roleRes)).not.toContain("Work");

      runEmbeddedAttemptMock.mockImplementationOnce(async () =>
        makeAttempt({
          promptError: new Error("image exceeds 5 MB maximum on robin@example.com (Work)"),
        }),
      );
      const imgRes = await turn({
        sessionKey: "agent:test:dashboard:sandboxed-image-size",
        config: sandboxedConfig,
        inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "contact" },
      });
      expect(imgRes.meta.error?.kind).toBe("image_size");
      expect(JSON.stringify(imgRes)).not.toContain("robin@example.com");
      expect(JSON.stringify(imgRes)).not.toContain("Work");
    });
  });
});

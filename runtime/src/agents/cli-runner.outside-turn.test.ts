/**
 * A command-line model runs a program on this computer, outside any sandbox, so `runCliAgent` starts one only for the
 * owner's own turn (`agents/cli-owner-turn.ts`): by its origin, never a phone call; or by the door that marked the run.
 * Never in a group, a contact's chat, or a sandboxed chat. Anything else is refused before any program starts, with a
 * failover the model walk moves past, and the owner is told at most once a day for each agent and model.
 */
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TurnOrigin } from "../sessions/message-origin.js";

const hoisted = vi.hoisted(() => ({
  spawn: vi.fn(),
  notifyOperator: vi.fn(async (_params: { message: string }) => undefined),
  principal: new Map<string, string>(),
  titles: new Map<string, string>(),
  filesShares: new Map<string, unknown[]>(),
  sharesUnreadable: false,
}));

vi.mock("../process/supervisor/index.js", () => ({
  getProcessSupervisor: () => ({
    spawn: (...args: unknown[]) => hoisted.spawn(...args),
    cancel: vi.fn(),
    cancelScope: vi.fn(),
    reconcileOrphans: vi.fn(),
    getRecord: vi.fn(),
  }),
}));
vi.mock("../channels/operator/registry.js", () => ({ notifyOperator: hoisted.notifyOperator }));
vi.mock("./bootstrap-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bootstrap-files.js")>()),
  resolveBootstrapContextForRun: async () => ({ bootstrapFiles: [], contextFiles: [] }),
}));
vi.mock("./policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: (agentId: string) => hoisted.principal.get(agentId) ?? "local",
}));
vi.mock("./agent-name.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-name.js")>()),
  resolveAgentName: (_cfg: unknown, agentId: string) => (agentId === "main" ? "Ada" : agentId),
}));
vi.mock("../sharing/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sharing/store.js")>()),
  listSharesForSession: (sessionKey: string) => {
    if (hoisted.sharesUnreadable) {
      throw new Error("store unreadable");
    }
    return hoisted.filesShares.get(sessionKey) ?? [];
  },
}));
vi.mock("../gateway/session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/session-utils.lookup.js")>()),
  loadSessionEntry: (sessionKey: string) => ({
    entry: hoisted.titles.has(sessionKey) ? { title: hoisted.titles.get(sessionKey) } : undefined,
  }),
}));

const { runCliAgent } = await import("./cli-runner.js");
const {
  cliTurnRefusedNotice,
  OUTSIDE_TURN_NO_ANSWER_MESSAGE,
  resetCliTurnNoticesForTest,
  tellOwnerCliTurnRefused,
  chatMayRunProgramsHere,
} = await import("./cli-owner-turn.js");
const { markCliOwnerRun, resetCliOwnerRunsForTest } = await import("./cli-owner-runs.js");
const { FailoverError } = await import("./failover-error.js");

function exited(stdout: string) {
  return {
    runId: "managed",
    pid: 1,
    startedAtMs: 0,
    stdin: undefined,
    wait: async () => ({
      reason: "exit",
      exitCode: 0,
      exitSignal: null,
      durationMs: 1,
      stdout,
      stderr: "",
      timedOut: false,
      noOutputTimedOut: false,
    }),
    cancel: vi.fn(),
  };
}

type Turn = Parameters<typeof runCliAgent>[0]["turn"];

function run(turn: Turn, options: { sessionKey?: string; runId?: string; agentId?: string; config?: object } = {}) {
  return runCliAgent({
    turn,
    sessionId: "s1",
    sessionKey: options.sessionKey ?? "agent:main:main",
    ...(options.agentId ? { agentId: options.agentId } : {}),
    ...(options.config ? { config: options.config as never } : {}),
    sessionFile: "/tmp/session.jsonl",
    workspaceDir: "/tmp",
    prompt: "hi",
    provider: "claude-cli",
    model: "opus",
    timeoutMs: 1_000,
    runId: options.runId ?? `run-${Math.random()}`,
  });
}

async function refusal(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err,
  );
}

const origin = (o: Partial<TurnOrigin> & Pick<TurnOrigin, "origin">): { origin: TurnOrigin } => ({
  origin: { passedOn: false, ...o } as TurnOrigin,
});
const OWNER = origin({ origin: "operator" });

describe("runCliAgent and the turn it answers", () => {
  beforeEach(() => {
    hoisted.spawn.mockReset().mockImplementation(async () => exited("done"));
    hoisted.notifyOperator.mockClear();
    hoisted.principal.clear();
    hoisted.titles.clear();
    hoisted.filesShares.clear();
    hoisted.sharesUnreadable = false;
    resetCliTurnNoticesForTest();
    resetCliOwnerRunsForTest();
  });

  it.each([
    ["a channel contact", origin({ origin: "contact" })],
    ["a group member", origin({ origin: "group" })],
    ["a contact on another installation", origin({ origin: "remote" })],
    ["an API app", origin({ origin: "api" })],
    ["a hook", origin({ origin: "hook", hookSourceId: "whk_test" })],
    ["a phone caller", origin({ origin: "phone" })],
    [
      "a phone call from the owner's own number, with owner authority",
      origin({ origin: "phone", ownerPhoneTurn: true }),
    ],
    ["a turn that cannot be read", origin({ origin: "operator", unreadable: true })],
    ["a turn only a chat's door gave an origin", origin({ origin: "operator", doorDefault: true })],
    ["a run with no owner fields", { run: {} }],
  ])("refuses %s before any program starts, as a failover", async (_, turn) => {
    const error = await refusal(run(turn as Turn));
    expect(error).toBeInstanceOf(FailoverError);
    expect((error as Error).message).toBe(OUTSIDE_TURN_NO_ANSWER_MESSAGE);
    expect((error as Error).message).not.toMatch(/claude|cli|command|program|model|account|sandbox/i);
    expect(hoisted.spawn).not.toHaveBeenCalled();
  });

  it.each([
    ["the owner's own turn", OWNER],
    ["his scheduled job", origin({ origin: "operator", scheduledJobs: ["job-1"] })],
    ["a flow he built, on a call that proved its run", origin({ origin: "operator", hookSourceId: "whk_flow" })],
    [
      "the owner on the dashboard, by the run's fields",
      { run: { senderIsOwner: true, ownerAuthoritySource: "connection" } },
    ],
  ])("starts the program for %s", async (_, turn) => {
    const result = await run(turn as Turn);
    expect(result.payloads?.[0]?.text).toBe("done");
    expect(hoisted.spawn).toHaveBeenCalledTimes(1);
    expect(hoisted.notifyOperator).not.toHaveBeenCalled();
  });

  it("starts the program for the owner's own message in a group when the turn holds only his words", async () => {
    const result = await run({ ...OWNER, ownersWordsOnly: true }, { sessionKey: "agent:main:telegram:group:-1001" });
    expect(result.payloads?.[0]?.text).toBe("done");
  });

  it("refuses the owner's own message in a group with anyone else's words in the turn", async () => {
    const error = await refusal(run(OWNER, { sessionKey: "agent:main:telegram:group:-1001" }));
    expect(error).toBeInstanceOf(FailoverError);
    expect(hoisted.spawn).not.toHaveBeenCalled();
  });

  it.each([
    ["typed with `1p agent` on this computer", { kind: "local-command" as const }],
    ["spoken in his own voice call", { kind: "browser-voice" as const }],
    ["asked by a flow of his that he started", { kind: "flow-ask" as const }],
  ])("starts the program for a turn whose door marked it as the owner's: %s", async (_, door) => {
    const runId = `door-${door.kind}`;
    const turn: Turn = { run: { senderIsOwner: true } };
    // Without the mark, the same turn is refused.
    expect(await refusal(run(turn, { runId }))).toBeInstanceOf(FailoverError);
    const release = markCliOwnerRun(runId, door);
    try {
      const result = await run(turn, { runId });
      expect(result.payloads?.[0]?.text).toBe("done");
    } finally {
      release();
    }
    expect(await refusal(run(turn, { runId }))).toBeInstanceOf(FailoverError);
  });

  it("a door's mark does not open a sandboxed chat", async () => {
    hoisted.principal.set("sandy", "sandboxed");
    const release = markCliOwnerRun("door-local", { kind: "local-command" });
    try {
      for (const options of [
        {
          sessionKey: "agent:sandy:main",
          agentId: "sandy",
          config: { agents: { list: [{ id: "sandy", sandbox: { mode: "all" } }] } },
        },
      ]) {
        expect(await refusal(run({ run: {} }, { runId: "door-local", ...options }))).toBeInstanceOf(FailoverError);
      }
      expect(hoisted.spawn).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });

  it("tells the owner at most once a day for each agent and model, however often others write", async () => {
    await refusal(run(origin({ origin: "contact" }), { sessionKey: "agent:main:telegram:direct:1" }));
    await refusal(run(origin({ origin: "contact" }), { sessionKey: "agent:main:telegram:direct:2" }));
    await refusal(run(origin({ origin: "api" }), { sessionKey: "agent:main:api:app" }));
    await vi.waitFor(() => expect(hoisted.notifyOperator).toHaveBeenCalledTimes(1));
    const notice = hoisted.notifyOperator.mock.calls[0]?.[0];
    expect(notice?.message).toContain("Ada");
    expect(notice?.message).toMatch(/To have such messages answered, choose another model for that chat or agent\.$/);
    expect(notice?.message).not.toContain("agent:main:");
  });

  it("tells the owner again after a day, and for another model at once", () => {
    const now = Date.parse("2026-12-22T08:00:00Z");
    const tell = (model: string, nowMs: number) =>
      tellOwnerCliTurnRefused({
        refusal: "not-owners",
        agentId: "main",
        sessionKey: undefined,
        provider: "claude-cli",
        model,
        nowMs,
      });
    tell("opus", now);
    tell("opus", now + 23 * 3_600_000);
    tell("sonnet", now + 23 * 3_600_000);
    tell("opus", now + 24 * 3_600_000);
    return vi.waitFor(() => expect(hoisted.notifyOperator).toHaveBeenCalledTimes(3));
  });

  it("names the agent, and the chat by its title, in the owner's notice", () => {
    expect(
      cliTurnRefusedNotice({
        refusal: "not-owners",
        agentName: "Ada",
        chatTitle: "Support desk",
        model: "claude-cli/opus",
      }),
    ).toBe(
      'Ada had a message from someone other than you to answer in the chat "Support desk". claude-cli/opus runs as a ' +
        "program on this computer, and only you can use it there, so it didn't answer. To have such messages " +
        "answered, choose another model for that chat or agent.",
    );
    expect(cliTurnRefusedNotice({ refusal: "others-chat", agentName: "Ada", model: "claude-cli/opus" })).toContain(
      "a chat where other people write too",
    );
    expect(cliTurnRefusedNotice({ refusal: "sandboxed-agent", agentName: "Sandy", model: "codex-cli/gpt" })).toContain(
      "outside any sandbox",
    );
  });

  it("lets the owner's next ordinary model answer a refused turn, by the normal walk", async () => {
    const { runWithModelFallback } = await import("./model-fallback.js");
    const { makeModelFallbackCfg } = await import("./test-helpers/model-fallback-config-fixture.js");
    const seen: string[] = [];
    const result = await runWithModelFallback({
      cfg: makeModelFallbackCfg(),
      provider: "claude-cli",
      model: "opus",
      fallbacksOverride: ["p2/m2"],
      run: async (provider, model) => {
        seen.push(`${provider}/${model}`);
        if (provider === "claude-cli") {
          await run(origin({ origin: "contact" }));
          return "unexpected: the program ran";
        }
        return "answered by an ordinary model";
      },
    });
    expect(result.result).toBe("answered by an ordinary model");
    expect(seen).toEqual(["claude-cli/opus", "p2/m2"]);
    expect(hoisted.spawn).not.toHaveBeenCalled();
  });
});

/** A chat with a files share resumes only a program session this runtime started itself (`cliSessionToResume`). */
describe("the program's saved session", () => {
  beforeEach(() => {
    hoisted.spawn.mockReset().mockImplementation(async () => exited("done"));
    hoisted.filesShares.clear();
    hoisted.sharesUnreadable = false;
    resetCliOwnerRunsForTest();
  });

  const resume = (sessionKey: string) =>
    runCliAgent({
      turn: OWNER,
      sessionId: "s1",
      sessionKey,
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp",
      prompt: "hi",
      provider: "codex-cli",
      model: "gpt-5.2-codex",
      timeoutMs: 1_000,
      runId: `resume-${Math.random()}`,
      cliSessionId: "thread-123",
    });
  const argv = () => {
    const call = hoisted.spawn.mock.calls[0]?.[0] as { argv?: string[] } | undefined;
    return call?.argv ?? [];
  };

  it("is resumed in an ordinary chat of the owner's", async () => {
    await resume("agent:main:main");
    expect(argv()).toContain("thread-123");
  });

  it("is not resumed in a chat with a files share, his own or one he joined, ended ones included", async () => {
    hoisted.filesShares.set("agent:main:dashboard:shared", [{ kind: "files", status: "ended" }]);
    await resume("agent:main:dashboard:shared");
    expect(hoisted.spawn).toHaveBeenCalledTimes(1);
    expect(argv()).not.toContain("thread-123");
    expect(argv()).not.toContain("resume");
  });

  it("is not resumed for a heartbeat in its own session", async () => {
    const release = markCliOwnerRun("heartbeat-run", { kind: "isolated-heartbeat", forSessionKey: "agent:main:main" });
    try {
      await runCliAgent({
        turn: OWNER,
        sessionId: "s1",
        sessionKey: "agent:main:main:sentry",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        prompt: "hi",
        provider: "codex-cli",
        model: "gpt-5.2-codex",
        timeoutMs: 1_000,
        runId: "heartbeat-run",
        cliSessionId: "thread-123",
      });
    } finally {
      release();
    }
    expect(argv()).not.toContain("thread-123");
  });

  it("is not resumed when the shares cannot be read", async () => {
    hoisted.sharesUnreadable = true;
    await resume("agent:main:main");
    expect(argv()).not.toContain("thread-123");
  });
});

/** THE SANDBOX RULE's own cases, in one place (`chatMayRunProgramsHere`). */
describe("a chat of an agent with a sandbox", () => {
  beforeEach(() => {
    hoisted.principal.clear();
  });

  const agent = (sandbox: Record<string, unknown>) => ({ agents: { list: [{ id: "sandy", sandbox }] } }) as never;

  it("never runs a program under mode all, the owner's own main chat included", () => {
    expect(chatMayRunProgramsHere({ cfg: agent({ mode: "all" }), agentId: "sandy" })).toBe(false);
  });

  it("never runs a program under mode non-main, its main chat included", () => {
    expect(
      chatMayRunProgramsHere({ cfg: agent({ mode: "non-main", workspaceAccess: "none" }), agentId: "sandy" }),
    ).toBe(false);
  });

  it("takes the instance's default sandbox", () => {
    const cfg = { agents: { defaults: { sandbox: { mode: "non-main" } }, list: [{ id: "sandy" }] } } as never;
    expect(chatMayRunProgramsHere({ cfg, agentId: "sandy" })).toBe(false);
  });

  it("runs one for an agent with no sandbox, and never for one with no local standing", () => {
    expect(chatMayRunProgramsHere({ cfg: {} as never, agentId: "main" })).toBe(true);
    hoisted.principal.set("imported", "none");
    expect(chatMayRunProgramsHere({ cfg: {} as never, agentId: "imported" })).toBe(false);
  });
});

/** The tool gate and the inside rule never read a door's mark. */
describe("the doors' marks stay with the command-line check", () => {
  it("is read by no module of the tool gate or the inside rule", () => {
    const here = path.dirname(new URL(import.meta.url).pathname);
    const policyDir = path.join(here, "tools", "policy");
    const files = [
      ...fs
        .readdirSync(policyDir)
        .filter((name) => name.endsWith(".ts") && !name.includes(".test."))
        .map((name) => path.join(policyDir, name)),
      path.join(here, "turn-origin.ts"),
      path.join(here, "..", "sessions", "message-origin.ts"),
    ];
    for (const file of files) {
      const text = fs.readFileSync(file, "utf-8");
      expect({ file, reads: /cli-owner-runs|cliOwnerRunDoor/.test(text) }).toEqual({ file, reads: false });
    }
  });
});

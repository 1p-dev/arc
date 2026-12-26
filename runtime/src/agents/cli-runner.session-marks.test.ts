/**
 * Through the real `runCliAgent`, with the process supervisor stood in: which saved program session the owner's turn
 * resumes (`cliSessionToResume`, `agents/cli-owner-turn.ts`), and whether the run reports that it started its session
 * itself (`agentMeta.cliSessionStarted`), which marks the session on the chat's row.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TurnOrigin } from "../sessions/message-origin.js";

const hoisted = vi.hoisted(() => ({
  spawn: vi.fn(),
  notifyOperator: vi.fn(async (_params: { message: string }) => undefined),
  filesShares: new Map<string, unknown[]>(),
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
  resolveAgentLocalResourcePrincipal: () => "local",
}));
vi.mock("../sharing/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sharing/store.js")>()),
  listSharesForSession: (sessionKey: string) => hoisted.filesShares.get(sessionKey) ?? [],
}));

vi.mock("../gateway/session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/session-utils.lookup.js")>()),
  loadSessionEntry: () => ({ entry: undefined }),
}));

const { runCliAgent } = await import("./cli-runner.js");
const { resetCliTurnNoticesForTest } = await import("./cli-owner-turn.js");
const { resetCliOwnerRunsForTest } = await import("./cli-owner-runs.js");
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

const OWNER_ORIGIN: TurnOrigin = { origin: "operator", passedOn: false } as TurnOrigin;
const OWNER: Turn = { origin: OWNER_ORIGIN };
const OWNERS_WORDS_ONLY: Turn = { origin: OWNER_ORIGIN, ownersWordsOnly: true };

const GROUP = "agent:main:telegram:group:-1001";
const MAIN = "agent:main:main";

function run(params: { turn: Turn; sessionKey: string; marked?: boolean; config?: object }) {
  return runCliAgent({
    turn: params.turn,
    sessionId: "s1",
    sessionKey: params.sessionKey,
    ...(params.config ? { config: params.config as never } : {}),
    sessionFile: "/tmp/session.jsonl",
    workspaceDir: "/tmp",
    prompt: "hi",
    provider: "codex-cli",
    model: "gpt-5.2-codex",
    timeoutMs: 1_000,
    runId: `marks-${Math.random()}`,
    cliSessionId: "thread-123",
    ...(params.marked === undefined ? {} : { cliSessionMarked: params.marked }),
  });
}

const argv = () => {
  const call = hoisted.spawn.mock.calls[0]?.[0] as { argv?: string[] } | undefined;
  return call?.argv ?? [];
};

describe("runCliAgent and the program session's mark", () => {
  beforeEach(() => {
    hoisted.spawn.mockReset().mockImplementation(async () => exited("done"));
    hoisted.notifyOperator.mockClear();
    hoisted.filesShares.clear();
    resetCliTurnNoticesForTest();
    resetCliOwnerRunsForTest();
  });

  it("resumes a marked session in a group, for the owner's words alone, and reports it was not started here", async () => {
    const result = await run({ turn: OWNERS_WORDS_ONLY, sessionKey: GROUP, marked: true, config: {} });
    expect(hoisted.spawn).toHaveBeenCalledTimes(1);
    expect(argv()).toContain("thread-123");
    expect(argv()).toContain("resume");
    expect(result.meta.agentMeta?.cliSessionStarted).toBe(false);
  });

  it("starts an unmarked session fresh in the same group, and reports it was started here", async () => {
    const result = await run({ turn: OWNERS_WORDS_ONLY, sessionKey: GROUP, marked: false, config: {} });
    expect(hoisted.spawn).toHaveBeenCalledTimes(1);
    expect(argv()).not.toContain("thread-123");
    expect(argv()).not.toContain("resume");
    expect(result.meta.agentMeta?.cliSessionStarted).toBe(true);
    await vi.waitFor(() => expect(hoisted.notifyOperator).toHaveBeenCalledTimes(1));
  });

  it("starts fresh when the caller does not say the session is marked", async () => {
    const result = await run({ turn: OWNERS_WORDS_ONLY, sessionKey: GROUP, config: {} });
    expect(argv()).not.toContain("thread-123");
    expect(result.meta.agentMeta?.cliSessionStarted).toBe(true);
  });

  it("resumes an unmarked session in an ordinary chat of the owner's on an install that takes nothing from outside", async () => {
    const result = await run({ turn: OWNER, sessionKey: MAIN, marked: false, config: {} });
    expect(argv()).toContain("thread-123");
    expect(result.meta.agentMeta?.cliSessionStarted).toBe(false);
    expect(hoisted.notifyOperator).not.toHaveBeenCalled();
  });

  it("starts an unmarked session fresh in an ordinary chat on an install with webhooks on", async () => {
    const result = await run({ turn: OWNER, sessionKey: MAIN, marked: false, config: { hooks: { enabled: true } } });
    expect(hoisted.spawn).toHaveBeenCalledTimes(1);
    expect(argv()).not.toContain("thread-123");
    expect(result.meta.agentMeta?.cliSessionStarted).toBe(true);
  });

  it("resumes a marked session in an ordinary chat on an install with webhooks on", async () => {
    const result = await run({ turn: OWNER, sessionKey: MAIN, marked: true, config: { hooks: { enabled: true } } });
    expect(argv()).toContain("thread-123");
    expect(result.meta.agentMeta?.cliSessionStarted).toBe(false);
  });

  it("refuses the owner's turn in a group without his words alone, before any program starts", async () => {
    const error = await run({ turn: OWNER, sessionKey: GROUP, marked: true, config: {} }).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(FailoverError);
    expect(hoisted.spawn).not.toHaveBeenCalled();
  });
});

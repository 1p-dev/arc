import { setTimeout as sleep } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import type {
  AcpRuntime,
  AcpRuntimeEvent,
  AcpRuntimeHandle,
  AcpRuntimeTurnInput,
  AcpSteerOutcome,
} from "../runtime/types.js";

/**
 * A message for a harness whose turn runs: steered into that turn where its harness offers it (`steerTurn`), and a
 * prompt the durable input queue delivers cuts only a turn older than its message (`AcpRunTurnInput.queuedAt`).
 */

const hoisted = vi.hoisted(() => ({
  readAcpSessionEntryMock: vi.fn(),
  upsertAcpSessionMetaMock: vi.fn(),
  requireAcpRuntimeBackendMock: vi.fn(),
}));

vi.mock("../runtime/session-meta.js", () => ({
  listAcpSessionEntries: async () => [],
  // The real read returns the stored row as `entry` with its `acp` beside it (`session-meta.ts`), and the manager reads
  // `entry` (`resolveSession`). Fixtures here give only `acp`, so fill `entry` from it the way the real read would.
  readAcpSessionEntry: (params: unknown) => {
    const read = hoisted.readAcpSessionEntryMock(params) as { acp?: unknown; entry?: unknown } | null | undefined;
    if (!read || read.entry !== undefined || read.acp === undefined) {
      return read;
    }
    return { ...read, entry: { acp: read.acp } };
  },
  upsertAcpSessionMeta: (params: unknown) => hoisted.upsertAcpSessionMetaMock(params),
}));

// Every harness session runs only through Arc's endpoint, or does not start (`harness-endpoint.ts`): here the endpoint's
// reads answer that the session routes, so these tests keep to what they are about.
vi.mock("./harness-endpoint.runtime.js", () => ({
  harnessPoolRoutingAccount: async () => "routes",
  harnessSessionWasRouted: async () => true,
  readHarnessEndpointModels: async () => ({ main: "claude-opus-5-5", served: [] }),
  ensureHarnessSessionKey: async () => ({ keyId: "ak_test" }),
  endTakenHarnessSessionKey: async () => {},
  checkHarnessSessionPoolAllowed: async () => ({ ok: true }),
}));

vi.mock("../runtime/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime/registry.js")>()),
  requireAcpRuntimeBackend: (backendId?: string) => hoisted.requireAcpRuntimeBackendMock(backendId),
}));

let AcpSessionManager: typeof import("./manager.js").AcpSessionManager;

const cfg = { acp: { enabled: true, backend: "acpx", dispatch: { enabled: true } } } as const;
const KEY = "agent:claude:acp:steer-1";

function readySessionMeta(): SessionAcpMeta {
  return {
    backend: "acpx",
    agent: "claude",
    runtimeSessionName: "runtime-1",
    mode: "persistent",
    state: "idle",
    lastActivityAt: Date.now(),
  };
}

/**
 * A runtime whose turn on "long task" runs until it is aborted or released; every other turn ends at once. With
 * `steer`, it offers steering.
 */
function createRuntime(steer?: (input: { handle: AcpRuntimeHandle; text: string }) => Promise<AcpSteerOutcome>) {
  const turns: string[] = [];
  const state: { entered: boolean; signal?: AbortSignal; handle?: AcpRuntimeHandle; release: () => void } = {
    entered: false,
    release: () => {},
  };
  const cancel = vi.fn(async () => {});
  const runtime: AcpRuntime = {
    ensureSession: async (input) => ({
      sessionKey: input.sessionKey,
      backend: "acpx",
      runtimeSessionName: `${input.sessionKey}:${input.mode}:runtime`,
    }),
    runTurn: async function* (input: AcpRuntimeTurnInput): AsyncGenerator<AcpRuntimeEvent> {
      turns.push(input.text);
      if (input.text !== "long task") {
        yield { type: "done", stopReason: "end_turn" };
        return;
      }
      state.entered = true;
      state.signal = input.signal;
      state.handle = input.handle;
      const aborted = await new Promise<boolean>((resolve) => {
        state.release = () => resolve(false);
        if (input.signal?.aborted) {
          resolve(true);
          return;
        }
        input.signal?.addEventListener("abort", () => resolve(true), { once: true });
      });
      yield { type: "done", stopReason: aborted ? "cancelled" : "end_turn" };
    },
    getStatus: async () => ({ summary: "status=alive", details: { status: "alive" } }),
    getCapabilities: async () => ({ controls: ["session/status"] }),
    setMode: async () => {},
    setConfigOption: async () => {},
    cancel,
    close: async () => {},
    routesThroughEndpoint: () => true,
    ...(steer ? { steer, offersSteering: () => true } : {}),
  };
  return { runtime, turns, state, cancel };
}

describe("steering a message into a harness's running turn", () => {
  beforeEach(async () => {
    vi.resetModules();
    ({ AcpSessionManager } = await import("./manager.js"));
    hoisted.readAcpSessionEntryMock.mockReset().mockReturnValue({
      sessionKey: KEY,
      storeSessionKey: KEY,
      acp: readySessionMeta(),
    });
    hoisted.upsertAcpSessionMetaMock.mockReset().mockResolvedValue(null);
    hoisted.requireAcpRuntimeBackendMock.mockReset();
  });

  it("finds no turn when none runs, and asks the runtime nothing", async () => {
    const steer = vi.fn(async (): Promise<AcpSteerOutcome> => "injected");
    const { runtime } = createRuntime(steer);
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime });
    const manager = new AcpSessionManager();

    expect(await manager.steerTurn({ cfg, sessionKey: KEY, text: "hi", row: { role: "user" } })).toBe("no-turn");
    // A turn that has ended is no turn either.
    await manager.runTurn({ cfg, sessionKey: KEY, text: "quick", mode: "prompt", requestId: "r-1" });
    expect(manager.hasRunningTurn(KEY)).toBe(false);
    expect(await manager.steerTurn({ cfg, sessionKey: KEY, text: "hi", row: { role: "user" } })).toBe("no-turn");
    expect(steer).not.toHaveBeenCalled();
  });

  it("is unsupported by a runtime with no steer, and the running turn goes on uncut", async () => {
    const { runtime, state } = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime });
    const onSteered = vi.fn();
    const manager = new AcpSessionManager();
    const running = manager.runTurn({
      cfg,
      sessionKey: KEY,
      text: "long task",
      mode: "prompt",
      requestId: "r-1",
      onSteered,
    });
    await vi.waitFor(() => expect(state.entered).toBe(true));
    expect(manager.hasRunningTurn(KEY)).toBe(true);
    expect(manager.runningTurnOffersSteering(KEY)).toBe(false);

    expect(await manager.steerTurn({ cfg, sessionKey: KEY, text: "hi", row: { role: "user" } })).toBe("unsupported");
    expect(onSteered).not.toHaveBeenCalled();
    expect(state.signal?.aborted).toBe(false);

    state.release();
    await running;
  });

  it("injects into the running turn: the runtime is asked with the turn's handle, the turn writes the row, and is not cut", async () => {
    const steer = vi.fn(
      async (_input: { handle: AcpRuntimeHandle; text: string }): Promise<AcpSteerOutcome> => "injected",
    );
    const { runtime, state, turns, cancel } = createRuntime(steer);
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime });
    const onSteered = vi.fn();
    const manager = new AcpSessionManager();
    const running = manager.runTurn({
      cfg,
      sessionKey: KEY,
      text: "long task",
      mode: "prompt",
      requestId: "r-1",
      onSteered,
    });
    await vi.waitFor(() => expect(state.entered).toBe(true));
    expect(manager.runningTurnOffersSteering(KEY)).toBe(true);
    const row = { role: "user", content: "also this", clientMessageId: "steered-1" };

    expect(await manager.steerTurn({ cfg, sessionKey: KEY, text: "also this", row })).toBe("injected");

    expect(steer).toHaveBeenCalledTimes(1);
    expect(steer).toHaveBeenCalledWith({ handle: state.handle, text: "also this" });
    expect(onSteered).toHaveBeenCalledTimes(1);
    expect(onSteered).toHaveBeenCalledWith(row);
    expect(state.signal?.aborted).toBe(false);
    expect(manager.hasRunningTurn(KEY)).toBe(true);

    state.release();
    await running;
    expect(cancel).not.toHaveBeenCalled();
    expect(turns).toEqual(["long task"]);
  });

  it("writes no row for a steer the runtime did not take", async () => {
    const steer = vi.fn(async (): Promise<AcpSteerOutcome> => "failed");
    const { runtime, state } = createRuntime(steer);
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime });
    const onSteered = vi.fn();
    const manager = new AcpSessionManager();
    const running = manager.runTurn({
      cfg,
      sessionKey: KEY,
      text: "long task",
      mode: "prompt",
      requestId: "r-1",
      onSteered,
    });
    await vi.waitFor(() => expect(state.entered).toBe(true));

    expect(await manager.steerTurn({ cfg, sessionKey: KEY, text: "hi", row: { role: "user" } })).toBe("failed");
    expect(onSteered).not.toHaveBeenCalled();
    expect(state.signal?.aborted).toBe(false);

    state.release();
    await running;
  });
});

describe("a queued prompt cuts only a turn older than its message", () => {
  beforeEach(async () => {
    vi.resetModules();
    ({ AcpSessionManager } = await import("./manager.js"));
    hoisted.readAcpSessionEntryMock.mockReset().mockReturnValue({
      sessionKey: KEY,
      storeSessionKey: KEY,
      acp: readySessionMeta(),
    });
    hoisted.upsertAcpSessionMetaMock.mockReset().mockResolvedValue(null);
    hoisted.requireAcpRuntimeBackendMock.mockReset();
  });

  async function startLongTurn() {
    const created = createRuntime();
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime: created.runtime });
    const manager = new AcpSessionManager();
    const first = manager.runTurn({ cfg, sessionKey: KEY, text: "long task", mode: "prompt", requestId: "r-1" });
    await vi.waitFor(() => expect(created.state.entered).toBe(true));
    return { ...created, manager, first };
  }

  it("waits behind a turn that started after it was queued, and runs once that turn ends, never cutting it", async () => {
    const { manager, first, state, turns } = await startLongTurn();

    const second = manager.runTurn({
      cfg,
      sessionKey: KEY,
      text: "queued earlier",
      mode: "prompt",
      requestId: "r-2",
      queuedAt: Date.now() - 60_000,
    });
    await sleep(50);
    expect(state.signal?.aborted).toBe(false);
    expect(turns).toEqual(["long task"]);

    state.release();
    await Promise.all([first, second]);
    expect(state.signal?.aborted).toBe(false);
    expect(turns).toEqual(["long task", "queued earlier"]);
  });

  it("cuts a turn that started before it was queued, and is sent next (cancel and send)", async () => {
    const { manager, first, state, turns } = await startLongTurn();

    const second = manager.runTurn({
      cfg,
      sessionKey: KEY,
      text: "queued later",
      mode: "prompt",
      requestId: "r-2",
      queuedAt: Date.now() + 1,
    });
    await Promise.all([first, second]);

    expect(state.signal?.aborted).toBe(true);
    expect(turns).toEqual(["long task", "queued later"]);
  });

  it("cuts the running turn as before when the prompt carries no queuedAt", async () => {
    const { manager, first, state, turns } = await startLongTurn();

    const second = manager.runTurn({ cfg, sessionKey: KEY, text: "sent now", mode: "prompt", requestId: "r-2" });
    await Promise.all([first, second]);

    expect(state.signal?.aborted).toBe(true);
    expect(turns).toEqual(["long task", "sent now"]);
  });
});

describe("a message sent while the turn ahead of it is being set up", () => {
  beforeEach(async () => {
    vi.resetModules();
    ({ AcpSessionManager } = await import("./manager.js"));
    hoisted.readAcpSessionEntryMock.mockReset().mockReturnValue({
      sessionKey: KEY,
      storeSessionKey: KEY,
      acp: readySessionMeta(),
    });
    hoisted.upsertAcpSessionMetaMock.mockReset().mockResolvedValue(null);
    hoisted.requireAcpRuntimeBackendMock.mockReset();
  });

  /** A turn whose session is still opening, until `open` is called. */
  async function startSettingUp(steer: (text: string) => Promise<AcpSteerOutcome>) {
    const created = createRuntime(async ({ text }) => await steer(text));
    let open = () => {};
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    const ensureSession = created.runtime.ensureSession.bind(created.runtime);
    const ensuring = vi.fn();
    created.runtime.ensureSession = async (input) => {
      ensuring();
      await opened;
      return await ensureSession(input);
    };
    hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime: created.runtime });
    const manager = new AcpSessionManager();
    const first = manager.runTurn({ cfg, sessionKey: KEY, text: "long task", mode: "prompt", requestId: "r-1" });
    await vi.waitFor(() => expect(ensuring).toHaveBeenCalled());
    const onJoined = vi.fn();
    const sendWhileSettingUp = (text: string) =>
      manager.runTurn({
        cfg,
        sessionKey: KEY,
        text,
        mode: "prompt",
        requestId: `r-${text}`,
        joinRunningTurn: {
          join: async () =>
            (await manager.steerTurn({ cfg, sessionKey: KEY, text, row: { role: "user" }, waitedForTurn: true })) ===
            "injected",
          onJoined,
        },
      });
    return { ...created, manager, first, open, onJoined, sendWhileSettingUp };
  }

  it("joins that turn first, and a message steered in meanwhile follows it", async () => {
    const steered: string[] = [];
    let answerFirst = () => {};
    const firstAnswer = new Promise<void>((resolve) => {
      answerFirst = resolve;
    });
    const setUp = await startSettingUp(async (text) => {
      steered.push(text);
      if (text === "typed while it started") {
        await firstAnswer;
      }
      return "injected";
    });
    const { manager, first, state, turns, onJoined } = setUp;
    expect(manager.isSettingUpTurn(KEY)).toBe(true);
    const waiting = setUp.sendWhileSettingUp("typed while it started");
    // Its place is taken before the turn ahead goes on.
    await sleep(20);
    setUp.open();
    await vi.waitFor(() => expect(steered).toEqual(["typed while it started"]));

    const later = manager.steerTurn({ cfg, sessionKey: KEY, text: "sent later", row: { role: "user" } });
    await sleep(20);
    expect(steered).toEqual(["typed while it started"]);
    answerFirst();

    // Both are in while the turn runs on: it is closed to neither, and cut by neither.
    await waiting;
    expect(await later).toBe("injected");
    expect(steered).toEqual(["typed while it started", "sent later"]);
    expect(onJoined).toHaveBeenCalledTimes(1);
    expect(state.signal?.aborted).toBe(false);

    state.release();
    await first;
    expect(turns).toEqual(["long task"]);
  });

  it("runs next, and leaves the turn uncut, when that turn does not take it", async () => {
    const setUp = await startSettingUp(async () => "failed");
    const waiting = setUp.sendWhileSettingUp("typed while it started");
    // Its place is taken before the turn ahead goes on.
    await sleep(20);
    setUp.open();
    await vi.waitFor(() => expect(setUp.state.entered).toBe(true));
    await sleep(20);
    expect(setUp.state.signal?.aborted).toBe(false);

    setUp.state.release();
    await Promise.all([setUp.first, waiting]);
    expect(setUp.onJoined).not.toHaveBeenCalled();
    expect(setUp.turns).toEqual(["long task", "typed while it started"]);
  });

  it("does not go into a turn once it was taken back while it waited its place", async () => {
    let answerFirst = () => {};
    const firstAnswer = new Promise<void>((resolve) => {
      answerFirst = resolve;
    });
    const steered: string[] = [];
    const setUp = await startSettingUp(async (text) => {
      steered.push(text);
      await firstAnswer;
      return "injected";
    });
    const waiting = setUp.sendWhileSettingUp("typed while it started");
    // Its place is taken before the turn ahead goes on.
    await sleep(20);
    setUp.open();
    await vi.waitFor(() => expect(steered).toHaveLength(1));
    const later = setUp.manager.steerTurn({
      cfg,
      sessionKey: KEY,
      text: "taken back",
      row: { role: "user" },
      withdrawn: () => true,
    });
    answerFirst();
    expect(await later).toBe("no-turn");
    await waiting;
    expect(steered).toEqual(["typed while it started"]);
    setUp.state.release();
    await setUp.first;
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import type { AcpRuntime, AcpRuntimeEnsureInput, AcpRuntimeHandle, AcpRuntimeTurnInput } from "../runtime/types.js";
import { HAND_OVER_RESENT_LEAD } from "./manager.hand-over-meta.js";

/**
 * A harness session opens at its first turn (`harness-client/live-session.ts`), so its ACP session id exists only from
 * inside that turn. mai, 24 Nov 2026: three harnesses cut by a gateway restart during their first turn came back on a
 * new Claude Code conversation with none of their brief, since the id was stored only after a turn ended and the
 * restart's ensure had nothing to resume. The turn now stores the id as soon as the session opens, before its prompt.
 */

const hoisted = vi.hoisted(() => ({
  store: new Map<string, { acp?: SessionAcpMeta }>(),
  writes: [] as SessionAcpMeta[],
  requireAcpRuntimeBackendMock: vi.fn(),
}));

vi.mock("../runtime/session-meta.js", () => ({
  listAcpSessionEntries: async () => [],
  readAcpSessionEntry: (params: { sessionKey: string }) => {
    const entry = hoisted.store.get(params.sessionKey);
    return entry ? { sessionKey: params.sessionKey, storeSessionKey: params.sessionKey, entry, acp: entry.acp } : null;
  },
  upsertAcpSessionMeta: async (params: {
    sessionKey: string;
    mutate: (current: SessionAcpMeta | undefined, entry: { acp?: SessionAcpMeta } | undefined) => unknown;
  }) => {
    const entry = hoisted.store.get(params.sessionKey);
    const next = params.mutate(entry?.acp, entry) as SessionAcpMeta | null | undefined;
    if (next === undefined) {
      return entry ?? null;
    }
    if (next === null) {
      hoisted.store.delete(params.sessionKey);
      return null;
    }
    const nextEntry = { ...entry, acp: next };
    hoisted.store.set(params.sessionKey, nextEntry);
    hoisted.writes.push(next);
    return nextEntry;
  },
}));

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
const KEY = "agent:codex:acp:first-turn";

/** How a scripted turn goes: the session opens on `opensAs` (when given), optionally reporting `currentModel`, then ends or is cut. */
type TurnPlan = { opensAs?: string; currentModel?: string; cut?: boolean };

/**
 * A runtime that, like Arc's harness client, opens its session inside the turn: its handle carries no id until then,
 * and its status reports the id it opened on. A cut turn never ends, as one is when the gateway goes.
 */
function createRuntime() {
  const plans: TurnPlan[] = [];
  let openedAs: string | undefined;
  const opened: Array<() => void> = [];
  const ensureSession = vi.fn(
    async (input: AcpRuntimeEnsureInput): Promise<AcpRuntimeHandle> => ({
      sessionKey: input.sessionKey,
      backend: "acpx",
      runtimeSessionName: `${input.sessionKey}:${input.mode}`,
      ...(input.resumeSessionId
        ? { backendSessionId: input.resumeSessionId, agentSessionId: input.resumeSessionId }
        : {}),
    }),
  );
  const runTurn = vi.fn((input: AcpRuntimeTurnInput) => {
    const plan = plans.shift() ?? {};
    return (async function* () {
      if (plan.opensAs) {
        openedAs = plan.opensAs;
        await input.onSessionOpened?.({
          sessionId: plan.opensAs,
          ...(plan.currentModel ? { currentModel: plan.currentModel } : {}),
        });
      }
      opened.shift()?.();
      if (plan.cut) {
        await new Promise<never>(() => {});
      }
      yield { type: "done" as const };
    })();
  });
  const runtime: AcpRuntime = {
    ensureSession,
    runTurn,
    getStatus: async () => ({
      summary: "status=alive",
      ...(openedAs ? { backendSessionId: openedAs, agentSessionId: openedAs } : {}),
      details: { status: "alive" },
    }),
    getCapabilities: async () => ({ controls: ["session/set_mode", "session/set_config_option", "session/status"] }),
    setMode: async () => {},
    setConfigOption: async () => {},
    cancel: async () => {},
    close: async () => {},
    routesThroughEndpoint: () => true,
  };
  /** Resolves once the next turn has opened its session and is about to prompt it. */
  const nextOpened = () => new Promise<void>((resolve) => opened.push(resolve));
  return { runtime, plans, ensureSession, runTurn, nextOpened };
}

function useRuntime() {
  const state = createRuntime();
  hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime: state.runtime });
  return state;
}

function storedId(): string | undefined {
  const identity = hoisted.store.get(KEY)?.acp?.identity;
  return identity?.acpxSessionId ?? identity?.agentSessionId;
}

function turn(manager: InstanceType<typeof AcpSessionManager>, text: string): Promise<void> {
  return manager.runTurn({ cfg, sessionKey: KEY, text, mode: "prompt", requestId: `r-${text}` });
}

describe("a harness session's id is stored as its session opens", () => {
  beforeEach(async () => {
    vi.resetModules();
    ({ AcpSessionManager } = await import("./manager.js"));
    hoisted.store.clear();
    hoisted.writes.length = 0;
    hoisted.requireAcpRuntimeBackendMock.mockReset();
  });

  it("resumes a harness cut by a restart during its first turn, by the id that turn opened", async () => {
    const runtime = useRuntime();
    const before = new AcpSessionManager();
    await before.initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "persistent" });
    runtime.plans.push({ opensAs: "conv-1", cut: true });
    const opened = runtime.nextOpened();
    void turn(before, "the brief");
    await opened;

    expect(storedId()).toBe("conv-1");

    // The gateway restarts: a new manager, and the restart's turn.
    const after = new AcpSessionManager();
    await turn(after, "resume your interrupted task");

    expect(runtime.ensureSession.mock.calls.at(-1)?.[0].resumeSessionId).toBe("conv-1");
    // Its first-prompt brief, which the cut turn already carried, is sent again said to be the same one.
    const [cut, resumed] = runtime.runTurn.mock.calls.map(([input]) => input.text);
    expect(cut?.startsWith(HAND_OVER_RESENT_LEAD)).toBe(false);
    expect(resumed?.startsWith(`${HAND_OVER_RESENT_LEAD}\n\n`)).toBe(true);
    expect(resumed?.slice(HAND_OVER_RESENT_LEAD.length + 2)).toContain("resume your interrupted task");
  });

  it("stores the new id when a later turn's session opened on another one", async () => {
    const runtime = useRuntime();
    const manager = new AcpSessionManager();
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "persistent" });
    runtime.plans.push({ opensAs: "conv-1" });
    await turn(manager, "first");
    expect(storedId()).toBe("conv-1");

    runtime.plans.push({ opensAs: "conv-2", cut: true });
    const opened = runtime.nextOpened();
    void turn(manager, "second");
    await opened;

    expect(storedId()).toBe("conv-2");
    await turn(new AcpSessionManager(), "resume your interrupted task");
    expect(runtime.ensureSession.mock.calls.at(-1)?.[0].resumeSessionId).toBe("conv-2");
  });

  it("writes nothing when the turn's session opened on the id already stored", async () => {
    const runtime = useRuntime();
    const manager = new AcpSessionManager();
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "persistent" });
    runtime.plans.push({ opensAs: "conv-1" });
    await turn(manager, "first");
    const stamp = hoisted.store.get(KEY)?.acp?.identity?.lastUpdatedAt;

    runtime.plans.push({ opensAs: "conv-1", cut: true });
    const opened = runtime.nextOpened();
    const writesBefore = hoisted.writes.length;
    // A rewrite would stamp a later time than turn 1's.
    const clock = vi.spyOn(Date, "now").mockReturnValue((stamp ?? 0) + 60_000);
    void turn(manager, "second");
    await opened;
    clock.mockRestore();

    // The turn's own state writes carry the identity as it was; none rewrites it.
    const after = hoisted.writes.slice(writesBefore);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((meta) => meta.identity?.lastUpdatedAt === stamp)).toBe(true);
    expect(storedId()).toBe("conv-1");
  });

  it("stores no id for a oneshot session, which closes after its turn and is never resumed", async () => {
    const runtime = useRuntime();
    const manager = new AcpSessionManager();
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "oneshot" });
    runtime.plans.push({ opensAs: "conv-1" });
    await turn(manager, "once");

    expect(storedId()).toBeUndefined();
  });

  it("opens a harness cut before its session opened fresh at the next turn, since it holds nothing to resume", async () => {
    const runtime = useRuntime();
    const before = new AcpSessionManager();
    await before.initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "persistent" });
    runtime.plans.push({ cut: true });
    const reached = runtime.nextOpened();
    void turn(before, "the brief");
    await reached;

    expect(storedId()).toBeUndefined();
    await turn(new AcpSessionManager(), "resume your interrupted task");
    expect(runtime.ensureSession.mock.calls.at(-1)?.[0].resumeSessionId).toBeUndefined();
  });

  it("stores the opened session's currentModel before the first prompt runs (T-6c1d8e2f9a47)", async () => {
    const runtime = useRuntime();
    const manager = new AcpSessionManager();
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "persistent" });
    runtime.plans.push({ opensAs: "conv-agy-1", currentModel: "gemini-4-neon", cut: true });
    const opened = runtime.nextOpened();
    void turn(manager, "the brief");
    await opened;

    expect(storedId()).toBe("conv-agy-1");
    expect(hoisted.store.get(KEY)?.acp?.currentModel).toBe("gemini-4-neon");
  });
});

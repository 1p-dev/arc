import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import { HOST_RULES_FRAME } from "../../plugins/operator-extensions/first-prompt.js";
import type { OperatorExtension } from "../../plugins/operator-extensions/load.js";
import { FIXTURE_HOST_RULES, writeHostRulesPackage } from "../../plugins/operator-extensions/package.test-fixtures.js";
import type { AcpRuntime, AcpRuntimeEnsureInput, AcpRuntimeEvent, AcpRuntimeHandle } from "../runtime/types.js";
import { HARNESS_TURN_ENDS_BRIEF, NO_PLAYER_ONE_MCP_BRIEF } from "./harness-mcp.js";

/**
 * A first prompt's brief for a session nobody started, whose runtime connects no Player One MCP: a turn is its whole
 * run (lane D, `withHarnessFirstPromptBrief`), and its reply is its report.
 */
function firstPromptLead(task: string): string {
  return `${HARNESS_TURN_ENDS_BRIEF}\n${NO_PLAYER_ONE_MCP_BRIEF}\n\n${task}`;
}

/**
 * The install's host rules reach every ACP coding harness on the first
 * prompt of each harness session Player One starts, and only there: the
 * harness's own history carries it from then on (private-repo/1p/plans/install-extensions/,
 * open question 2). The store double keeps one real entry per key, so the
 * pending flag survives exactly what a real store would keep.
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
let setOperatorExtensionsForTest: typeof import("../../plugins/operator-extensions/state.js").setOperatorExtensionsForTest;
let prependHostRules: typeof import("../../plugins/operator-extensions/first-prompt.js").prependHostRules;

const cfg = { acp: { enabled: true, backend: "acpx", dispatch: { enabled: true } } } as const;
const KEY = "agent:codex:acp:operator-1";

// A package that replaces nano-guard and adds a nano-* skill, as a hosting provider's does.
const packageBase = mkdtempSync(path.join(os.tmpdir(), "acp-operator-package-"));
const acmePackage: OperatorExtension = writeHostRulesPackage(packageBase);
afterAll(() => rmSync(packageBase, { recursive: true, force: true }));

type TurnScript = (text: string) => AsyncGenerator<AcpRuntimeEvent>;

function createRuntime() {
  const sent: string[] = [];
  const scripts: TurnScript[] = [];
  let ensured = 0;
  const ensureSession = vi.fn(async (input: AcpRuntimeEnsureInput): Promise<AcpRuntimeHandle> => {
    ensured += 1;
    return {
      sessionKey: input.sessionKey,
      backend: "acpx",
      runtimeSessionName: `${input.sessionKey}:${input.mode}:runtime-${ensured}`,
    };
  });
  const runTurn = vi.fn((input: { text: string; signal?: AbortSignal }) => {
    // As AcpxRuntime does: an already-aborted turn returns before its prompt is spawned.
    if (input.signal?.aborted) {
      return (async function* (): AsyncGenerator<AcpRuntimeEvent> {})();
    }
    sent.push(input.text);
    const script = scripts.shift();
    if (script) {
      return script(input.text);
    }
    return (async function* () {
      yield { type: "done" as const };
    })();
  });
  const getStatus = vi.fn(async () => ({ summary: "status=alive", details: { status: "alive" } }));
  const runtime: AcpRuntime = {
    ensureSession,
    runTurn,
    getStatus,
    getCapabilities: async () => ({ controls: ["session/set_mode", "session/set_config_option", "session/status"] }),
    setMode: async () => {},
    setConfigOption: async () => {},
    cancel: async () => {},
    close: async () => {},
    routesThroughEndpoint: () => true,
  };
  return { runtime, sent, scripts, ensureSession, getStatus };
}

function useRuntime() {
  const state = createRuntime();
  hoisted.requireAcpRuntimeBackendMock.mockReturnValue({ id: "acpx", runtime: state.runtime });
  return state;
}

function withPackages(packages: OperatorExtension[]): void {
  setOperatorExtensionsForTest({ dirs: [], packages, refused: [] });
}

async function turn(
  manager: InstanceType<typeof AcpSessionManager>,
  text: string,
  mode: "prompt" | "steer" = "prompt",
) {
  await manager.runTurn({ cfg, sessionKey: KEY, text, mode, requestId: `r-${text}` });
}

function pending(): boolean {
  return hoisted.store.get(KEY)?.acp?.operatorPromptPending === true;
}

/**
 * A harness whose stored session cannot be resumed (its home did not survive a
 * pod roll): `resumeSessionId` fails, and the plain ensure returns
 * `fallbackSessionId`, or a new harness session id when it is not given.
 */
function failResumes(runtime: ReturnType<typeof createRuntime>, fallbackSessionId?: string): void {
  let created = 0;
  runtime.ensureSession.mockImplementation(async (input) => {
    if (input.resumeSessionId) {
      throw new Error(`session/load failed: no session ${input.resumeSessionId}`);
    }
    created += 1;
    return {
      sessionKey: input.sessionKey,
      backend: "acpx",
      runtimeSessionName: `${input.sessionKey}:${input.mode}:runtime-${created}`,
      backendSessionId: created === 1 ? "acpx-session-1" : (fallbackSessionId ?? `acpx-session-${created}`),
    };
  });
}

describe("ACP harness sessions and the host rules", () => {
  beforeEach(async () => {
    vi.resetModules();
    ({ AcpSessionManager } = await import("./manager.js"));
    ({ setOperatorExtensionsForTest } = await import("../../plugins/operator-extensions/state.js"));
    ({ prependHostRules } = await import("../../plugins/operator-extensions/first-prompt.js"));
    hoisted.store.clear();
    hoisted.writes.length = 0;
    hoisted.requireAcpRuntimeBackendMock.mockReset();
    withPackages([acmePackage]);
  });

  afterEach(() => {
    setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
  });

  it("leads a fresh session's first turn, and only that turn, with the text", async () => {
    const runtime = useRuntime();
    const manager = new AcpSessionManager();
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "persistent" });
    expect(pending()).toBe(true);

    await turn(manager, "fix the test");
    await turn(manager, "now the docs");

    expect(runtime.sent).toEqual([prependHostRules(firstPromptLead("fix the test"), [acmePackage]), "now the docs"]);
    expect(runtime.sent[0]).toBe(
      `${HOST_RULES_FRAME}\n\n${FIXTURE_HOST_RULES}\n\n---\n\n${firstPromptLead("fix the test")}`,
    );
    expect(runtime.sent[0]?.endsWith("\n\nfix the test")).toBe(true);
    expect(pending()).toBe(false);
  });

  it("never sends it to a session that resumed an existing harness session", async () => {
    const runtime = useRuntime();
    const manager = new AcpSessionManager();
    await manager.initializeSession({
      cfg,
      sessionKey: KEY,
      agent: "codex",
      mode: "persistent",
      resumeSessionId: "7f4a78e0-f6be-43fe-855c-c1c4fd229bc4",
    });
    expect(pending()).toBe(false);

    await turn(manager, "carry on");

    expect(runtime.sent).toEqual(["carry on"]);
  });

  it("sends the guard alone on a fresh session's first turn with no operator packages", async () => {
    withPackages([]);
    const runtime = useRuntime();
    const manager = new AcpSessionManager();
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "persistent" });
    await turn(manager, "fix the test");
    await turn(manager, "now the docs");

    expect(runtime.sent).toEqual([prependHostRules(firstPromptLead("fix the test"), []), "now the docs"]);
    expect(runtime.sent[0]).toContain("## nano-guard/SKILL.md\n\n# Guard rules");
    expect(runtime.sent[0]).not.toContain(FIXTURE_HOST_RULES);
    expect(pending()).toBe(false);
  });

  it("sends the guard on every turn of a oneshot session with no operator packages", async () => {
    withPackages([]);
    const runtime = useRuntime();
    const manager = new AcpSessionManager();
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "oneshot" });
    await turn(manager, "first");
    await turn(manager, "second");

    expect(runtime.sent).toEqual([
      prependHostRules(firstPromptLead("first"), []),
      prependHostRules(firstPromptLead("second"), []),
    ]);
  });

  it("keeps it for the next turn when the caller aborts before the harness was sent the turn", async () => {
    const runtime = useRuntime();
    const manager = new AcpSessionManager();
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "persistent" });
    // The user presses stop while the turn is still checking the harness, after the actor started.
    const caller = new AbortController();
    runtime.getStatus.mockImplementationOnce(async () => {
      caller.abort();
      return { summary: "status=alive", details: { status: "alive" } };
    });

    await manager.runTurn({
      cfg,
      sessionKey: KEY,
      text: "first",
      mode: "prompt",
      requestId: "r-first",
      signal: caller.signal,
    });
    expect(runtime.getStatus).toHaveBeenCalled();
    expect(runtime.sent).toEqual([]);
    expect(pending()).toBe(true);
    await turn(manager, "second");

    expect(runtime.sent).toEqual([prependHostRules(firstPromptLead("second"), [acmePackage])]);
    expect(pending()).toBe(false);
  });

  // These three pinned the fresh fallback (25 Nov 2026, removed): a failed resume now holds the session instead
  // (`acp/runtime/resume-held.ts`), so each pins the held rule where it stood, with the host rules.
  function storedId(): string | undefined {
    const identity = hoisted.store.get(KEY)?.acp?.identity as
      | { acpxSessionId?: string; agentSessionId?: string }
      | undefined;
    return identity?.acpxSessionId ?? identity?.agentSessionId;
  }

  it("holds the session when resuming the stored harness session fails: no other session, its id kept, nothing sent", async () => {
    const runtime = useRuntime();
    failResumes(runtime);
    // The first turn on the process that opened the session (no resume); the next process resumes it.
    const opened = new AcpSessionManager();
    await opened.initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "persistent" });
    await turn(opened, "first");
    const before = storedId();
    expect(pending()).toBe(false);

    const restarted = new AcpSessionManager();
    await expect(turn(restarted, "second")).rejects.toThrow(
      /could not be resumed.*It is held: nothing was started fresh/su,
    );

    expect(runtime.ensureSession.mock.calls.filter(([input]) => !input.resumeSessionId)).toHaveLength(1);
    expect(runtime.ensureSession.mock.calls.at(-1)?.[0].resumeSessionId).toBe("acpx-session-1");
    expect(storedId()).toBe(before);
    expect(runtime.sent).toEqual([prependHostRules(firstPromptLead("first"), [acmePackage])]);
    expect(pending()).toBe(false);
  });

  it("owes the host rules no second time when a held session later resumes its own harness session", async () => {
    const runtime = useRuntime();
    failResumes(runtime);
    // The first turn on the process that opened the session (no resume); the next process resumes it.
    const opened = new AcpSessionManager();
    await opened.initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "persistent" });
    await turn(opened, "first");
    await expect(turn(new AcpSessionManager(), "second")).rejects.toThrow(/It is held/u);

    // Its computer is back: the stored session resumes.
    runtime.ensureSession.mockImplementation(async (input) => ({
      sessionKey: input.sessionKey,
      backend: "acpx",
      runtimeSessionName: `${input.sessionKey}:${input.mode}:runtime-back`,
      backendSessionId: input.resumeSessionId ?? "acpx-session-new",
    }));
    await turn(new AcpSessionManager(), "third");

    expect(runtime.ensureSession.mock.calls.at(-1)?.[0].resumeSessionId).toBe("acpx-session-1");
    expect(runtime.sent).toEqual([prependHostRules(firstPromptLead("first"), [acmePackage]), "third"]);
  });

  it("holds the session with no operator packages too, and owes no guard again", async () => {
    withPackages([]);
    const runtime = useRuntime();
    failResumes(runtime);
    // The first turn on the process that opened the session (no resume); the next process resumes it.
    const opened = new AcpSessionManager();
    await opened.initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "persistent" });
    await turn(opened, "first");
    await expect(turn(new AcpSessionManager(), "second")).rejects.toThrow(/It is held/u);

    expect(runtime.sent).toEqual([prependHostRules(firstPromptLead("first"), [])]);
    expect(pending()).toBe(false);
  });

  it("sends it again after a first turn that failed before any output, then stops", async () => {
    const runtime = useRuntime();
    runtime.scripts.push(async function* () {
      yield { type: "error" as const, message: "Authentication required" };
    });
    const manager = new AcpSessionManager();
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "persistent" });

    await expect(turn(manager, "first")).rejects.toThrow("Authentication required");
    expect(pending()).toBe(true);
    await turn(manager, "second");
    await turn(manager, "third");

    expect(runtime.sent).toEqual([
      prependHostRules(firstPromptLead("first"), [acmePackage]),
      prependHostRules(firstPromptLead("second"), [acmePackage]),
      "third",
    ]);
  });

  it("counts a first turn that failed after the harness answered as delivered", async () => {
    const runtime = useRuntime();
    runtime.scripts.push(async function* () {
      yield { type: "text_delta" as const, text: "on it" };
      yield { type: "error" as const, message: "harness crashed" };
    });
    const manager = new AcpSessionManager();
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "persistent" });

    await expect(turn(manager, "first")).rejects.toThrow("harness crashed");
    expect(pending()).toBe(false);
    await turn(manager, "second");

    expect(runtime.sent).toEqual([prependHostRules(firstPromptLead("first"), [acmePackage]), "second"]);
  });

  it("still delivers it when the gateway restarts between the spawn and the first turn", async () => {
    const runtime = useRuntime();
    await new AcpSessionManager().initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "persistent" });

    const restarted = new AcpSessionManager();
    await turn(restarted, "first");

    // The restarted manager re-ensured the handle and rewrote the meta before the turn.
    expect(runtime.ensureSession).toHaveBeenCalledTimes(2);
    expect(runtime.sent).toEqual([prependHostRules(firstPromptLead("first"), [acmePackage])]);
    expect(pending()).toBe(false);
  });

  it("keeps it through the handle re-ensure after a restart when that first turn then fails", async () => {
    const runtime = useRuntime();
    runtime.scripts.push(async function* () {
      yield { type: "error" as const, message: "Authentication required" };
    });
    await new AcpSessionManager().initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "persistent" });

    const restarted = new AcpSessionManager();
    await expect(turn(restarted, "first")).rejects.toThrow("Authentication required");
    expect(pending()).toBe(true);
    await turn(restarted, "second");

    expect(runtime.sent).toEqual([
      prependHostRules(firstPromptLead("first"), [acmePackage]),
      prependHostRules(firstPromptLead("second"), [acmePackage]),
    ]);
  });

  it("survives the runtime-option, mode and status rewrites of the meta before the first turn", async () => {
    const runtime = useRuntime();
    runtime.getStatus.mockResolvedValue({
      summary: "status=alive",
      details: { status: "alive", agentSessionId: "agent-session-1" },
    } as never);
    const manager = new AcpSessionManager();
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "persistent" });

    await manager.updateSessionRuntimeOptions({ cfg, sessionKey: KEY, patch: { timeoutSeconds: 120 } });
    expect(pending()).toBe(true);
    await manager.setSessionRuntimeMode({ cfg, sessionKey: KEY, runtimeMode: "plan" });
    expect(pending()).toBe(true);
    await manager.getSessionStatus({ cfg, sessionKey: KEY });
    expect(hoisted.store.get(KEY)?.acp?.identity?.agentSessionId).toBe("agent-session-1");
    expect(pending()).toBe(true);

    await turn(manager, "first");
    expect(runtime.sent).toEqual([prependHostRules(firstPromptLead("first"), [acmePackage])]);
  });

  it("arms it again when a binding resets its session in place", async () => {
    const runtime = useRuntime();
    const manager = new AcpSessionManager();
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "persistent" });
    await turn(manager, "first");

    await manager.closeSession({ cfg, sessionKey: KEY, reason: "reset-in-place-reset", clearMeta: false });
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "persistent" });
    await turn(manager, "after reset");

    expect(runtime.sent).toEqual([
      prependHostRules(firstPromptLead("first"), [acmePackage]),
      prependHostRules(firstPromptLead("after reset"), [acmePackage]),
    ]);
  });

  it("leads a first turn sent as a steer", async () => {
    const runtime = useRuntime();
    const manager = new AcpSessionManager();
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "persistent" });

    await turn(manager, "change course", "steer");

    expect(runtime.sent).toEqual([prependHostRules(firstPromptLead("change course"), [acmePackage])]);
  });

  it("leads every turn of a oneshot session, whose harness session closes after each turn", async () => {
    const runtime = useRuntime();
    const manager = new AcpSessionManager();
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "codex", mode: "oneshot" });

    await turn(manager, "first");
    await turn(manager, "second");

    expect(runtime.sent).toEqual([
      prependHostRules(firstPromptLead("first"), [acmePackage]),
      prependHostRules(firstPromptLead("second"), [acmePackage]),
    ]);
  });

  it("spares a resumed oneshot session's first turn, then leads the fresh ones after it", async () => {
    const runtime = useRuntime();
    const manager = new AcpSessionManager();
    await manager.initializeSession({
      cfg,
      sessionKey: KEY,
      agent: "codex",
      mode: "oneshot",
      resumeSessionId: "7f4a78e0-f6be-43fe-855c-c1c4fd229bc4",
    });

    await turn(manager, "first");
    await turn(manager, "second");

    expect(runtime.sent).toEqual(["first", prependHostRules(firstPromptLead("second"), [acmePackage])]);
  });
});

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { __testing as runsTesting, setActiveEmbeddedRun } from "./pi-embedded-runner/runs.js";
import {
  createPendingDescendantCounter,
  isActiveSubagentRun,
  listControlledSubagentRunsAndSessions,
  resolveControlledSubagentTarget,
} from "./subagent-control.js";
import { addSubagentRunForTests, resetSubagentRegistryForTests } from "./subagent-registry.js";

/**
 * Shakedown 0.3.188, finding F3: `oc_subagents` could not reach a helper
 * started with `teammate action="start"` -- `list` reported `active: []` and
 * `kill` answered "Unknown subagent session" for a helper that was
 * demonstrably working. A teammate helper is spawned through `sessions.create`
 * plus the parent's `childSessionKeys` forward index, never through
 * `subagent-spawn`, so the registry holds no run for it.
 */

const PARENT = "agent:main:dashboard:parent";
const HELPER = "agent:writer:subagent:a2a-11111111-2222-3333-4444-555555555555";
const HELPER_SESSION_ID = "session-helper-1";
const REGISTERED_CHILD = "agent:coder:subagent:spawned-1";

const cfg = { session: { mainKey: "main", scope: "per-sender" } } as PlayerOneConfig;

let sessionsModule: typeof import("../config/sessions.js");
let store: Record<string, SessionEntry>;

function activeHandle() {
  return {
    queueMessage: async () => {},
    steerCustom: (message: unknown) => message as object,
    steerMessage: (message: unknown) => message as object,
    isStreaming: () => true,
    isCompacting: () => false,
    abort: () => {},
  } as Parameters<typeof setActiveEmbeddedRun>[1];
}

describe("oc_subagents reaches teammate-started helpers", () => {
  beforeAll(async () => {
    sessionsModule = await import("../config/sessions.js");
  });

  beforeEach(() => {
    resetSubagentRegistryForTests({ persist: false });
    runsTesting.resetActiveEmbeddedRuns();
    store = {
      [PARENT]: { sessionId: "session-parent", childSessionKeys: [HELPER] } as unknown as SessionEntry,
      [HELPER]: {
        sessionId: HELPER_SESSION_ID,
        label: "team-chat-main-abcd1234",
        model: "anthropic/claude",
        updatedAt: 2_000,
      } as unknown as SessionEntry,
    };
    // The resolver is a point query since #735, so the double is one too.
    // Spying on `loadSessionStore` here would compile, pass, and test nothing.
    vi.spyOn(sessionsModule, "getSessionEntry").mockImplementation((_storePath: string, key: string) => store[key]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    runsTesting.resetActiveEmbeddedRuns();
    resetSubagentRegistryForTests({ persist: false });
  });

  it("lists a working teammate helper as active", () => {
    setActiveEmbeddedRun(HELPER_SESSION_ID, activeHandle(), HELPER, "writer");

    const runs = listControlledSubagentRunsAndSessions({ cfg, controllerSessionKey: PARENT });
    const pendingDescendantCount = createPendingDescendantCounter();

    expect(runs.map((run) => run.childSessionKey)).toContain(HELPER);
    const helper = runs.find((run) => run.childSessionKey === HELPER);
    expect(helper).toBeDefined();
    expect(isActiveSubagentRun(helper as never, pendingDescendantCount)).toBe(true);
    expect(helper?.label).toBe("team-chat-main-abcd1234");
  });

  it("resolves the helper by the sessionKey teammate returned, so kill can reach it", () => {
    setActiveEmbeddedRun(HELPER_SESSION_ID, activeHandle(), HELPER, "writer");

    const runs = listControlledSubagentRunsAndSessions({ cfg, controllerSessionKey: PARENT });
    const pendingDescendantCount = createPendingDescendantCounter();
    const resolved = resolveControlledSubagentTarget(runs, HELPER, {
      recentMinutes: 30,
      isActive: (entry) => isActiveSubagentRun(entry, pendingDescendantCount),
    });

    expect(resolved.error).toBeUndefined();
    expect(resolved.entry?.childSessionKey).toBe(HELPER);
    // The controller owns it, so the kill path's ownership check passes.
    expect(resolved.entry?.controllerSessionKey).toBe(PARENT);
  });

  // Control: liveness is read from the run, not assumed from the index.
  it("reports a helper with no active run as ended, not running", () => {
    const runs = listControlledSubagentRunsAndSessions({ cfg, controllerSessionKey: PARENT });
    const helper = runs.find((run) => run.childSessionKey === HELPER);

    expect(helper).toBeDefined();
    expect(helper?.endedAt).toBeDefined();
    expect(isActiveSubagentRun(helper as never, createPendingDescendantCounter())).toBe(false);
  });

  // Control: the registry still owns every child it knows; no duplicate row.
  it("does not duplicate a child the registry already holds a run for", () => {
    store[PARENT] = {
      sessionId: "session-parent",
      childSessionKeys: [HELPER, REGISTERED_CHILD],
    } as unknown as SessionEntry;
    store[REGISTERED_CHILD] = { sessionId: "session-registered" } as unknown as SessionEntry;
    addSubagentRunForTests({
      runId: "run-1",
      childSessionKey: REGISTERED_CHILD,
      controllerSessionKey: PARENT,
      requesterSessionKey: PARENT,
      requesterDisplayKey: PARENT,
      task: "spawned by subagent-spawn",
      cleanup: "keep",
      createdAt: 1,
      startedAt: 1,
      accumulatedRuntimeMs: 0,
      cleanupHandled: false,
    } as never);

    const runs = listControlledSubagentRunsAndSessions({ cfg, controllerSessionKey: PARENT });

    expect(runs.filter((run) => run.childSessionKey === REGISTERED_CHILD)).toHaveLength(1);
    expect(runs.find((run) => run.childSessionKey === REGISTERED_CHILD)?.runId).toBe("run-1");
    expect(runs.filter((run) => run.childSessionKey === HELPER)).toHaveLength(1);
  });
});

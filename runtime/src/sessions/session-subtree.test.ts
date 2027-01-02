import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handOverSessionTurn } from "../agents/pi-embedded-runner/handed-over-turns.js";
import { noteRunQueued, resetQueuedRunsForTest } from "../agents/pi-embedded-runner/queued-runs.js";
import {
  __testing as runsTesting,
  beginPendingSessionTurn,
  holdWaitingTurn,
  setActiveEmbeddedRun,
} from "../agents/pi-embedded-runner/runs.js";
import { closeChatCatalogDbForTests, getChatCatalogDb, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { clearAcceptPending, markAcceptPending } from "../gateway/accept-pending.js";
import { beginGatewayInstance } from "../gateway/active-runs.js";
import { markSessionCompacting, resetCompactingSessionsForTest } from "../gateway/session-activity.js";
import type { LineageEntryReader } from "./session-lineage.js";
import {
  createSessionAncestryCheck,
  hasSessionBelow,
  isInSameTree,
  isSessionAncestor,
  listSessionsAbove,
  listSessionsBelow,
  MAX_SUBTREE_DEPTH,
  POST_RESTART_RUNNING_GRACE_MS,
  sessionTreeKind,
  sessionTreeState,
} from "./session-subtree.js";

/**
 * The subtree helper: listing reads the catalogue, authority reads the store.
 *
 * The catalogue side seeds a temporary 1p.db, as session-team.test.ts does;
 * the entry side is a map behind the store's batched read. The authority side
 * is driven through an injected reader, which is the store's lineage fields
 * and nothing else, so each case says exactly what the store holds.
 */

const entries = new Map<string, SessionEntry>();

vi.mock("../config/sessions/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions/store.js")>();
  return {
    ...actual,
    getManySessionEntries: (_storePath: string, keys: readonly string[]) =>
      new Map(keys.flatMap((key) => (entries.has(key) ? [[key, entries.get(key)!] as const] : []))),
  };
});

const MAIN = "agent:main:main";
const MANAGER = "agent:main:subagent:manager";
const WORKER = "agent:main:subagent:worker";
const HELPER = "agent:writer:subagent:a2a-helper";
const SIBLING = "agent:main:subagent:sibling";
const NEPHEW = "agent:main:subagent:nephew";
const OTHER_ROOT = "agent:main:dashboard:other";
const OTHER_CHILD = "agent:main:subagent:other-child";

let directory = "";

beforeEach(() => {
  entries.clear();
  runsTesting.resetActiveEmbeddedRuns();
  resetCompactingSessionsForTest();
  directory = mkdtempSync(join(tmpdir(), "player-one-session-subtree-"));
  setChatCatalogDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("player-one.gatewayStartedAtMs")];
  vi.useRealTimers();
  runsTesting.resetActiveEmbeddedRuns();
  resetCompactingSessionsForTest();
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function seed(key: string, leadKey: string | null, rootKey: string, depth: number): void {
  const stamp = new Date("2026-11-10T00:00:00.000Z").toISOString();
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, title, leadKey, rootKey, depth, messageCount,
          lastTextAt, createdAt, updatedAt, deletedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL)`,
    )
    .run(key, `sid-${key}`, key.split(":")[1] ?? "main", `title ${key}`, leadKey, rootKey, depth, stamp, stamp, stamp);
}

/** MAIN > MANAGER > WORKER > HELPER, with SIBLING > NEPHEW beside MANAGER, and a second tree. */
function seedTeams(): void {
  seed(MAIN, null, MAIN, 0);
  seed(MANAGER, MAIN, MAIN, 1);
  seed(SIBLING, MAIN, MAIN, 1);
  seed(WORKER, MANAGER, MAIN, 2);
  seed(NEPHEW, SIBLING, MAIN, 2);
  seed(HELPER, WORKER, MAIN, 3);
  seed(OTHER_ROOT, null, OTHER_ROOT, 0);
  seed(OTHER_CHILD, OTHER_ROOT, OTHER_ROOT, 1);
}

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

describe("listSessionsBelow", () => {
  // Protocol test 3: a manager whose next turn waited 91 s for a slot read
  // `done` the whole time.
  it("shows a session whose turn waits in a lane as queued, not as its last run ended", () => {
    seedTeams();
    entries.set(MANAGER, { sessionId: "sid-manager", updatedAt: 1, status: "done" } as SessionEntry);
    entries.set(SIBLING, { sessionId: "sid-sibling", updatedAt: 1, status: "done" } as SessionEntry);
    noteRunQueued({
      runId: "run-waiting",
      sessionKey: MANAGER,
      lane: "main",
      info: { queuedAhead: 3, activeCount: 4, current: () => ({ queuedAhead: 3, activeCount: 4 }) },
    });
    try {
      const below = listSessionsBelow({ sessionKey: MAIN });
      expect(below.nodes.map((node) => [node.key, node.state])).toEqual([
        [MANAGER, "queued"],
        [SIBLING, "done"],
      ]);
    } finally {
      resetQueuedRunsForTest();
    }
  });

  it("lists one level below by default", () => {
    seedTeams();
    const below = listSessionsBelow({ sessionKey: MAIN });
    expect(below.nodes.map((node) => [node.key, node.parentKey, node.depth])).toEqual([
      [MANAGER, MAIN, 1],
      [SIBLING, MAIN, 1],
    ]);
    expect(below.truncated).toBe(false);
  });

  // The unattended-promise guard's question: has this session started
  // anything, in any turn? A session that ended still counts; a session
  // beside it, or one the catalogue does not hold, does not.
  it("hasSessionBelow says whether anything hangs below, and nothing more", () => {
    seedTeams();
    entries.set(MANAGER, { sessionId: "sid-manager", updatedAt: 1, status: "done" } as SessionEntry);
    expect(hasSessionBelow(MAIN)).toBe(true);
    expect(hasSessionBelow(WORKER)).toBe(true);
    expect(hasSessionBelow(HELPER)).toBe(false);
    expect(hasSessionBelow(NEPHEW)).toBe(false);
    expect(hasSessionBelow("agent:main:dashboard:never-indexed")).toBe(false);
    expect(hasSessionBelow("")).toBe(false);
  });

  it("reaches the levels asked for, each node after its parent", () => {
    seedTeams();
    const below = listSessionsBelow({ sessionKey: MAIN, maxDepth: 3 });
    expect(below.nodes.map((node) => [node.key, node.parentKey, node.depth])).toEqual([
      [MANAGER, MAIN, 1],
      [SIBLING, MAIN, 1],
      [WORKER, MANAGER, 2],
      [NEPHEW, SIBLING, 2],
      [HELPER, WORKER, 3],
    ]);
  });

  it("a branch holds only what hangs from it, never a sibling's subtree or another tree", () => {
    seedTeams();
    const below = listSessionsBelow({ sessionKey: MANAGER, maxDepth: MAX_SUBTREE_DEPTH });
    expect(below.nodes.map((node) => [node.key, node.depth])).toEqual([
      [WORKER, 1],
      [HELPER, 2],
    ]);
  });

  it("reads levels relative to the session, whatever its own depth in the team", () => {
    seedTeams();
    expect(listSessionsBelow({ sessionKey: WORKER, maxDepth: 1 }).nodes.map((node) => [node.key, node.depth])).toEqual([
      [HELPER, 1],
    ]);
  });

  it("stops at the limit and says so", () => {
    seed(MAIN, null, MAIN, 0);
    for (let index = 0; index < 4; index += 1) {
      seed(`${WORKER}-${index}`, MAIN, MAIN, 1);
    }
    const below = listSessionsBelow({ sessionKey: MAIN, limit: 3 });
    expect(below.nodes).toHaveLength(3);
    expect(below.truncated).toBe(true);
  });

  it("a session the catalogue never indexed has nothing below it", () => {
    expect(listSessionsBelow({ sessionKey: "agent:main:chat:unknown", maxDepth: 3 })).toEqual({
      sessionKey: "agent:main:chat:unknown",
      nodes: [],
      truncated: false,
    });
  });

  it("each node carries its agent, kind, state, label, title and the description its creator wrote", () => {
    seed(MAIN, null, MAIN, 0);
    seed(WORKER, MAIN, MAIN, 1);
    seed("agent:codex:acp:harness", MAIN, MAIN, 1);
    seed(HELPER, MAIN, MAIN, 1);
    entries.set(WORKER, {
      sessionId: "sid-worker",
      updatedAt: 1,
      label: "worker-1",
      description: "Fix the login form.",
    } as SessionEntry);
    entries.set("agent:codex:acp:harness", {
      sessionId: "sid-harness",
      updatedAt: 1,
      acp: { agent: "codex", mode: "persistent", state: "running" },
    } as unknown as SessionEntry);
    entries.set(HELPER, { sessionId: "sid-helper", updatedAt: 1, status: "done" } as SessionEntry);
    setActiveEmbeddedRun("sid-worker", activeHandle(), WORKER, "main");

    const byKey = new Map(listSessionsBelow({ sessionKey: MAIN }).nodes.map((node) => [node.key, node]));
    expect(byKey.get(WORKER)).toEqual({
      key: WORKER,
      parentKey: MAIN,
      depth: 1,
      label: "worker-1",
      title: `title ${WORKER}`,
      agentId: "main",
      kind: "subagent",
      state: "running",
      description: "Fix the login form.",
    });
    expect(byKey.get("agent:codex:acp:harness")).toMatchObject({ kind: "acp", state: "running", agentId: "codex" });
    expect(byKey.get(HELPER)).toMatchObject({ kind: "subagent", state: "done", agentId: "writer" });
  });

  it("a node carries the line the session set about itself beside its creator's description", () => {
    seed(MAIN, null, MAIN, 0);
    seed(WORKER, MAIN, MAIN, 1);
    entries.set(WORKER, {
      sessionId: "sid-worker",
      updatedAt: 1,
      description: "Fix the login form.",
      statusLine: "running the auth tests",
    } as SessionEntry);
    expect(listSessionsBelow({ sessionKey: MAIN }).nodes[0]).toMatchObject({
      description: "Fix the login form.",
      statusLine: "running the auth tests",
    });
  });

  it("a branch is read by its own links, however many sessions the team holds elsewhere", () => {
    seedTeams();
    // More than one read's worth under the sibling, at the worker's depth and
    // sorting ahead of it: a read of the team's levels would stop short.
    const db = getChatCatalogDb();
    db.exec("BEGIN");
    for (let index = 0; index < 1001; index += 1) {
      seed(`agent:main:subagent:aaa-${String(index).padStart(4, "0")}`, SIBLING, MAIN, 2);
    }
    db.exec("COMMIT");

    const below = listSessionsBelow({ sessionKey: MANAGER, maxDepth: 2 });
    expect(below.nodes.map((node) => node.key)).toEqual([WORKER, HELPER]);
    expect(below.truncated).toBe(false);
  });
});

describe("listSessionsAbove", () => {
  it("looks up one level by default: the session's own creator", () => {
    seedTeams();
    expect(listSessionsAbove({ sessionKey: HELPER }).map((node) => [node.key, node.parentKey, node.depth])).toEqual([
      [WORKER, MANAGER, 1],
    ]);
  });

  it("climbs to the root nearest first when asked for more", () => {
    seedTeams();
    expect(
      listSessionsAbove({ sessionKey: HELPER, maxDepth: MAX_SUBTREE_DEPTH }).map((node) => [
        node.key,
        node.parentKey,
        node.depth,
      ]),
    ).toEqual([
      [WORKER, MANAGER, 1],
      [MANAGER, MAIN, 2],
      [MAIN, null, 3],
    ]);
  });

  it("a root has nothing above it", () => {
    seedTeams();
    expect(listSessionsAbove({ sessionKey: MAIN, maxDepth: 3 })).toEqual([]);
  });
});

describe("sessionTreeKind and sessionTreeState", () => {
  it.each([
    [{ key: "agent:codex:acp:1", hasAcp: false }, "acp"],
    [{ key: "agent:main:main", hasAcp: true }, "acp"],
    [{ key: "agent:main:subagent:1", hasAcp: false }, "subagent"],
    [{ key: "agent:main:dashboard:1", hasAcp: false }, "chat"],
  ] as const)("the kind of %o is %s", (input, kind) => {
    expect(sessionTreeKind(input)).toBe(kind);
  });

  it.each([
    [{ acpState: "error", runActive: true }, "error"],
    [{ status: "done", runActive: true }, "running"],
    [{ status: "killed", runActive: false }, "killed"],
    [{ runActive: false }, "idle"],
    // A turn waiting in a lane is where the session stands, not its last run's
    // outcome (protocol test 3: a manager read `done` for 91 s).
    [{ status: "done", runActive: false, runQueued: true }, "queued"],
    [{ status: "done", runActive: true, runQueued: true }, "running"],
    [{ acpState: "idle", runActive: false, runQueued: true }, "idle"],
    // A turn paused in turn-budget for disk overrides stale "done" (T-1202 / T-4d8b1e6a3c92).
    [{ status: "done", runActive: false, pauseReason: "disk" }, "paused"],
    [{ status: "done", runActive: true, pauseReason: "disk" }, "running"],
    // A session waiting for an account cooldown reset stays "waiting" until its run starts (T-1210).
    [{ status: "waiting", runActive: false }, "waiting"],
    [{ status: "waiting", runActive: true }, "running"],
    // A harness session keeps its own ACP state unchanged.
    [{ acpState: "idle", status: "waiting", runActive: false }, "waiting"],
    [{ acpState: "running", status: "waiting", runActive: false }, "running"],
    [{ acpState: "running", runActive: false }, "running"],
    // Stale persisted "running" on an embedded session never reports running without a live run.
    [{ status: "running", runActive: false }, "idle"],
    [{ status: "running", runActive: false, runQueued: true }, "queued"],
    [{ status: "running", runActive: false, pauseReason: "disk" }, "paused"],
  ] as const)("the state of %o is %s", (input, state) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + POST_RESTART_RUNNING_GRACE_MS);
    expect(sessionTreeState(input)).toBe(state);
  });

  it("believes stored running during the post-restart grace window and drops it after ten minutes", () => {
    expect(sessionTreeState({ status: "running", runActive: false })).toBe("running");
    vi.useFakeTimers({ toFake: ["Date"] });
    const afterFirstGrace = Date.now() + POST_RESTART_RUNNING_GRACE_MS;
    vi.setSystemTime(afterFirstGrace);
    expect(sessionTreeState({ status: "running", runActive: false })).toBe("idle");

    // An in-process SIGUSR1 restart re-arms the grace window via beginGatewayInstance().
    beginGatewayInstance();
    expect(sessionTreeState({ status: "running", runActive: false })).toBe("running");
    vi.setSystemTime(afterFirstGrace + POST_RESTART_RUNNING_GRACE_MS);
    expect(sessionTreeState({ status: "running", runActive: false })).toBe("idle");
  });

  it("never reports stale persisted running as running for embedded sessions, while keeping harness and live waits intact", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + POST_RESTART_RUNNING_GRACE_MS);
    seed(MAIN, null, MAIN, 0);
    seed(WORKER, MAIN, MAIN, 1);
    seed("agent:codex:acp:harness", MAIN, MAIN, 1);
    seed(HELPER, MAIN, MAIN, 1);
    seed(SIBLING, MAIN, MAIN, 1);
    seed(NEPHEW, MAIN, MAIN, 1);
    entries.set(WORKER, { sessionId: "sid-worker", updatedAt: 1, status: "running" } as SessionEntry);
    entries.set("agent:codex:acp:harness", {
      sessionId: "sid-acp-harness",
      updatedAt: 1,
      status: "running",
      acp: { agent: "codex", mode: "persistent", state: "running" },
    } as unknown as SessionEntry);
    entries.set(HELPER, { sessionId: "sid-helper", updatedAt: 1, status: "done" } as SessionEntry);
    entries.set(SIBLING, { sessionId: "sid-sibling", updatedAt: 1, status: "done" } as SessionEntry);
    entries.set(NEPHEW, { sessionId: "sid-nephew", updatedAt: 1, status: "done" } as SessionEntry);

    // Waiting between retries counts as running; handed-over and accept-pending turns count as queued.
    const releaseWaiting = holdWaitingTurn("sid-helper", {
      runId: "r-wait",
      sessionKey: HELPER,
      stop: () => {},
    });
    const handedOver = handOverSessionTurn({ sessionKey: SIBLING, runId: "r-hand" });
    markAcceptPending({ sessionKey: NEPHEW, runId: "r-accept" });
    try {
      const byKey = new Map(listSessionsBelow({ sessionKey: MAIN }).nodes.map((node) => [node.key, node]));
      expect(byKey.get(WORKER)?.state).toBe("idle");
      expect(byKey.get("agent:codex:acp:harness")?.state).toBe("running");
      expect(byKey.get(HELPER)?.state).toBe("running");
      expect(byKey.get(SIBLING)?.state).toBe("queued");
      expect(byKey.get(NEPHEW)?.state).toBe("queued");
    } finally {
      releaseWaiting();
      handedOver.end();
      clearAcceptPending({ sessionKey: NEPHEW, runId: "r-accept" });
    }

    // Standalone/pre-turn compaction reads as running, and pending dispatch reads as queued.
    markSessionCompacting(WORKER, true);
    const releasePending = beginPendingSessionTurn(SIBLING);
    try {
      const during = new Map(listSessionsBelow({ sessionKey: MAIN }).nodes.map((node) => [node.key, node]));
      expect(during.get(WORKER)?.state).toBe("running");
      expect(during.get(SIBLING)?.state).toBe("queued");
    } finally {
      markSessionCompacting(WORKER, false);
      releasePending();
    }
    const after = new Map(listSessionsBelow({ sessionKey: MAIN }).nodes.map((node) => [node.key, node]));
    expect(after.get(WORKER)?.state).toBe("idle");
    expect(after.get(SIBLING)?.state).toBe("done");
  });
});

/** A store holding only the lineage links, so every case says exactly what it holds. */
function storeReader(links: Record<string, Partial<SessionEntry>>): LineageEntryReader & { reads: string[] } {
  const reads: string[] = [];
  const read = ((key: string) => {
    reads.push(key);
    return links[key];
  }) as LineageEntryReader & { reads: string[] };
  read.reads = reads;
  return read;
}

const TREE = {
  [MAIN]: {},
  [MANAGER]: { spawnedBy: MAIN },
  [SIBLING]: { spawnedBy: MAIN },
  [WORKER]: { spawnedBy: MANAGER },
  [NEPHEW]: { spawnedBy: SIBLING },
  [HELPER]: { spawnedBy: WORKER },
  [OTHER_ROOT]: {},
  [OTHER_CHILD]: { spawnedBy: OTHER_ROOT },
};

describe("isSessionAncestor reads the stored links, nothing else", () => {
  it.each([
    ["a direct parent", MANAGER, WORKER],
    ["a grandparent", MAIN, WORKER],
    ["the root, three levels up", MAIN, HELPER],
  ])("%s is an ancestor", (_name, ancestorKey, sessionKey) => {
    expect(isSessionAncestor({ ancestorKey, sessionKey, read: storeReader(TREE) })).toBe(true);
  });

  it.each([
    ["a sibling", SIBLING, MANAGER],
    ["a sibling's child", NEPHEW, WORKER],
    ["a descendant over its ancestor", WORKER, MANAGER],
    ["a descendant over the root", HELPER, MAIN],
    ["a session in another tree", OTHER_ROOT, WORKER],
    ["a session in another tree over its root", MAIN, OTHER_CHILD],
    ["a session over itself", MANAGER, MANAGER],
    ["an empty key", "", WORKER],
  ])("%s is refused", (_name, ancestorKey, sessionKey) => {
    expect(isSessionAncestor({ ancestorKey, sessionKey, read: storeReader(TREE) })).toBe(false);
  });

  it("a dashboard child's parentSessionKey is a link like spawnedBy", () => {
    const read = storeReader({ [MAIN]: {}, "agent:main:dashboard:child": { parentSessionKey: MAIN } });
    expect(isSessionAncestor({ ancestorKey: MAIN, sessionKey: "agent:main:dashboard:child", read })).toBe(true);
  });

  it("a moved session is below its new manager by reportsTo, and no longer below the one that started it", () => {
    const read = storeReader({ ...TREE, [WORKER]: { spawnedBy: MANAGER, reportsTo: SIBLING } });
    expect(isSessionAncestor({ ancestorKey: SIBLING, sessionKey: WORKER, read })).toBe(true);
    expect(isSessionAncestor({ ancestorKey: MAIN, sessionKey: WORKER, read })).toBe(true);
    expect(isSessionAncestor({ ancestorKey: MANAGER, sessionKey: WORKER, read })).toBe(false);
    // What it started comes along: its helper is below the new manager too.
    expect(isSessionAncestor({ ancestorKey: SIBLING, sessionKey: HELPER, read })).toBe(true);
    expect(isSessionAncestor({ ancestorKey: MANAGER, sessionKey: HELPER, read })).toBe(false);
  });

  it("stamped root and depth claiming the caller's tree grant nothing", () => {
    // The worker's stamps say it is under OTHER_ROOT; its link says MANAGER.
    const read = storeReader({
      ...TREE,
      [WORKER]: { spawnedBy: MANAGER, rootSessionKey: OTHER_ROOT, spawnDepth: 1 },
    });
    expect(isSessionAncestor({ ancestorKey: OTHER_ROOT, sessionKey: WORKER, read })).toBe(false);
    expect(isSessionAncestor({ ancestorKey: MAIN, sessionKey: WORKER, read })).toBe(true);
  });

  it("a key shaped as nested under the caller grants nothing", () => {
    const forged = `${OTHER_CHILD}:subagent:victim`;
    const read = storeReader({ ...TREE, [forged]: { spawnedBy: MANAGER } });
    expect(isSessionAncestor({ ancestorKey: OTHER_CHILD, sessionKey: forged, read })).toBe(false);
  });

  it("a catalogue row naming the caller as lead grants nothing", () => {
    seedTeams();
    // The projection claims the worker hangs from OTHER_ROOT; the store does not.
    getChatCatalogDb()
      .prepare("UPDATE session_index SET leadKey = ?, rootKey = ? WHERE sessionKey = ?")
      .run(OTHER_ROOT, OTHER_ROOT, WORKER);
    expect(isSessionAncestor({ ancestorKey: OTHER_ROOT, sessionKey: WORKER, read: storeReader(TREE) })).toBe(false);
  });

  it("a cycle in the stored links proves nothing either way", () => {
    const a = "agent:main:subagent:cycle-a";
    const b = "agent:main:subagent:cycle-b";
    const read = storeReader({ [a]: { spawnedBy: b }, [b]: { spawnedBy: a } });
    expect(isSessionAncestor({ ancestorKey: a, sessionKey: b, read })).toBe(false);
    expect(isSessionAncestor({ ancestorKey: b, sessionKey: a, read })).toBe(false);
  });

  it("a missing row between the two breaks the chain", () => {
    const read = storeReader({ [MAIN]: {}, [WORKER]: { spawnedBy: MANAGER } });
    // MANAGER's row is gone: WORKER's own link still names it, but nothing proves MAIN.
    expect(isSessionAncestor({ ancestorKey: MANAGER, sessionKey: WORKER, read })).toBe(true);
    expect(isSessionAncestor({ ancestorKey: MAIN, sessionKey: WORKER, read })).toBe(false);
  });

  it("an unreadable store answers no", () => {
    const read: LineageEntryReader = () => {
      throw new Error("database is locked");
    };
    expect(isSessionAncestor({ ancestorKey: MANAGER, sessionKey: WORKER, read })).toBe(false);
  });

  it("reaches as far as the lineage depth cap and no further", () => {
    const chain = Array.from({ length: MAX_SUBTREE_DEPTH + 2 }, (_, index) => `agent:main:subagent:level-${index}`);
    const links = Object.fromEntries(
      chain.map((key, index) => [key, index === 0 ? {} : { spawnedBy: chain[index - 1] }]),
    ) as Record<string, Partial<SessionEntry>>;
    const deepest = chain.at(-1) as string;
    const read = storeReader(links);
    expect(
      isSessionAncestor({ ancestorKey: chain[chain.length - 1 - MAX_SUBTREE_DEPTH], sessionKey: deepest, read }),
    ).toBe(true);
    expect(
      isSessionAncestor({ ancestorKey: chain[chain.length - 2 - MAX_SUBTREE_DEPTH], sessionKey: deepest, read }),
    ).toBe(false);
  });
});

describe("createSessionAncestryCheck", () => {
  it("proves a whole branch with one read per session once its parent is proven", () => {
    const read = storeReader(TREE);
    const below = createSessionAncestryCheck({ ancestorKey: MANAGER, read });
    expect(below(WORKER)).toBe(true);
    read.reads.length = 0;
    expect(below(HELPER)).toBe(true);
    // HELPER's own row, then WORKER is already proven: no climb past it.
    expect(read.reads).toEqual([HELPER]);
    expect(below(NEPHEW)).toBe(false);
  });
});

// A coding harness's message to another session reaches the sessions of its own
// tree (`mcp-server/tools/session-teammate.ts`): two sessions are in one tree
// when the stored leads above each end in the same session.
describe("isInSameTree reads the stored links, nothing else", () => {
  it.each([
    ["a session and its own helper", WORKER, HELPER],
    ["a worker and a session in another branch under one root", WORKER, NEPHEW],
    ["a worker and its manager", WORKER, MANAGER],
    ["a worker and the root", WORKER, MAIN],
    ["a session and itself", WORKER, WORKER],
  ])("%s are in one tree", (_name, aKey, bKey) => {
    expect(isInSameTree({ aKey, bKey, read: storeReader(TREE) })).toBe(true);
    expect(isInSameTree({ aKey: bKey, bKey: aKey, read: storeReader(TREE) })).toBe(true);
  });

  it.each([
    ["a worker and a session of another tree", WORKER, OTHER_CHILD],
    ["a worker and another tree's root", WORKER, OTHER_ROOT],
    ["two chats with no lead", MAIN, OTHER_ROOT],
    ["a worker and a session the store does not hold", WORKER, "agent:main:subagent:ghost"],
    ["a worker and an empty key", WORKER, ""],
  ])("%s are not", (_name, aKey, bKey) => {
    expect(isInSameTree({ aKey, bKey, read: storeReader(TREE) })).toBe(false);
    expect(isInSameTree({ aKey: bKey, bKey: aKey, read: storeReader(TREE) })).toBe(false);
  });

  it("follows a move: a session moved under another tree's manager is in that tree and no longer the old one", () => {
    const read = storeReader({ ...TREE, [WORKER]: { spawnedBy: MANAGER, reportsTo: OTHER_CHILD } });
    expect(isInSameTree({ aKey: WORKER, bKey: OTHER_ROOT, read })).toBe(true);
    expect(isInSameTree({ aKey: WORKER, bKey: SIBLING, read })).toBe(false);
  });

  it("stamped root claiming another tree grants nothing", () => {
    const read = storeReader({ ...TREE, [WORKER]: { spawnedBy: MANAGER, rootSessionKey: OTHER_ROOT, spawnDepth: 1 } });
    expect(isInSameTree({ aKey: WORKER, bKey: OTHER_CHILD, read })).toBe(false);
    expect(isInSameTree({ aKey: WORKER, bKey: SIBLING, read })).toBe(true);
  });

  it("a store that cannot be read proves nothing", () => {
    const read: LineageEntryReader = () => {
      throw new Error("store unavailable");
    };
    expect(isInSameTree({ aKey: WORKER, bKey: MANAGER, read })).toBe(false);
  });

  it("a cycle in the stored links proves nothing", () => {
    const read = storeReader({ [MANAGER]: { spawnedBy: WORKER }, [WORKER]: { spawnedBy: MANAGER } });
    expect(isInSameTree({ aKey: WORKER, bKey: MANAGER, read })).toBe(false);
  });
});

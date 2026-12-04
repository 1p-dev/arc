import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionIndexGet, sessionIndexSetLineage } from "../../chat-catalog/session-index.js";
import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
} from "../../chat-catalog/store.js";
import { clearConfigCache, loadConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { upsertSessionStoreEntry } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { liftsHalt } from "../../gateway/session-lifecycle-state.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-events.js";
import {
  ensureHarnessSessionCredential,
  readHarnessSessionMcpAccess,
  resetHarnessSessionCredentialsForTests,
  resolveHarnessSessionToken,
} from "../../mcp-server/harness-session/credential.js";
import { findArcTeamLeadInTree } from "../../sessions/arc-team-store.js";
import { isSessionAncestor, listSessionsBelow } from "../../sessions/session-subtree.js";
import { readSystemEntryType } from "../../sessions/system-entry-reader.js";
import { clearConfirmTokensForTest } from "../confirm/tokens.js";
import { __testing as runsTesting, setActiveEmbeddedRun } from "../pi-embedded-runner/runs.js";
import {
  killAllControlledSubagentRuns,
  killControlledSubagentRun,
  listControlledSubagentRunsAndSessions,
  resolveSubagentController,
  steerControlledSubagentRun,
} from "../subagent-control.js";
import {
  addSubagentRunForTests,
  getSubagentRunByChildSessionKey,
  resetSubagentRegistryForTests,
} from "../subagent-registry.js";
import type { SubagentRunRecord } from "../subagent-registry.types.js";
import { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";

/**
 * `teammate action=move` on the real path: the session store's rows, the
 * catalogue's projection, the run registry and the authority checks that read
 * them, with only the transcript notice stood in for. After a move the session
 * is under its new manager for everything that asks, and the old manager
 * reaches it by no road: kill, steer, halt and halt-lift all miss.
 *
 *   TOP > A (div-a) > WORKER > HELPER
 *   TOP > B (div-b)
 *
 * Each manager leads the division it belongs to (`arcTeam` equal to
 * `arcTeamsLed`), as a start gives it; the main chat leads none.
 */

/** The notices written to a transcript in the session's lane, for a turn to come. */
const notices: Array<{ sessionKey: string; type: string; text: string }> = [];
/** The entries steered into a running turn, read at its next model call. */
const steered: Array<{ sessionKey: string; type: string | undefined; text: string }> = [];
/** While set, a write in the session's lane waits, as behind a turn that runs on. */
const lane = { busy: false };
vi.mock("../../gateway/system-entry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/system-entry.js")>()),
  appendSystemEntryInSessionLane: async (params: { sessionKey: string; type: string; text: string }) => {
    notices.push({ sessionKey: params.sessionKey, type: params.type, text: params.text });
    if (lane.busy) {
      await new Promise(() => {});
    }
    return { ok: true };
  },
}));

const { runTeammateMove, runTeammateReparent } = await import("./teammate-move.js");

const TOP = "agent:main:main";
const A = "agent:main:subagent:manager-a";
const B = "agent:main:subagent:manager-b";
const WORKER = "agent:main:subagent:worker";
const HELPER = "agent:main:subagent:helper";

const ROWS: Record<string, Partial<SessionEntry>> = {
  [TOP]: {},
  [A]: { spawnedBy: TOP, role: "manager", arcTeam: "div-a", arcTeamsLed: ["div-a"], label: "a", spawnDepth: 1 },
  [B]: { spawnedBy: TOP, role: "manager", arcTeam: "div-b", arcTeamsLed: ["div-b"], label: "b", spawnDepth: 1 },
  [WORKER]: { spawnedBy: A, role: "worker", arcTeam: "div-a", label: "w", spawnDepth: 2 },
  [HELPER]: { spawnedBy: WORKER, spawnDepth: 3 },
};

let tempRoot = "";
let previousStateDir: string | undefined;
const runIds: string[] = [];

function storePath(): string {
  return path.join(tempRoot, "state", "agents", "main", "sessions", "sessions.json");
}

function row(key: string): SessionEntry | undefined {
  return loadSessionEntry(key).entry;
}

/** A running turn of `sessionKey`; one that is not streaming refuses a steer, as between model calls in a tool. */
function activeHandle(sessionKey = WORKER, streaming = true) {
  return {
    queueMessage: async () => {},
    steerCustom: (message: unknown) => message as object,
    steerMessage: (message: unknown) => {
      const record = message as { content?: unknown };
      steered.push({ sessionKey, type: readSystemEntryType(message), text: String(record.content) });
      return message as object;
    },
    isStreaming: () => streaming,
    isCompacting: () => false,
    abort: () => {},
  } as Parameters<typeof setActiveEmbeddedRun>[1];
}

/** The promise, or a rejection once `ms` pass: a move that waited on the moved session's turn never settles. */
async function within<T>(ms: number, promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

beforeEach(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-teammate-move-"));
  const stateDir = path.join(tempRoot, "state");
  fs.mkdirSync(path.dirname(storePath()), { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(stateDir, "1p.db"));
  clearConfigCache();
  resetSubagentRegistryForTests({ persist: false });
  runsTesting.resetActiveEmbeddedRuns();
  clearConfirmTokensForTest();
  resetHarnessSessionCredentialsForTests();
  notices.length = 0;
  steered.length = 0;
  lane.busy = false;
  for (const [key, fields] of Object.entries(ROWS)) {
    const reportsTo = fields.spawnedBy;
    await SessionStore.upsert(storePath(), key, {
      sessionId: `sid-${key}`,
      updatedAt: 1,
      ...fields,
      ...(reportsTo ? { reportsTo, rootSessionKey: TOP } : {}),
    } as SessionEntry);
    sessionIndexSetLineage(key, { leadKey: reportsTo ?? null, rootKey: TOP, depth: fields.spawnDepth ?? 0 });
  }
  // The worker is mid-run, started by A through the registry.
  addSubagentRunForTests({
    runId: "run-worker",
    childSessionKey: WORKER,
    controllerSessionKey: A,
    requesterSessionKey: A,
    requesterDisplayKey: A,
    task: "the worker's task",
    cleanup: "keep",
    createdAt: 1,
    startedAt: 1,
  } as SubagentRunRecord);
  setActiveEmbeddedRun(`sid-${WORKER}`, activeHandle(), WORKER, "main");
});

afterEach(() => {
  for (const runId of runIds.splice(0)) {
    clearAgentRunContext(runId);
  }
  resetRunTurnOriginsForTest();
  runsTesting.resetActiveEmbeddedRuns();
  resetSubagentRegistryForTests({ persist: false });
  clearConfirmTokensForTest();
  resetHarnessSessionCredentialsForTests();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  clearConfigCache();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

type Turn = { sandboxed?: boolean; withRun?: boolean; peer?: boolean; runId?: string };

/** `teammate action=move` as `as` would call it, on an operator's turn unless a case says otherwise. */
async function move(as: string, args: Record<string, unknown>, turn: Turn = {}) {
  const runId = turn.runId ?? `run-${runIds.length}-${Math.random().toString(16).slice(2)}`;
  if (!runIds.includes(runId)) {
    runIds.push(runId);
  }
  const provenance = turn.peer ? ({ kind: "remote_peer" } as const) : undefined;
  registerAgentRunContext(runId, { sessionKey: as, ...(provenance ? { inputProvenance: provenance } : {}) });
  holdRunTurnOrigin(
    runId,
    readTurnOrigin({ sessionKey: as, senderIsOwner: !turn.peer, ownerAuthoritySource: "connection" }),
  );
  const run = args.action === "reparent" ? runTeammateReparent : runTeammateMove;
  return (await run(
    { action: "move", ...args },
    {
      agentSessionKey: as,
      sandboxed: turn.sandboxed ?? false,
      ...(turn.withRun === false ? {} : { runId }),
      senderIsOwner: !turn.peer,
      ownerAuthoritySource: "connection",
    },
    `call-${runId}`,
  )) as Record<string, unknown>;
}

describe("teammate action=move", () => {
  // A-1125-11 (25 Nov 2026): a move restamped only the branch sessions.db holds, so a catalogue row with no
  // sessions.db row (a start that never got one) kept its old root and depth, and the arc's tree, which reads the
  // catalogue, showed it in the wrong place.
  it("moves a catalogue-only grandchild with its branch, to the right root and depth", async () => {
    const GHOST = "agent:record-keeper:subagent:a2a-ghost";
    sessionIndexSetLineage(GHOST, { leadKey: HELPER, rootKey: TOP, depth: 4 });
    expect(loadSessionEntry(GHOST).entry).toBeUndefined();
    // The worker goes up a level, from under A to under the top chat.
    const result = await move(TOP, { label: "w", under: TOP });
    expect(result).toMatchObject({ status: "moved", to: { manager: TOP } });
    expect(sessionIndexGet(HELPER)).toMatchObject({ leadKey: WORKER, rootKey: TOP, depth: 2 });
    expect(sessionIndexGet(GHOST)).toMatchObject({ leadKey: HELPER, rootKey: TOP, depth: 3 });
  });

  it("moves a running worker under another manager, with its branch, and tells it once", async () => {
    const result = await move(TOP, { label: "w", under: "b" });
    expect(result).toEqual({
      status: "moved",
      sessionKey: WORKER,
      from: { manager: A, division: "div-a" },
      to: { manager: B, division: "div-b" },
      below: 1,
      running: true,
    });
    // The place, in one row; who started it stays as history.
    expect(row(WORKER)).toMatchObject({ reportsTo: B, spawnedBy: A, arcTeam: "div-b", role: "worker", spawnDepth: 2 });
    expect(row(HELPER)).toMatchObject({ spawnedBy: WORKER, spawnDepth: 3, rootSessionKey: TOP });
    // Everything that asks who is above follows it.
    expect(isSessionAncestor({ ancestorKey: B, sessionKey: WORKER })).toBe(true);
    expect(isSessionAncestor({ ancestorKey: B, sessionKey: HELPER })).toBe(true);
    expect(isSessionAncestor({ ancestorKey: A, sessionKey: WORKER })).toBe(false);
    expect(listSessionsBelow({ sessionKey: B }).nodes.map((node) => node.key)).toEqual([WORKER]);
    expect(listSessionsBelow({ sessionKey: A }).nodes.map((node) => node.key)).toEqual([]);
    expect(getSubagentRunByChildSessionKey(WORKER)).toMatchObject({ controllerSessionKey: B, requesterSessionKey: B });
    expect(row(A)?.childSessionKeys ?? []).not.toContain(WORKER);
    expect(row(B)?.childSessionKeys).toContain(WORKER);
    // Into its running turn, read at its next model call; nothing waits in its lane.
    expect(steered).toEqual([
      { sessionKey: WORKER, type: "arc-moved", text: expect.stringContaining(`"b" (${B}), in the division div-b`) },
    ]);
    expect(notices).toEqual([]);
  });

  // The replacement lane, 2026-11-17: the notice was written in the moved
  // session's lane and awaited, so it queued behind the running turn, and the
  // move tool waited for as long as that turn ran.
  // Skills run B on mai (2026-11-17): the top chat moved four writers with
  // arcDivision set to the division they were already in, led by their manager,
  // and each was refused as founding "a new division".
  describe("a division named with no manager", () => {
    /** A manager in div-a that does not lead it, under A, with a worker in div-a and an unplaced helper below it. */
    const C = "agent:main:subagent:member-c";
    const C_WORKER = "agent:main:subagent:worker-c";
    const C_HELPER = "agent:main:subagent:helper-c";
    async function addMemberManager() {
      const rows: Array<[string, Partial<SessionEntry>]> = [
        [C, { reportsTo: A, spawnedBy: A, role: "manager", arcTeam: "div-a", label: "c", spawnDepth: 2 }],
        [C_WORKER, { reportsTo: C, spawnedBy: C, role: "worker", arcTeam: "div-a", label: "w2", spawnDepth: 3 }],
        [C_HELPER, { reportsTo: C, spawnedBy: C, label: "h2", spawnDepth: 3 }],
      ];
      for (const [key, fields] of rows) {
        await SessionStore.upsert(storePath(), key, {
          sessionId: `sid-${key}`,
          updatedAt: 1,
          rootSessionKey: TOP,
          ...fields,
        } as SessionEntry);
        sessionIndexSetLineage(key, { leadKey: fields.reportsTo ?? null, rootKey: TOP, depth: fields.spawnDepth ?? 0 });
      }
    }

    it("is where the session already is: it says so and writes and tells nothing", async () => {
      // A stale stamp a write would have replaced.
      await SessionStore.update(storePath(), WORKER, async () => ({ spawnDepth: 9 }));
      const result = await move(TOP, { label: "w", arcDivision: "div-a" });

      expect(result).toEqual({
        status: "already_there",
        sessionKey: WORKER,
        manager: A,
        division: "div-a",
        text: '"w" already reports to "a" in div-a, so nothing was moved.',
      });
      expect(row(WORKER)).toMatchObject({ reportsTo: A, arcTeam: "div-a", spawnDepth: 9 });
      expect(notices).toEqual([]);
    });

    it("is where the session already is under a manager in it that does not lead it", async () => {
      await addMemberManager();
      const result = await move(TOP, { label: "w2", arcDivision: "div-a" });

      expect(result).toMatchObject({ status: "already_there", sessionKey: C_WORKER, manager: C, division: "div-a" });
      expect(row(C_WORKER)).toMatchObject({ reportsTo: C });
    });

    it("is joined under the caller when the caller is in it and its lead is above the caller", async () => {
      await addMemberManager();
      const result = await move(C, { label: "h2", arcDivision: "div-a" });

      expect(result).toMatchObject({ status: "moved", to: { manager: C, division: "div-a" } });
      expect(row(C_HELPER)).toMatchObject({ reportsTo: C, arcTeam: "div-a", role: "worker" });
    });

    it("that exists elsewhere takes the session in under its manager", async () => {
      const result = await move(TOP, { label: "w", arcDivision: "div-b" });

      expect(result).toMatchObject({
        status: "moved",
        from: { manager: A, division: "div-a" },
        to: { manager: B, division: "div-b" },
      });
      expect(row(WORKER)).toMatchObject({ reportsTo: B, arcTeam: "div-b" });
    });

    it("that exists, with a manager named who is not in it, says who leads it and how to join", async () => {
      const result = await move(TOP, { label: "w", arcDivision: "div-b", under: "a" });

      expect(result.status).toBe("division_refused");
      expect(result.error).toBe(
        `div-b is led by ${B}, and "a" is not in it. Leave under out to move "w" into div-b under its manager, or leave arcDivision out to move it under "a". Nothing was moved.`,
      );
      expect(row(WORKER)).toMatchObject({ reportsTo: A, arcTeam: "div-a" });
    });

    it("that no session leads is refused for a worker as not a division yet, and says how one is founded", async () => {
      const result = await move(TOP, { label: "w", arcDivision: "div-new" });

      expect(result.status).toBe("division_refused");
      expect(result.error).toMatch(/^div-new is not a division yet: no session in this arc leads it\. /);
      expect(result.error).toContain("with role manager");
      expect(result.error).toMatch(/Nothing was moved\.$/);
      expect(row(WORKER)).toMatchObject({ reportsTo: A, arcTeam: "div-a" });
    });
  });

  it("returns once the move is written, while the moved session's lane is held by its turn", async () => {
    runsTesting.resetActiveEmbeddedRuns();
    // Its turn runs a tool, so the steer is refused and the notice waits in the lane.
    setActiveEmbeddedRun(`sid-${WORKER}`, activeHandle(WORKER, false), WORKER, "main");
    lane.busy = true;

    const result = await within(2_000, move(TOP, { label: "w", under: "b" }));

    expect(result).toMatchObject({ status: "moved", sessionKey: WORKER, running: true });
    expect(row(WORKER)?.reportsTo).toBe(B);
    // Written for the session's next model call, in its lane, which the move did not wait for.
    expect(notices).toEqual([
      { sessionKey: WORKER, type: "arc-moved", text: expect.stringContaining(`"b" (${B}), in the division div-b`) },
    ]);
    expect(steered).toEqual([]);
  });

  it("records the notice for an idle session's next turn", async () => {
    runsTesting.resetActiveEmbeddedRuns();
    const result = await move(TOP, { label: "w", under: "b" });
    expect(result).toMatchObject({ status: "moved" });
    expect(notices).toEqual([{ sessionKey: WORKER, type: "arc-moved", text: expect.stringContaining(`"b" (${B})`) }]);
  });

  it("keeps the new place when the run that was going during the move ends with its old snapshot", async () => {
    const stale = row(WORKER)!;
    await move(TOP, { sessionKey: WORKER, under: B });
    await upsertSessionStoreEntry({
      storePath: storePath(),
      sessionKey: WORKER,
      entry: { ...stale, updatedAt: 99, status: "done" },
      preserveLoadState: true,
    });
    expect(row(WORKER)).toMatchObject({ reportsTo: B, arcTeam: "div-b", spawnDepth: 2, status: "done" });
  });

  it("leaves the old manager no road: kill, steer, halt and halt-lift all miss, and the new one has each", async () => {
    await SessionStore.update(storePath(), WORKER, async () => ({ haltedAt: 5, haltedBy: TOP }));
    await move(TOP, { sessionKey: WORKER, under: B });
    const cfg = loadConfig();
    const controllerOf = (key: string) =>
      resolveSubagentController({ cfg, agentSessionKey: key, reach: "descendants" });
    const run = getSubagentRunByChildSessionKey(WORKER)!;

    expect((await killControlledSubagentRun({ cfg, controller: controllerOf(A), entry: run })).status).toBe(
      "forbidden",
    );
    const steered = await steerControlledSubagentRun({ cfg, controller: controllerOf(A), entry: run, message: "stop" });
    expect(steered.status).toBe("forbidden");
    const halt = await killAllControlledSubagentRuns({
      cfg,
      controller: controllerOf(A),
      runs: listControlledSubagentRunsAndSessions({ cfg, controllerSessionKey: A }),
    });
    expect(halt.killed).toBe(0);
    expect(row(WORKER)?.haltedBy).toBe(TOP);
    expect(liftsHalt({ entry: row(WORKER), from: { sessionKey: A }, senderHalted: false })).toBe(false);
    expect(liftsHalt({ entry: row(WORKER), from: { sessionKey: B }, senderHalted: false })).toBe(true);
    expect((await killControlledSubagentRun({ cfg, controller: controllerOf(B), entry: run })).status).toBe("ok");
  });

  // A teammate has no registry run: its manager reaches it through its own
  // forward list (childSessionKeys), which a stale snapshot can put back.
  it("gives the old manager no road through its forward list either", async () => {
    const TEAMMATE = "agent:main:subagent:teammate";
    await SessionStore.upsert(storePath(), TEAMMATE, {
      sessionId: "sid-teammate",
      updatedAt: 1,
      spawnedBy: A,
      reportsTo: A,
      spawnDepth: 2,
      rootSessionKey: TOP,
    } as SessionEntry);
    sessionIndexSetLineage(TEAMMATE, { leadKey: A, rootKey: TOP, depth: 2 });
    await SessionStore.update(storePath(), A, async () => ({ childSessionKeys: [TEAMMATE] }));
    setActiveEmbeddedRun("sid-teammate", activeHandle(TEAMMATE), TEAMMATE, "main");
    await move(TOP, { sessionKey: TEAMMATE, under: B });
    await SessionStore.update(storePath(), A, async () => ({ childSessionKeys: [TEAMMATE] }));
    const cfg = loadConfig();
    const keysOf = (key: string) =>
      listControlledSubagentRunsAndSessions({ cfg, controllerSessionKey: key }).map((run) => run.childSessionKey);
    expect(keysOf(A)).not.toContain(TEAMMATE);
    expect(keysOf(B)).toContain(TEAMMATE);
  });

  it("mints a moved harness's credential again, for its new manager", async () => {
    ensureHarnessSessionCredential({ sessionKey: WORKER, starterSessionKey: A, agent: "claude" });
    const before = readHarnessSessionMcpAccess(WORKER)!.token;
    await move(TOP, { sessionKey: WORKER, under: B });
    expect(resolveHarnessSessionToken(before)).toEqual({ kind: "ended" });
    const after = resolveHarnessSessionToken(readHarnessSessionMcpAccess(WORKER)!.token);
    expect(after).toMatchObject({ kind: "live", principal: { starterSessionKey: B, agent: "claude" } });
  });

  it("runs two moves that would make a loop one after the other: the second is refused", async () => {
    const [first, second] = await Promise.all([
      move(TOP, { sessionKey: A, under: B }),
      move(TOP, { sessionKey: B, under: A }),
    ]);
    expect(first.status).toBe("moved");
    expect(second.status).toBe("cycle");
    expect(row(B)?.reportsTo).toBe(TOP);
  });

  describe("teammate action=reparent", () => {
    it("moves a division by its lead, and everything inside comes along untouched", async () => {
      const result = await move(TOP, { action: "reparent", arcDivision: "div-a", under: B });
      // A division's manager keeps its own division; only who it reports to changes.
      expect(result).toMatchObject({
        status: "moved",
        sessionKey: A,
        to: { manager: B, division: "div-a" },
        below: 2,
      });
      expect(row(A)).toMatchObject({ reportsTo: B, arcTeamsLed: ["div-a"], role: "manager", spawnDepth: 2 });
      expect(row(WORKER)).toMatchObject({ reportsTo: A, arcTeam: "div-a", spawnDepth: 3, rootSessionKey: TOP });
      expect(row(HELPER)).toMatchObject({ spawnDepth: 4 });
    });

    it("refuses a division under its own sub-division, and one no live session leads", async () => {
      const SUB = "agent:main:subagent:sub-manager";
      await SessionStore.upsert(storePath(), SUB, {
        sessionId: "sid-sub",
        updatedAt: 1,
        spawnedBy: A,
        reportsTo: A,
        role: "manager",
        arcTeam: "div-sub",
        arcTeamsLed: ["div-sub"],
        spawnDepth: 2,
        rootSessionKey: TOP,
      } as SessionEntry);
      sessionIndexSetLineage(SUB, { leadKey: A, rootKey: TOP, depth: 2 });
      expect((await move(TOP, { action: "reparent", arcDivision: "div-a", under: SUB })).status).toBe("cycle");
      // A division's place is the "reports to" line of its own README, not ARC.md (1p/plans/arc).
      const gone = await move(TOP, { action: "reparent", arcDivision: "div-gone", under: B });
      expect(gone).toMatchObject({
        status: "no_division_lead",
        error: expect.stringContaining('Change the "reports to" line in its own README'),
      });
      expect(JSON.stringify(gone)).not.toContain("ARC.md");
      expect(row(A)?.reportsTo).toBe(TOP);
    });
  });

  // Frank, 2026-11-25: `under: "arc-000000000000:lead"`, a lead's position
  // label, was taken for a session key because it has a colon, and refused
  // with "No session arc-000000000000:lead is here to move it under".
  describe("a position label with a colon", () => {
    const LEAD_LABEL = "div-b:lead";
    beforeEach(async () => {
      await SessionStore.upsert(storePath(), B, {
        sessionId: `sid-${B}`,
        updatedAt: 1,
        ...ROWS[B],
        label: LEAD_LABEL,
        reportsTo: TOP,
        rootSessionKey: TOP,
      } as SessionEntry);
    });

    it("names the manager to move under, as its key does", async () => {
      const result = await move(TOP, { label: "w", under: LEAD_LABEL });
      expect(result).toMatchObject({ status: "moved", sessionKey: WORKER, to: { manager: B, division: "div-b" } });
      expect(row(WORKER)?.reportsTo).toBe(B);
    });

    it("names the session to move", async () => {
      const result = await move(TOP, { label: LEAD_LABEL, under: A });
      expect(result).toMatchObject({ status: "moved", sessionKey: B, to: { manager: A } });
    });

    it("names the manager a division is reparented under", async () => {
      const result = await move(TOP, { action: "reparent", arcDivision: "div-a", under: LEAD_LABEL });
      expect(result).toMatchObject({ status: "moved", sessionKey: A, to: { manager: B, division: "div-a" } });
    });

    it("names the caller itself", async () => {
      const result = await move(B, { sessionKey: WORKER, under: LEAD_LABEL });
      // Resolved to B, so the refusal is about the worker, not an unknown session.
      expect(result.status).toBe("not_below");
    });

    it("still refuses a key no session has and no label matches, naming it", async () => {
      const result = await move(TOP, { label: "w", under: "div-gone:lead" });
      expect(result).toEqual({
        status: "unknown_session",
        error: "No session div-gone:lead is here to move it under.",
      });
      expect(row(WORKER)?.reportsTo).toBe(A);
    });

    it("never finds a label outside the caller's branch", async () => {
      // B holds the label, but A is not above B.
      const result = await move(A, { sessionKey: WORKER, under: LEAD_LABEL });
      expect(result.status).toBe("unknown_session");
      expect(row(WORKER)?.reportsTo).toBe(A);
    });
  });

  describe("hostile callers", () => {
    it.each([
      ["a sandboxed turn", { sandboxed: true }],
      ["a turn a remote peer started", { peer: true }],
      ["a tool call with no run, as /tools/invoke makes", { withRun: false }],
    ] as const)("refuses %s, and moves nothing", async (_name, turn) => {
      const result = await move(TOP, { sessionKey: WORKER, under: B }, turn);
      expect(result.status).toBe("forbidden");
      expect(row(WORKER)?.reportsTo).toBe(A);
    });

    it("refuses a worker, a sibling manager and a move of the top chat", async () => {
      expect((await move(WORKER, { sessionKey: HELPER, under: WORKER })).status).toBe("not_manager");
      expect((await move(B, { sessionKey: WORKER, under: B })).status).toBe("not_below");
      expect((await move(A, { sessionKey: TOP, under: A })).status).toBe("not_below");
      expect(row(WORKER)?.reportsTo).toBe(A);
    });

    it("refuses a session whose stamped root claims the caller's tree, since only the links count", async () => {
      const forged = "agent:main:subagent:forged";
      await SessionStore.upsert(storePath(), forged, {
        sessionId: "sid-forged",
        updatedAt: 1,
        rootSessionKey: TOP,
        spawnDepth: 1,
      } as SessionEntry);
      expect((await move(TOP, { sessionKey: forged, under: B })).status).toBe("not_below");
      expect(row(forged)?.reportsTo).toBeUndefined();
    });
  });

  it("confirms once before moving a session across projects, and leaves neither project changed", async () => {
    const originalBProject = sessionIndexGet(B)?.projectId;
    getChatCatalogDb().prepare("UPDATE session_index SET projectId = ? WHERE sessionKey = ?").run("p2", WORKER);
    const runId = "run-move-cross-project";
    const first = await move(TOP, { sessionKey: WORKER, under: B }, { runId });
    expect(first).toMatchObject({ status: "confirm_required", error: "confirm_required" });
    expect(String(first.message)).toContain("p2");
    expect(row(WORKER)?.reportsTo).toBe(A);

    const match = /confirm:\s*"(confirm-[^"]+)"/u.exec(String(first.message));
    const token = match?.[1];
    expect(token).toBeTruthy();
    const second = await move(
      TOP,
      { sessionKey: WORKER, under: B, confirm: token, reason: "Re-assign cross-project worker under B" },
      { runId },
    );
    expect(second).toMatchObject({ status: "moved", sessionKey: WORKER, to: { manager: B, division: "div-b" } });
    expect(row(WORKER)?.reportsTo).toBe(B);
    expect(sessionIndexGet(WORKER)?.projectId).toBe("p2");
    expect(sessionIndexGet(B)?.projectId).toBe(originalBProject);
  });
});

/**
 * A division with several managers (Frank, 2026-11-17: "the parent division was
 * the main manager"). The manager above a division adds a manager to it by
 * moving one in; that manager reports to the main manager, not to the
 * division's first manager, and leads nothing. A worker still goes under the
 * lead, or under a live manager when the lead has ended.
 *
 *   TOP > M (div-m) > XL (div-x) > XW > (SUBX (div-sx) > SUBX_W)
 *                   > RECRUIT, RECRUIT2 (managers in div-m, leading nothing)
 *                   > HAND (a worker in div-m)
 *   TOP > B (div-b) > WB
 */
describe("a division with several managers", () => {
  const M = "agent:main:subagent:manager-m";
  const XL = "agent:main:subagent:lead-x";
  const XW = "agent:main:subagent:worker-x";
  const SUBX = "agent:main:subagent:sub-x";
  const SUBX_W = "agent:main:subagent:worker-sub-x";
  const RECRUIT = "agent:main:subagent:recruit";
  const RECRUIT2 = "agent:main:subagent:recruit-2";
  const HAND = "agent:main:subagent:hand";
  const WB = "agent:main:subagent:worker-b";

  beforeEach(async () => {
    const manager = (reportsTo: string, depth: number, label: string, own?: string, led = true) => ({
      reportsTo,
      spawnedBy: reportsTo,
      role: "manager",
      arcTeam: own,
      ...(own && led ? { arcTeamsLed: [own] } : {}),
      label,
      spawnDepth: depth,
    });
    const worker = (reportsTo: string, depth: number, label: string, own: string) => ({
      reportsTo,
      spawnedBy: reportsTo,
      role: "worker",
      arcTeam: own,
      label,
      spawnDepth: depth,
    });
    const rows: Array<[string, Partial<SessionEntry>]> = [
      [M, manager(TOP, 1, "m", "div-m")],
      [XL, manager(M, 2, "xl", "div-x")],
      [XW, worker(XL, 3, "xw", "div-x")],
      [SUBX, manager(XL, 3, "subx", "div-sx")],
      [SUBX_W, worker(SUBX, 4, "subx-w", "div-sx")],
      [RECRUIT, manager(M, 2, "recruit", "div-m", false)],
      [RECRUIT2, manager(M, 2, "recruit2", "div-m", false)],
      [HAND, worker(M, 2, "hand", "div-m")],
      [WB, worker(B, 2, "wb", "div-b")],
    ];
    for (const [key, fields] of rows) {
      await SessionStore.upsert(storePath(), key, {
        sessionId: `sid-${key}`,
        updatedAt: 1,
        rootSessionKey: TOP,
        ...fields,
      } as SessionEntry);
      sessionIndexSetLineage(key, { leadKey: fields.reportsTo ?? null, rootKey: TOP, depth: fields.spawnDepth ?? 0 });
    }
  });

  const noLed = (key: string) => expect(row(key)?.arcTeamsLed).toBeUndefined();

  describe("moved in by the manager above it", () => {
    it("is one more manager of the division, under the manager that moved it, leading nothing", async () => {
      const result = await move(M, { label: "recruit", arcDivision: "div-x", role: "manager" });

      expect(result).toMatchObject({
        status: "moved",
        sessionKey: RECRUIT,
        from: { manager: M, division: "div-m" },
        to: { manager: M, division: "div-x" },
      });
      expect(row(RECRUIT)).toMatchObject({ reportsTo: M, arcTeam: "div-x", role: "manager" });
      noLed(RECRUIT);
      // The division's id stays its first manager's: nothing else reads two.
      expect(findArcTeamLeadInTree({ sessionKey: TOP, team: "div-x" })).toBe(XL);
    });

    it("reports to the manager that moved it when that is further above, not to the first manager", async () => {
      // The main chat is above M, which is above XL: both are above the division.
      const result = await move(TOP, { label: "recruit", arcDivision: "div-x", role: "manager" });

      expect(result).toMatchObject({ status: "moved", to: { manager: TOP, division: "div-x" } });
      expect(row(RECRUIT)).toMatchObject({ reportsTo: TOP, arcTeam: "div-x", role: "manager", spawnDepth: 1 });
      noLed(RECRUIT);
    });

    it("goes under the manager it is named under, when that manager is above the division", async () => {
      const result = await move(TOP, { label: "recruit", arcDivision: "div-x", role: "manager", under: "m" });

      expect(result).toMatchObject({ status: "moved", to: { manager: M, division: "div-x" } });
      expect(row(RECRUIT)).toMatchObject({ reportsTo: M, arcTeam: "div-x", role: "manager" });
    });

    it("is where the session already is the second time: it says so and writes nothing", async () => {
      await move(M, { label: "recruit", arcDivision: "div-x", role: "manager" });
      await SessionStore.update(storePath(), RECRUIT, async () => ({ spawnDepth: 9 }));
      const again = await move(M, { label: "recruit", arcDivision: "div-x", role: "manager" });

      expect(again).toMatchObject({ status: "already_there", sessionKey: RECRUIT, manager: M, division: "div-x" });
      expect(row(RECRUIT)?.spawnDepth).toBe(9);
    });

    it("makes a worker already in the division a manager of it under the manager that names the role", async () => {
      const result = await move(M, { sessionKey: XW, arcDivision: "div-x", role: "manager" });

      expect(result).toMatchObject({
        status: "moved",
        from: { manager: XL, division: "div-x" },
        to: { manager: M, division: "div-x" },
      });
      expect(row(XW)).toMatchObject({ reportsTo: M, arcTeam: "div-x", role: "manager" });
      noLed(XW);
    });

    it("keeps a session already in the division where it is when the move names no role", async () => {
      const result = await move(M, { sessionKey: XW, arcDivision: "div-x" });

      expect(result).toMatchObject({ status: "already_there", sessionKey: XW, manager: XL, division: "div-x" });
    });

    it("leaves a worker moved into the division under its lead, co-managers or not", async () => {
      await move(M, { label: "recruit", arcDivision: "div-x", role: "manager" });
      const result = await move(M, { label: "hand", arcDivision: "div-x" });

      expect(result).toMatchObject({ status: "moved", to: { manager: XL, division: "div-x" } });
      expect(row(HAND)).toMatchObject({ reportsTo: XL, arcTeam: "div-x", role: "worker" });
    });
  });

  describe("moved in by a session with no reach over it", () => {
    it("is refused when the manager is below the division, and nothing moves", async () => {
      const result = await move(SUBX, { sessionKey: SUBX_W, arcDivision: "div-x", role: "manager" });

      expect(result.status).toBe("division_refused");
      expect(row(SUBX_W)).toMatchObject({ reportsTo: SUBX, arcTeam: "div-sx", role: "worker" });
    });

    it("is refused when the manager is a sibling of the division's own manager, saying only one above can", async () => {
      const result = await move(B, { label: "wb", arcDivision: "div-x", role: "manager" });

      expect(result.status).toBe("division_refused");
      expect(result.error).toContain("only a manager above it can move a session into div-x");
      expect(row(WB)).toMatchObject({ reportsTo: B, arcTeam: "div-b", role: "worker" });
    });

    it("is refused for a session placed under a manager that is not above the division, whoever names it", async () => {
      const result = await move(TOP, { label: "recruit", arcDivision: "div-x", role: "manager", under: "b" });

      expect(result.status).toBe("division_refused");
      expect(row(RECRUIT)).toMatchObject({ reportsTo: M, arcTeam: "div-m" });
    });
  });

  describe("whose first manager has ended", () => {
    const end = (key: string) => SessionStore.update(storePath(), key, async () => ({ status: "killed" }));

    it("takes a worker in under a live co-manager, never under the dead lead", async () => {
      await move(M, { label: "recruit", arcDivision: "div-x", role: "manager" });
      await end(XL);
      const result = await move(M, { label: "hand", arcDivision: "div-x" });

      expect(result).toMatchObject({ status: "moved", to: { manager: RECRUIT, division: "div-x" } });
      expect(row(HAND)).toMatchObject({ reportsTo: RECRUIT, arcTeam: "div-x", role: "worker" });
    });

    it("skips a co-manager that has ended too, and takes the next live one", async () => {
      await move(M, { label: "recruit", arcDivision: "div-x", role: "manager" });
      await move(M, { label: "recruit2", arcDivision: "div-x", role: "manager" });
      await end(XL);
      await end(RECRUIT);
      const result = await move(M, { label: "hand", arcDivision: "div-x" });

      expect(result).toMatchObject({ status: "moved", to: { manager: RECRUIT2 } });
    });

    it("is refused when no manager of the division is alive, and says how to add one", async () => {
      await move(M, { label: "recruit", arcDivision: "div-x", role: "manager" });
      await end(XL);
      await end(RECRUIT);
      const result = await move(M, { label: "hand", arcDivision: "div-x" });

      expect(result.status).toBe("division_refused");
      expect(result.error).toBe(
        `div-x has no live manager: its lead "xl" has ended, and no other manager in it is running. Add a manager to div-x from above (a start into div-x with role manager), or name a live manager with under. Nothing was moved.`,
      );
      expect(row(HAND)).toMatchObject({ reportsTo: M, arcTeam: "div-m" });
    });

    it("still takes a new co-manager in from above, which is how a division with none alive gets one", async () => {
      await end(XL);
      const result = await move(M, { label: "recruit", arcDivision: "div-x", role: "manager" });

      expect(result).toMatchObject({ status: "moved", to: { manager: M, division: "div-x" } });
      const worker = await move(M, { label: "hand", arcDivision: "div-x" });
      expect(worker).toMatchObject({ status: "moved", to: { manager: RECRUIT } });
    });

    it("is ended by a manager's halt too, which a kill leaves beside the status", async () => {
      await move(M, { label: "recruit", arcDivision: "div-x", role: "manager" });
      await SessionStore.update(storePath(), XL, async () => ({ haltedAt: 5, haltedBy: M }));
      const result = await move(M, { label: "hand", arcDivision: "div-x" });

      expect(result).toMatchObject({ status: "moved", to: { manager: RECRUIT } });
    });

    // A run that ends in failure or a timeout leaves the session idle and it wakes on the next
    // message, so a move must not turn workers away from it, or refuse a division with one manager.
    it.each(["done", "failed", "timeout"] as const)(
      "is not ended by a last run that is %s: the lead still takes workers",
      async (status) => {
        await SessionStore.update(storePath(), XL, async () => ({ status }));
        const result = await move(M, { label: "hand", arcDivision: "div-x" });

        expect(result).toMatchObject({ status: "moved", to: { manager: XL } });
      },
    );
  });

  describe("teammate action=reparent", () => {
    it("moves the division's managers that report to the same manager as its lead, with the lead", async () => {
      await move(M, { label: "recruit", arcDivision: "div-x", role: "manager" });
      // A manager of the division put under the main chat on purpose stays where it was put.
      await move(TOP, { label: "recruit2", arcDivision: "div-x", role: "manager" });

      const result = await move(TOP, { action: "reparent", arcDivision: "div-x", under: "b" });

      expect(result).toMatchObject({ status: "moved", sessionKey: XL, to: { manager: B }, alsoMoved: [RECRUIT] });
      expect(row(XL)).toMatchObject({ reportsTo: B, arcTeamsLed: ["div-x"], spawnDepth: 2 });
      expect(row(RECRUIT)).toMatchObject({ reportsTo: B, arcTeam: "div-x", role: "manager", spawnDepth: 2 });
      noLed(RECRUIT);
      expect(row(RECRUIT2)?.reportsTo).toBe(TOP);
      // The branch below the lead came along untouched.
      expect(row(XW)).toMatchObject({ reportsTo: XL, spawnDepth: 3 });
      expect(row(SUBX_W)).toMatchObject({ reportsTo: SUBX, spawnDepth: 4 });
      expect(findArcTeamLeadInTree({ sessionKey: TOP, team: "div-x" })).toBe(XL);
    });

    it("with no new parent named, moves the lead and its managers under the caller", async () => {
      await move(M, { label: "recruit", arcDivision: "div-x", role: "manager" });
      const result = await move(TOP, { action: "reparent", arcDivision: "div-x" });

      expect(result).toMatchObject({ status: "moved", sessionKey: XL, to: { manager: TOP }, alsoMoved: [RECRUIT] });
      expect(row(XL)?.reportsTo).toBe(TOP);
      expect(row(RECRUIT)).toMatchObject({ reportsTo: TOP, arcTeam: "div-x", role: "manager" });
      noLed(RECRUIT);
    });

    it("moves a division with one manager as before: no alsoMoved", async () => {
      const result = await move(TOP, { action: "reparent", arcDivision: "div-x", under: "b" });

      expect(result).toMatchObject({ status: "moved", sessionKey: XL, to: { manager: B } });
      expect(result).not.toHaveProperty("alsoMoved");
    });

    it("refuses a new parent that is one of the division's own managers before anything moves", async () => {
      await move(M, { label: "recruit", arcDivision: "div-x", role: "manager" });
      const result = await move(TOP, { action: "reparent", arcDivision: "div-x", under: "recruit" });

      expect(result.status).toBe("cycle");
      expect(row(XL)?.reportsTo).toBe(M);
      expect(row(RECRUIT)?.reportsTo).toBe(M);
    });
  });
});

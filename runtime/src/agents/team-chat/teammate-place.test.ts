import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  sessionIndexGet,
  sessionIndexList,
  sessionIndexOnMessage,
  sessionIndexSearch,
  sessionIndexSetLineage,
} from "../../chat-catalog/session-index.js";
import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
} from "../../chat-catalog/store.js";
import { readChatFolders } from "../../chat-folders/store.js";
import { clearConfigCache } from "../../config/config.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-events.js";
import { getSessionProjectId } from "../../projects/store.js";
import { readArcPlaceRecord } from "../../sessions/arc-place-log.js";
import { leadKeyOf, TOP_LEVEL_MARKER } from "../../sessions/session-lineage.js";
import { isSessionAncestor } from "../../sessions/session-subtree.js";
import { __testing as runsTesting, setActiveEmbeddedRun } from "../pi-embedded-runner/runs.js";
import {
  addSubagentRunForTests,
  getSubagentRunByChildSessionKey,
  resetSubagentRegistryForTests,
} from "../subagent-registry.js";
import type { SubagentRunRecord } from "../subagent-registry.types.js";
import { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";

/**
 * `teammate action=place` on the real path: the session store's rows, the
 * catalogue, the run registry, the chat folders and the authority checks that
 * read them, with only the transcript notice stood in for.
 *
 *   TOP (the arc's top chat, approved) > A (manager, div-a) > WORKER > HELPER
 *                                         A > A_LIVE (a session that runs)
 *   TOP > B (manager, div-b)
 *   TOP > BUSY (a worker that runs)
 *   TOP > DONE (finished) > LIVE (a session below it that runs)
 *   OTHER (a top-level chat of its own), SECOND (the top of another approved arc)
 *   DM (a channel's direct chat), HARNESS (a coding harness the operator opened)
 *   GROUP (a channel's group chat) > GROUP_HELPER; DM (a contact's chat) > DM_HELPER; HOSTED > HOSTED_HELPER
 *   OUTSIDER (detached, started by a contact's turn)
 */

const notices: Array<{ sessionKey: string; type: string; text: string }> = [];
vi.mock("../../gateway/system-entry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/system-entry.js")>()),
  appendSystemEntryInSessionLane: async (params: { sessionKey: string; type: string; text: string }) => {
    notices.push({ sessionKey: params.sessionKey, type: params.type, text: params.text });
    return { ok: true };
  },
}));

// The hosted chat, as the A2A store would answer for it.
vi.mock("../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey === "agent:main:a2a:hosted-chat" ? { context: null } : null,
}));

const { runTeammatePlace } = await import("./teammate-place.js");
const { insideSessionMayDrive, insideSessionPassesOn } = await import("../tools/policy/inside-session.js");
const { detachArcSession } = await import("../../sessions/arc-place-store.js");

const TOP = "agent:main:main";
const A = "agent:main:subagent:manager-a";
const B = "agent:main:subagent:manager-b";
const WORKER = "agent:main:subagent:worker";
const HELPER = "agent:main:subagent:helper";
const BUSY = "agent:main:subagent:busy";
const DONE = "agent:main:subagent:done";
const LIVE = "agent:main:subagent:live";
const A_LIVE = "agent:main:subagent:a-live";
const OTHER = "agent:main:aa:other-chat";
const SECOND = "agent:main:aa:second-arc";
const DM = "agent:main:telegram:direct:4242";
const HARNESS = "agent:main:acp:operator-harness";
const GROUP = "agent:main:telegram:group:-100";
const GROUP_HELPER = "agent:main:subagent:group-helper";
const DM_HELPER = "agent:main:subagent:dm-helper";
const HOSTED = "agent:main:a2a:hosted-chat";
const HOSTED_HELPER = "agent:main:subagent:hosted-helper";
const OUTSIDER = "agent:main:subagent:outsider";

const ROWS: Record<string, Partial<SessionEntry>> = {
  [TOP]: { arcApprovedAt: 1 },
  [A]: { spawnedBy: TOP, role: "manager", arcTeam: "div-a", arcTeamsLed: ["div-a"], label: "a", spawnDepth: 1 },
  [B]: { spawnedBy: TOP, role: "manager", arcTeam: "div-b", arcTeamsLed: ["div-b"], label: "b", spawnDepth: 1 },
  [WORKER]: { spawnedBy: A, role: "worker", arcTeam: "div-a", label: "w", spawnDepth: 2 },
  [HELPER]: { spawnedBy: WORKER, spawnDepth: 3 },
  [BUSY]: { spawnedBy: TOP, role: "worker", label: "busy", spawnDepth: 1 },
  [DONE]: { spawnedBy: TOP, role: "worker", label: "done", spawnDepth: 1 },
  [LIVE]: { spawnedBy: DONE, spawnDepth: 2 },
  [A_LIVE]: { spawnedBy: A, spawnDepth: 2 },
  [OTHER]: {},
  [SECOND]: { arcApprovedAt: 2 },
  [DM]: {},
  [HARNESS]: {},
  [GROUP]: {},
  // As #208 records a helper the operator's own message in a group started: no origin (`originToRecord`).
  [GROUP_HELPER]: { spawnedBy: GROUP, spawnDepth: 1 },
  [DM_HELPER]: { spawnedBy: DM, spawnDepth: 1 },
  [HOSTED]: {},
  [HOSTED_HELPER]: { spawnedBy: HOSTED, spawnDepth: 1 },
  [OUTSIDER]: { reportsTo: TOP_LEVEL_MARKER, spawnedBy: B, messageOrigin: "contact" },
};

let tempRoot = "";
let previousStateDir: string | undefined;
const runIds: string[] = [];

function storePath(): string {
  return path.join(tempRoot, "state", "agents", "main", "sessions", "sessions.json");
}

/** The top of a seeded row's chain. */
function rootOf(key: string): string {
  const lead = ROWS[key]?.spawnedBy;
  return lead ? rootOf(lead) : key;
}

function row(key: string): SessionEntry | undefined {
  return loadSessionEntry(key).entry;
}

function handle() {
  return {
    queueMessage: async () => {},
    steerCustom: (message: unknown) => message as object,
    steerMessage: (message: unknown) => message as object,
    isStreaming: () => false,
    isCompacting: () => false,
    abort: () => {},
  } as Parameters<typeof setActiveEmbeddedRun>[1];
}

beforeEach(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-teammate-place-"));
  const stateDir = path.join(tempRoot, "state");
  fs.mkdirSync(path.dirname(storePath()), { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(stateDir, "1p.db"));
  clearConfigCache();
  resetSubagentRegistryForTests({ persist: false });
  runsTesting.resetActiveEmbeddedRuns();
  notices.length = 0;
  for (const [key, fields] of Object.entries(ROWS)) {
    const lead = fields.spawnedBy;
    await SessionStore.upsert(storePath(), key, {
      sessionId: `sid-${key}`,
      updatedAt: 1,
      ...fields,
      ...(lead && !fields.reportsTo ? { reportsTo: lead, rootSessionKey: rootOf(key) } : {}),
    } as SessionEntry);
    const placed = fields.reportsTo ? null : (lead ?? null);
    sessionIndexSetLineage(key, {
      leadKey: placed,
      rootKey: placed ? rootOf(key) : key,
      depth: fields.spawnDepth ?? 0,
    });
    sessionIndexOnMessage({ sessionKey: key, text: `the chat called ${key.split(":").at(-1)}`, role: "user" });
  }
  await SessionStore.update(storePath(), A, async () => ({ childSessionKeys: [WORKER] }));
  // The worker's run, started by A through the registry, has ended.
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
    endedAt: 2,
  } as SubagentRunRecord);
  setActiveEmbeddedRun(`sid-${BUSY}`, handle(), BUSY, "main");
  setActiveEmbeddedRun(`sid-${LIVE}`, handle(), LIVE, "main");
  setActiveEmbeddedRun(`sid-${A_LIVE}`, handle(), A_LIVE, "main");
});

afterEach(() => {
  for (const runId of runIds.splice(0)) {
    clearAgentRunContext(runId);
  }
  resetRunTurnOriginsForTest();
  runsTesting.resetActiveEmbeddedRuns();
  resetSubagentRegistryForTests({ persist: false });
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

/** The answer, read loosely: each case checks the fields it is about. */
type Placed = { status: string; placeId: string; results: unknown[]; chatFolder?: unknown };

/** `teammate action=place` as `as` would call it, on an operator's turn unless `peer` says it is another instance's. */
async function place(as: string, args: Record<string, unknown>, turn: { peer?: boolean } = {}) {
  const runId = `run-${runIds.length}-${Math.random().toString(16).slice(2)}`;
  runIds.push(runId);
  const provenance = turn.peer ? ({ kind: "remote_peer" } as const) : undefined;
  registerAgentRunContext(runId, { sessionKey: as, ...(provenance ? { inputProvenance: provenance } : {}) });
  holdRunTurnOrigin(
    runId,
    readTurnOrigin({ sessionKey: as, senderIsOwner: !turn.peer, ownerAuthoritySource: "connection" }),
  );
  return (await runTeammatePlace(
    { action: "place", ...args },
    { agentSessionKey: as, sandboxed: false, runId, senderIsOwner: !turn.peer, ownerAuthoritySource: "connection" },
    `call-${runId}`,
  )) as unknown as Placed;
}

/** Every row's place, to show a refused call changed nothing. */
function places() {
  return Object.keys(ROWS).map((key) => [key, row(key)?.reportsTo, row(key)?.spawnDepth, row(key)?.rootSessionKey]);
}

describe("teammate action=place, detaching", () => {
  it("makes a finished session a top-level chat that keeps its branch, its record and its listing", async () => {
    const result = await place(TOP, { sessionKeys: [WORKER], top: true });
    expect(result).toMatchObject({
      status: "placed",
      mode: "detach",
      placed: 1,
      refused: 0,
      results: [
        {
          sessionKey: WORKER,
          status: "detached",
          below: 1,
          from: { manager: A, division: "div-a" },
          to: { manager: null },
        },
      ],
    });
    // Its place is the detached mark; who started it, its division and role stay.
    expect(row(WORKER)).toMatchObject({
      reportsTo: TOP_LEVEL_MARKER,
      spawnedBy: A,
      arcTeam: "div-a",
      role: "worker",
      spawnDepth: 0,
      rootSessionKey: WORKER,
    });
    expect(leadKeyOf(row(WORKER))).toBeNull();
    // Its child stays its own, a level below its new root.
    expect(leadKeyOf(row(HELPER))).toBe(WORKER);
    expect(row(HELPER)).toMatchObject({ spawnDepth: 1, rootSessionKey: WORKER });
    expect(isSessionAncestor({ ancestorKey: WORKER, sessionKey: HELPER })).toBe(true);
    // Off the old tree, by every road.
    expect(isSessionAncestor({ ancestorKey: A, sessionKey: WORKER })).toBe(false);
    expect(isSessionAncestor({ ancestorKey: TOP, sessionKey: HELPER })).toBe(false);
    expect(row(A)?.childSessionKeys ?? []).not.toContain(WORKER);
    expect(getSubagentRunByChildSessionKey(WORKER)).toBeNull();
    // Still listed among the top-level chats, and found by search.
    expect(sessionIndexGet(WORKER)).toMatchObject({ leadKey: null, rootKey: WORKER, depth: 0, chatKind: "chat" });
    expect(sessionIndexGet(HELPER)).toMatchObject({ leadKey: WORKER, rootKey: WORKER, depth: 1 });
    expect(sessionIndexList({ helpers: "exclude" }).map((chat) => chat.sessionKey)).toContain(WORKER);
    expect(sessionIndexSearch("called worker").map((chat) => chat.sessionKey)).toEqual([WORKER]);
    // Told once, and the batch recorded for its undo.
    expect(notices).toEqual([{ sessionKey: WORKER, type: "arc-moved", text: expect.stringContaining("detached") }]);
    const record = await readArcPlaceRecord(result.placeId);
    expect(record).toMatchObject({
      mode: "detach",
      by: TOP,
      entries: [{ sessionKey: WORKER, from: { manager: A, division: "div-a", role: "worker" }, to: { manager: null } }],
    });
  });

  // A-1125-11 (25 Nov 2026): five catalogue-only rows stayed under the operator's chat after their leads were
  // detached, and the org pop-up showed them there as "Unnamed chat".
  it("takes a catalogue-only row below the session with it, to the new root", async () => {
    const GHOST = "agent:record-keeper:subagent:a2a-ghost";
    sessionIndexSetLineage(GHOST, { leadKey: HELPER, rootKey: TOP, depth: 4 });
    expect(row(GHOST)).toBeUndefined();
    await place(TOP, { sessionKeys: [WORKER], top: true });
    expect(sessionIndexGet(GHOST)).toMatchObject({ leadKey: HELPER, rootKey: WORKER, depth: 2 });
    expect(
      sessionIndexList({ helpers: "only" })
        .filter((chat) => chat.rootKey === TOP)
        .map((chat) => chat.sessionKey),
    ).not.toContain(GHOST);
  });

  it("is refused from outside, and for a session not below the caller, changing nothing", async () => {
    const before = places();
    expect(await place(TOP, { sessionKeys: [WORKER], top: true }, { peer: true })).toMatchObject({
      status: "forbidden",
    });
    // B is a manager, but the worker is in A's branch.
    expect((await place(B, { sessionKeys: [WORKER], top: true })).results).toEqual([
      expect.objectContaining({ sessionKey: WORKER, status: "not_below" }),
    ]);
    // A worker manages nobody, though the helper is below it.
    expect((await place(WORKER, { sessionKeys: [HELPER], top: true })).results).toEqual([
      expect.objectContaining({ sessionKey: HELPER, status: "not_manager" }),
    ]);
    // The caller itself is not below itself.
    expect((await place(A, { sessionKeys: [A], top: true })).results).toEqual([
      expect.objectContaining({ sessionKey: A, status: "not_below" }),
    ]);
    expect(places()).toEqual(before);
    expect(notices).toEqual([]);
  });

  it("refuses a session that runs, or one with a running session below it, and says which", async () => {
    const before = places();
    const result = await place(TOP, { sessionKeys: [BUSY, DONE], top: true });
    expect(result).toMatchObject({ status: "placed", placed: 0, refused: 2 });
    expect(result.placeId).toBeUndefined();
    expect(result.results).toEqual([
      expect.objectContaining({ sessionKey: BUSY, status: "running", error: expect.stringContaining("it is running") }),
      expect.objectContaining({ sessionKey: DONE, status: "running", error: expect.stringContaining(LIVE) }),
    ]);
    expect(places()).toEqual(before);
  });

  it("lists on a dry run what would move and writes nothing", async () => {
    const before = places();
    const result = await place(TOP, { sessionKeys: [WORKER, BUSY], top: true, dryRun: true, chatFolder: "Done" });
    expect(result).toMatchObject({ status: "dry_run", placed: 0, refused: 1 });
    expect(result.results).toEqual([
      expect.objectContaining({ sessionKey: WORKER, status: "would_detach", below: 1 }),
      expect.objectContaining({ sessionKey: BUSY, status: "running" }),
    ]);
    expect(result.placeId).toBeUndefined();
    expect(places()).toEqual(before);
    expect(getSubagentRunByChildSessionKey(WORKER)).not.toBeNull();
    expect(readChatFolders(getSessionProjectId(TOP)).folders).toEqual([]);
  });

  it("keeps a session below another one in the batch with it, rather than splitting the branch", async () => {
    const result = await place(TOP, { sessionKeys: [HELPER, WORKER], top: true });
    expect(result.results).toEqual([
      expect.objectContaining({ sessionKey: WORKER, status: "detached" }),
      expect.objectContaining({ sessionKey: HELPER, status: "comes_with" }),
    ]);
    expect(leadKeyOf(row(HELPER))).toBe(WORKER);
  });

  it("keeps a branch whole when the batch's highest session is refused", async () => {
    // A is refused (A_LIVE runs below it); the worker goes alone, and its helper with it, whatever the order given.
    const result = await place(TOP, { sessionKeys: [A, HELPER, WORKER], top: true });
    expect(result.results).toEqual([
      expect.objectContaining({ sessionKey: A, status: "running" }),
      expect.objectContaining({ sessionKey: WORKER, status: "detached", below: 1 }),
      expect.objectContaining({ sessionKey: HELPER, status: "comes_with" }),
    ]);
    expect(leadKeyOf(row(HELPER))).toBe(WORKER);
    expect(leadKeyOf(row(A))).toBe(TOP);
  });

  it("says nothing of a session the caller cannot reach, and refuses one in the Trash", async () => {
    // A top-level chat and a key no row has answer as any session out of reach does.
    expect((await place(A, { sessionKeys: [OTHER, "agent:main:subagent:nobody"], top: true })).results).toEqual([
      expect.objectContaining({ sessionKey: OTHER, status: "not_below" }),
      expect.objectContaining({ sessionKey: "agent:main:subagent:nobody", status: "not_below" }),
    ]);
    getChatCatalogDb()
      .prepare("UPDATE session_index SET deletedAt = ? WHERE sessionKey = ?")
      .run("2026-11-24T12:00:00.000Z", WORKER);
    expect((await place(TOP, { sessionKeys: [WORKER], top: true })).results).toEqual([
      expect.objectContaining({ sessionKey: WORKER, status: "in_trash" }),
    ]);
    expect(leadKeyOf(row(WORKER))).toBe(A);
  });

  // #245's second look, P2-2, against #208's rule: a helper's root is what keeps it outside, and a detach would make
  // it its own root. So a session the rule refuses now keeps its place, and stays outside.
  it("leaves a helper of a group, a contact's or a hosted chat where it is, and outside", async () => {
    const helpers = [GROUP_HELPER, DM_HELPER, HOSTED_HELPER];
    expect(helpers.map((key) => insideSessionMayDrive(key))).toEqual([false, false, false]);
    for (const [chat, helper] of [
      [GROUP, GROUP_HELPER],
      [DM, DM_HELPER],
      [HOSTED, HOSTED_HELPER],
    ]) {
      // The chat's own turn is refused first, where #208's turn rule refuses it (a group's or a hosted chat's).
      const asked = await place(chat, { sessionKeys: [helper], top: true });
      expect(asked.status === "forbidden" || asked.results?.[0]).toBeTruthy();
      if (asked.status !== "forbidden") {
        expect(asked.results).toEqual([expect.objectContaining({ sessionKey: helper, status: "outside_branch" })]);
      }
      // And the detach itself refuses it whoever asks, by the rule's own answer for the session.
      const decided = await detachArcSession({
        callerKey: chat,
        sessionKey: helper,
        isRunning: () => false,
        passesInsideOn: insideSessionPassesOn,
      });
      expect(decided).toMatchObject({ ok: false, status: "outside_branch" });
      expect(leadKeyOf(row(helper))).toBe(chat);
    }
    expect(helpers.map((key) => insideSessionMayDrive(key))).toEqual([false, false, false]);
    // A helper of the operator's own chat is detached, and the rule still answers for it as before.
    expect(insideSessionMayDrive(WORKER)).toBe(true);
    await place(TOP, { sessionKeys: [WORKER], top: true });
    expect(insideSessionMayDrive(WORKER)).toBe(true);
  });

  it("files the detached sessions into a chat folder, made when none has the name", async () => {
    const result = await place(TOP, { sessionKeys: [WORKER], top: true, chatFolder: "Finished" });
    expect(result.chatFolder).toEqual({ folder: "Finished", filed: 1 });
    const state = readChatFolders(getSessionProjectId(TOP));
    const folder = state.folders.find((entry) => entry.name === "Finished");
    expect(folder).toBeDefined();
    expect(state.assign[WORKER]).toBe(folder?.id);
    // A second batch into the same name joins that folder, not a "Finished 2".
    runsTesting.resetActiveEmbeddedRuns();
    await place(TOP, { sessionKeys: [DONE], top: true, chatFolder: "Finished" });
    const after = readChatFolders(getSessionProjectId(TOP));
    expect(after.folders.filter((entry) => entry.name.startsWith("Finished"))).toHaveLength(1);
    expect(after.assign[DONE]).toBe(folder?.id);
  });

  it("is undone: the session goes back under its old manager, its branch with it, once", async () => {
    const detached = await place(TOP, { sessionKeys: [WORKER], top: true });
    // Another chat's undo is not this one's to make.
    expect(await place(B, { undo: detached.placeId })).toMatchObject({ status: "not_below" });
    const undone = await place(TOP, { undo: detached.placeId });
    expect(undone).toMatchObject({
      status: "placed",
      mode: "undo",
      undoes: detached.placeId,
      results: [{ sessionKey: WORKER, status: "attached", to: { manager: A, division: "div-a" } }],
    });
    expect(row(WORKER)).toMatchObject({
      reportsTo: A,
      arcTeam: "div-a",
      role: "worker",
      spawnDepth: 2,
      rootSessionKey: TOP,
    });
    expect(row(HELPER)).toMatchObject({ spawnDepth: 3, rootSessionKey: TOP });
    expect(isSessionAncestor({ ancestorKey: A, sessionKey: HELPER })).toBe(true);
    expect(row(A)?.childSessionKeys).toContain(WORKER);
    expect(sessionIndexGet(WORKER)).toMatchObject({ leadKey: A, rootKey: TOP, depth: 2 });
    expect(await readArcPlaceRecord(detached.placeId)).toMatchObject({ undoneBy: undone.placeId });
    expect(await place(TOP, { undo: detached.placeId })).toMatchObject({ status: "already_undone" });
    // An id that is no batch's, or no id at all, reads nothing.
    expect(await place(TOP, { undo: "../../sessions" })).toMatchObject({ status: "unknown_place" });
  });

  it("is undone by the manager that detached it, inside its own branch", async () => {
    const detached = await place(A, { sessionKeys: [WORKER], top: true });
    expect(detached.results).toEqual([expect.objectContaining({ sessionKey: WORKER, status: "detached" })]);
    // A is no top chat, but the undo is its own detach's.
    const undone = await place(A, { undo: detached.placeId });
    expect(undone.results).toEqual([expect.objectContaining({ sessionKey: WORKER, status: "attached" })]);
    expect(leadKeyOf(row(WORKER))).toBe(A);
  });

  it("undoes what it can, keeps what it could not, and does not undo a session twice", async () => {
    const detached = await place(TOP, { sessionKeys: [WORKER, B], top: true });
    // B moves on: back under the top chat, by a later batch.
    await place(TOP, { sessionKeys: [B], under: TOP });
    const first = await place(TOP, { undo: detached.placeId });
    expect(first.results).toEqual([
      expect.objectContaining({ sessionKey: WORKER, status: "attached" }),
      expect.objectContaining({ sessionKey: B, status: "moved_since" }),
    ]);
    const record = await readArcPlaceRecord(detached.placeId);
    expect(record?.undoneBy).toBeUndefined();
    expect(record?.undone).toEqual({ [WORKER]: first.placeId });
    // Run again, it leaves the worker alone and still finds B placed since.
    const second = await place(TOP, { undo: detached.placeId });
    expect(second.results).toEqual([expect.objectContaining({ sessionKey: B, status: "moved_since" })]);
    expect(leadKeyOf(row(WORKER))).toBe(A);
  });

  it("leaves a session that moved since the batch where it is", async () => {
    const detached = await place(TOP, { sessionKeys: [WORKER], top: true });
    await place(TOP, { sessionKeys: [WORKER], under: B });
    const undone = await place(TOP, { undo: detached.placeId });
    expect(undone.results).toEqual([expect.objectContaining({ sessionKey: WORKER, status: "moved_since" })]);
    expect(leadKeyOf(row(WORKER))).toBe(B);
  });
});

describe("teammate action=place, attaching", () => {
  it("puts a detached session under a lead in the top chat's branch, and undoes it", async () => {
    await place(TOP, { sessionKeys: [WORKER], top: true });
    const attached = await place(TOP, { sessionKeys: [WORKER], under: "b" });
    expect(attached.results).toEqual([
      expect.objectContaining({ sessionKey: WORKER, status: "attached", to: { manager: B, division: "div-b" } }),
    ]);
    expect(leadKeyOf(row(WORKER))).toBe(B);
    expect(row(WORKER)).toMatchObject({ spawnDepth: 2, rootSessionKey: TOP });
    expect(row(HELPER)).toMatchObject({ spawnDepth: 3, rootSessionKey: TOP });
    const undone = await place(TOP, { undo: attached.placeId });
    expect(undone.results).toEqual([expect.objectContaining({ sessionKey: WORKER, status: "detached" })]);
    expect(leadKeyOf(row(WORKER))).toBeNull();
  });

  // Frank, 2026-11-25: a lead's position label has a colon (`<division>:lead`)
  // and was taken for a session key, so `under` by that label found nothing.
  it("attaches under a lead named by a position label with a colon", async () => {
    await SessionStore.update(storePath(), B, async () => ({ label: "div-b:lead" }));
    await place(TOP, { sessionKeys: [WORKER], top: true });
    const attached = await place(TOP, { sessionKeys: [WORKER], under: "div-b:lead" });
    expect(attached.results).toEqual([
      expect.objectContaining({ sessionKey: WORKER, status: "attached", to: { manager: B, division: "div-b" } }),
    ]);
    expect(leadKeyOf(row(WORKER))).toBe(B);
  });

  // Mai's ruling on #245's second look (25 Nov 2026): the operator's own chats and a channel's chats are the
  // operator's to move, with arc.move; attach takes only what an agent's work made.
  it("never takes a chat the operator opened, a channel's chat, or a session started from outside", async () => {
    const before = places();
    const result = await place(TOP, { sessionKeys: [OTHER, DM, HARNESS, GROUP], under: "b" });
    expect(result.results).toEqual(
      [OTHER, DM, HARNESS, GROUP].map((sessionKey) => expect.objectContaining({ sessionKey, status: "not_placeable" })),
    );
    // A detached session a contact's turn started stays out of the arc too.
    expect((await place(TOP, { sessionKeys: [OUTSIDER], under: "b" })).results).toEqual([
      expect.objectContaining({ sessionKey: OUTSIDER, status: "not_placeable" }),
    ]);
    expect(places()).toEqual(before);
  });

  it("is the approved arc's top chat's alone, and never takes another arc's top", async () => {
    const before = places();
    expect((await place(A, { sessionKeys: [OTHER], under: WORKER })).results).toEqual([
      expect.objectContaining({ sessionKey: OTHER, status: "not_top_chat" }),
    ]);
    // A chat the operator opened has no lead either, but leads no approved arc: it may not take the top chat.
    expect((await place(OTHER, { sessionKeys: [TOP], under: OTHER })).results).toEqual([
      expect.objectContaining({ sessionKey: TOP, status: "not_top_chat" }),
    ]);
    // Another arc's top chat is not put under this one, nor this one under it.
    expect((await place(TOP, { sessionKeys: [SECOND], under: "b" })).results).toEqual([
      expect.objectContaining({ sessionKey: SECOND, status: "not_placeable" }),
    ]);
    expect((await place(SECOND, { sessionKeys: [TOP], under: SECOND })).results).toEqual([
      expect.objectContaining({ sessionKey: TOP, status: "not_placeable" }),
    ]);
    // A session with a manager is moved, not attached.
    expect((await place(TOP, { sessionKeys: [WORKER], under: "b" })).results).toEqual([
      expect.objectContaining({ sessionKey: WORKER, status: "has_manager" }),
    ]);
    expect(places()).toEqual(before);
  });
});

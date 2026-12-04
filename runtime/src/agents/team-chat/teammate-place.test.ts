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
import { clearConfirmTokensForTest } from "../confirm/tokens.js";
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
const MAI = "agent:main:aa:2fc3bbe1-d0af-4d1f-a577-9d9ebdaf2a96";
const PLANNER = "agent:planner:aa:2fa1b705-319b-4628-b93c-761532ab27d2";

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
  [MAI]: {},
  [PLANNER]: {},
};

let tempRoot = "";
let previousStateDir: string | undefined;
const runIds: string[] = [];

function storePath(agentId = "main"): string {
  return path.join(tempRoot, "state", "agents", agentId, "sessions", "sessions.json");
}

function storePathFor(key: string): string {
  const match = /^agent:([^:]+):/u.exec(key);
  return storePath(match?.[1] ?? "main");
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
  fs.mkdirSync(path.dirname(storePath("main")), { recursive: true });
  fs.mkdirSync(path.dirname(storePath("planner")), { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(stateDir, "1p.db"));
  clearConfigCache();
  clearConfirmTokensForTest();
  resetSubagentRegistryForTests({ persist: false });
  runsTesting.resetActiveEmbeddedRuns();
  notices.length = 0;
  for (const [key, fields] of Object.entries(ROWS)) {
    const lead = fields.spawnedBy;
    await SessionStore.upsert(storePathFor(key), key, {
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
  clearConfirmTokensForTest();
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
type Placed = {
  status: string;
  error?: string;
  message?: string;
  placeId: string;
  results: unknown[];
  chatFolder?: unknown;
};

/** `teammate action=place` as `as` would call it, on an operator's turn unless `turn` overrides it. */
async function place(
  as: string,
  args: Record<string, unknown>,
  turn: { peer?: boolean; sandboxed?: boolean; runId?: string } = {},
) {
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
  return (await runTeammatePlace(
    { action: "place", ...args },
    {
      agentSessionKey: as,
      sandboxed: turn.sandboxed ?? false,
      runId,
      senderIsOwner: !turn.peer,
      ownerAuthoritySource: "connection",
    },
    `call-${runId}`,
  )) as unknown as Placed;
}

function tokenFrom(message: string | undefined): string {
  const match = /confirm:\s*"(confirm-[^"]+)"/u.exec(message ?? "");
  if (!match) {
    throw new Error(`Expected confirm token in message: ${String(message)}`);
  }
  return match[1];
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

  // T-1203: Mai's exact dry-run + live attach case: a top-level chat with no `arcApprovedAt` attaches a top-level
  // planner chat under itself cleanly, and undoes it back to top.
  it("lets a top-level chat with no arcApprovedAt dry-run and attach a top-level planner chat under itself", async () => {
    const before = places();
    const dry = await place(MAI, { sessionKey: PLANNER, under: MAI, dryRun: true });
    expect(dry).toMatchObject({
      status: "dry_run",
      mode: "attach",
      placed: 0,
      refused: 0,
      results: [
        {
          sessionKey: PLANNER,
          status: "would_attach",
          below: 0,
          from: { manager: null, division: null },
          to: { manager: MAI, division: null },
        },
      ],
    });
    expect(places()).toEqual(before);

    const attached = await place(MAI, { sessionKey: PLANNER, under: MAI });
    expect(attached).toMatchObject({
      status: "placed",
      mode: "attach",
      placed: 1,
      refused: 0,
      results: [
        {
          sessionKey: PLANNER,
          status: "attached",
          below: 0,
          from: { manager: null, division: null },
          to: { manager: MAI, division: null },
        },
      ],
    });
    expect(leadKeyOf(row(PLANNER))).toBe(MAI);
    expect(row(PLANNER)).toMatchObject({ reportsTo: MAI, spawnDepth: 1, rootSessionKey: MAI });
    expect(sessionIndexGet(PLANNER)).toMatchObject({ leadKey: MAI, rootKey: MAI, depth: 1 });

    const undone = await place(MAI, { undo: attached.placeId });
    expect(undone.results).toEqual([expect.objectContaining({ sessionKey: PLANNER, status: "detached" })]);
    expect(leadKeyOf(row(PLANNER))).toBeNull();
  });

  it("lets a trusted inside manager attach operator-opened and harness top-level chats into its own branch", async () => {
    const attached = await place(A, { sessionKeys: [OTHER, HARNESS], under: A });
    expect(attached).toMatchObject({ status: "placed", placed: 2, refused: 0 });
    expect(attached.results).toEqual([
      expect.objectContaining({ sessionKey: OTHER, status: "attached", to: { manager: A, division: "div-a" } }),
      expect.objectContaining({ sessionKey: HARNESS, status: "attached", to: { manager: A, division: "div-a" } }),
    ]);
    expect(leadKeyOf(row(OTHER))).toBe(A);
    expect(leadKeyOf(row(HARNESS))).toBe(A);
  });

  it("keeps outside, contact, group, hosted, sandboxed, Trash, worker and cycle guards flatly refused", async () => {
    const before = places();
    // Contact DM, channel group, hosted chat, and session started by an outside turn stay out of an arc.
    const outsideResult = await place(TOP, { sessionKeys: [DM, GROUP, HOSTED, OUTSIDER], under: "b" });
    expect(outsideResult.results).toEqual([
      expect.objectContaining({ sessionKey: DM, status: "not_placeable" }),
      expect.objectContaining({ sessionKey: GROUP, status: "not_placeable" }),
      expect.objectContaining({ sessionKey: HOSTED, status: "not_placeable" }),
      expect.objectContaining({ sessionKey: OUTSIDER, status: "not_placeable" }),
    ]);
    // Sandboxed or outside caller turn stays forbidden.
    expect(await place(MAI, { sessionKey: PLANNER, under: MAI }, { sandboxed: true })).toMatchObject({
      status: "forbidden",
    });
    expect(await place(MAI, { sessionKey: PLANNER, under: MAI }, { peer: true })).toMatchObject({
      status: "forbidden",
    });
    // A worker manages nobody; a manager cannot attach into another manager's branch.
    expect((await place(WORKER, { sessionKeys: [OTHER], under: WORKER })).results).toEqual([
      expect.objectContaining({ sessionKey: OTHER, status: "not_manager" }),
    ]);
    expect((await place(A, { sessionKeys: [OTHER], under: B })).results).toEqual([
      expect.objectContaining({ sessionKey: OTHER, status: "target_not_below" }),
    ]);
    // A cycle (attaching a chat under itself) and a session that already has a manager stay refused.
    expect((await place(MAI, { sessionKey: MAI, under: MAI })).results).toEqual([
      expect.objectContaining({ sessionKey: MAI, status: "cycle" }),
    ]);
    expect((await place(TOP, { sessionKeys: [WORKER], under: "b" })).results).toEqual([
      expect.objectContaining({ sessionKey: WORKER, status: "has_manager" }),
    ]);
    // A chat in Trash stays refused.
    getChatCatalogDb()
      .prepare("UPDATE session_index SET deletedAt = ? WHERE sessionKey = ?")
      .run("2026-12-04T00:00:00.000Z", OTHER);
    expect((await place(TOP, { sessionKeys: [OTHER], under: "b" })).results).toEqual([
      expect.objectContaining({ sessionKey: OTHER, status: "in_trash" }),
    ]);
    expect(places()).toEqual(before);
  });

  it("confirms once before attaching another approved arc's top chat, and previews cleanly on dryRun", async () => {
    const before = places();
    const dry = await place(TOP, { sessionKeys: [SECOND], under: "b", dryRun: true });
    expect(dry).toMatchObject({
      status: "dry_run",
      results: [expect.objectContaining({ sessionKey: SECOND, status: "would_attach" })],
    });
    expect(places()).toEqual(before);

    const runId = "run-confirm-approved-arc";
    const first = await place(TOP, { sessionKeys: [SECOND], under: "b" }, { runId });
    expect(first).toMatchObject({ status: "confirm_required", error: "confirm_required" });
    expect(first.message).toContain(SECOND);
    expect(places()).toEqual(before);

    const token = tokenFrom(first.message);
    // Missing reason does not spend the token.
    const noReason = await place(TOP, { sessionKeys: [SECOND], under: "b", confirm: token }, { runId });
    expect(noReason).toMatchObject({ status: "confirm_reason_required", error: "confirm_reason_required" });
    expect(places()).toEqual(before);

    // Confirming with the same token and a reason attaches cleanly.
    const confirmed = await place(
      TOP,
      { sessionKeys: [SECOND], under: "b", confirm: token, reason: "Merge second arc under div-b" },
      { runId },
    );
    expect(confirmed).toMatchObject({
      status: "placed",
      placed: 1,
      refused: 0,
      results: [
        expect.objectContaining({ sessionKey: SECOND, status: "attached", to: { manager: B, division: "div-b" } }),
      ],
    });
    expect(leadKeyOf(row(SECOND))).toBe(B);

    const undone = await place(TOP, { undo: confirmed.placeId });
    expect(undone.results).toEqual([expect.objectContaining({ sessionKey: SECOND, status: "detached" })]);
    expect(leadKeyOf(row(SECOND))).toBeNull();
  });

  it("confirms once before attaching across projects, keeps each chat's project, and undoes cleanly", async () => {
    const originalMaiProject = sessionIndexGet(MAI)?.projectId;
    getChatCatalogDb().prepare("UPDATE session_index SET projectId = ? WHERE sessionKey = ?").run("p2", PLANNER);
    const before = places();
    const dry = await place(MAI, { sessionKey: PLANNER, under: MAI, dryRun: true });
    expect(dry).toMatchObject({
      status: "dry_run",
      results: [expect.objectContaining({ sessionKey: PLANNER, status: "would_attach" })],
    });
    expect(places()).toEqual(before);

    const runId = "run-confirm-cross-project";
    const first = await place(MAI, { sessionKey: PLANNER, under: MAI }, { runId });
    expect(first).toMatchObject({ status: "confirm_required", error: "confirm_required" });
    expect(first.message).toContain("p2");
    expect(places()).toEqual(before);

    const token = tokenFrom(first.message);
    const confirmed = await place(
      MAI,
      { sessionKey: PLANNER, under: MAI, confirm: token, reason: "Coordinate planner across projects" },
      { runId },
    );
    expect(confirmed).toMatchObject({
      status: "placed",
      placed: 1,
      refused: 0,
      results: [
        expect.objectContaining({ sessionKey: PLANNER, status: "attached", to: { manager: MAI, division: null } }),
      ],
    });
    expect(leadKeyOf(row(PLANNER))).toBe(MAI);
    expect(sessionIndexGet(PLANNER)?.projectId).toBe("p2");
    expect(sessionIndexGet(MAI)?.projectId).toBe(originalMaiProject);

    // Detach and undo-detach also preserve cross-project attachment cleanly.
    const detached = await place(MAI, { sessionKey: PLANNER, top: true });
    expect(detached.results).toEqual([expect.objectContaining({ sessionKey: PLANNER, status: "detached" })]);
    const reattached = await place(MAI, { undo: detached.placeId });
    expect(reattached.results).toEqual([expect.objectContaining({ sessionKey: PLANNER, status: "attached" })]);
    expect(leadKeyOf(row(PLANNER))).toBe(MAI);
    expect(sessionIndexGet(PLANNER)?.projectId).toBe("p2");
  });
});

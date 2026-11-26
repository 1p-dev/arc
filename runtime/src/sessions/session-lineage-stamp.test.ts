import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionIndexBulkUpsert, sessionIndexOnStart } from "../chat-catalog/session-index.js";
import { closeChatCatalogDbForTests, getChatCatalogDb, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { clearConfigCache, type PlayerOneConfig } from "../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { type HarnessSubagentSessionDeps, recordHarnessSubagentSession } from "../gateway/harness-subagent-session.js";
import { validateSessionsPatchParams } from "../gateway/protocol/index.js";
import { applySessionsPatchToStore } from "../gateway/sessions-patch.js";
import { harnessSubagentSessionKey } from "./harness-subagent.js";
import { projectSessionLineage } from "./session-lineage-stamp.js";

/**
 * One rule, every spawn path.
 *
 * A team chat started on mai on 2026-09-15 landed in sessions.db with
 * `spawnedBy` and `parentSessionKey` set but `spawnDepth` and `rootSessionKey`
 * NULL, and a session_index row reading `chatKind=chat, depth=0, leadKey NULL`.
 * It therefore listed as a lead chat, `session_team.get` found no helpers under
 * its lead, and the avatar strip above the composer went blank.
 *
 * Each case below drives the EXACT payload one spawn path sends through the
 * choke point those paths share -- `applySessionsPatchToStore`, reached by
 * `sessions.patch` and `sessions.create` -- and asserts both halves of the
 * rule: the fields left on the session row, and the row projected into the
 * catalogue afterwards.
 */

const CHILD_AGENT = "general";
const LEAD_AGENT = "main";
const LEAD_KEY = `agent:${LEAD_AGENT}:aa:3c11027e-lead`;
/** The shape a team-chat thread actually creates (mai, 2026-09-15). */
const THREAD_KEY = `agent:${CHILD_AGENT}:subagent:a2a-7a4acbb5-0000-4000-8000-000000000001`;
const SUBAGENT_KEY = `agent:${LEAD_AGENT}:subagent:job-42`;
const ACP_KEY = `agent:${LEAD_AGENT}:acp:child-7`;
const DASHBOARD_CHILD_KEY = `agent:${LEAD_AGENT}:aa:dashboard-child`;

const EMPTY_CFG = {} as PlayerOneConfig;

let tempRoot = "";
let stateDir = "";
let previousStateDir: string | undefined;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-lineage-stamp-"));
  stateDir = path.join(tempRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(stateDir, "1p.db"));
  clearConfigCache();
});

afterEach(() => {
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

function entry(over: Partial<SessionEntry> = {}): SessionEntry {
  return { sessionId: `sid-${Math.random()}`, updatedAt: 1_700_000_000_000, ...over } as SessionEntry;
}

/**
 * Seed one agent's authority store.
 *
 * Per agent on purpose: a team chat crosses agents, and the lead of
 * `agent:general:subagent:a2a-...` lives in `main`'s store file, not in the map
 * the patch is applied to. Reading the lead out of that map would have answered
 * "unknown lead" for exactly the case this fixes.
 */
function seedAgentStore(agentId: string, entries: Record<string, SessionEntry>): void {
  const file = path.join(stateDir, "agents", agentId, "sessions", "sessions.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(entries), "utf8");
}

function seedCatalogueRow(sessionKey: string, agentId: string): void {
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, ?, ?, '2026-09-15T00:00:00.000Z', '2026-09-15T00:00:00.000Z')`,
    )
    .run(sessionKey, `sid-${sessionKey}`, agentId);
}

function projectionOf(sessionKey: string): {
  leadKey: string | null;
  rootKey: string | null;
  depth: number;
  chatKind: string;
} {
  const row = getChatCatalogDb()
    .prepare("SELECT leadKey, rootKey, depth, chatKind FROM session_index WHERE sessionKey = ?")
    .get(sessionKey) as
    | { leadKey?: string | null; rootKey?: string | null; depth?: number; chatKind?: string }
    | undefined;
  return {
    leadKey: row?.leadKey ?? null,
    rootKey: row?.rootKey ?? null,
    depth: Number(row?.depth ?? 0),
    chatKind: String(row?.chatKind ?? ""),
  };
}

type PatchArgs = Parameters<typeof applySessionsPatchToStore>[0];

/** The gateway's own sequence: apply, then project once the write has landed. */
async function applyAndProject(params: {
  storeKey: string;
  patch: PatchArgs["patch"];
  store?: Record<string, SessionEntry>;
  parentSessionKey?: string;
}): Promise<SessionEntry> {
  const store = params.store ?? {};
  const result = await applySessionsPatchToStore({
    cfg: EMPTY_CFG,
    store,
    storeKey: params.storeKey,
    patch: params.patch,
    ...(params.parentSessionKey ? { parentSessionKey: params.parentSessionKey } : {}),
  });
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  projectSessionLineage(params.storeKey, result.lineage);
  return result.entry;
}

describe("every spawn path stamps helper lineage", () => {
  beforeEach(() => {
    seedAgentStore(LEAD_AGENT, { [LEAD_KEY]: entry() });
    seedCatalogueRow(LEAD_KEY, LEAD_AGENT);
  });

  it("the team-chat thread path: parentage on create, spawnedBy on a later patch", async () => {
    // `sessions.create` with a parentSessionKey, which is what
    // `createTeamChatSession` sends first.
    seedCatalogueRow(THREAD_KEY, CHILD_AGENT);
    const store: Record<string, SessionEntry> = {};
    const created = await applyAndProject({
      storeKey: THREAD_KEY,
      patch: { key: THREAD_KEY, label: "team-chat-main-3c11027e" },
      parentSessionKey: LEAD_KEY,
      store,
    });
    expect(created.parentSessionKey).toBe(LEAD_KEY);
    expect(created.spawnDepth).toBe(1);
    expect(created.rootSessionKey).toBe(LEAD_KEY);
    expect(projectionOf(THREAD_KEY)).toEqual({
      leadKey: LEAD_KEY,
      rootKey: LEAD_KEY,
      depth: 1,
      chatKind: "helper",
    });

    // Then the second call the thread path makes, which used to be the only
    // one that recorded parentage -- after the row already existed.
    const patched = await applyAndProject({
      storeKey: THREAD_KEY,
      patch: { key: THREAD_KEY, spawnedBy: LEAD_KEY },
      store,
    });
    expect(patched.spawnedBy).toBe(LEAD_KEY);
    expect(patched.spawnDepth).toBe(1);
    expect(patched.rootSessionKey).toBe(LEAD_KEY);
    expect(projectionOf(THREAD_KEY).chatKind).toBe("helper");
    // The place is stored as well, the lead it was written with.
    expect(created.reportsTo).toBe(LEAD_KEY);
    expect(patched.reportsTo).toBe(LEAD_KEY);
  });

  // `leadKeyOf` reads reportsTo first, so the place stored on create must not
  // outrank a spawnedBy the second call names, as it did not before.
  it("a later first spawnedBy re-derives the place the create stored from parentSessionKey", async () => {
    const otherLead = "agent:main:aa:other-lead";
    seedAgentStore(LEAD_AGENT, { [LEAD_KEY]: entry(), [otherLead]: entry() });
    const store: Record<string, SessionEntry> = {};
    await applyAndProject({ storeKey: THREAD_KEY, patch: { key: THREAD_KEY }, parentSessionKey: LEAD_KEY, store });
    const patch = { key: THREAD_KEY, spawnedBy: otherLead };
    const patched = await applyAndProject({ storeKey: THREAD_KEY, patch, store });
    expect(patched.reportsTo).toBe(otherLead);
    expect(patched.parentSessionKey).toBe(LEAD_KEY);
  });

  // Only a move rewrites the place, so sessions.patch, which an agent's tools
  // and every client reach, has no field for it.
  it("never lets a patch name the place: reportsTo is not a patch field", () => {
    expect(validateSessionsPatchParams({ key: THREAD_KEY, label: "x" })).toBe(true);
    expect(validateSessionsPatchParams({ key: THREAD_KEY, reportsTo: "agent:main:aa:someone-else" })).toBe(false);
  });

  it("the subagent spawn path: an explicit depth is kept, the root is stamped", async () => {
    seedCatalogueRow(SUBAGENT_KEY, LEAD_AGENT);
    const store: Record<string, SessionEntry> = {};
    // `initialChildSessionPatch` -- depth before there is any lead on the row.
    const first = await applyAndProject({
      storeKey: SUBAGENT_KEY,
      patch: { key: SUBAGENT_KEY, spawnDepth: 1, subagentControlScope: "children" },
      store,
    });
    expect(first.rootSessionKey).toBeUndefined();
    // Nothing to project yet: a row with no lead is not a helper.
    expect(projectionOf(SUBAGENT_KEY).depth).toBe(0);

    // Then the spawn-lineage patch.
    const second = await applyAndProject({
      storeKey: SUBAGENT_KEY,
      patch: { key: SUBAGENT_KEY, spawnedBy: LEAD_KEY },
      store,
    });
    expect(second.spawnDepth).toBe(1);
    expect(second.rootSessionKey).toBe(LEAD_KEY);
    expect(projectionOf(SUBAGENT_KEY)).toEqual({
      leadKey: LEAD_KEY,
      rootKey: LEAD_KEY,
      depth: 1,
      chatKind: "helper",
    });
  });

  it("the ACP spawn path: no depth is sent, so the depth is derived from the lead", async () => {
    seedCatalogueRow(ACP_KEY, LEAD_AGENT);
    const acp = await applyAndProject({
      storeKey: ACP_KEY,
      patch: { key: ACP_KEY, spawnedBy: LEAD_KEY, label: "claude" },
    });
    // acp-spawn.ts sends spawnedBy and neither depth nor root (A-1125-13);
    // before the choke point the depth column simply stayed NULL.
    expect(acp.spawnDepth).toBe(1);
    expect(projectionOf(ACP_KEY)).toEqual({
      leadKey: LEAD_KEY,
      rootKey: LEAD_KEY,
      depth: 1,
      chatKind: "helper",
    });
  });

  // A-1125-13 (25 Nov 2026): a harness chat in an arc has a lead, and its key is no helper's. Rooted by
  // `resolveRootSessionKey`, which takes such a key as its own root, every chat it started was rooted at the harness
  // chat, out of the arc's tree. The one derivation reads the spawner's own stored root instead.
  describe("a chat started by a harness chat that has a lead", () => {
    const TOP = `agent:${LEAD_AGENT}:aa:top`;
    const HARNESS = "agent:arc-coder:acp:harness-in-arc";
    const MANAGER = "agent:arc-manager:subagent:a2a-manager";
    beforeEach(() => {
      seedAgentStore("arc-coder", {
        [HARNESS]: entry({ spawnedBy: TOP, reportsTo: MANAGER, rootSessionKey: TOP, spawnDepth: 2 }),
      });
    });

    it("the subagent spawn path: the root is the harness chat's root", async () => {
      seedCatalogueRow(SUBAGENT_KEY, LEAD_AGENT);
      const child = await applyAndProject({
        storeKey: SUBAGENT_KEY,
        patch: { key: SUBAGENT_KEY, spawnedBy: HARNESS, spawnDepth: 3 },
      });
      expect(child).toMatchObject({ reportsTo: HARNESS, rootSessionKey: TOP, spawnDepth: 3 });
      expect(projectionOf(SUBAGENT_KEY)).toEqual({ leadKey: HARNESS, rootKey: TOP, depth: 3, chatKind: "helper" });
    });

    it("the ACP spawn path: the root is the harness chat's root, the depth one below it", async () => {
      seedCatalogueRow(ACP_KEY, LEAD_AGENT);
      const child = await applyAndProject({ storeKey: ACP_KEY, patch: { key: ACP_KEY, spawnedBy: HARNESS } });
      expect(child).toMatchObject({ reportsTo: HARNESS, rootSessionKey: TOP, spawnDepth: 3 });
      expect(projectionOf(ACP_KEY)).toMatchObject({ leadKey: HARNESS, rootKey: TOP, depth: 3 });
    });

    it("the harness subagent recorder: the root is the harness chat's root", async () => {
      const store = new Map<string, SessionEntry>();
      const projected: Array<[string, unknown]> = [];
      const deps: HarnessSubagentSessionDeps = {
        readParent: () =>
          ({ cfg: {}, storePath: "/store", sessionKey: HARNESS, entry: { sessionId: "p", updatedAt: 1 } }) as never,
        gateway: (async () => ({ ok: true })) as never,
        mutate: (async ({ sessionKey, mutate }: { sessionKey: string; mutate: (e?: SessionEntry) => SessionEntry }) => {
          const next = mutate(store.get(sessionKey));
          store.set(sessionKey, next);
          return next;
        }) as never,
        openTranscript: async () => ({ append: async () => {}, sessionFile: "/child.jsonl" }),
        announce: () => {},
        inheritProject: () => {},
        projectLineage: (sessionKey, lineage) => void projected.push([sessionKey, lineage]),
        secretValues: async () => [],
        turnModel: async () => undefined,
        now: () => 1,
      };
      recordHarnessSubagentSession({ parentSessionKey: HARNESS, harness: "claude", childSessionId: "task-1" }, deps);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const key = harnessSubagentSessionKey(HARNESS, "task-1") as string;
      expect(store.get(key)).toMatchObject({
        spawnedBy: HARNESS,
        reportsTo: HARNESS,
        rootSessionKey: TOP,
        spawnDepth: 3,
      });
      expect(projected).toEqual([[key, expect.objectContaining({ leadKey: HARNESS, rootKey: TOP, depth: 3 })]]);
    });
  });

  it("the dashboard-created child: an ordinary chat key is still a helper", async () => {
    seedCatalogueRow(DASHBOARD_CHILD_KEY, LEAD_AGENT);
    const child = await applyAndProject({
      storeKey: DASHBOARD_CHILD_KEY,
      patch: { key: DASHBOARD_CHILD_KEY },
      parentSessionKey: LEAD_KEY,
    });
    // `supportsSpawnLineage` refuses an explicit spawnedBy on this key shape;
    // the derived stamp is not a patch field and is not gated by it, which is
    // the whole point -- gating it is what would keep the chat out of a team.
    expect(child.spawnDepth).toBe(1);
    expect(child.rootSessionKey).toBe(LEAD_KEY);
    expect(projectionOf(DASHBOARD_CHILD_KEY).chatKind).toBe("helper");
  });

  it("a bare sessions.patch that sets spawnedBy stamps and projects the rest", async () => {
    seedCatalogueRow(SUBAGENT_KEY, LEAD_AGENT);
    const patched = await applyAndProject({
      storeKey: SUBAGENT_KEY,
      patch: { key: SUBAGENT_KEY, spawnedBy: LEAD_KEY },
    });
    expect(patched.spawnDepth).toBe(1);
    expect(patched.rootSessionKey).toBe(LEAD_KEY);
    expect(projectionOf(SUBAGENT_KEY).leadKey).toBe(LEAD_KEY);
  });

  it("a session_start projection that carries no lineage keeps the helper's kind", async () => {
    seedCatalogueRow(SUBAGENT_KEY, LEAD_AGENT);
    await applyAndProject({ storeKey: SUBAGENT_KEY, patch: { key: SUBAGENT_KEY, spawnedBy: LEAD_KEY } });
    expect(projectionOf(SUBAGENT_KEY).chatKind).toBe("helper");
    // chat.appendMessage's provisional call, and any hook that has not read the
    // row: no lineage, so the kind must come from the depth the row keeps.
    sessionIndexOnStart({ sessionKey: SUBAGENT_KEY, sessionId: "next-generation", agentId: LEAD_AGENT });
    expect(projectionOf(SUBAGENT_KEY)).toMatchObject({ leadKey: LEAD_KEY, depth: 1, chatKind: "helper" });
  });

  it("a bulk rebuild that knows no lineage keeps the helper's kind", async () => {
    seedCatalogueRow(SUBAGENT_KEY, LEAD_AGENT);
    await applyAndProject({ storeKey: SUBAGENT_KEY, patch: { key: SUBAGENT_KEY, spawnedBy: LEAD_KEY } });
    // The catalogue import and the sessions.list rebuild send rows without
    // depth; on mai every helper read as a chat two minutes after its spawn.
    sessionIndexBulkUpsert([{ sessionKey: SUBAGENT_KEY, sessionId: "rebuilt", agentId: LEAD_AGENT }]);
    expect(projectionOf(SUBAGENT_KEY)).toMatchObject({ leadKey: LEAD_KEY, depth: 1, chatKind: "helper" });
  });

  it("carries the lead's own team down a second level rather than re-rooting", async () => {
    const midKey = `agent:${LEAD_AGENT}:subagent:mid`;
    const deepKey = `agent:${LEAD_AGENT}:subagent:deep`;
    seedAgentStore(LEAD_AGENT, {
      [LEAD_KEY]: entry(),
      [midKey]: entry({ spawnedBy: LEAD_KEY, spawnDepth: 1, rootSessionKey: LEAD_KEY }),
    });
    seedCatalogueRow(deepKey, LEAD_AGENT);
    const deep = await applyAndProject({
      storeKey: deepKey,
      patch: { key: deepKey, spawnedBy: midKey },
    });
    expect(deep.spawnDepth).toBe(2);
    expect(deep.rootSessionKey).toBe(LEAD_KEY);
    expect(projectionOf(deepKey)).toEqual({
      leadKey: midKey,
      rootKey: LEAD_KEY,
      depth: 2,
      chatKind: "helper",
    });
  });

  it("never overwrites lineage a spawner stamped itself", async () => {
    seedCatalogueRow(SUBAGENT_KEY, LEAD_AGENT);
    const store: Record<string, SessionEntry> = {
      [SUBAGENT_KEY]: entry({ spawnedBy: LEAD_KEY, spawnDepth: 3, rootSessionKey: "agent:main:aa:other-root" }),
    };
    const patched = await applyAndProject({
      storeKey: SUBAGENT_KEY,
      patch: { key: SUBAGENT_KEY, label: "renamed" },
      store,
    });
    expect(patched.spawnDepth).toBe(3);
    expect(patched.rootSessionKey).toBe("agent:main:aa:other-root");
    expect(projectionOf(SUBAGENT_KEY).depth).toBe(3);
  });

  it("refuses to move a chat to a different lead once it has one", async () => {
    const store: Record<string, SessionEntry> = {
      [THREAD_KEY]: entry({ parentSessionKey: LEAD_KEY }),
    };
    const result = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: THREAD_KEY,
      patch: { key: THREAD_KEY },
      parentSessionKey: "agent:main:aa:someone-else",
    });
    expect(result.ok).toBe(false);
  });

  it("leaves a scheduled run out of a team even though it carries a spawner", async () => {
    // A cron run started from a chat does carry spawnedBy. Hanging thousands of
    // nightly runs under one chat is exactly what the team rules refuse.
    const cronKey = `agent:${LEAD_AGENT}:cron:nightly:run:abc`;
    seedCatalogueRow(cronKey, LEAD_AGENT);
    const store: Record<string, SessionEntry> = {};
    const run = await applyAndProject({
      storeKey: cronKey,
      patch: { key: cronKey },
      parentSessionKey: LEAD_KEY,
      store,
    });
    expect(run.spawnDepth).toBeUndefined();
    expect(run.rootSessionKey).toBeUndefined();
    expect(projectionOf(cronKey)).toEqual({
      leadKey: null,
      rootKey: null,
      depth: 0,
      chatKind: "chat",
    });
  });

  it("does not resurrect a trashed chat when it projects its lineage", async () => {
    seedCatalogueRow(SUBAGENT_KEY, LEAD_AGENT);
    getChatCatalogDb()
      .prepare("UPDATE session_index SET deletedAt = '2026-09-14T00:00:00.000Z' WHERE sessionKey = ?")
      .run(SUBAGENT_KEY);
    await applyAndProject({
      storeKey: SUBAGENT_KEY,
      patch: { key: SUBAGENT_KEY, spawnedBy: LEAD_KEY },
    });
    const row = getChatCatalogDb()
      .prepare("SELECT deletedAt, depth FROM session_index WHERE sessionKey = ?")
      .get(SUBAGENT_KEY) as { deletedAt?: string | null; depth?: number };
    expect(row.deletedAt).toBe("2026-09-14T00:00:00.000Z");
    expect(Number(row.depth)).toBe(1);
  });

  it("projects a chat the catalogue has not indexed yet rather than dropping it", async () => {
    // A helper can be patched before its first turn, so the row the
    // `session_start` hook would have created does not exist. The projection
    // inserts it, and the hook's own upsert later fills the rest.
    const freshKey = `agent:${LEAD_AGENT}:subagent:job-fresh`;
    await applyAndProject({
      storeKey: freshKey,
      patch: { key: freshKey, spawnedBy: LEAD_KEY },
    });
    expect(projectionOf(freshKey)).toEqual({
      leadKey: LEAD_KEY,
      rootKey: LEAD_KEY,
      depth: 1,
      chatKind: "helper",
    });
  });
});

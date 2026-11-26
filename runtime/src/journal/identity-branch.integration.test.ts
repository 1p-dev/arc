import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sessionIndexOnStart } from "../chat-catalog/session-index.js";
import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { clearConfigCache, writeConfigFile, type PlayerOneConfig } from "../config/config.js";
import { saveSessionStore, type SessionEntry } from "../config/sessions.js";
import { setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import {
  createProject,
  resolveProjectIdByIdOrName,
  setSessionProjectId,
  setSessionProjectIds,
} from "../projects/store.js";
import { readLeadEntryFromStore } from "../sessions/session-lineage-stamp.js";
import { lineageFromEntry } from "../sessions/session-lineage.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { readJournalBranch } from "./branch.js";
import { identifyJournalSession } from "./identity.js";
import { memoryJournal } from "./journal.test-helpers.js";
import { appendJournalEntry, queryJournal } from "./service.js";

/** Each entry its own task: a read shows each task's latest entry only. */
const fixtureTask = (() => {
  let n = 0;
  return () => `t-fixture-${++n}`;
})();

/**
 * The writer's identity (the session store, through `loadSessionEntry`) and the
 * reader's branch (the chat catalogue, through lane A's `listSessionsBelow`)
 * must agree on the form of a session key, or a branch read comes back empty
 * while every faked test passes (review of lane C, finding 6). Both real here:
 * a session store on disk, a catalogue projected by the session-start path,
 * and keys given in another case than the store holds. The writer's project
 * is real too: its filing in 1p.db, the stranger's under a project of its own.
 */

const MAIN = "agent:main:main";
const MANAGER = "agent:main:subagent:manager";
const WORKER = "agent:main:subagent:worker";
const STRANGER = "agent:main:dashboard:stranger";

const ROWS: Record<string, Partial<SessionEntry>> = {
  [MAIN]: { sessionId: "s-main", updatedAt: 1 },
  [MANAGER]: {
    sessionId: "s-manager",
    updatedAt: 2,
    label: "build-manager",
    spawnedBy: MAIN,
    spawnDepth: 1,
    rootSessionKey: MAIN,
  },
  [WORKER]: {
    sessionId: "s-worker",
    updatedAt: 3,
    label: "worker-one",
    spawnedBy: MANAGER,
    spawnDepth: 2,
    rootSessionKey: MAIN,
  },
  [STRANGER]: { sessionId: "s-stranger", updatedAt: 4, label: "stranger" },
};

afterEach(() => {
  setSessionsDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  clearConfigCache();
});

describe("the journal's writer identity and reader branch, both real", () => {
  it("a worker's entry, written under a differently cased key, is in its manager's branch and nobody else's, in its writer's project", async () => {
    await withStateDirEnv("journal-identity-branch-", async ({ stateDir }) => {
      setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
      setChatCatalogDbPathForTests(path.join(stateDir, "1p.db"));
      const storePath = path.join(stateDir, "agents", "main", "sessions", "sessions.json");
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      await saveSessionStore(storePath, ROWS as Record<string, SessionEntry>);
      await writeConfigFile({
        session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
        agents: { list: [{ id: "main", default: true }] },
      } as PlayerOneConfig);
      clearConfigCache();
      for (const key of Object.keys(ROWS)) {
        const { entry } = loadSessionEntry(key);
        sessionIndexOnStart({
          sessionKey: key,
          sessionId: String(entry?.sessionId),
          lineage: lineageFromEntry(key, entry, readLeadEntryFromStore),
        });
      }

      // The tree is filed under Build, the stranger under Elsewhere; the worker's
      // entry is written under a cased key, so its filing is found by the canonical one.
      const build = createProject({ name: "Build" });
      const elsewhere = createProject({ name: "Elsewhere" });
      setSessionProjectIds([MAIN, MANAGER, WORKER], build.id);
      setSessionProjectId(STRANGER, elsewhere.id);

      const deps = {
        store: memoryJournal().store,
        now: () => 1_000,
        identify: identifyJournalSession,
        branch: readJournalBranch,
        findProject: resolveProjectIdByIdOrName,
      };
      for (const [key, note] of [
        [WORKER.toUpperCase(), "Building the store"],
        [STRANGER, "Elsewhere"],
      ]) {
        const written = await appendJournalEntry(
          {
            sessionKey: key,
            raw: { kind: "status", scale: "task", urgency: "routine", taskId: fixtureTask(), status: "active", note },
            idemKey: null,
          },
          deps,
        );
        expect(written.ok, JSON.stringify(written)).toBe(true);
      }

      const branchOf = (reader: string) => {
        const read = queryJournal({ readerSessionKey: reader, raw: {}, maxBytes: 100_000 }, deps);
        return read.ok ? read.page.entries : [];
      };
      expect(branchOf("Agent:Main:Subagent:Manager")).toMatchObject([
        { who: "worker-one", sessionKey: WORKER, managerKey: MANAGER, rootKey: MAIN, note: "Building the store" },
      ]);
      expect(branchOf(MAIN).map((e) => e.who)).toEqual(["worker-one"]);
      expect(branchOf(WORKER).map((e) => e.who)).toEqual(["worker-one"]);
      expect(branchOf(STRANGER).map((e) => e.who)).toEqual(["stranger"]);

      // Each entry carries its writer's filing; a read keeps to the reader's own unless it names another.
      const everywhere = (reader: string, raw: Record<string, unknown> = {}) => {
        const read = queryJournal({ readerSessionKey: reader, raw: { scope: "all", ...raw }, maxBytes: 100_000 }, deps);
        return read.ok ? read.page.entries.map((e) => [e.who, e.project]) : [];
      };
      expect(everywhere(MAIN)).toEqual([["worker-one", build.id]]);
      expect(everywhere(STRANGER)).toEqual([["stranger", elsewhere.id]]);
      expect(everywhere(MAIN, { project: "elsewhere" })).toEqual([["stranger", elsewhere.id]]);
    });
  });
});

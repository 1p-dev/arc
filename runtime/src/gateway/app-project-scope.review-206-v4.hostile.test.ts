import { describe, expect, it } from "vitest";
import type { AppConnectionMark } from "../apps/app-credential.js";
import { appProjectScope, type AppProjectLookup } from "../apps/permissions/index.js";
import { filterAppRows, type RowsLookup } from "./app-result-filters.js";
import { projectScopeOf } from "./method-project-scope.js";

/**
 * Delta review of #206 at 8a5abdd3f2 (T-e88024a710e7): one way around each P2 fix. The cases marked "holds" pass at
 * that head and keep the fix honest; the case that was open there (P3 1) is closed by the `keys` row filter (A-1123-01).
 */

const PROJECT_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const PROJECT_B = "bbbbbbbb-0000-4000-8000-00000000000b";
const A_KEY = "agent:main:subagent:a-child";
const A_OTHER = "agent:main:dashboard:a-other";
const B_ROOT = "agent:main:dashboard:b-root";
const filed: Record<string, string> = { [A_KEY]: PROJECT_A, [A_OTHER]: PROJECT_A, [B_ROOT]: PROJECT_B };
const runs: Record<string, string> = { "run-a": A_KEY, "run-a-other": A_OTHER, "run-b": B_ROOT };

const rowsLookup: RowsLookup = { projectOfSession: (key) => filed[key] ?? "default" };
const lookup: AppProjectLookup = {
  projectOfSession: (key) => filed[key] ?? "default",
  canonicalSessionKey: (key) => key.trim().toLowerCase(),
  jobInProject: () => false,
  entityProjects: () => [],
  isProject: (value) => value === PROJECT_A || value === PROJECT_B,
  filedProjectOfSession: (key) => filed[key] ?? null,
  sessionOfRun: (runId) => runs[runId],
};
const mark: AppConnectionMark = {
  source: "arc",
  name: "arc-live",
  scopeProjectId: PROJECT_A,
  credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
};
const inA = { internal: { app: mark } };
const passes = (method: string, params: Record<string, unknown>) => appProjectScope(method, params, inA, lookup).ok;

describe("#206 v4, P2 2 holds: the team-tree scrub", () => {
  it("drops another project's key however it is spelt or wherever it sits in a kept row", () => {
    const payload = {
      tree: {
        rootKey: A_KEY,
        truncated: false,
        rows: [
          {
            key: A_KEY,
            parentKey: null,
            childKeys: [` ${B_ROOT} `, B_ROOT.toUpperCase()],
            haltedBy: `${B_ROOT}\n`,
            harnessSubagent: { parentSessionKey: B_ROOT, chain: [{ via: [B_ROOT] }] },
          },
        ],
      },
    };
    const out = JSON.stringify(filterAppRows("teamTree", payload, PROJECT_A, rowsLookup)).toLowerCase();
    expect(out).not.toContain("b-root");
  });
});

describe("#206 v4, P2 1 holds: project.members.list", () => {
  it("tells an app its project's own members as the linked list, whatever the handler adds", () => {
    const out = filterAppRows(
      "members",
      { entityIds: ["flow-a"], linkedEntityIds: ["flow-a", "ws-b::secret"] },
      PROJECT_A,
      rowsLookup,
    );
    expect(JSON.stringify(out)).not.toContain("secret");
  });
});

describe("#206 v4, P2 3 holds: a run is placed by the chat it belongs to", () => {
  it("refuses another chat's run, even one in the app's own project, and a run named with odd spelling", () => {
    expect(passes("sessions.abort", { key: A_KEY, runId: "run-a" })).toBe(true);
    expect(passes("sessions.abort", { key: A_KEY, runId: "run-b" })).toBe(false);
    expect(passes("sessions.abort", { key: A_KEY, runId: "run-a-other" })).toBe(false);
    expect(passes("sessions.abort", { key: A_KEY, keys: [A_OTHER], runId: "run-a-other" })).toBe(true);
    expect(passes("sessions.abort", { key: A_KEY, runId: 7 })).toBe(false);
    expect(passes("chat.abort", { sessionKey: A_KEY, runId: "run-b" })).toBe(false);
  });

  it("site-wide mark counterpart: allows aborting B's run when naming B, and still refuses naming A for B's run", () => {
    const siteClient = {
      internal: { app: { ...mark, siteWide: true as const, siteWidePageId: "dashboard", siteWideItemId: "live" } },
    };
    const activeLookup: AppProjectLookup = { ...lookup, isSiteWideActive: (app) => app.siteWide === true };
    expect(appProjectScope("sessions.abort", { key: B_ROOT, runId: "run-b" }, siteClient, activeLookup)).toEqual({
      ok: true,
      project: PROJECT_A,
      siteWide: true,
    });
    expect(appProjectScope("sessions.abort", { key: A_KEY, runId: "run-b" }, siteClient, activeLookup).ok).toBe(false);
    expect(appProjectScope("sessions.abort", { key: A_KEY, runId: "run-a-other" }, siteClient, activeLookup).ok).toBe(
      false,
    );
  });
});

describe("#206 v4, P3 1 closed: the lineage keys the team-tree scrub drops are read from the catalogue row", () => {
  // `session_index.get` answers the chat's catalogue row (`session-index.ts:693-705`), which carries `leadKey`,
  // `rootKey` and `handoffFromSessionKey` (`chat-catalog/session-index.ts:510-516`). After a move they name a chat
  // of another project, the same keys `session_team.tree` now scrubs, and the method declares no row filter.
  it("session_index.get declares a filter for the keys its row carries", () => {
    const declared = projectScopeOf("session_index.get");
    expect(declared?.scope === "project" ? declared.rows : undefined).toBeDefined();
  });
});

describe("#206 v4, P3 1 closed: the keys a catalogue row or a journal entry names beside its own", () => {
  it("session_index.get, .list, .search, journal.query and journal.board cut another project's key from a kept row", () => {
    for (const method of [
      "session_index.get",
      "session_index.list",
      "session_index.search",
      "journal.query",
      "journal.board",
    ]) {
      const declared = projectScopeOf(method);
      expect(declared?.scope === "project" ? declared.rows : undefined, method).toBe("keys");
    }
    const row = { key: A_KEY, leadKey: B_ROOT, rootKey: ` ${B_ROOT}`, handoffFromSessionKey: A_OTHER, title: "a" };
    expect(filterAppRows("keys", { row }, PROJECT_A, rowsLookup)).toEqual({
      row: { key: A_KEY, leadKey: null, rootKey: null, handoffFromSessionKey: A_OTHER, title: "a" },
    });
    const entries = { entries: [{ sessionKey: A_KEY, managerKey: B_ROOT, rootKey: B_ROOT, arc: "arc-1", note: "n" }] };
    expect(JSON.stringify(filterAppRows("keys", entries, PROJECT_A, rowsLookup))).not.toContain("b-root");
    const board = {
      open: [{ sessionKey: B_ROOT, taskId: "t-1", note: "open" }],
      doneToday: [{ sessionKey: B_ROOT, taskId: "t-2", note: "done" }],
    };
    expect(filterAppRows("keys", board, PROJECT_A, rowsLookup)).toEqual({
      open: [{ sessionKey: null, taskId: "t-1", note: "open" }],
      doneToday: [{ sessionKey: null, taskId: "t-2", note: "done" }],
    });
  });
});

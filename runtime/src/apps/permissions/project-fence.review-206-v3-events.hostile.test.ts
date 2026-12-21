import { describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { AppConnectionMark } from "../app-credential.js";
import { appHearsPayload, type AppProjectLookup } from "./index.js";

/**
 * Review of #206 at abda9dc33b (T-e88024a710e7), events after a chat moves projects. A `chat` event is placed by its
 * `sessionKey` alone (`project-fence.ts:290`), so another session the payload names rides along: `sessions.changed`
 * carries `parentSessionKey` (`server.impl.ts:1993-1999`) and `arc.changed` a journal entry's `rootKey`
 * (`arc-live/events.ts:37-43`). After the parent or root is moved to project B, an app in A still hears B's key (and,
 * for `sessions.changed`, nothing else of B's). Each case fails at that head. P3: a key, not content.
 */

const PROJECT_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const PROJECT_B = "bbbbbbbb-0000-4000-8000-00000000000b";
const CHILD_IN_A = "agent:arc-coder:acp:child-a";
const PARENT_IN_B = "agent:manager:subagent:parent-b";

const lookup: AppProjectLookup = {
  projectOfSession: (key) => (key === CHILD_IN_A ? PROJECT_A : key === PARENT_IN_B ? PROJECT_B : DEFAULT_PROJECT_ID),
  canonicalSessionKey: (key) => key.trim().toLowerCase(),
  jobInProject: () => false,
  entityProjects: () => [],
  isProject: (value) => value === PROJECT_A || value === PROJECT_B,
  filedProjectOfSession: (key) => (key === CHILD_IN_A ? PROJECT_A : key === PARENT_IN_B ? PROJECT_B : null),
};
const mark: AppConnectionMark = {
  source: "arc",
  name: "arc-live",
  scopeProjectId: PROJECT_A,
  currentProjectId: PROJECT_A,
  credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
};

// Review P3 #5, left open: the event reaches the app by its `sessionKey`, and its payload also names a parent or a root key.
// Cutting those out needs the broadcaster to rewrite the payload per connection. They are keys only, no content. `it.fails`
// documents the hole and goes red when it is closed.
describe("#206 review v3: a chat event names only its own project's sessions", () => {
  it.fails("sessions.changed with a parent moved to another project", () => {
    const payload = { sessionKey: CHILD_IN_A, reason: "patched", parentSessionKey: PARENT_IN_B, ts: 1 };
    expect(appHearsPayload(mark, payload, lookup, "sessions.changed")).toBe(false);
  });

  it.fails("arc.changed for a journal entry whose root is in another project", () => {
    const payload = {
      what: "journal",
      sessionKey: CHILD_IN_A,
      rootKey: PARENT_IN_B,
      divisionIds: ["div-b"],
      entry: { at: 1, kind: "status", status: "active", taskId: null, note: "x", runtime: false },
      ts: 1,
    };
    expect(appHearsPayload(mark, payload, lookup, "arc.changed")).toBe(false);
  });

  it("site-wide mark counterpart: hears chat events for sessions in any project", () => {
    const siteMark: AppConnectionMark = {
      ...mark,
      siteWide: true,
      siteWidePageId: "dashboard",
      siteWideItemId: "live",
    };
    const activeLookup: AppProjectLookup = { ...lookup, isSiteWideActive: (app) => app.siteWide === true };
    expect(
      appHearsPayload(
        siteMark,
        { sessionKey: PARENT_IN_B, reason: "patched", ts: 1 },
        activeLookup,
        "sessions.changed",
      ),
    ).toBe(true);
    expect(
      appHearsPayload(mark, { sessionKey: PARENT_IN_B, reason: "patched", ts: 1 }, activeLookup, "sessions.changed"),
    ).toBe(false);
  });
});

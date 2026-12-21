import { describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { AppConnectionMark } from "../app-credential.js";
import { appMethodRefusal, appParamsRefusal, appProjectScope, type AppProjectLookup } from "./index.js";

/**
 * Hostile review of #206 (v3, chat and session methods) at abda9dc33b. Each case asserts the secure answer and fails
 * at that head.
 */

const PROJECT_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const A_KEY = "agent:main:dashboard:aaaa";
const MAIN_KEY = "agent:main:main";
const lookup: AppProjectLookup = {
  projectOfSession: (key) => (key === A_KEY ? PROJECT_A : DEFAULT_PROJECT_ID),
  // As the session store reads a key: folded, and the bare `main` alias given its agent.
  canonicalSessionKey: (key) => {
    const folded = key.trim().toLowerCase();
    return folded === "main" ? MAIN_KEY : folded;
  },
  jobInProject: () => false,
  entityProjects: () => [],
  isProject: (value) => value === PROJECT_A,
  // The main chat has no project row, so it is the Default Project's (`projectOfSession`).
  filedProjectOfSession: (key) => (key === A_KEY ? PROJECT_A : null),
};
const mark: AppConnectionMark = {
  source: "arc",
  name: "arc-live",
  scopeProjectId: PROJECT_A,
  credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
};
const inA = { internal: { app: mark } };
const live = { isLive: () => true };

/** Refused at the method gate, the parameter table or the fence. */
function expectRefused(method: string, params: Record<string, unknown>): void {
  const refused =
    appMethodRefusal(method, mark, live) !== null ||
    appParamsRefusal(method, params, inA) !== null ||
    !appProjectScope(method, params, inA, lookup).ok;
  expect(refused, `${method} ${JSON.stringify(params)} passes`).toBe(true);
}

describe("#206 v3: sessions.abort's runId names the chat it acts on", () => {
  // `resolveAbortSessionKey` (`server-methods/sessions.ts:495-505`) answers the session of the run `runId` names,
  // whatever `key` said, and `sessions.abort` hands that session to `chat.abort` (`sessions.ts:1574-1584`), whose
  // run-matches-session check then holds by construction. The fence placed only `key`: an app aborts, pauses the
  // queued follow-ups of, and cancels the remote turns of another project's chat.
  it("a runId from another project's chat beside the app's own key", () => {
    expectRefused("sessions.abort", { key: A_KEY, runId: "run-in-project-b-0001" });
  });
});

describe("#206 v3: a bare alias read by value is placed by another rule than its key", () => {
  // The same chat, two spellings: `agent:main:main` nested anywhere is placed by `projectOfSession` (the Default
  // Project, refused), but `main` is placed by `filedProjectOfSession`, which answers null for a chat with no project
  // row, so it passes (`project-fence.ts:156-163`).
  const turn = (toSessionKey: string) => ({
    sessionKey: A_KEY,
    message: "hi",
    idempotencyKey: "idem-review-206-v3",
    teamChat: {
      record: {
        threadId: "thread-1",
        fromAgentId: "main",
        fromSessionKey: A_KEY,
        toAgentId: "main",
        toSessionKey,
        deliveryMode: "direct",
        direction: "incoming",
      },
    },
  });
  it("the key form is refused (control)", () => {
    expectRefused("agent", turn(MAIN_KEY));
  });
  // Review P3 #6: the fence still places a bare word by value through `filedProjectOfSession`, so it would let `main`
  // pass, and placing every bare word by the chat it could mean would refuse plain text (`role: "user"` reads as
  // `agent:main:user`). This route is closed one step earlier: an app never sends `teamChat` on `agent`, whatever its
  // record names, since a team-chat record is the runtime's to stamp (`APP_STAMPED_PARAMS`, `param-rules.ts`).
  it("the bare alias of the same unfiled chat is refused too, by the parameter table", () => {
    expectRefused("agent", turn("main"));
    expect(appParamsRefusal("agent", turn("main"), inA)).not.toBeNull();
  });

  it("site-wide mark counterpart: allows aborting another project's run only when naming its chat, and still refuses teamChat stamps", () => {
    const siteMark: AppConnectionMark = {
      ...mark,
      siteWide: true,
      siteWidePageId: "dashboard",
      siteWideItemId: "live",
    };
    const siteClient = { internal: { app: siteMark } };
    const withRuns: AppProjectLookup = {
      ...lookup,
      sessionOfRun: (runId) => (runId === "run-in-project-b-0001" ? MAIN_KEY : undefined),
      isSiteWideActive: (app) => app.siteWide === true,
    };
    // Mismatched chat is still refused even when site-wide.
    expect(
      appProjectScope("sessions.abort", { key: A_KEY, runId: "run-in-project-b-0001" }, siteClient, withRuns).ok,
    ).toBe(false);
    // Naming the run's actual chat passes when site-wide.
    expect(
      appProjectScope("sessions.abort", { key: MAIN_KEY, runId: "run-in-project-b-0001" }, siteClient, withRuns),
    ).toEqual({ ok: true, project: PROJECT_A, siteWide: true });
    // Stamped params stay refused even when site-wide.
    expect(appParamsRefusal("agent", turn("main"), siteClient)).not.toBeNull();
  });
});

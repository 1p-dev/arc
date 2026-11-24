import { describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { AppConnectionMark } from "../app-credential.js";
import { appHearsPayload, appMethodRefusal, appParamsRefusal, appProjectScope, type AppProjectLookup } from "./index.js";

/**
 * Review of #206 (option B) at 98bbcd77a3. Each case fails at that head.
 */

const PROJECT_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const A_KEY = "agent:main:dashboard:aaaa";
const lookup: AppProjectLookup = {
  projectOfSession: (key) => (key === A_KEY ? PROJECT_A : DEFAULT_PROJECT_ID),
  canonicalSessionKey: (key) => key.trim().toLowerCase(),
  jobInProject: () => false,
  entityProjects: () => [],
  isProject: (value) => value === PROJECT_A,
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

describe("#206: the app's own project as cover for a read that ignores it", () => {
  // `job.usage` reads only `since` and `until` (`jobs/rpc-job.ts:1160-1162`) and lists every project's jobs and tasks.
  it("job.usage with the app's projectId", () => {
    expectRefused("job.usage", { projectId: PROJECT_A, since: "2020-01-01" });
  });
  it("job.usage with one of the app's chats in a field the handler never reads", () => {
    expectRefused("job.usage", { since: "2020-01-01", note: A_KEY });
  });
});

describe("#206: agent's delivery target under another name (as in #195)", () => {
  it("replyTo with deliver", () => {
    expect(
      appParamsRefusal("agent", { sessionKey: A_KEY, message: "hi", deliver: true, replyChannel: "telegram", replyTo: "+15550100" }, inA),
    ).not.toBeNull();
  });
});

describe("#206: events no fence places (as in #195)", () => {
  it("sentry is not heard", () => {
    const sentry = { ts: 1, status: "sent", to: "+15550100", channel: "telegram", preview: "the payroll for B" };
    expect(appHearsPayload(mark, sentry, lookup, "sentry")).toBe(false);
  });
});

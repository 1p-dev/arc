import { describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { AppConnectionMark } from "../app-credential.js";
import { appHearsPayload, appParamsRefusal, type AppProjectLookup } from "./index.js";

/**
 * Delta review of #195 at 06d1356b45. Each case failed at that head. Two findings no longer apply: this
 * installation's apps are the operator, so they deliver and hear instance events as the operator's page does. The
 * cases stay, turned round, so the change is visible.
 */

const PROJECT_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const A_KEY = "agent:main:dashboard:aaaa";
const lookup: AppProjectLookup = {
  projectOfSession: (key) => (key === A_KEY ? PROJECT_A : DEFAULT_PROJECT_ID),
  canonicalSessionKey: (key) => key.trim().toLowerCase(),
  jobInProject: () => false,
};
const mark: AppConnectionMark = {
  source: "arc",
  name: "arc-live",
  scopeProjectId: PROJECT_A,
  credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
};
const inA = { internal: { app: mark } };

describe("#195 delta: agent's delivery target under another name", () => {
  // `agent.ts` reads `replyTo` before `to` as the explicit target, and `replyChannel` / `replyAccountId` as the route.
  it.each([
    [{ deliver: true, replyChannel: "telegram", replyTo: "+15550100" }],
    [{ deliver: true, channel: "whatsapp", replyTo: "+15550100" }],
    [{ deliver: true, replyChannel: "telegram", replyAccountId: "work", replyTo: "@someone" }],
  ])("lets this installation's app deliver with %o", (extra) => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, and the operator's page may deliver.
    expect(appParamsRefusal("agent", { sessionKey: A_KEY, message: "hi", ...extra }, inA)).toBeNull();
  });
});

describe("#195 delta: events no fence places", () => {
  it("sentry (a sent message's preview and its recipient) is heard by this installation's app", () => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, so an instance event reaches them.
    const sentry = { ts: 1, status: "sent", to: "+15550100", channel: "telegram", preview: "the payroll for B" };
    expect(appHearsPayload(mark, sentry, lookup, "sentry")).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { AppConnectionMark } from "../app-credential.js";
import { appHearsPayload, appParamsRefusal, type AppProjectLookup } from "./index.js";

/**
 * Delta review of #195 at 06d1356b45. Each case fails at that head.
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
  ])("refuses %o", (extra) => {
    expect(appParamsRefusal("agent", { sessionKey: A_KEY, message: "hi", ...extra }, inA)).not.toBeNull();
  });
});

describe("#195 delta: events no fence places reach no app", () => {
  it("sentry (a sent message's preview and its recipient) is not heard", () => {
    const sentry = { ts: 1, status: "sent", to: "+15550100", channel: "telegram", preview: "the payroll for B" };
    expect(appHearsPayload(mark, sentry, lookup, "sentry")).toBe(false);
  });
});

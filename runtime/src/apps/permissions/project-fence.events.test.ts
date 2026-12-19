import { describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { AppConnectionMark } from "../app-credential.js";
import { appHearsPayload, type AppProjectLookup } from "./index.js";

/**
 * An event an app hears (PR 195 review, P3): one that is about a chat must name it, so an `agent` event with no
 * session key cannot reach every app. An instance-wide event (`projects.updated`, the health snapshot) is no chat's,
 * and this installation's apps are the operator, so they hear it as the operator's page does. A tick still reaches
 * every app, as before.
 */

const PROJECT_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const A_KEY = "agent:main:dashboard:aaaa";
const B_KEY = "agent:main:dashboard:bbbb";
const FILED: Record<string, string> = { [A_KEY]: PROJECT_A };
const lookup: AppProjectLookup = {
  projectOfSession: (key) => FILED[key] ?? DEFAULT_PROJECT_ID,
  canonicalSessionKey: (key) => key.trim().toLowerCase(),
  jobInProject: () => false,
};
const app: AppConnectionMark = {
  source: "arc",
  name: "arc-live",
  scopeProjectId: PROJECT_A,
  credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
};

const CHAT_EVENTS = [
  "agent",
  "chat",
  "session.message",
  "session.tool",
  "session.participants.changed",
  "ui.cards.changed",
  "panels.changed",
  "sessions.changed",
  "arc.changed",
];

describe("an event about a chat", () => {
  it("is heard only when it names a chat of the app's project", () => {
    for (const event of CHAT_EVENTS) {
      expect(appHearsPayload(app, { sessionKey: A_KEY }, lookup, event), `${event} own`).toBe(true);
      expect(appHearsPayload(app, { sessionKey: B_KEY }, lookup, event), `${event} other`).toBe(false);
      expect(appHearsPayload(app, { runId: "r-1", stream: "assistant" }, lookup, event), `${event} none`).toBe(false);
      expect(appHearsPayload(app, undefined, lookup, event), `${event} no payload`).toBe(false);
      expect(appHearsPayload(app, { sessionKey: "  " }, lookup, event), `${event} blank`).toBe(false);
    }
  });

  it("is heard for every project by an active site-wide mark, still requiring a sessionKey and failing closed when isSiteWideActive is omitted or false", () => {
    const siteApp: AppConnectionMark = { ...app, siteWide: true, siteWidePageId: "dashboard", siteWideItemId: "live" };
    const activeLookup: AppProjectLookup = { ...lookup, isSiteWideActive: (mark) => mark.siteWide === true };
    for (const event of CHAT_EVENTS) {
      expect(appHearsPayload(siteApp, { sessionKey: A_KEY }, activeLookup, event), `${event} own`).toBe(true);
      expect(appHearsPayload(siteApp, { sessionKey: B_KEY }, activeLookup, event), `${event} other`).toBe(true);
      expect(
        appHearsPayload(siteApp, { runId: "r-1", stream: "assistant" }, activeLookup, event),
        `${event} none`,
      ).toBe(false);
      expect(appHearsPayload(siteApp, { sessionKey: B_KEY }, lookup, event), `${event} omitted-check`).toBe(false);
      expect(
        appHearsPayload(siteApp, { sessionKey: B_KEY }, { ...lookup, isSiteWideActive: () => false }, event),
        `${event} revoked`,
      ).toBe(false);
    }
  });
});

describe("an event no chat can place", () => {
  it("projects.updated is heard by this installation's app, whatever it names", () => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, so an instance event reaches them.
    expect(appHearsPayload(app, { sessionKey: A_KEY }, lookup, "projects.updated")).toBe(true);
    expect(appHearsPayload(app, { sessionKey: B_KEY }, lookup, "projects.updated")).toBe(true);
    expect(appHearsPayload(app, { projectId: PROJECT_A }, lookup, "projects.updated")).toBe(true);
  });

  it("a tick and the instance-wide health snapshot reach the app, and a call without an event name is judged by the payload alone", () => {
    expect(appHearsPayload(app, { ts: 1 }, lookup, "tick")).toBe(true);
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, so an instance event reaches them.
    expect(appHearsPayload(app, undefined, lookup, "health")).toBe(true);
    expect(appHearsPayload(app, { what: "journal" }, lookup)).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { AppConnectionMark } from "../app-credential.js";
import { appHearsPayload, type AppProjectLookup } from "./index.js";

/**
 * An event an app hears (PR 195 review, P3): one that is about a chat must name it, so an `agent` event with no
 * session key cannot reach every app; `projects.updated` names entities of any project and no chat, so no app hears
 * it. Events with no chat to place (a tick, a health beat) still reach every app, as before.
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
});

describe("an event no chat can place", () => {
  it("projects.updated is heard by no app, whatever it names", () => {
    expect(appHearsPayload(app, { sessionKey: A_KEY }, lookup, "projects.updated")).toBe(false);
    expect(appHearsPayload(app, { projectId: PROJECT_A }, lookup, "projects.updated")).toBe(false);
  });

  it("a tick still reaches the app, the health snapshot is instance-wide and does not, and a call without an event name is judged by the payload alone", () => {
    expect(appHearsPayload(app, { ts: 1 }, lookup, "tick")).toBe(true);
    expect(appHearsPayload(app, undefined, lookup, "health")).toBe(false);
    expect(appHearsPayload(app, { what: "journal" }, lookup)).toBe(true);
  });
});

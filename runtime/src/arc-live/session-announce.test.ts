import { afterEach, describe, expect, it } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import { onArcChanged, type ArcChangedPayload } from "./events.js";
import { announceSessionRun, isSessionInATree } from "./session-announce.js";

/**
 * A run starting or ending is announced to a page showing an arc live only for
 * a session in a tree, read from its own row: a plain chat's every turn, and
 * an internal passthrough run's, never reach every operator page.
 */

const heard: ArcChangedPayload[] = [];
let off: (() => void) | null = null;

afterEach(() => {
  off?.();
  off = null;
  heard.length = 0;
});

const row = (fields: Partial<SessionEntry>) => ({ sessionId: "s", updatedAt: 1, ...fields }) as SessionEntry;

describe("a session in a tree", () => {
  it.each([
    ["a manager above it", { spawnedBy: "agent:main:main" }],
    ["sessions below it", { childSessionKeys: ["agent:main:subagent:w1"] }],
    ["a division", { arcTeam: "arc-ui-abcdef012345" }],
    ["a division it leads", { arcTeamsLed: ["arc-ui-abcdef012345"] }],
    ["a role", { role: "worker" }],
  ])("is one with %s", (_what, fields) => {
    expect(isSessionInATree(row(fields), false)).toBe(true);
  });

  it("is one when a teammate start made it, whatever its row says", () => {
    expect(isSessionInATree(row({}), true)).toBe(true);
  });

  it("is not a plain chat with nothing above or below it", () => {
    expect(isSessionInATree(row({ childSessionKeys: [], arcTeamsLed: [], spawnedBy: "  " }), false)).toBe(false);
  });
});

describe("announceSessionRun", () => {
  it("announces a run for a session in a tree, and nothing for a plain chat", () => {
    off = onArcChanged((change) => heard.push(change));
    announceSessionRun({ sessionKey: "agent:main:plain", entry: row({}), teammate: false });
    announceSessionRun({ sessionKey: "agent:main:subagent:w1", entry: row({ role: "worker" }), teammate: false });
    expect(heard).toEqual([
      { what: "session", sessionKey: "agent:main:subagent:w1", reason: "run", ts: expect.any(Number) },
    ]);
  });
});

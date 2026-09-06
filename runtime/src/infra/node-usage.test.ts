import { beforeEach, describe, expect, it } from "vitest";
import { listRecentNodeSessions, NODE_USE_RECENT_MS, recordNodeUse, resetNodeUsageForTests } from "./node-usage.js";

const NOW = 1_700_000_000_000;

describe("node usage", () => {
  beforeEach(() => {
    resetNodeUsageForTests();
  });

  it("lists a session that used the computer inside the window, and not one that used it before", () => {
    recordNodeUse({ nodeId: "node-1", sessionKey: "agent:main:recent", now: NOW - 60_000 });
    recordNodeUse({ nodeId: "node-1", sessionKey: "agent:main:old", now: NOW - NODE_USE_RECENT_MS - 1 });

    expect(listRecentNodeSessions({ nodeId: "node-1", now: NOW })).toEqual(["agent:main:recent"]);
  });

  it("orders sessions most recently used first", () => {
    recordNodeUse({ nodeId: "node-1", sessionKey: "agent:main:first", now: NOW - 600_000 });
    recordNodeUse({ nodeId: "node-1", sessionKey: "agent:main:second", now: NOW - 300_000 });
    recordNodeUse({ nodeId: "node-1", sessionKey: "agent:main:third", now: NOW - 1_000 });

    expect(listRecentNodeSessions({ nodeId: "node-1", now: NOW })).toEqual([
      "agent:main:third",
      "agent:main:second",
      "agent:main:first",
    ]);
  });

  it("keeps the latest use of a session rather than its first", () => {
    recordNodeUse({ nodeId: "node-1", sessionKey: "agent:main:main", now: NOW - NODE_USE_RECENT_MS - 1 });
    recordNodeUse({ nodeId: "node-1", sessionKey: "agent:main:main", now: NOW - 1_000 });

    expect(listRecentNodeSessions({ nodeId: "node-1", now: NOW })).toEqual(["agent:main:main"]);
  });

  it("keeps computers apart", () => {
    recordNodeUse({ nodeId: "node-1", sessionKey: "agent:main:one", now: NOW });
    recordNodeUse({ nodeId: "node-2", sessionKey: "agent:main:two", now: NOW });

    expect(listRecentNodeSessions({ nodeId: "node-1", now: NOW })).toEqual(["agent:main:one"]);
    expect(listRecentNodeSessions({ nodeId: "node-2", now: NOW })).toEqual(["agent:main:two"]);
    expect(listRecentNodeSessions({ nodeId: "node-3", now: NOW })).toEqual([]);
  });

  it("records nothing for an invoke that carries no session", () => {
    recordNodeUse({ nodeId: "node-1", sessionKey: undefined, now: NOW });
    recordNodeUse({ nodeId: "node-1", sessionKey: "   ", now: NOW });
    recordNodeUse({ nodeId: "  ", sessionKey: "agent:main:main", now: NOW });

    expect(listRecentNodeSessions({ nodeId: "node-1", now: NOW })).toEqual([]);
  });

  it("forgets a computer once every use of it has aged out", () => {
    recordNodeUse({ nodeId: "node-1", sessionKey: "agent:main:main", now: NOW - NODE_USE_RECENT_MS - 1 });
    // Any later write prunes; the aged-out node must not survive it.
    recordNodeUse({ nodeId: "node-2", sessionKey: "agent:main:other", now: NOW });

    expect(listRecentNodeSessions({ nodeId: "node-1", now: NOW })).toEqual([]);
  });
});

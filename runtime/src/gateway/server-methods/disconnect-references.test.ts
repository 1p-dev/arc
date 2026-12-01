// The disconnect gate (T-763d03a052cd): with anything still naming the connection, a disconnect answers the counted
// list and goes ahead only with that exact list acknowledged; with nothing, or when the check cannot run, it goes
// ahead as before. It never refuses for good.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { DisconnectCheck } from "../../agents/providers/retarget/retarget.js";
import { maiShapedInstall } from "../../agents/providers/retarget/retarget.test-helpers.js";
import { setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { DISCONNECT_REFERENCES_LISTED, disconnectGate, lastAccountProvider } from "./disconnect-references.js";

afterEach(() => {
  setRoutingDbPathForTests(null);
});

function checkOf(total: number, fingerprint = "fp-1"): DisconnectCheck {
  const references = Array.from({ length: total }, (_, i) => ({
    group: "chats" as const,
    where: `chat agent:main:${i}`,
  }));
  return {
    from: "1p-provider",
    references,
    counts: { harnessAgents: 0, cronJobs: 0, chats: total, routing: 0, settings: 0 },
    total,
    unread: [],
    fingerprint,
  };
}

describe("disconnectGate", () => {
  it("goes ahead when nothing names the connection", async () => {
    const gate = await disconnectGate("kimi", undefined, {
      stores: () => ({}) as never,
      check: async () => checkOf(0),
    });
    expect(gate.go).toBe(true);
  });

  it("answers the counted list, and goes ahead only with that list's fingerprint", async () => {
    const check = vi.fn(async () => checkOf(3));
    const deps = { stores: () => ({}) as never, check };
    const asked = await disconnectGate("1p-provider", undefined, deps);
    expect(asked.go).toBe(false);
    if (asked.go) {
      return;
    }
    expect(asked.payload.error).toBe("references_left");
    expect(asked.payload.message).toBe(
      "3 chats still name 1p-provider. Disconnecting leaves them on models nothing serves until each is changed. Retarget them onto another connection first, or confirm to disconnect anyway.",
    );
    expect(asked.payload.check).toMatchObject({ total: 3, fingerprint: "fp-1", more: 0 });

    expect((await disconnectGate("1p-provider", "fp-old", deps)).go).toBe(false);
    expect((await disconnectGate("1p-provider", 42, deps)).go).toBe(false);
    expect((await disconnectGate("1p-provider", " fp-1 ", deps)).go).toBe(true);
  });

  it("caps the places it names, and says how many more", async () => {
    const gate = await disconnectGate("1p-provider", undefined, {
      stores: () => ({}) as never,
      check: async () => checkOf(DISCONNECT_REFERENCES_LISTED + 5),
    });
    expect(gate.go).toBe(false);
    if (!gate.go) {
      expect(gate.payload.check.references).toHaveLength(DISCONNECT_REFERENCES_LISTED);
      expect(gate.payload.check.more).toBe(5);
      expect(gate.payload.check.counts.chats).toBe(DISCONNECT_REFERENCES_LISTED + 5);
    }
  });

  it("never stops a disconnect because the check itself failed", async () => {
    const gate = await disconnectGate("1p-provider", undefined, {
      stores: () => ({}) as never,
      check: async () => {
        throw new Error("routing store locked");
      },
    });
    expect(gate.go).toBe(true);
  });

  it("counts a mai-shaped install through the real planner", async () => {
    const install = await maiShapedInstall();
    const gate = await disconnectGate("1p-provider", undefined, { stores: () => install.stores });
    expect(gate.go).toBe(false);
    if (!gate.go) {
      expect(gate.payload.message).toMatch(/^1 harness agent, 1 cron job, 4 chats, /);
      const again = await disconnectGate("1p-provider", gate.payload.check.fingerprint, {
        stores: () => install.stores,
      });
      expect(again.go).toBe(true);
    }
  });
});

describe("lastAccountProvider", () => {
  const store = {
    profiles: {
      "cliproxy:default": { provider: "cliproxy" },
      "anthropic:a": { provider: "anthropic" },
      "anthropic:b": { provider: "anthropic" },
      "custom:x": {},
    },
  };

  it("names the provider when the account is its last one", () => {
    expect(lastAccountProvider("cliproxy:default", store)).toBe("cliproxy");
    expect(lastAccountProvider("custom:x", store)).toBe("custom");
  });

  it("is undefined when the provider keeps another account, or the account is not stored", () => {
    expect(lastAccountProvider("anthropic:a", store)).toBeUndefined();
    expect(lastAccountProvider("env:OPENAI_API_KEY", store)).toBeUndefined();
    expect(lastAccountProvider("nope:default", store)).toBeUndefined();
  });

  it("counts a router connection's derived accounts as going with it, but not another key account (router S3)", () => {
    const derived = (from: string) => ({ provider: "cliproxy", metadata: { routerDerivedFrom: from } });
    const router = {
      profiles: {
        "cliproxy:default": { provider: "cliproxy" },
        "cliproxy:a1": derived("cliproxy:default"),
        "cliproxy:a2": derived("cliproxy:default"),
      },
    };
    expect(lastAccountProvider("cliproxy:default", router)).toBe("cliproxy");
    const withOwnKey = { profiles: { ...router.profiles, "cliproxy:hand": { provider: "cliproxy" } } };
    expect(lastAccountProvider("cliproxy:default", withOwnKey)).toBeUndefined();
  });
});

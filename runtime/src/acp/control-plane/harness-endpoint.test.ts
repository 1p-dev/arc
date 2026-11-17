import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { holdHarnessSessionKey, resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import type { AcpRuntime } from "../runtime/types.js";
import { type HarnessEndpointDeps, routeHarnessSession } from "./harness-endpoint.js";

/**
 * The rule that decides whether a harness session goes through Arc's endpoint (`harness-endpoint.ts`): when its
 * backend can route that harness and Arc holds a plan account in its pool. Otherwise the harness keeps its own login,
 * and a key the session held is ended.
 */

const cfg = {} as PlayerOneConfig;
const SESSION = "agent:claude:acp:22222222-2222-4222-8222-222222222222";

function deps(hasPlanAccount: HarnessEndpointDeps["hasPlanAccount"]) {
  return {
    hasPlanAccount: vi.fn(hasPlanAccount),
    ensureKey: vi.fn(async () => true),
    endKey: vi.fn(async () => {}),
  };
}

function runtime(routes?: (agent: string) => boolean): AcpRuntime {
  return { ...(routes ? { routesThroughEndpoint: ({ agent }: { agent: string }) => routes(agent) } : {}) } as AcpRuntime;
}

afterEach(() => {
  resetHarnessSessionKeysForTests();
});

describe("whether a harness session goes through Arc's endpoint", () => {
  it("does when its backend routes the harness and Arc holds a plan account for it: the session's key is made", async () => {
    const d = deps(async () => true);
    const routed = await routeHarnessSession({ cfg, sessionKey: SESSION, agent: "Claude", runtime: runtime(() => true), deps: d });

    expect(routed).toBe(true);
    expect(d.hasPlanAccount).toHaveBeenCalledWith({ harness: "claude", cfg });
    expect(d.ensureKey).toHaveBeenCalledWith({ sessionKey: SESSION, harness: "claude" });
    expect(d.endKey).not.toHaveBeenCalled();
  });

  it("does not when Arc holds no plan account for it: the harness keeps its own login, and a key it held ends", async () => {
    const d = deps(async () => false);
    const routed = await routeHarnessSession({ cfg, sessionKey: SESSION, agent: "claude", runtime: runtime(() => true), deps: d });

    expect(routed).toBe(false);
    expect(d.ensureKey).not.toHaveBeenCalled();
    expect(d.endKey).toHaveBeenCalledWith(SESSION, "released");
  });

  it("does not for a harness its backend cannot point at the endpoint, without reading the accounts", async () => {
    for (const backend of [runtime(), runtime((agent) => agent === "codex")]) {
      const d = deps(async () => true);
      expect(await routeHarnessSession({ cfg, sessionKey: SESSION, agent: "claude", runtime: backend, deps: d })).toBe(false);
      expect(d.hasPlanAccount).not.toHaveBeenCalled();
      expect(d.endKey).toHaveBeenCalledWith(SESSION, "released");
    }
  });

  it("is false when no key can be made, so the harness keeps its own login", async () => {
    const d = { ...deps(async () => true), ensureKey: vi.fn(async () => false) };

    expect(await routeHarnessSession({ cfg, sessionKey: SESSION, agent: "claude", runtime: runtime(() => true), deps: d })).toBe(false);
  });

  it("keeps the session as it is when the accounts cannot be read, never ending a key it holds", async () => {
    const failing = deps(async () => {
      throw new Error("store busy");
    });
    expect(
      await routeHarnessSession({ cfg, sessionKey: SESSION, agent: "claude", runtime: runtime(() => true), deps: failing }),
    ).toBe(false);

    holdHarnessSessionKey({
      keyId: "ak_held",
      sessionKey: SESSION,
      harness: "claude",
      access: { token: "ek_held", endpoints: {} }, // secret-scan-ok: a test fixture
    });
    expect(
      await routeHarnessSession({ cfg, sessionKey: SESSION, agent: "claude", runtime: runtime(() => true), deps: failing }),
    ).toBe(true);
    expect(failing.endKey).not.toHaveBeenCalled();
  });
});

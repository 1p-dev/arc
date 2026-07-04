import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
const callGatewayMock = vi.fn();
vi.mock("../../gateway/call.js", () => ({
  callGateway: (opts: unknown) => callGatewayMock(opts),
}));
import {
  __testing,
  isRequesterSpawnedSessionVisible,
  isResolvedSessionVisibleToRequester,
  listSpawnedSessionKeys,
  looksLikeSessionId,
  looksLikeSessionKey,
  resolveDisplaySessionKey,
  resolveInternalSessionKey,
  resolveMainAliasTargetKey,
  resolveMainSessionAlias,
  resolveSessionReference,
  resolveVisibleSessionReference,
  shouldVerifyRequesterSpawnedSessionVisibility,
  shouldResolveSessionIdInput,
} from "./sessions-resolution.js";

beforeEach(() => {
  callGatewayMock.mockReset();
  // Inject the mock through the deps seam as well: the vi.mock above does not
  // reliably intercept this module's transitive gateway import in every
  // environment, and injection keeps these tests deterministic.
  __testing.setDepsForTest({ callGateway: callGatewayMock as never });
});

afterEach(() => {
  __testing.setDepsForTest();
});

describe("resolveMainSessionAlias", () => {
  it("uses normalized main key and global alias for global scope", () => {
    const cfg = {
      session: { mainKey: " Primary ", scope: "global" },
    } as OpenClawConfig;

    expect(resolveMainSessionAlias(cfg)).toEqual({
      mainKey: "primary",
      alias: "global",
      scope: "global",
    });
  });

  it("falls back to per-sender defaults", () => {
    expect(resolveMainSessionAlias({} as OpenClawConfig)).toEqual({
      mainKey: "main",
      alias: "main",
      scope: "per-sender",
    });
  });

  it("uses session.mainKey over any legacy routing sessions key", () => {
    const cfg = {
      session: { mainKey: "  work ", scope: "per-sender" },
      routing: { sessions: { mainKey: "legacy-main" } },
    } as OpenClawConfig;

    expect(resolveMainSessionAlias(cfg)).toEqual({
      mainKey: "work",
      alias: "work",
      scope: "per-sender",
    });
  });
});

describe("session key display/internal mapping", () => {
  it("maps alias and main key to display main", () => {
    expect(resolveDisplaySessionKey({ key: "global", alias: "global", mainKey: "main" })).toBe(
      "main",
    );
    expect(resolveDisplaySessionKey({ key: "main", alias: "global", mainKey: "main" })).toBe(
      "main",
    );
    expect(
      resolveDisplaySessionKey({ key: "agent:ops:main", alias: "global", mainKey: "main" }),
    ).toBe("agent:ops:main");
  });

  it("maps input main to alias for internal routing", () => {
    expect(resolveInternalSessionKey({ key: "main", alias: "global", mainKey: "main" })).toBe(
      "global",
    );
    expect(
      resolveInternalSessionKey({ key: "agent:ops:main", alias: "global", mainKey: "main" }),
    ).toBe("agent:ops:main");
  });

  it("maps current to requester session key", () => {
    expect(
      resolveInternalSessionKey({
        key: "current",
        alias: "global",
        mainKey: "main",
        requesterInternalKey: "agent:support:main",
      }),
    ).toBe("agent:support:main");
  });

  it("preserves literal current when no requester key is provided", () => {
    expect(resolveInternalSessionKey({ key: "current", alias: "global", mainKey: "main" })).toBe(
      "current",
    );
  });
});

describe("session reference shape detection", () => {
  it("detects session ids", () => {
    expect(looksLikeSessionId("d4f5a5a1-9f75-42cf-83a6-8d170e6a1538")).toBe(true);
    expect(looksLikeSessionId("not-a-uuid")).toBe(false);
  });

  it("detects canonical session key families", () => {
    expect(looksLikeSessionKey("main")).toBe(true);
    expect(looksLikeSessionKey("current")).toBe(true);
    expect(looksLikeSessionKey("agent:main:main")).toBe(true);
    expect(looksLikeSessionKey("cron:daily-report")).toBe(true);
    expect(looksLikeSessionKey("node:macbook")).toBe(true);
    expect(looksLikeSessionKey("telegram:group:123")).toBe(true);
    expect(looksLikeSessionKey("random-slug")).toBe(false);
  });

  it("treats non-keys as session-id candidates", () => {
    expect(shouldResolveSessionIdInput("agent:main:main")).toBe(false);
    expect(shouldResolveSessionIdInput("current")).toBe(false);
    expect(shouldResolveSessionIdInput("d4f5a5a1-9f75-42cf-83a6-8d170e6a1538")).toBe(true);
    expect(shouldResolveSessionIdInput("random-slug")).toBe(true);
  });
});

describe("resolved session visibility checks", () => {
  it("requires spawned-session verification only for sandboxed key-based cross-session access", () => {
    expect(
      shouldVerifyRequesterSpawnedSessionVisibility({
        requesterSessionKey: "agent:main:main",
        targetSessionKey: "agent:main:worker",
        restrictToSpawned: true,
        resolvedViaSessionId: false,
      }),
    ).toBe(true);
    expect(
      shouldVerifyRequesterSpawnedSessionVisibility({
        requesterSessionKey: "agent:main:main",
        targetSessionKey: "agent:main:worker",
        restrictToSpawned: false,
        resolvedViaSessionId: false,
      }),
    ).toBe(false);
    expect(
      shouldVerifyRequesterSpawnedSessionVisibility({
        requesterSessionKey: "agent:main:main",
        targetSessionKey: "agent:main:worker",
        restrictToSpawned: true,
        resolvedViaSessionId: true,
      }),
    ).toBe(false);
    expect(
      shouldVerifyRequesterSpawnedSessionVisibility({
        requesterSessionKey: "agent:main:main",
        targetSessionKey: "agent:main:main",
        restrictToSpawned: true,
        resolvedViaSessionId: false,
      }),
    ).toBe(false);
  });

  it("returns true immediately when spawned-session verification is not required", async () => {
    await expect(
      isResolvedSessionVisibleToRequester({
        requesterSessionKey: "agent:main:main",
        targetSessionKey: "agent:main:main",
        restrictToSpawned: true,
        resolvedViaSessionId: false,
      }),
    ).resolves.toBe(true);
    await expect(
      isResolvedSessionVisibleToRequester({
        requesterSessionKey: "agent:main:main",
        targetSessionKey: "agent:main:other",
        restrictToSpawned: false,
        resolvedViaSessionId: false,
      }),
    ).resolves.toBe(true);
  });
});

describe("resolveMainAliasTargetKey", () => {
  it("resolves requester-relative: the requester agent's own main session", () => {
    const cfg = {} as OpenClawConfig;
    expect(resolveMainAliasTargetKey({ cfg, requesterInternalKey: "agent:ops:subagent:abc" })).toBe(
      "agent:ops:main",
    );
    expect(resolveMainAliasTargetKey({ cfg, requesterInternalKey: "agent:ops:main" })).toBe(
      "agent:ops:main",
    );
  });

  it("honors a custom session.mainKey", () => {
    const cfg = { session: { mainKey: "work" } } as OpenClawConfig;
    expect(resolveMainAliasTargetKey({ cfg, requesterInternalKey: "agent:ops:subagent:abc" })).toBe(
      "agent:ops:work",
    );
  });

  it("falls back to the configured default agent's main (not the literal id 'main')", () => {
    const cfg = {
      agents: { list: [{ id: "first" }, { id: "primary", default: true }] },
    } as unknown as OpenClawConfig;
    expect(resolveMainAliasTargetKey({ cfg })).toBe("agent:primary:main");
    // Bare aliases carry no agent id, so they also use the config default.
    expect(resolveMainAliasTargetKey({ cfg, requesterInternalKey: "main" })).toBe(
      "agent:primary:main",
    );
  });

  it("returns global under global session scope", () => {
    const cfg = { session: { scope: "global" } } as OpenClawConfig;
    expect(resolveMainAliasTargetKey({ cfg, requesterInternalKey: "agent:ops:subagent:abc" })).toBe(
      "global",
    );
  });
});

describe("main alias canonical target mapping", () => {
  it("maps input main to the canonical target when provided", () => {
    expect(
      resolveInternalSessionKey({
        key: "main",
        alias: "main",
        mainKey: "main",
        mainTargetKey: "agent:ops:main",
      }),
    ).toBe("agent:ops:main");
    // Legacy behavior without a target is unchanged.
    expect(resolveInternalSessionKey({ key: "main", alias: "main", mainKey: "main" })).toBe("main");
  });

  it("displays the canonical main target as main, other agents' mains untouched", () => {
    expect(
      resolveDisplaySessionKey({
        key: "agent:ops:main",
        alias: "main",
        mainKey: "main",
        mainTargetKey: "agent:ops:main",
      }),
    ).toBe("main");
    expect(
      resolveDisplaySessionKey({
        key: "agent:other:main",
        alias: "main",
        mainKey: "main",
        mainTargetKey: "agent:ops:main",
      }),
    ).toBe("agent:other:main");
  });

  it("maps the configured mainKey/alias spellings to the target only when opted in", () => {
    expect(
      resolveInternalSessionKey({
        key: "work",
        alias: "work",
        mainKey: "work",
        mainTargetKey: "agent:ops:work",
      }),
    ).toBe("agent:ops:work");
    // Legacy callers without mainTargetKey keep the pass-through mapping.
    expect(resolveInternalSessionKey({ key: "work", alias: "work", mainKey: "work" })).toBe("work");
  });

  it("resolves a custom mainKey spelling locally, skipping the gateway detour", async () => {
    __testing.setDepsForTest({
      callGateway: (async () => {
        throw new Error("gateway must not be called for the main-alias family");
      }) as never,
    });
    try {
      await expect(
        resolveSessionReference({
          sessionKey: "work",
          alias: "work",
          mainKey: "work",
          requesterInternalKey: "agent:ops:subagent:abc",
          restrictToSpawned: false,
          mainTargetKey: "agent:ops:work",
        }),
      ).resolves.toEqual({
        ok: true,
        key: "agent:ops:work",
        displayKey: "main",
        resolvedViaSessionId: false,
      });
    } finally {
      __testing.setDepsForTest();
    }
  });

  it("resolves a 'main' reference to the canonical key without a gateway call", async () => {
    __testing.setDepsForTest({
      callGateway: (async () => {
        throw new Error("gateway should not be called for the main alias");
      }) as never,
    });
    try {
      await expect(
        resolveSessionReference({
          sessionKey: "main",
          alias: "main",
          mainKey: "main",
          requesterInternalKey: "agent:ops:subagent:abc",
          restrictToSpawned: false,
          mainTargetKey: "agent:ops:main",
        }),
      ).resolves.toEqual({
        ok: true,
        key: "agent:ops:main",
        displayKey: "main",
        resolvedViaSessionId: false,
      });
    } finally {
      __testing.setDepsForTest();
    }
  });
});

describe("listSpawnedSessionKeys failure signaling", () => {
  afterEach(() => {
    __testing.setDepsForTest();
  });

  it("returns the spawned key set on success", async () => {
    __testing.setDepsForTest({
      callGateway: (async () => ({
        sessions: [{ key: "agent:main:subagent:a" }, { key: " agent:main:subagent:b " }],
      })) as never,
    });
    await expect(
      listSpawnedSessionKeys({ requesterSessionKey: "agent:main:main" }),
    ).resolves.toEqual(new Set(["agent:main:subagent:a", "agent:main:subagent:b"]));
  });

  it("returns null (not an empty set) when the gateway listing fails", async () => {
    __testing.setDepsForTest({
      callGateway: (async () => {
        throw new Error("gateway down");
      }) as never,
    });
    await expect(
      listSpawnedSessionKeys({ requesterSessionKey: "agent:main:main" }),
    ).resolves.toBeNull();
  });

  it("fails closed in isRequesterSpawnedSessionVisible when the listing fails", async () => {
    __testing.setDepsForTest({
      callGateway: (async () => {
        throw new Error("gateway down");
      }) as never,
    });
    await expect(
      isRequesterSpawnedSessionVisible({
        requesterSessionKey: "agent:main:main",
        targetSessionKey: "agent:main:subagent:a",
      }),
    ).resolves.toBe(false);
  });

  it("reports could-not-verify (not a policy denial) on the sandboxed spawned-only path", async () => {
    __testing.setDepsForTest({
      callGateway: (async () => {
        throw new Error("gateway down");
      }) as never,
    });
    const result = await resolveVisibleSessionReference({
      resolvedSession: {
        ok: true,
        key: "agent:sandy:subagent:abc",
        displayKey: "agent:sandy:subagent:abc",
        resolvedViaSessionId: false,
      },
      requesterSessionKey: "agent:sandy:main",
      restrictToSpawned: true,
      visibilitySessionKey: "agent:sandy:subagent:abc",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe("forbidden");
      expect(result.error).toContain("could not be verified");
      expect(result.error).toContain("transient gateway error, not a policy change");
    }
  });

  it("still reports the policy denial when the listing succeeds without the target", async () => {
    __testing.setDepsForTest({
      callGateway: (async () => ({ sessions: [] })) as never,
    });
    const result = await resolveVisibleSessionReference({
      resolvedSession: {
        ok: true,
        key: "agent:sandy:subagent:abc",
        displayKey: "agent:sandy:subagent:abc",
        resolvedViaSessionId: false,
      },
      requesterSessionKey: "agent:sandy:main",
      restrictToSpawned: true,
      visibilitySessionKey: "agent:sandy:subagent:abc",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe(
        "Session not visible from this sandboxed agent session: agent:sandy:subagent:abc",
      );
    }
  });
});

describe("resolveSessionReference", () => {
  it("prefers a literal current session key before alias fallback", async () => {
    callGatewayMock.mockResolvedValueOnce({ key: "current" });

    await expect(
      resolveSessionReference({
        sessionKey: "current",
        alias: "main",
        mainKey: "main",
        requesterInternalKey: "agent:main:subagent:child",
        restrictToSpawned: false,
      }),
    ).resolves.toMatchObject({
      ok: true,
      key: "current",
      displayKey: "current",
      resolvedViaSessionId: false,
    });
    expect(callGatewayMock).toHaveBeenCalledWith({
      method: "sessions.resolve",
      params: {
        key: "current",
        spawnedBy: undefined,
      },
    });
  });

  it("prefers a literal current sessionId before alias fallback", async () => {
    callGatewayMock.mockResolvedValueOnce({});
    callGatewayMock.mockResolvedValueOnce({ key: "agent:ops:main" });

    await expect(
      resolveSessionReference({
        sessionKey: "current",
        alias: "main",
        mainKey: "main",
        requesterInternalKey: "agent:main:subagent:child",
        restrictToSpawned: false,
      }),
    ).resolves.toMatchObject({
      ok: true,
      key: "agent:ops:main",
      displayKey: "agent:ops:main",
      resolvedViaSessionId: true,
    });
    expect(callGatewayMock).toHaveBeenNthCalledWith(1, {
      method: "sessions.resolve",
      params: {
        key: "current",
        spawnedBy: undefined,
      },
    });
    expect(callGatewayMock).toHaveBeenNthCalledWith(2, {
      method: "sessions.resolve",
      params: {
        sessionId: "current",
        spawnedBy: undefined,
        includeGlobal: true,
        includeUnknown: true,
      },
    });
  });

  it("skips literal current key lookup when spawned visibility is restricted", async () => {
    await expect(
      resolveSessionReference({
        sessionKey: "current",
        alias: "main",
        mainKey: "main",
        requesterInternalKey: "agent:main:subagent:child",
        restrictToSpawned: true,
      }),
    ).resolves.toMatchObject({
      ok: true,
      key: "agent:main:subagent:child",
      displayKey: "agent:main:subagent:child",
      resolvedViaSessionId: false,
    });
    expect(callGatewayMock).toHaveBeenNthCalledWith(1, {
      method: "sessions.resolve",
      params: {
        sessionId: "current",
        spawnedBy: "agent:main:subagent:child",
        includeGlobal: false,
        includeUnknown: false,
      },
    });
    expect(callGatewayMock).toHaveBeenCalledTimes(1);
  });
});

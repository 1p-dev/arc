import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { resetAgentRunContextForTest } from "../infra/agent-events.js";

const hoisted = vi.hoisted(() => ({
  loadConfigMock: vi.fn<() => PlayerOneConfig>(),
  findSessionEntriesBySessionIdMock: vi.fn(),
}));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => hoisted.loadConfigMock(),
}));

// #727: the run-id lookup is an indexed point query on `$.sessionId` now, not a
// whole-store read, so the double is the lookup rather than the materialiser.
vi.mock("../config/sessions.js", async () => {
  const actual = await vi.importActual<typeof import("../config/sessions.js")>("../config/sessions.js");
  return {
    ...actual,
    findSessionEntriesBySessionId: (targets: unknown, sessionId: string) =>
      hoisted.findSessionEntriesBySessionIdMock(targets, sessionId),
  };
});

vi.mock("./session-utils.js", async () => {
  const actual = await vi.importActual<typeof import("./session-utils.js")>("./session-utils.js");
  return {
    ...actual,
    resolveGatewaySessionStoreTargets: () => [{ agentId: "main", storePath: "/custom/main/sessions.json" }],
  };
});

/** The rows the index would return, in the shape the lookup hands back. */
function rows(entries: Record<string, { sessionId: string; updatedAt: number }>) {
  return Object.entries(entries).map(([sessionKey, entry]) => ({
    agentId: sessionKey.split(":")[1] ?? "main",
    storePath: "/custom/main/sessions.json",
    sessionKey,
    entry,
  }));
}

const { resolveSessionKeyForRun, resetResolvedSessionKeyForRunCacheForTest } = await import("./server-session-key.js");

describe("resolveSessionKeyForRun", () => {
  beforeEach(() => {
    hoisted.loadConfigMock.mockReset();
    hoisted.findSessionEntriesBySessionIdMock.mockReset();
    resetAgentRunContextForTest();
    resetResolvedSessionKeyForRunCacheForTest();
  });

  afterEach(() => {
    resetAgentRunContextForTest();
    resetResolvedSessionKeyForRunCacheForTest();
  });

  it("resolves run ids with an indexed lookup and caches the result", () => {
    const cfg: PlayerOneConfig = {
      session: {
        store: "/custom/root/agents/{agentId}/sessions/sessions.json",
      },
    };
    hoisted.loadConfigMock.mockReturnValue(cfg);
    hoisted.findSessionEntriesBySessionIdMock.mockReturnValue(
      rows({ "agent:retired:acp:run-1": { sessionId: "run-1", updatedAt: 123 } }),
    );

    expect(resolveSessionKeyForRun("run-1")).toBe("acp:run-1");
    expect(resolveSessionKeyForRun("run-1")).toBe("acp:run-1");
    expect(hoisted.findSessionEntriesBySessionIdMock).toHaveBeenCalledTimes(1);
    expect(hoisted.findSessionEntriesBySessionIdMock).toHaveBeenCalledWith(expect.anything(), "run-1");
  });

  it("caches misses briefly before re-checking the combined store", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-12T15:00:00Z"));
    hoisted.loadConfigMock.mockReturnValue({});
    hoisted.findSessionEntriesBySessionIdMock.mockReturnValue([]);

    expect(resolveSessionKeyForRun("missing-run")).toBeUndefined();
    expect(resolveSessionKeyForRun("missing-run")).toBeUndefined();
    expect(hoisted.findSessionEntriesBySessionIdMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1_001);

    expect(resolveSessionKeyForRun("missing-run")).toBeUndefined();
    expect(hoisted.findSessionEntriesBySessionIdMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("prefers the structurally matching session key when duplicate session ids exist", () => {
    hoisted.loadConfigMock.mockReturnValue({});
    hoisted.findSessionEntriesBySessionIdMock.mockReturnValue(
      rows({
        "agent:main:other": { sessionId: "run-dup", updatedAt: 999 },
        "agent:retired:acp:run-dup": { sessionId: "run-dup", updatedAt: 100 },
      }),
    );

    expect(resolveSessionKeyForRun("run-dup")).toBe("acp:run-dup");
  });

  it("refuses ambiguous duplicate session ids without a clear best match", () => {
    hoisted.loadConfigMock.mockReturnValue({});
    hoisted.findSessionEntriesBySessionIdMock.mockReturnValue(
      rows({
        "agent:main:first": { sessionId: "run-ambiguous", updatedAt: 100 },
        "agent:retired:second": { sessionId: "run-ambiguous", updatedAt: 100 },
      }),
    );

    expect(resolveSessionKeyForRun("run-ambiguous")).toBeUndefined();
  });
});

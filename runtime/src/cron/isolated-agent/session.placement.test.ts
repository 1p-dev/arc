/**
 * A scheduled job's new run is placed like any new session: it has no warm cache, so the account the placer chose for
 * an earlier run (source `auto`) is not carried into it, and the pool's rule (fill or spread) picks again. An account
 * someone named on purpose (source `user`) is kept.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sessionAccountSource, settleSessionAccount } from "../../agents/auth-profiles/place-session-account.js";
import type { SessionPlacementDeps } from "../../agents/auth-profiles/place-session-account.js";
import { RecentPlacements } from "../../agents/auth-profiles/placement-recent.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { resolveRunFastMode } from "../../agents/pi-embedded-runner/run/chat-fast-mode.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";

vi.mock("../../config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions.js")>()),
  CURRENT_PLAYER_ONE_SESSION_VERSION: 1,
  getSessionEntry: vi.fn(),
  resolveStorePath: vi.fn().mockReturnValue("/tmp/test-store.json"),
  evaluateSessionFreshness: vi.fn().mockReturnValue({ fresh: true }),
  resolveSessionResetPolicy: vi.fn().mockReturnValue({ mode: "idle", idleMinutes: 60 }),
  resetSessionConversationAccounting: vi.fn((entry) => ({ ...entry, compactionCount: 0 })),
}));
vi.mock("../../agents/bootstrap-cache.js", () => ({ clearBootstrapSnapshotOnSessionRollover: vi.fn() }));

const { getSessionEntry } = await import("../../config/sessions.js");
const { resolveCronSession } = await import("./session.js");

const NOW = 1_800_000_000_000;
// The order of a fill pool like mai's g1: first, second, last.
const IDS = ["openai:a2", "openai:a9", "openai:a8"];
const PARENT_KEY = "agent:ops:cron:job-1";

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: Object.fromEntries(IDS.map((id) => [id, { type: "api_key", provider: "openai", key: `fixture-${id}` }])),
    order: { openai: [...IDS] },
  } as AuthProfileStore;
}

/** a2 has room, a9 is fuller, a8 (where earlier runs landed) is nearly spent but not cooled. */
function deps(): SessionPlacementDeps {
  const usage: Record<string, number> = { "openai:a2": 60, "openai:a9": 70, "openai:a8": 97 };
  return {
    usageOf: (profileId) => ({
      windows: [{ label: "5h", usedPercent: usage[profileId] ?? 0, accountWide: true }],
      fresh: true,
    }),
    profileOf: () => ({ weight: 1, stopNewAt: 90, windows: ["5h"] }),
    recent: new RecentPlacements(),
    requestRead: () => {},
  };
}

function cfg(strategy: "fill" | "spread"): PlayerOneConfig {
  return { auth: { placement: { strategy } } } as PlayerOneConfig;
}

/** The row a new isolated run starts from, given the parent cron row, and the account the turn then runs on. */
function placeNewRun(parent: Partial<SessionEntry>, strategy: "fill" | "spread") {
  vi.mocked(getSessionEntry).mockReturnValue({ sessionId: "old-run", updatedAt: NOW - 1000, ...parent });
  const { sessionEntry, isNewSession } = resolveCronSession({
    cfg: cfg(strategy),
    sessionKey: PARENT_KEY,
    agentId: "ops",
    nowMs: NOW,
    forceNew: true,
  });
  expect(isNewSession).toBe(true);
  settleSessionAccount({
    entry: sessionEntry,
    cfg: cfg(strategy),
    store: store(),
    provider: "openai",
    now: NOW,
    deps: deps(),
  });
  return sessionEntry;
}

const AUTO_ON_A8 = {
  authProfileOverride: "openai:a8",
  authProfileOverrideSource: "auto" as const,
  authProfileOverrideCompactionCount: 0,
};

describe("a new cron run's account", () => {
  beforeEach(() => {
    vi.mocked(getSessionEntry).mockReset();
  });

  it("is placed by a fill pool's order when the parent's account was the placer's: the first with room", () => {
    const run = placeNewRun(AUTO_ON_A8, "fill");
    expect(run.authProfileOverride).toBe("openai:a2");
    expect(sessionAccountSource(run)).toBe("auto");
  });

  it("keeps an account the parent named on purpose", () => {
    const run = placeNewRun({ authProfileOverride: "openai:a8", authProfileOverrideSource: "user" }, "fill");
    expect(run.authProfileOverride).toBe("openai:a8");
    expect(sessionAccountSource(run)).toBe("user");
  });

  it("keeps a legacy row's account with no source and no placement mark, which reads as the user's", () => {
    const run = placeNewRun({ authProfileOverride: "openai:a8" }, "fill");
    expect(run.authProfileOverride).toBe("openai:a8");
  });

  it("is placed by spread under a spread pool: the emptiest account", () => {
    const run = placeNewRun({ ...AUTO_ON_A8, authProfileOverride: "openai:a9" }, "spread");
    expect(run.authProfileOverride).toBe("openai:a2");
  });

  it("drops the parent's record of a move along with its placed account", () => {
    vi.mocked(getSessionEntry).mockReturnValue({
      sessionId: "old-run",
      updatedAt: NOW - 1000,
      ...AUTO_ON_A8,
      authProfileMove: { from: "openai:a2", to: "openai:a8", cause: "limit", at: NOW - 5000 },
    } as SessionEntry);
    const { sessionEntry } = resolveCronSession({
      cfg: cfg("fill"),
      sessionKey: PARENT_KEY,
      agentId: "ops",
      nowMs: NOW,
      forceNew: true,
    });
    expect(sessionEntry.authProfileOverride).toBeUndefined();
    expect(sessionEntry.authProfileOverrideSource).toBeUndefined();
    expect(sessionEntry.authProfileMove).toBeUndefined();
  });

  it("remembers the account a job with fast mode on starts over from, so it doesn't follow onto a key", () => {
    const FAST = { fastMode: true, fastModeCostShown: true as const };
    const asked = (run: SessionEntry) =>
      resolveRunFastMode({
        chatFastMode: true,
        row: run,
        onHandedModel: true,
        handedAccount: run.authProfileOverride,
        startedOn: run.authProfileOverride,
        account: run.authProfileOverride,
        // a8 is the plan the job was on; the others bill per use.
        kindOf: (id) => (id === "openai:a8" ? "subscription" : "api"),
      });
    const first = placeNewRun({ ...AUTO_ON_A8, ...FAST }, "fill");
    expect(first.authProfileOverride).toBe("openai:a2");
    expect(first.fastModeFor?.accounts).toEqual(["openai:a8"]);
    expect(asked(first)).toBeUndefined();
    // Nor on the run after it, whose row was on that key.
    const second = placeNewRun({ ...first }, "fill");
    expect(second.authProfileOverride).toBe("openai:a2");
    expect(asked(second)).toBeUndefined();
    // One that was on the key when fast mode was turned on there keeps it.
    const onKey = placeNewRun({ ...AUTO_ON_A8, authProfileOverride: "openai:a2", ...FAST }, "fill");
    expect(asked(onKey)).toBe(true);
  });

  it("keeps the placed account of a reused (warm) cron session", () => {
    vi.mocked(getSessionEntry).mockReturnValue({ sessionId: "kept", updatedAt: NOW - 1000, ...AUTO_ON_A8 });
    const { sessionEntry, isNewSession } = resolveCronSession({
      cfg: cfg("fill"),
      sessionKey: "agent:ops:cron:job-2",
      agentId: "ops",
      nowMs: NOW,
    });
    expect(isNewSession).toBe(false);
    expect(sessionEntry.authProfileOverride).toBe("openai:a8");
  });
});

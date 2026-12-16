import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER } from "../../canon/machine-sign-in.js";
import type { SessionAcpMeta, SessionEntry } from "../../config/sessions/types.js";
import { NODE_SHELL_RUN_COMMAND } from "../../infra/node-commands.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import { resetMachineQuotaCacheForTests } from "./machine-quota-store.js";
import {
  buildHarnessMachinesSummary,
  getMachineLimitHits,
  isSessionStaleOnMachine,
  recordMachineQuotaExhausted,
  recordMachineQuotaRenewed,
  resetMachineFreshnessForTests,
} from "./machine-sessions.js";

const NOW = 1_765_000_000_000;
const HOUR = 3_600_000;
const HOME_DIR = "agy2-home";
const OWN_ID = "google-antigravity:node-wsl";
const HOME_ID = `google-antigravity:node-wsl~${HOME_DIR}`;

const NODES: NodeListNode[] = [
  {
    nodeId: "node-wsl",
    displayName: "WSL Box",
    paired: true,
    connected: true,
    commands: [NODE_SHELL_RUN_COMMAND],
    caps: [],
  },
];

function session(key: string, createdAt: number) {
  return {
    sessionKey: key,
    entry: { sessionId: key, updatedAt: createdAt } as SessionEntry,
    acp: {
      backend: "arc-harness",
      agent: "antigravity",
      runtimeSessionName: key,
      mode: "persistent",
      state: "running",
      lastActivityAt: createdAt,
      createdAt,
    } as SessionAcpMeta,
  };
}

const SESSIONS = [
  session("agent:agy-own:acp:s1", NOW - 5_000),
  session("agent:agy-home:acp:s2", NOW - 5_000),
  session("agent:agy-home:acp:s3", NOW - 4_000),
];

function resolver(key: string) {
  if (key.startsWith("agent:agy-own:")) {
    return "node-wsl";
  }
  if (key.startsWith("agent:agy-home:")) {
    return { nodeId: "node-wsl", home: HOME_DIR };
  }
  return undefined;
}

function storeWith(extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [OWN_ID]: {
        type: "machine",
        provider: "google-antigravity",
        nodeId: "node-wsl",
        status: "signed-in",
        statusAt: NOW,
      },
      [HOME_ID]: {
        type: "machine",
        provider: "google-antigravity",
        nodeId: "node-wsl",
        status: "signed-in",
        statusAt: NOW,
      },
    },
    ...extra,
  };
}

beforeEach(() => {
  resetMachineFreshnessForTests();
  resetMachineQuotaCacheForTests();
});

afterEach(() => {
  resetMachineFreshnessForTests();
  resetMachineQuotaCacheForTests();
});

describe("machines summary per sign-in home", () => {
  it("returns one row per (computer, home) with its own session counts", () => {
    const rows = buildHarnessMachinesSummary({
      harness: "antigravity",
      store: { version: 1, profiles: {} },
      nodes: NODES,
      sessions: SESSIONS,
      hasLiveTurn: () => true,
      now: NOW,
      sessionNodeIdResolver: resolver,
      homesInUse: [{ nodeId: "node-wsl", home: HOME_DIR }],
    });
    expect(rows).toHaveLength(2);
    const own = rows.find((row) => !row.home);
    const inHome = rows.find((row) => row.home === HOME_DIR);
    expect(own).toMatchObject({ nodeId: "node-wsl", displayName: "WSL Box", activeSessions: 1, staleSessions: 0 });
    expect(own && "home" in own).toBe(false);
    expect(inHome).toMatchObject({
      nodeId: "node-wsl",
      home: HOME_DIR,
      displayName: `WSL Box (~/${HOME_DIR})`,
      activeSessions: 2,
      staleSessions: 0,
    });
  });

  it("marks only the home's row exhausted when the home's account is resting", () => {
    const rows = buildHarnessMachinesSummary({
      harness: "antigravity",
      store: storeWith({
        usageStats: { [HOME_ID]: { usageCooldownUntil: NOW + 3 * HOUR, usageCooldownReason: "5h-limit" } },
      }),
      nodes: NODES,
      sessions: [],
      hasLiveTurn: () => false,
      now: NOW,
      homesInUse: [{ nodeId: "node-wsl", home: HOME_DIR }],
    });
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.home === HOME_DIR)?.quotaState).toBe("exhausted");
    expect(rows.find((row) => !row.home)?.quotaState).toBe("ready");
  });

  it("keeps a home's limit hit and renewal off the default home's sessions", () => {
    const hit = recordMachineQuotaExhausted({
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: "node-wsl",
      home: HOME_DIR,
      until: NOW + HOUR,
      now: NOW - 2_000,
    });
    expect(hit.shouldNotifyAssigner).toBe(true);
    recordMachineQuotaRenewed({ provider: GOOGLE_ANTIGRAVITY_PROVIDER, nodeId: "node-wsl", home: HOME_DIR, now: NOW });

    expect(
      isSessionStaleOnMachine({
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: "node-wsl",
        sessionCreatedAt: NOW - 5_000,
      }),
    ).toBe(false);
    expect(
      isSessionStaleOnMachine({
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: "node-wsl",
        home: HOME_DIR,
        sessionCreatedAt: NOW - 5_000,
      }),
    ).toBe(true);

    expect(getMachineLimitHits(GOOGLE_ANTIGRAVITY_PROVIDER, "node-wsl", undefined, NOW, HOME_DIR)).toEqual({
      limitHitsToday: 1,
      lastLimitHitAt: NOW - 2_000,
    });
    expect(getMachineLimitHits(GOOGLE_ANTIGRAVITY_PROVIDER, "node-wsl", undefined, NOW)).toEqual({
      limitHitsToday: 0,
    });
    expect(getMachineLimitHits(GOOGLE_ANTIGRAVITY_PROVIDER, "node-wsl", "default", NOW)).toEqual({
      limitHitsToday: 0,
    });

    const rows = buildHarnessMachinesSummary({
      harness: "antigravity",
      store: storeWith(),
      nodes: NODES,
      sessions: SESSIONS,
      // The default home's session is mid-turn; the home's two are idle, made before its renewal.
      hasLiveTurn: (key) => key === "agent:agy-own:acp:s1",
      now: NOW,
      sessionNodeIdResolver: resolver,
      homesInUse: [{ nodeId: "node-wsl", home: HOME_DIR }],
    });
    expect(rows.find((row) => !row.home)).toMatchObject({ activeSessions: 1, staleSessions: 0 });
    expect(rows.find((row) => row.home === HOME_DIR)).toMatchObject({ activeSessions: 0, staleSessions: 2 });
  });
});

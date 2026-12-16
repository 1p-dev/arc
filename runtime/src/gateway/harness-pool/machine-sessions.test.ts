import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GOOGLE_ANTIGRAVITY_PROVIDER } from "../../canon/machine-sign-in.js";
import type { SessionAcpMeta, SessionEntry } from "../../config/sessions/types.js";
import { NODE_SHELL_RUN_COMMAND } from "../../infra/node-commands.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import { resetMachineQuotaCacheForTests } from "./machine-quota-store.js";
import {
  buildHarnessMachinesSummary,
  recordMachineQuotaExhausted,
  recordMachineQuotaRenewed,
  resetMachineFreshnessForTests,
} from "./machine-sessions.js";

/**
 * A sign-in's session counts are what could still act. A gateway that has kept every Antigravity session it ever
 * started (mai: 1,575, one running) must not call the idle, cut-off and stopped ones active.
 */

const NOW = 1_765_000_000_000;
const DAY = 24 * 3_600_000;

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

function session(key: string, opts: { state: SessionAcpMeta["state"]; at: number; halted?: boolean }) {
  return {
    sessionKey: key,
    entry: {
      sessionId: key,
      updatedAt: opts.at,
      ...(opts.halted ? { haltedAt: opts.at } : {}),
    } as SessionEntry,
    acp: {
      backend: "arc-harness",
      agent: "antigravity",
      runtimeSessionName: key,
      mode: "persistent",
      state: opts.state,
      lastActivityAt: opts.at,
      createdAt: opts.at,
    } as SessionAcpMeta,
  };
}

const RUNNING = "agent:agy:acp:running";
const SESSIONS = [
  session(RUNNING, { state: "running", at: NOW - 60_000 }),
  // A turn a restart cut off: the row still says running, and nothing runs it.
  session("agent:agy:acp:cut-off", { state: "running", at: NOW - 2 * DAY }),
  session("agent:agy:acp:idle-today", { state: "idle", at: NOW - 3_600_000 }),
  session("agent:agy:acp:idle-old", { state: "idle", at: NOW - 30 * DAY }),
  session("agent:agy:acp:stopped", { state: "idle", at: NOW - 5 * DAY, halted: true }),
  session("agent:agy:acp:error", { state: "error", at: NOW - 10 * DAY }),
];

function summary(hasLiveTurn: (key: string) => boolean) {
  return buildHarnessMachinesSummary({
    harness: "antigravity",
    store: { version: 1, profiles: {} },
    nodes: NODES,
    sessions: SESSIONS,
    hasLiveTurn,
    now: NOW,
    sessionNodeIdResolver: () => "node-wsl",
  });
}

beforeEach(() => {
  resetMachineFreshnessForTests();
  resetMachineQuotaCacheForTests();
});

afterEach(() => {
  resetMachineFreshnessForTests();
  resetMachineQuotaCacheForTests();
});

describe("machines summary session counts", () => {
  it("counts only the session with a turn running now as active", () => {
    expect(summary((key) => key === RUNNING)).toEqual([
      expect.objectContaining({ nodeId: "node-wsl", activeSessions: 1, staleSessions: 0 }),
    ]);
  });

  it("counts none active when nothing runs, whatever the stored rows say", () => {
    expect(summary(() => false)).toEqual([expect.objectContaining({ activeSessions: 0, staleSessions: 0 })]);
  });

  it("counts a running session made before a renewal as active, not stale", () => {
    recordMachineQuotaExhausted({
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: "node-wsl",
      until: NOW,
      now: NOW - 1_000,
    });
    recordMachineQuotaRenewed({ provider: GOOGLE_ANTIGRAVITY_PROVIDER, nodeId: "node-wsl", now: NOW });
    const [row] = summary((key) => key === RUNNING);
    expect(row?.activeSessions).toBe(1);
    // Cut off, idle today, idle a month and in error: the stopped one is neither.
    expect(row?.staleSessions).toBe(4);
  });

  it("leaves a stopped session out of the stale count", () => {
    recordMachineQuotaExhausted({
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: "node-wsl",
      until: NOW,
      now: NOW - 1_000,
    });
    recordMachineQuotaRenewed({ provider: GOOGLE_ANTIGRAVITY_PROVIDER, nodeId: "node-wsl", now: NOW });
    const [row] = buildHarnessMachinesSummary({
      harness: "antigravity",
      store: { version: 1, profiles: {} },
      nodes: NODES,
      sessions: [session("agent:agy:acp:stopped", { state: "idle", at: NOW - 5 * DAY, halted: true })],
      hasLiveTurn: () => false,
      now: NOW,
      sessionNodeIdResolver: () => "node-wsl",
    });
    expect(row).toMatchObject({ activeSessions: 0, staleSessions: 0 });
  });
});

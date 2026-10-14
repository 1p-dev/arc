// The auth single-store auto-detects ON from the dev box's real
// ~/.1p auth-profiles.json, so a test using a temp agentDir silently
// reads and writes the canonical HOME store: seeded profiles never resolve and
// the real store accumulates leaks. The decision is memoised per process, so
// this must run before the first path resolution -- module scope, above the
// imports.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { AUTH_STORE_STAGE_SLOW_MS, AUTH_STORE_VERSION } from "./auth-profiles/constants.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";

const mocks = vi.hoisted(() => ({
  syncExternalCliCredentials: vi.fn((_store: AuthProfileStore) => false),
}));

vi.mock("./auth-profiles/external-cli-sync.js", () => ({
  syncExternalCliCredentials: mocks.syncExternalCliCredentials,
}));

const { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore, replaceRuntimeAuthProfileStoreSnapshots } =
  await import("./auth-profiles.js");

const STAGE_LINE = "auth-store stage=external-cli-sync";

const PROFILES = {
  "anthropic:default": { type: "api_key", provider: "anthropic", key: "sk-a" },
  "anthropic:work": { type: "api_key", provider: "anthropic", key: "sk-b" },
} as const;

function makeAgentDir(label: string): string {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), `player-one-cli-sync-${label}-`));
  process.env.PLAYER_ONE_AGENT_DIR = agentDir;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  return agentDir;
}

function writeDiskStore(agentDir: string, usageStats?: AuthProfileStore["usageStats"]): void {
  const authPath = path.join(agentDir, "auth-profiles.json");
  fs.writeFileSync(
    authPath,
    `${JSON.stringify(
      { version: AUTH_STORE_VERSION, profiles: PROFILES, order: { anthropic: Object.keys(PROFILES) }, usageStats },
      null,
      2,
    )}\n`,
    "utf8",
  );
  // Bump mtime well past any prior value so the mtime-keyed disk cache reloads.
  const bumped = new Date(Date.now() + 5_000);
  fs.utimesSync(authPath, bumped, bumped);
}

/** Capture what the subsystem logger would put on the console at `consoleLevel`. */
function captureConsole(consoleLevel: "info" | "debug"): () => string[] {
  // The logger colourizes on rich consoles, which would wrap the line in ANSI
  // codes and break a plain substring match.
  vi.stubEnv("NO_COLOR", "1");
  vi.stubEnv("FORCE_COLOR", "");
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  setLoggerOverride({ level: "silent", consoleLevel });
  return () => logSpy.mock.calls.map((call) => String(call[0]));
}

function stageLines(lines: string[]): string[] {
  return lines.filter((line) => line.includes(STAGE_LINE));
}

beforeEach(() => {
  mocks.syncExternalCliCredentials.mockReset();
  mocks.syncExternalCliCredentials.mockImplementation(() => false);
});

afterEach(() => {
  setLoggerOverride(null);
  resetLogger();
  clearRuntimeAuthProfileStoreSnapshots();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  delete process.env.PLAYER_ONE_AGENT_DIR;
  delete process.env.PI_CODING_AGENT_DIR;
});

/**
 * mai's journal for 2026-09-06 01:20-01:31 CEST was 43 per cent one line:
 *
 *   [agents/auth-profiles] auth-store stage=external-cli-sync elapsedMs=0 mutated=false
 *
 * about once a second, never anything else. The stage runs on every credential
 * resolution (each one reloads the store) and is a no-op almost every time --
 * the CLI readers are TTL-cached -- so an info line per run is a line per
 * dispatch that says nothing happened.
 */
describe("external-cli-sync stage timing (PLAYER_ONE_DEBUG_INGRESS_TIMING=1)", () => {
  it("says nothing at info when the stage changed nothing and took no time", () => {
    const agentDir = makeAgentDir("quiet");
    try {
      writeDiskStore(agentDir);
      vi.stubEnv("PLAYER_ONE_DEBUG_INGRESS_TIMING", "1");
      const lines = captureConsole("info");

      ensureAuthProfileStore(agentDir);

      // Control: the stage really ran, so an empty console is a decision about
      // what to report and not a call that never happened.
      expect(mocks.syncExternalCliCredentials).toHaveBeenCalledTimes(1);
      expect(stageLines(lines())).toEqual([]);
    } finally {
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("keeps the unmutated sample at debug, so a profiler still sees every run", () => {
    const agentDir = makeAgentDir("debug");
    try {
      writeDiskStore(agentDir);
      vi.stubEnv("PLAYER_ONE_DEBUG_INGRESS_TIMING", "1");
      const lines = captureConsole("debug");

      ensureAuthProfileStore(agentDir);

      const stage = stageLines(lines());
      expect(stage).toHaveLength(1);
      expect(stage[0]).toMatch(
        /\[agents\/auth-profiles\] auth-store stage=external-cli-sync elapsedMs=\d+ mutated=false/,
      );
    } finally {
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("reports at info when the stage changed the store", () => {
    const agentDir = makeAgentDir("mutated");
    try {
      writeDiskStore(agentDir);
      mocks.syncExternalCliCredentials.mockImplementation(() => true);
      vi.stubEnv("PLAYER_ONE_DEBUG_INGRESS_TIMING", "1");
      const lines = captureConsole("info");

      ensureAuthProfileStore(agentDir);

      const stage = stageLines(lines());
      expect(stage).toHaveLength(1);
      expect(stage[0]).toMatch(/auth-store stage=external-cli-sync elapsedMs=\d+ mutated=true/);
    } finally {
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("reports at info when the stage was slow, mutation or not", () => {
    const agentDir = makeAgentDir("slow");
    try {
      writeDiskStore(agentDir);
      mocks.syncExternalCliCredentials.mockImplementation(() => {
        // Busy-wait rather than fake timers: the stage is measured with
        // Date.now() around a synchronous call, and the fs mtimes the store
        // cache keys on are real.
        const until = Date.now() + AUTH_STORE_STAGE_SLOW_MS + 15;
        while (Date.now() < until) {
          // spin
        }
        return false;
      });
      vi.stubEnv("PLAYER_ONE_DEBUG_INGRESS_TIMING", "1");
      const lines = captureConsole("info");

      ensureAuthProfileStore(agentDir);

      const stage = stageLines(lines());
      expect(stage).toHaveLength(1);
      const elapsedMs = Number(/elapsedMs=(\d+)/.exec(stage[0])?.[1]);
      expect(elapsedMs).toBeGreaterThanOrEqual(AUTH_STORE_STAGE_SLOW_MS);
      expect(stage[0]).toContain("mutated=false");
    } finally {
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("says nothing at all without the timing flag", () => {
    const agentDir = makeAgentDir("unflagged");
    try {
      writeDiskStore(agentDir);
      mocks.syncExternalCliCredentials.mockImplementation(() => true);
      vi.stubEnv("PLAYER_ONE_DEBUG_INGRESS_TIMING", "0");
      const lines = captureConsole("debug");

      ensureAuthProfileStore(agentDir);

      expect(mocks.syncExternalCliCredentials).toHaveBeenCalledTimes(1);
      expect(stageLines(lines())).toEqual([]);
    } finally {
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });
});

/**
 * `ensureAuthProfileStore` serves the frozen secrets-runtime snapshot and
 * overlays two volatile keys read live from disk. That read is `readOnly`, and
 * read-only loads bypass the store cache by design -- so the external CLI
 * reconciliation ran on every credential resolution and its result was dropped
 * on the next line.
 */
describe("the fresh-availability overlay over the frozen snapshot", () => {
  function freezeSnapshot(usageStats?: AuthProfileStore["usageStats"]): void {
    replaceRuntimeAuthProfileStoreSnapshots([
      {
        store: {
          version: AUTH_STORE_VERSION,
          profiles: structuredClone(PROFILES) as unknown as AuthProfileStore["profiles"],
          order: { anthropic: Object.keys(PROFILES) },
          ...(usageStats ? { usageStats } : {}),
        },
      },
    ]);
  }

  it("does not reconcile external CLI credentials it is about to discard", () => {
    const agentDir = makeAgentDir("overlay");
    try {
      writeDiskStore(agentDir);
      freezeSnapshot();

      ensureAuthProfileStore(agentDir);

      expect(mocks.syncExternalCliCredentials).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("still overlays the live usageStats over the frozen snapshot's", () => {
    const agentDir = makeAgentDir("overlay-live");
    try {
      const stale = Date.now() + 5 * 60 * 1000;
      const live = Date.now() + 60 * 60 * 1000;
      writeDiskStore(agentDir, {
        "anthropic:work": { usageCooldownUntil: live, usageCooldownReason: "5h-limit" },
      });
      freezeSnapshot({
        "anthropic:work": { usageCooldownUntil: stale, usageCooldownReason: "5h-limit" },
      });

      const store = ensureAuthProfileStore(agentDir);

      // The overlay's whole reason for existing: the snapshot froze one value
      // and the disk moved on, and selection must see the disk.
      expect(store.usageStats?.["anthropic:work"]?.usageCooldownUntil).toBe(live);
    } finally {
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("still reconciles on a load that is not served from a snapshot", () => {
    const agentDir = makeAgentDir("no-snapshot");
    try {
      writeDiskStore(agentDir);

      ensureAuthProfileStore(agentDir);

      // The control for the pin above: this spy does catch the call it is
      // asked about, so "not called" there is a change in behaviour and not a
      // mock that stopped being wired to anything.
      expect(mocks.syncExternalCliCredentials).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });
});

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isAccountUsable, resolveAccountAvailability } from "../canon/availability.js";
import { upsertAuthProfile } from "./auth-profiles.js";
import {
  hashOAuthRefreshCredential,
  resolveOAuthRefreshFailureGate,
} from "./auth-profiles/oauth-refresh-failure.js";
import {
  installRefusingFetch,
  loadEmbeddedRunner,
  mockSingleSuccessfulAttempt,
  readUsageStats,
  resetHarnessMocks,
  runAutoPinnedOpenAiTurn,
  runEmbeddedAttemptMock,
  withAgentWorkspace,
} from "./test-helpers/embedded-rotation-harness.js";

/**
 * Ruling 27 (operator, 2026-08-21): "all fallovers should check the other
 * accounts if they can obviously.. unless it's provider off, it's meant to fan
 * out to all accounts that could serve the model in the chain before quitting."
 *
 * These are the SELECTION-stage cases: a credential-resolution failure on the
 * first account must not abandon the provider while usable siblings exist, and
 * a terminal-dead chain must stay out until reconnect. They live in a
 * unit-collected file on purpose (the rotation e2e suite is excluded from the
 * default runs), and they need nothing live: the attempt is mocked, the store
 * is a temp file, and the OAuth refresh gate answers from stored evidence
 * without touching a token endpoint.
 *
 * Fixture = ai.host.example.com's dead codex account (5eed0004): an oauth profile whose
 * stored refresh-failure evidence matches its current credential hash.
 * Two shapes of dead chain, both answered terminal_suppressed by the gate:
 * - "terminal": standing evidence -> B1 keeps it out of SELECTION entirely
 *   (the verdict is a standing disable), so nothing is attempted;
 * - "in_flight": not a standing disable, so selection still picks the account
 *   and credential RESOLUTION throws -- the path the A half (selection-stage
 *   fan-out) exists for: bench it, try the sibling.
 */

const TERMINAL_REFRESH = "fake-refresh-token-dead";
const originalFetch = globalThis.fetch;
// The runner's own logger, imported AFTER the harness reset the module graph so
// it is the same instance run.ts writes to.
let runnerLog: typeof import("./pi-embedded-runner/logger.js").log;
let warnSpy: ReturnType<typeof vi.spyOn> | undefined;

beforeAll(async () => {
  await loadEmbeddedRunner();
  runnerLog = (await import("./pi-embedded-runner/logger.js")).log;
});

beforeEach(() => {
  vi.useRealTimers();
  resetHarnessMocks();
  globalThis.fetch = installRefusingFetch();
  warnSpy = vi.spyOn(runnerLog, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  warnSpy?.mockRestore();
  warnSpy = undefined;
});

/** The decision lines that name a terminal exclusion, in call order. */
const terminalExclusionLines = (): string[] =>
  (warnSpy?.mock.calls ?? [])
    .map((call: unknown[]) => String(call[0]))
    .filter((line: string) => line.startsWith("excluded auth profile "));

const writeTerminalFirstStore = async (
  agentDir: string,
  opts?: { bothDead?: boolean; kind?: "terminal" | "in_flight" },
) => {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const dead = {
    type: "oauth",
    provider: "openai",
    access: "dead-access",
    refresh: TERMINAL_REFRESH,
    expires: 1,
  };
  const evidence = {
    credentialHash: hashOAuthRefreshCredential({ provider: "openai", refresh: TERMINAL_REFRESH }),
    kind: opts?.kind ?? "terminal",
    attemptCount: 14,
    failedAt: Date.now() - 60_000,
  };
  const payload = {
    version: 1,
    profiles: {
      "openai:p1": dead,
      "openai:p2": opts?.bothDead ? dead : { type: "api_key", provider: "openai", key: "sk-two" },
    },
    usageStats: {
      "openai:p1": { lastUsed: 1, oauthRefreshFailure: evidence },
      "openai:p2": opts?.bothDead
        ? { lastUsed: 2, oauthRefreshFailure: evidence }
        : { lastUsed: 2 },
    },
  };
  await fs.writeFile(path.join(agentDir, "auth-profiles.json"), JSON.stringify(payload));
  // The trap: a credentialHash mismatch makes the gate answer "allowed" and
  // the fixture silently proves nothing. Assert the gate fires.
  expect(
    resolveOAuthRefreshFailureGate({
      state: evidence as Parameters<typeof resolveOAuthRefreshFailureGate>[0]["state"],
      credentialHash: evidence.credentialHash,
      now: Date.now(),
    }),
  ).toMatchObject({ status: "terminal_suppressed" });
};

describe("ruling 27 at account selection (unit-collected)", () => {
  it("A: fans out past a first account whose credential RESOLUTION fails at SELECTION: benched, the sibling serves", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeTerminalFirstStore(agentDir, { kind: "in_flight" });
      mockSingleSuccessfulAttempt();
      await runAutoPinnedOpenAiTurn({
        agentDir,
        workspaceDir,
        sessionKey: "agent:test:selection-fanout",
        runId: "run:selection-fanout",
      });

      // The sibling served on the first and only dispatch: no card, no
      // fallback_model, the provider was not abandoned.
      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      expect(runEmbeddedAttemptMock.mock.calls[0]?.[0]).toMatchObject({
        authProfileId: "openai:p2",
      });
      // The falsifying measurement is the STORE, not the decision lines: the
      // sibling's lastUsed moved, the failed account's did not, and the failed
      // account is benched with the truthful reason (pre-fix: provider
      // abandoned with the first account's error, p2 never touched).
      const usageStats = await readUsageStats(agentDir);
      expect(typeof usageStats["openai:p2"]?.lastUsed).toBe("number");
      expect(usageStats["openai:p2"]?.lastUsed).not.toBe(2);
      expect(usageStats["openai:p1"]?.lastUsed).toBe(1);
      expect(usageStats["openai:p1"]).toMatchObject({ disabledReason: "auth_permanent" });
      // in_flight is not a standing disable: the account was selected and
      // failed at resolution, so no exclusion line -- the bench speaks.
      expect(terminalExclusionLines()).toEqual([]);
    });
  });

  it("A, all dead: when every account fails resolution, the FIRST account's error surfaces and nothing is dispatched", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeTerminalFirstStore(agentDir, { bothDead: true, kind: "in_flight" });
      mockSingleSuccessfulAttempt();
      await expect(
        runAutoPinnedOpenAiTurn({
          agentDir,
          workspaceDir,
          sessionKey: "agent:test:selection-all-fail",
          runId: "run:selection-all-fail",
        }),
      ).rejects.toThrow(/can no longer be refreshed/);
      expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
      const usageStats = await readUsageStats(agentDir);
      expect(usageStats["openai:p1"]).toMatchObject({ disabledReason: "auth_permanent" });
      expect(usageStats["openai:p2"]).toMatchObject({ disabledReason: "auth_permanent" });
    });
  });

  it("B1: a terminal-dead first account is never SELECTED, stays out on the next turn, and a reconnect re-admits it", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeTerminalFirstStore(agentDir);
      mockSingleSuccessfulAttempt();
      await runAutoPinnedOpenAiTurn({
        agentDir,
        workspaceDir,
        sessionKey: "agent:test:terminal-selection-fanout",
        runId: "run:terminal-selection-fanout",
      });

      // The sibling served on the first and only dispatch; the dead chain was
      // never attempted (no bench written, lastUsed untouched).
      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      expect(runEmbeddedAttemptMock.mock.calls[0]?.[0]).toMatchObject({
        authProfileId: "openai:p2",
      });
      const usageStats = await readUsageStats(agentDir);
      expect(typeof usageStats["openai:p2"]?.lastUsed).toBe("number");
      expect(usageStats["openai:p2"]?.lastUsed).not.toBe(2);
      expect(usageStats["openai:p1"]?.lastUsed).toBe(1);
      // The quiet path is not silent: the exclusion is a decision line, once
      // per run, naming only the dead account (a staged drill on ai.host.example.com
      // read as "never seen" without it, 2026-08-21).
      expect(terminalExclusionLines()).toEqual([
        'excluded auth profile "openai:p1" for openai/mock-1: terminal refresh evidence, reconnect to re-admit',
      ]);
      // B1: the dead chain is STANDING-disabled -- no until -- so it is not
      // re-selected on the next turn.
      const verdict = resolveAccountAvailability({
        stats: usageStats["openai:p1"] as never,
        provider: "openai",
        now: Date.now(),
      });
      expect(verdict).toEqual({ state: "disabled", source: "failure", reason: "auth_permanent" });
      expect(isAccountUsable(verdict)).toBe(false);

      runEmbeddedAttemptMock.mockReset();
      mockSingleSuccessfulAttempt();
      await runAutoPinnedOpenAiTurn({
        agentDir,
        workspaceDir,
        sessionKey: "agent:test:terminal-selection-fanout",
        runId: "run:terminal-selection-fanout-2",
      });
      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      expect(runEmbeddedAttemptMock.mock.calls[0]?.[0]).toMatchObject({
        authProfileId: "openai:p2",
      });
      expect((await readUsageStats(agentDir))["openai:p1"]?.lastUsed).toBe(1);

      // Reconnect lifts it (ruling 21 + 27): a deliberate credential write
      // clears the evidence, the verdict is available again, and the
      // preferred account serves on the next turn.
      await upsertAuthProfile({
        profileId: "openai:p1",
        agentDir,
        credential: {
          type: "oauth",
          provider: "openai",
          access: "fresh-access",
          refresh: "fresh-refresh",
          expires: Date.now() + 3_600_000,
        },
      });
      const afterReconnect = await readUsageStats(agentDir);
      expect(afterReconnect["openai:p1"]?.oauthRefreshFailure).toBeUndefined();
      expect(
        isAccountUsable(
          resolveAccountAvailability({
            stats: afterReconnect["openai:p1"] as never,
            provider: "openai",
            now: Date.now(),
          }),
        ),
      ).toBe(true);
      runEmbeddedAttemptMock.mockReset();
      mockSingleSuccessfulAttempt();
      await runAutoPinnedOpenAiTurn({
        agentDir,
        workspaceDir,
        sessionKey: "agent:test:terminal-selection-fanout",
        runId: "run:terminal-selection-fanout-3",
      });
      expect(runEmbeddedAttemptMock.mock.calls[0]?.[0]).toMatchObject({
        authProfileId: "openai:p1",
      });
    });
  });

  it("B1, all dead: every account terminal -> nothing is selected and the sentence speaks for all of them", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeTerminalFirstStore(agentDir, { bothDead: true });
      mockSingleSuccessfulAttempt();
      await expect(
        runAutoPinnedOpenAiTurn({
          agentDir,
          workspaceDir,
          sessionKey: "agent:test:terminal-selection-all-dead",
          runId: "run:terminal-selection-all-dead",
        }),
      ).rejects.toThrow(/can no longer be refreshed on any account/);
      expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
      expect(terminalExclusionLines()).toEqual([
        'excluded auth profile "openai:p1" for openai/mock-1: terminal refresh evidence, reconnect to re-admit',
        'excluded auth profile "openai:p2" for openai/mock-1: terminal refresh evidence, reconnect to re-admit',
      ]);
    });
  });

  it("the fixture trap, as its own test: a credentialHash mismatch makes the gate answer allowed and proves nothing", () => {
    const evidence = {
      credentialHash: hashOAuthRefreshCredential({
        provider: "openai",
        refresh: "some-other-token",
      }),
      kind: "terminal" as const,
      attemptCount: 14,
      failedAt: Date.now() - 60_000,
    };
    expect(
      resolveOAuthRefreshFailureGate({
        state: evidence,
        credentialHash: hashOAuthRefreshCredential({
          provider: "openai",
          refresh: TERMINAL_REFRESH,
        }),
        now: Date.now(),
      }),
    ).toEqual({ status: "allowed" });
    expect(
      resolveOAuthRefreshFailureGate({
        state: evidence,
        credentialHash: evidence.credentialHash,
        now: Date.now(),
      }),
    ).toMatchObject({ status: "terminal_suppressed" });
  });
});

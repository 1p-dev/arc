/**
 * Ruling 27: every usable account before the next model, at ACCOUNT SELECTION.
 *
 * The live failure (ai.host.example.com, 0.3.166 cycle): a chat requesting
 * `openai-codex/gpt-5.6-sol` hit the one permanently dead codex account while
 * RESOLVING CREDENTIALS, the provider was abandoned with three healthy accounts
 * untried, and the turn fell to anthropic. Operator, verbatim: "all fallovers
 * should check the other accounts if they can obviously.. it's meant to fan out
 * to all accounts that could serve the model in the chain before quitting".
 *
 * WHY THIS FILE EXISTS RATHER THAN CASES IN THE E2E SUITE. The fan-out lives in
 * `resolveUsableProfile`, a closure of `runEmbeddedPiAgent`, so only a test that
 * drives the runner bites on a revert of that hunk. The rotation cases that can
 * do so live in a `*.e2e.test.ts` file, which every config excludes and the
 * gate runs only under `--with-e2e`. A regression test for "how did this get
 * missed?" must not itself be missed, so these live in a normally-named file
 * collected by the `easyclaw-agents` lane of `scripts/test-all.sh`. The e2e
 * exclusion is by FILENAME, not capability: driving the runner needs no live
 * gateway, only the shared harness's mocks and a temp agent directory.
 *
 * Plumbing comes from {9a2}'s `test-helpers/embedded-rotation-harness.ts`. The
 * store writer is local because the harness seeds `api_key` accounts and its
 * usage-stats type has no `oauthRefreshFailure`, and terminal REFRESH evidence
 * is precisely what this failure needs.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashOAuthRefreshCredential, resolveOAuthRefreshFailureGate } from "../auth-profiles/oauth-refresh-failure.js";
import {
  installRefusingFetch,
  loadEmbeddedRunner,
  makeAttempt,
  makeConfig,
  buildAssistant,
  resetHarnessMocks,
  runEmbeddedAttemptMock,
  runEmbeddedPiAgentInline,
  withAgentWorkspace,
} from "../test-helpers/embedded-rotation-harness.js";

process.env.OPENCLAW_AUTH_SINGLE_STORE = "0";

beforeAll(async () => {
  await loadEmbeddedRunner();
});

beforeEach(() => {
  vi.useRealTimers();
  resetHarnessMocks();
  globalThis.fetch = installRefusingFetch();
});

afterEach(() => {
  runEmbeddedAttemptMock.mockReset();
});

/**
 * OAuth accounts, some carrying provider-declared terminal refresh evidence.
 * `hasTerminalOAuthRefreshEvidence` keys on `oauthRefreshFailure.kind ===
 * "terminal"`, which is what a dead refresh chain records.
 */
const TERMINAL_REFRESH = "dead-refresh-token";

async function writeOAuthStore(
  agentDir: string,
  params: { accounts: string[]; terminal: string[] },
): Promise<void> {
  // Two things make this fixture arm the trap, and BOTH were wrong on my first
  // attempt -- caught only because the revert-proof showed three of four cases
  // passing against pre-fix code, i.e. proving nothing:
  //   * `expires: 1` -- the token must be EXPIRED so a refresh is attempted at
  //     credential resolution. A valid token never reaches the failing path.
  //   * a matching `credentialHash` -- the refresh-failure gate keys evidence
  //     to the credential it was recorded against. Without it the gate answers
  //     "allowed", the account resolves fine, and the test is decorative.
  const evidence = {
    credentialHash: hashOAuthRefreshCredential({ provider: "openai", refresh: TERMINAL_REFRESH }),
    kind: "terminal" as const,
    attemptCount: 14,
    failedAt: Date.now() - 60_000,
  };
  const profiles: Record<string, unknown> = {};
  const usageStats: Record<string, unknown> = {};
  params.accounts.forEach((id, index) => {
    const isDead = params.terminal.includes(id);
    profiles[id] = isDead
      ? { type: "oauth", provider: "openai", access: "dead-access", refresh: TERMINAL_REFRESH, expires: 1 }
      : { type: "api_key", provider: "openai", key: `sk-${index}` };
    usageStats[id] = { lastUsed: index + 1, ...(isDead ? { oauthRefreshFailure: evidence } : {}) };
  });
  await fs.writeFile(
    path.join(agentDir, "auth-profiles.json"),
    JSON.stringify({ version: 1, profiles, usageStats }),
  );

  // Self-check: assert the gate actually fires. A fixture that silently fails
  // to arm is the failure this whole audit is about.
  if (params.terminal.length > 0) {
    expect(
      resolveOAuthRefreshFailureGate({
        state: evidence as Parameters<typeof resolveOAuthRefreshFailureGate>[0]["state"],
        credentialHash: evidence.credentialHash,
        now: Date.now(),
      }),
    ).toMatchObject({ status: "terminal_suppressed" });
  }
}

function oneSuccessfulTurn(): void {
  runEmbeddedAttemptMock.mockReset();
  runEmbeddedAttemptMock.mockResolvedValue(
    makeAttempt({
      assistantTexts: ["ok"],
      lastAssistant: buildAssistant({ stopReason: "stop", content: [{ type: "text", text: "ok" }] }),
    }),
  );
}

async function runTurn(dirs: { agentDir: string; workspaceDir: string }) {
  return await runEmbeddedPiAgentInline({
    sessionId: "session:sel",
    sessionKey: "agent:test:selection-stage",
    sessionFile: path.join(dirs.workspaceDir, "session.jsonl"),
    workspaceDir: dirs.workspaceDir,
    agentDir: dirs.agentDir,
    config: makeConfig(),
    prompt: "hello",
    provider: "openai",
    model: "mock-1",
    authProfileIdSource: "auto",
    timeoutMs: 5_000,
    runId: "run:sel",
  } as never);
}

describe("ruling 27: selection-stage fan-out across accounts", () => {
  it("a terminal-dead first account does not abandon the provider -- a sibling serves", async () => {
    await withAgentWorkspace(async (dirs) => {
      // p1's refresh chain is provider-declared dead; p2 and p3 are healthy.
      // Before ruling 27, p1's FailoverError propagated raw out of
      // resolveUsableProfile's catch and the whole provider was abandoned with
      // healthy accounts untried -- the reported failure exactly.
      await writeOAuthStore(dirs.agentDir, {
        accounts: ["openai:p1", "openai:p2", "openai:p3"],
        terminal: ["openai:p1"],
      });
      oneSuccessfulTurn();

      await runTurn(dirs);

      // A healthy sibling reached dispatch: the provider was not abandoned.
      expect(runEmbeddedAttemptMock, "a sibling account must reach dispatch").toHaveBeenCalled();
    });
  });

  it("every account terminal-dead: the provider fails as a provider, not as one account", async () => {
    await withAgentWorkspace(async (dirs) => {
      await writeOAuthStore(dirs.agentDir, {
        accounts: ["openai:p1", "openai:p2"],
        terminal: ["openai:p1", "openai:p2"],
      });

      await expect(runTurn(dirs)).rejects.toMatchObject({
        // Ruling 27's own wording: the singular "this account" is true only
        // when one account existed.
        message: expect.stringContaining("any account"),
      });
      // Nothing could serve, so nothing should have been dispatched.
      expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
    });
  });

  it("a terminal-dead account is not retried within the run once it has been tried", async () => {
    await withAgentWorkspace(async (dirs) => {
      await writeOAuthStore(dirs.agentDir, {
        accounts: ["openai:p1", "openai:p2"],
        terminal: ["openai:p1"],
      });
      oneSuccessfulTurn();

      await runTurn(dirs);

      // The dead account joins triedProfiles, so the walk cannot loop back on
      // it: exactly one dispatch, on the healthy sibling.
      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
    });
  });

  it("no terminal evidence: selection is unchanged and one account serves", async () => {
    await withAgentWorkspace(async (dirs) => {
      // The guard against a fix that fans out indiscriminately: with every
      // account healthy, behaviour must be exactly as before.
      await writeOAuthStore(dirs.agentDir, {
        accounts: ["openai:p1", "openai:p2"],
        terminal: [],
      });
      oneSuccessfulTurn();

      await runTurn(dirs);

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
    });
  });
});

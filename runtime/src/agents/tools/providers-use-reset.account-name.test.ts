import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecApprovalLimitReset } from "../../infra/exec-approvals.js";
import { recheckAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../auth-profiles/store.js";
import { clearTakeOnCardsForTest } from "./policy/take-on-card.js";
import { cardAccountName, executeUseReset } from "./providers-use-reset.js";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const PROVIDER = "openai-codex";

const signIn = (displayName?: string) => ({
  type: "oauth",
  provider: PROVIDER,
  access: "fixture-access", // secret-scan-ok: inert fixture
  refresh: "fixture-refresh", // secret-scan-ok: inert fixture
  expires: 4_000_000_000_000,
  ...(displayName ? { metadata: { displayName } } : {}),
});

const routerAccount = (ref: string, display?: { email: string }) => ({
  type: "api_key",
  provider: PROVIDER,
  key: "fixture-key", // secret-scan-ok: inert fixture
  accountKind: "subscription",
  servedModels: [],
  servedKinds: [],
  via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a1", ref, label: "CLIProxyAPI" },
  ...(display ? { display } : {}),
});

let agentDir: string;

/** The account file as Arc keeps it, read back by the same loader the tool uses. */
function keepAccounts(profiles: Record<string, unknown>, accounts: Record<string, unknown> = {}): void {
  fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles, accounts }));
  clearRuntimeAuthProfileStoreSnapshots();
}

/** Every place that names the account: the card, its sentence and the entry after the operator's yes. */
async function namesOnCard(profileId: string) {
  clearTakeOnCardsForTest();
  const asks: Array<{ line: string; limitReset?: ExecApprovalLimitReset }> = [];
  const notes: string[] = [];
  const answer = await executeUseReset(
    { action: "use_reset", profileId, resetId: "reset_1", reason: "The release build waits" },
    { sessionKey: "agent:main:main", runId: "run-1", agentId: "main", sandboxed: false },
    {
      snapshots: () => [
        {
          provider: PROVIDER,
          displayName: "ChatGPT",
          profileId,
          windows: [{ label: "Week", usedPercent: 100 }],
          limitResets: {
            count: 1,
            use: "arc",
            resets: [{ id: "reset_1", left: 1, refills: ["Week"], usableNow: true }],
            readAt: NOW,
          },
        },
      ],
      accountName: cardAccountName,
      openAttempt: () => undefined,
      isOutsideTurn: () => false,
      use: async () => ({ ok: true, result: { outcome: "used", cooldownCleared: true, stillBlocked: false } }),
      now: () => NOW,
      card: {
        askOperator: async (ask) => {
          asks.push(ask);
          return true;
        },
        deliverNote: async (params) => {
          notes.push((params.input as { text: string }).text);
        },
        recordNote: async () => undefined,
        askingOrigin: () => ({ origin: "operator" as const, passedOn: false }),
        waiting: { keep: async () => undefined, markAnswered: async () => undefined, forget: async () => undefined },
      },
    },
  );
  expect(answer).toMatchObject({ status: "ok" });
  await vi.waitFor(() => expect(notes).toHaveLength(1));
  return { account: asks[0]?.limitReset?.account, line: asks[0]?.line, note: notes[0] };
}

describe("the account's name on a limit reset card", () => {
  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "use-reset-account-name-"));
    vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "0");
    vi.stubEnv("PLAYER_ONE_AGENT_DIR", agentDir);
    recheckAuthSingleStoreEnabled();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    recheckAuthSingleStoreEnabled();
    clearRuntimeAuthProfileStoreSnapshots();
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("is the operator's own name, without the provider, everywhere the card's story is told", async () => {
    keepAccounts({ [`${PROVIDER}:one`]: signIn("Studio") }, { [`${PROVIDER}:one`]: { email: "sam@example.com" } });
    const { account, line, note } = await namesOnCard(`${PROVIDER}:one`);
    expect(account).toBe("Studio");
    expect(line).toContain("a limit reset on Studio? This can't be undone.");
    expect(note).toContain("the reset is used on Studio. ");
  });

  it("is the email when only the accounts map holds it", async () => {
    keepAccounts({ [`${PROVIDER}:one`]: signIn() }, { [`${PROVIDER}:one`]: { email: "agent-card@example.com" } });
    const { account, line, note } = await namesOnCard(`${PROVIDER}:one`);
    expect(account).toBe("agent-card@example.com");
    expect(line).toContain("on agent-card@example.com?");
    expect(note).toContain("on agent-card@example.com.");
  });

  it("tells two accounts of one provider apart, by email or, with nothing else known, by their ids", async () => {
    const both = { [`${PROVIDER}:one`]: signIn(), [`${PROVIDER}:two`]: signIn() };
    keepAccounts(both, {
      [`${PROVIDER}:one`]: { email: "one@example.com" },
      [`${PROVIDER}:two`]: { email: "two@example.com" },
    });
    expect((await namesOnCard(`${PROVIDER}:one`)).account).toBe("one@example.com");
    expect((await namesOnCard(`${PROVIDER}:two`)).account).toBe("two@example.com");
    keepAccounts(both);
    expect((await namesOnCard(`${PROVIDER}:one`)).account).toBe("ChatGPT (one)");
    expect((await namesOnCard(`${PROVIDER}:two`)).account).toBe("ChatGPT (two)");
  });

  it("tells one email's two workspaces apart, and a sign-in from its copy behind a router", () => {
    const email = "sam@example.com";
    keepAccounts(
      { [`${PROVIDER}:one`]: signIn(), [`${PROVIDER}:two`]: signIn() },
      { [`${PROVIDER}:one`]: { email, orgName: "Studio" }, [`${PROVIDER}:two`]: { email, orgName: "Personal" } },
    );
    expect(cardAccountName(`${PROVIDER}:one`)).toBe("sam@example.com (Studio)");
    keepAccounts(
      { [`${PROVIDER}:one`]: signIn(), [`${PROVIDER}:via:cliproxy:a1`]: routerAccount("ref-1", { email }) },
      { [`${PROVIDER}:one`]: { email } },
    );
    expect(cardAccountName(`${PROVIDER}:one`)).toBe("sam@example.com (added directly)");
    expect(cardAccountName(`${PROVIDER}:via:cliproxy:a1`)).toBe("sam@example.com (via CLIProxyAPI)");
  });

  it("never gives a router account the email of the one that had its place before", () => {
    const id = `${PROVIDER}:via:cliproxy:a1`;
    const accounts = { [id]: { email: "before@example.com", details: { viaRef: "ref-1" } } };
    keepAccounts({ [id]: routerAccount("ref-1") }, accounts);
    expect(cardAccountName(id)).toBe("before@example.com");
    keepAccounts({ [id]: routerAccount("ref-2") }, accounts);
    expect(cardAccountName(id)).toBe("ChatGPT");
  });
});

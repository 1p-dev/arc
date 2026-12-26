import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../../agents/agent-harness/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAccountPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { SeatKeyRow } from "../../seat-keys/types.js";
import { createSessionTarget } from "../../sessions/session-target.js";
import { resolveProxyCallerPolicy } from "./api-key-policy.js";
import { resolveHarnessCaller } from "./caller.js";
import { readEffectiveHarnessListedAccounts, resolveEffectiveHarnessPool } from "./effective-pool.js";
import { writeHarnessPoolRecord } from "./list-store.js";
import { readEffectiveHarnessPoolForSession } from "./overview.js";
import { openHarnessPool } from "./pool.js";
import { forgetStickyAccountsForTests } from "./sticky.js";

// Which pool is the last resort of a harness chat depends on the agent's own row: Default Pool for an ordinary agent,
// the pool of the agent's own harness for a harness agent. While that row cannot be read, no pool stands in for it.

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin]);

const POOLS = { default: "anthropic:of-default", studio: "anthropic:of-claude", bench: "anthropic:of-codex" };

const store: AuthProfileStore = {
  version: 1,
  profiles: Object.fromEntries(
    Object.values(POOLS).map((id) => [
      id,
      {
        type: "oauth" as const,
        provider: "anthropic",
        access: id,
        refresh: `r-${id}`,
        expires: Date.now() + 3_600_000,
      },
    ]),
  ),
  accountPlace: Object.fromEntries(Object.values(POOLS).map((id) => [id, "routable" as const])),
};

let stateDir = "";
let prevStateDir: string | undefined;

beforeEach(async () => {
  prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
  stateDir = mkdtempSync(join(tmpdir(), "unread-agent-row-"));
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  closeRoutingStore();
  setPlayerOneDbPathForTests(join(stateDir, "1p.db"));
  setRoutingDbPathForTests(join(stateDir, "routing.db"));
  forgetStickyAccountsForTests();
  for (const [id, account] of Object.entries(POOLS)) {
    writeAccountPool({
      id,
      name: id,
      isDefault: id === DEFAULT_ACCOUNT_POOL_ID,
      strategy: { kind: "inherit" },
      accountOrder: [account],
    });
  }
  writeHarnessPoolRecord("claude", { accounts: [], poolId: "studio" });
  writeHarnessPoolRecord("codex", { accounts: [], poolId: "bench" });
  // A harness agent whose own harness is Codex; "planner" has no row, so it is an ordinary agent.
  await setAgentHarness(defaultAgentHarnessRow("coder", "codex"));
});

afterEach(() => {
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  forgetStickyAccountsForTests();
  if (prevStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
  }
  rmSync(stateDir, { recursive: true, force: true });
});

function loseAgentRows(): void {
  getPlayerOneDb().exec("DROP TABLE agent_harness");
}

/** A chat of the agent's that runs on Claude Code. */
function chatOf(agentId: string): { sessionKey: string; entry: SessionEntry } {
  const sessionKey = `agent:${agentId}:acp:11111111-2222-4333-8444-555555555555`;
  const target = createSessionTarget({
    sessionKey,
    agentId,
    kind: "harness",
    harness: "claude",
    place: { kind: "gateway" },
  });
  if (!target.ok) {
    throw new Error(target.error);
  }
  return { sessionKey, entry: { sessionId: "s-1", updatedAt: 1, sessionTarget: target.target } };
}

function callerOf(agentId: string, row: Partial<SessionEntry> = {}) {
  const { sessionKey, entry } = chatOf(agentId);
  const seat: SeatKeyRow = {
    keyId: "ak_seat",
    claimId: `harness-session:${sessionKey}`,
    resource: "harness:claude",
    sessionKey,
    agentId,
    projectId: "",
    vaultItemId: "",
    createdAt: 1,
    expiresAt: Date.now() + 3_600_000,
  };
  const caller = resolveHarnessCaller(seat.keyId, { seatOf: () => seat, entryOf: () => ({ ...entry, ...row }) });
  if (!caller) {
    throw new Error("the seat names a harness caller");
  }
  return caller;
}

function accountsServing(agentId: string, row: Partial<SessionEntry> = {}): readonly string[] | undefined {
  return openHarnessPool({
    apiKeyId: "ak_seat",
    provider: "anthropic",
    cfg: {},
    store: () => store,
    caller: callerOf(agentId, row),
    personsOwnChat: true,
  }).walkOptions.listed;
}

describe.each([
  ["an ordinary agent", "planner", "default"],
  ["a harness agent whose own harness is another", "coder", "bench"],
] as const)("the chat of %s", (_who, agentId, poolId) => {
  it("is paid from its own last resort while the agent's row reads, and by no account while it does not", () => {
    expect(accountsServing(agentId)).toEqual([POOLS[poolId]]);
    loseAgentRows();
    expect(accountsServing(agentId)).toEqual([]);
  });

  it("stays on the pool picked for the chat, whether or not the agent's row reads", () => {
    const picked = { poolId: "studio", poolAssignedBy: "operator" } as const;
    expect(accountsServing(agentId, picked)).toEqual([POOLS.studio]);
    loseAgentRows();
    expect(accountsServing(agentId, picked)).toEqual([POOLS.studio]);
  });

  it("is shown that pool, and none while the row does not read", () => {
    const { sessionKey, entry } = chatOf(agentId);
    const shown = () =>
      readEffectiveHarnessPoolForSession(
        { sessionKey, harness: "claude", store, cfg: {} },
        { resolveScope: () => ({ agentId }), entryOf: () => entry },
      );
    expect(shown()).toMatchObject({ poolId, unreadable: false });
    loseAgentRows();
    expect(shown()).toMatchObject({ poolId: null, unreadable: true });
  });

  it("has its requests stopped at the endpoint while the row does not read", () => {
    loseAgentRows();
    expect(resolveProxyCallerPolicy({ apiKeyId: "ak_seat", cfg: {}, caller: callerOf(agentId) })).toMatchObject({
      unreadable: true,
    });
  });
});

describe("the check of a start", () => {
  const scope = { agentId: "coder" };

  it("reads the pool as unreadable, never as the pool of the harness the chat would run on", () => {
    expect(resolveEffectiveHarnessPool({ harness: "claude", scope, store })).toMatchObject({ poolId: "bench" });
    loseAgentRows();
    expect(resolveEffectiveHarnessPool({ harness: "claude", scope, store })).toEqual({
      unreadable: true,
      source: "agent",
    });
    expect(() => readEffectiveHarnessListedAccounts({ harness: "claude", scope, store })).toThrow(/unreadable/u);
  });

  it("still settles a pool that depends on no agent's row", () => {
    loseAgentRows();
    expect(resolveEffectiveHarnessPool({ harness: "claude", store })).toMatchObject({ poolId: "studio" });
    expect(resolveEffectiveHarnessPool({ harness: "claude", poolHarness: "arc", scope, store })).toMatchObject({
      poolId: "default",
    });
  });
});

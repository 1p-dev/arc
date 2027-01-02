import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PoolAssignRequestChange } from "../../canon/permission-requests-pool-assign.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";

const logged = vi.hoisted(() => ({ info: [] as string[] }));

vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => {
      const real = actual.createSubsystemLogger(name);
      return name === "routing/pool-assign" ? { ...real, info: (line: string) => logged.info.push(line) } : real;
    },
  };
});

const { redactIdentifier } = await import("../../logging/redact-identifier.js");
const { closePlayerOneDb, setPlayerOneDbPathForTests } = await import("../../player-one-db/database.js");
const { setRouteEventSink } = await import("./events.js");
const { applyPoolAssignRequest } = await import("./pool-assign-request.js");
const { poolBillFacts } = await import("./pool-order-billing.js");
const { closeRoutingStore } = await import("./store.js");

function makeAuthStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:sub": {
        type: "oauth",
        provider: "anthropic",
        access: "tok-secret-value",
        refresh: "ref-secret-value",
        expires: Date.now() + 3_600_000,
      },
      "openai:api": {
        type: "api_key",
        provider: "openai",
        key: "sk-secret-api-key",
      },
      "anthropic:alice@example.com": {
        type: "oauth",
        provider: "anthropic",
        access: "tok-alice-secret",
        refresh: "ref-alice-secret",
        expires: Date.now() + 3_600_000,
      },
      "openai:bob@example.com": {
        type: "api_key",
        provider: "openai",
        key: "sk-bob-secret-key",
      },
    },
  };
}

describe("applyPoolAssignRequest pool mutation audit logs", () => {
  let stateDir: string;
  let prevStateDir: string | undefined;

  beforeEach(() => {
    logged.info.length = 0;
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    stateDir = mkdtempSync(join(tmpdir(), "pool-assign-audit-log-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(join(stateDir, "1p.db"));
  });

  afterEach(() => {
    setRouteEventSink(null);
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("logs asking chat session key and before/after order for create, update, and delete", async () => {
    const store = makeAuthStore();
    const actor = { sessionKey: "agent:main:chat-ops", requesterId: "main" };

    const createChange: PoolAssignRequestChange = {
      kind: "pool-assign",
      poolId: "ops",
      poolName: "Ops",
      payerSummary: "Ops",
      targetKind: "pool-create",
      targetId: "ops",
      coversChildren: false,
      accountOrder: ["anthropic:sub", "openai:api"],
    };
    await applyPoolAssignRequest(createChange, { readAuthStore: () => store, actor });

    const updateChange: PoolAssignRequestChange = {
      kind: "pool-assign",
      poolId: "ops",
      poolName: "Ops",
      payerSummary: "Ops",
      targetKind: "pool-update",
      targetId: "ops",
      coversChildren: false,
      accountOrder: ["openai:api", "anthropic:sub"],
      ...poolBillFacts(store, ["anthropic:sub", "openai:api"], ["openai:api", "anthropic:sub"]),
    };
    await applyPoolAssignRequest(updateChange, { readAuthStore: () => store, actor });

    const deleteChange: PoolAssignRequestChange = {
      kind: "pool-assign",
      poolId: "ops",
      poolName: "Ops",
      payerSummary: "Ops",
      targetKind: "pool-delete",
      targetId: "ops",
      coversChildren: false,
      accountOrder: ["openai:api", "anthropic:sub"],
      previousHarnessSignInRefs: null,
    };
    await applyPoolAssignRequest(deleteChange, { readAuthStore: () => store, actor });

    expect(logged.info).toEqual([
      "evt=pool-assign-approved targetKind=pool-create pool=ops accounts=2 order=anthropic:sub,openai:api by=agent-chat chat=agent:main:chat-ops",
      "evt=pool-assign-approved targetKind=pool-update pool=ops before=anthropic:sub,openai:api after=openai:api,anthropic:sub by=agent-chat chat=agent:main:chat-ops",
      "evt=pool-assign-approved targetKind=pool-delete pool=ops by=agent-chat chat=agent:main:chat-ops",
    ]);
  });

  it("redacts email-bearing account ids and session keys and falls back cleanly without a chat", async () => {
    const store = makeAuthStore();
    const aliceId = "anthropic:alice@example.com";
    const bobId = "openai:bob@example.com";
    const emailChat = "agent:main:email:alice@example.com";

    await applyPoolAssignRequest(
      {
        kind: "pool-assign",
        poolId: "legacy",
        poolName: "Legacy",
        payerSummary: "Legacy",
        targetKind: "pool-create",
        targetId: "legacy",
        coversChildren: false,
        accountOrder: [aliceId, bobId],
      },
      { readAuthStore: () => store, actor: { sessionKey: emailChat, requesterId: "main" } },
    );

    await applyPoolAssignRequest(
      {
        kind: "pool-assign",
        poolId: "legacy",
        poolName: "Legacy",
        payerSummary: "Legacy",
        targetKind: "pool-update",
        targetId: "legacy",
        coversChildren: false,
        accountOrder: [bobId, aliceId],
        ...poolBillFacts(store, [aliceId, bobId], [bobId, aliceId]),
      },
      { readAuthStore: () => store, actor: { requesterId: "main" } },
    );

    await applyPoolAssignRequest(
      {
        kind: "pool-assign",
        poolId: "legacy",
        poolName: "Legacy",
        payerSummary: "Legacy",
        targetKind: "pool-delete",
        targetId: "legacy",
        coversChildren: false,
        accountOrder: [bobId, aliceId],
        previousHarnessSignInRefs: null,
      },
      { readAuthStore: () => store },
    );

    const aliceRedacted = redactIdentifier(aliceId);
    const bobRedacted = redactIdentifier(bobId);
    expect(logged.info).toEqual([
      `evt=pool-assign-approved targetKind=pool-create pool=legacy accounts=2 order=${aliceRedacted},${bobRedacted} by=agent-chat chat=${redactIdentifier(emailChat)}`,
      `evt=pool-assign-approved targetKind=pool-update pool=legacy before=${aliceRedacted},${bobRedacted} after=${bobRedacted},${aliceRedacted} by=agent:main`,
      "evt=pool-assign-approved targetKind=pool-delete pool=legacy by=card",
    ]);
    const joined = logged.info.join("\n");
    for (const forbidden of [
      "@",
      "alice",
      "bob",
      "example.com",
      "sk-secret-api-key",
      "sk-bob-secret-key",
      "tok-secret-value",
      "tok-alice-secret",
      "chat=none",
    ]) {
      expect(joined).not.toContain(forbidden);
    }
  });
});

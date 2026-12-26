import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The Confirmed notice goes to the chat through the passive-entry writer; here it is caught instead.
const notices = vi.hoisted(() => [] as Array<{ sessionKey: string; text: string }>);
vi.mock("../../runtime/src/agents/confirm/record.runtime.js", () => ({
  deliverPassiveSystemEntry: async (entry: { sessionKey: string; text: string }) => {
    notices.push({ sessionKey: entry.sessionKey, text: entry.text });
  },
}));

import { clearConfirmTokensForTest } from "../../runtime/src/agents/confirm/tokens.js";
import { __testing as activeRuns, setActiveEmbeddedRun } from "../../runtime/src/agents/pi-embedded-runner/runs.js";
import { invalidateSandboxCache } from "../../runtime/src/agents/sandbox/sandboxed-agents.js";
import { carryShareMemberWordsOver, followShareMemberWords } from "../../runtime/src/agents/share-member-turn.js";
import { deleteVaultItem } from "../../runtime/src/agents/tools/oc-vault-tool.delete.js";
import { createOcVaultTool } from "../../runtime/src/agents/tools/oc-vault-tool.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../../runtime/src/agents/turn-origin.js";
import { createVaultAgentContext, createVaultOperatorContext } from "../../runtime/src/vault/access.js";
import { StaticVaultKeyProvider } from "../../runtime/src/vault/key-provider.js";
import {
  closeVaultRuntimeForTests,
  getVaultService,
  setVaultRuntimeOptionsForTests,
} from "../../runtime/src/vault/runtime.js";
import { nameAgentsForTests, useAgentCardStoreForTests } from "../../runtime/test/helpers/agent-cards.js";

/**
 * `oc_vault` delete (`oc-vault-tool.delete.ts`) against a real Vault, real confirm tokens and the real policy: who may
 * delete, what the confirm names, and what the audit keeps. The turn rules are given per test (`dependencies.delete`),
 * except one outside turn judged by the real inside rule.
 */

type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean };

function payload(result: unknown): Record<string, any> {
  return JSON.parse((result as ToolResult).content[0]?.text ?? "{}") as Record<string, any>;
}

function tokenOf(message: string): string {
  const token = /confirm: "(confirm-[^"]+)"/.exec(message)?.[1];
  if (!token) {
    throw new Error(`no token in: ${message}`);
  }
  return token;
}

const PROJECTS: Record<string, string> = { "project-a": "“Garden”", "project-b": "“Workshop”" };

describe("oc_vault delete", () => {
  useAgentCardStoreForTests();
  let root: string;
  let previousConfigPath: string | undefined;
  let config: Record<string, unknown>;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-agent-delete-"));
    previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    process.env.PLAYER_ONE_CONFIG_PATH = path.join(root, "1p.json");
    config = {
      agents: {
        list: [
          { id: "main", name: "Alice", default: true, tools: { alsoAllow: ["oc_vault"] } },
          { id: "worker-a", name: "Ada", tools: { alsoAllow: ["oc_vault"] } },
          { id: "worker-b", name: "Bob", tools: { alsoAllow: ["oc_vault"] } },
        ],
      },
    };
    fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify(config));
    nameAgentsForTests({ main: "Alice", "worker-a": "Ada", "worker-b": "Bob" });
    invalidateSandboxCache();
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 17) },
        protection: "memory",
      }),
    });
    clearConfirmTokensForTest();
    notices.length = 0;
  });

  afterEach(() => {
    closeVaultRuntimeForTests();
    clearConfirmTokensForTest();
    resetRunTurnOriginsForTest();
    invalidateSandboxCache();
    if (previousConfigPath === undefined) {
      delete process.env.PLAYER_ONE_CONFIG_PATH;
    } else {
      process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  type Turn = { operatorsOwn?: boolean; outside?: boolean; projectId?: string; runId?: string; sandboxed?: boolean };

  function context(agentId: string, turn: Turn = {}) {
    return {
      agentId,
      sessionKey: `agent:${agentId}:main`,
      workspaceDir: root,
      projectId: turn.projectId ?? "project-a",
      runId: turn.runId ?? `run-${agentId}`,
      ...(turn.sandboxed ? { sandboxed: true } : {}),
      config: config as any,
    };
  }

  function tool(agentId: string, turn: Turn = {}) {
    const built = createOcVaultTool(context(agentId, turn), {
      delete: {
        turnDenial: () => (turn.outside ? "channel-stranger" : undefined),
        operatorsOwnTurn: () => turn.operatorsOwn === true,
        projectName: (id) => PROJECTS[id] ?? `project ${id}`,
      },
    });
    if (!built) {
      throw new Error("oc_vault not built");
    }
    return built;
  }

  async function make(agentId: string, title: string, projectId = "project-a") {
    const created = payload(
      await tool(agentId, { projectId }).execute("make", {
        action: "generate",
        name: title.replace(/\s+/g, "-"),
        title,
      }),
    );
    expect(created).toMatchObject({ ok: true, status: "created" });
    return created.ref as { source: "vault"; provider: "player-one"; id: string };
  }

  async function exists(id: string): Promise<boolean> {
    const service = await getVaultService();
    const items = await service.listItems(
      createVaultOperatorContext({ senderIsOwner: true, operatorUi: true }, { consumer: "test", purpose: "check" }),
    );
    return items.some((item) => item.id === id);
  }

  async function deleteAudit(id: string) {
    const service = await getVaultService();
    const audit = await service.listAudit(
      createVaultOperatorContext({ senderIsOwner: true, operatorUi: true }, { consumer: "test", purpose: "check" }),
    );
    return audit.filter((row) => row.itemId === id && row.action === "delete");
  }

  it("deletes an item the agent made, after a confirm that names it and its access, and audits the reason", async () => {
    const ref = await make("worker-a", "Temp probe key");
    const asker = tool("worker-a");

    const first = payload(await asker.execute("del-1", { action: "delete", ref }));
    expect(first).toMatchObject({ ok: false, error: "confirm_required", stillUsedBy: [] });
    expect(first.message).toContain(`the Vault item “Temp probe key” (${ref.id})`);
    expect(first.message).toContain("Nothing is using it");
    expect(first.message).toContain("Ada in “Garden” may find, use, change, share and delete it");
    expect(first.message).not.toContain("operator's own request");
    expect(first.access).toEqual(["Ada in “Garden” may find, use, change, share and delete it"]);
    expect(await exists(ref.id)).toBe(true);

    const done = payload(
      await asker.execute("del-2", {
        action: "delete",
        ref,
        confirm: tokenOf(first.message),
        reason: "Frank approved\nclearing the temp test keys",
      }),
    );
    expect(done).toMatchObject({ ok: true, status: "deleted", forced: false });
    expect(await exists(ref.id)).toBe(false);
    const audit = await deleteAudit(ref.id);
    expect(audit).toEqual([
      expect.objectContaining({
        outcome: "allowed",
        principalId: "worker-a",
        detailCode: "Frank approved clearing the temp test keys",
      }),
    ]);
    expect(notices).toEqual([
      expect.objectContaining({ sessionKey: "agent:worker-a:main", text: expect.stringContaining("Temp probe key") }),
    ]);
  });

  it("asks for a reason and keeps the token when none is sent", async () => {
    const ref = await make("worker-a", "Temp probe key");
    const asker = tool("worker-a");
    const first = payload(await asker.execute("del-1", { action: "delete", ref }));
    const token = tokenOf(first.message);

    const noReason = payload(await asker.execute("del-2", { action: "delete", ref, confirm: token }));
    expect(noReason).toMatchObject({ ok: false, error: "confirm_reason_required" });
    expect(await exists(ref.id)).toBe(true);

    const done = payload(await asker.execute("del-3", { action: "delete", ref, confirm: token, reason: "temp key" }));
    expect(done).toMatchObject({ ok: true, status: "deleted" });
  });

  it("names a use that still holds the item, forces past it, and marks the audit forced", async () => {
    const ref = await make("worker-a", "Temp probe key");
    const service = await getVaultService();
    await service.requestUse(
      createVaultAgentContext(context("worker-a"), { consumer: "player-one-use", purpose: "probe" }),
      { itemId: ref.id, policy: { protocol: "command" } },
    );
    const asker = tool("worker-a");

    const first = payload(await asker.execute("del-1", { action: "delete", ref }));
    expect(first.stillUsedBy).toEqual([expect.stringMatching(/^an open use of it, which lapses by itself by /)]);
    expect(first.message).toContain("What still uses it, which stops working: an open use of it");

    const done = payload(
      await asker.execute("del-2", { action: "delete", ref, confirm: tokenOf(first.message), reason: "temp key" }),
    );
    expect(done).toMatchObject({ ok: true, status: "deleted", forced: true });
    expect(await exists(ref.id)).toBe(false);
    expect((await deleteAudit(ref.id))[0]).toMatchObject({ detailCode: "forced: temp key" });
  });

  it("keeps the audit reason to one line of at most 300 characters, prefix included", async () => {
    const ref = await make("worker-a", "Temp probe key");
    const service = await getVaultService();
    await service.requestUse(
      createVaultAgentContext(context("worker-a"), { consumer: "player-one-use", purpose: "probe" }),
      { itemId: ref.id, policy: { protocol: "command" } },
    );
    const asker = tool("worker-a");
    const first = payload(await asker.execute("del-1", { action: "delete", ref }));
    await asker.execute("del-2", {
      action: "delete",
      ref,
      confirm: tokenOf(first.message),
      reason: `${"x".repeat(150)}\u0007\r\n${"y".repeat(400)}`,
    });
    const detail = (await deleteAudit(ref.id))[0]?.detailCode ?? "";
    expect(detail.startsWith(`forced: ${"x".repeat(150)} y`)).toBe(true);
    expect(detail.length).toBeLessThanOrEqual(300);
    expect(detail).not.toMatch(/\p{Cc}/u);
  });

  it("bounds a reason given to the Vault's delete directly, not only through the confirm", async () => {
    const ref = await make("worker-a", "Temp probe key");
    const service = await getVaultService();
    await service.deleteItem(
      createVaultOperatorContext({ senderIsOwner: true, operatorUi: true }, { consumer: "test", purpose: "delete" }),
      ref.id,
      { reason: `one\r\ntwo\u2028three\u202efour\u0000five ${"z".repeat(400)}` },
    );
    const detail = (await deleteAudit(ref.id))[0]?.detailCode ?? "";
    expect(detail.startsWith("one two three four five z")).toBe(true);
    expect(detail.length).toBeLessThanOrEqual(300);
    expect(detail).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  });

  it("asks again when the item's access changed after the confirm", async () => {
    const ref = await make("worker-a", "Temp probe key");
    const asker = tool("worker-a");
    const first = payload(await asker.execute("del-1", { action: "delete", ref }));

    const service = await getVaultService();
    await service.grantItem(createVaultAgentContext(context("worker-a"), { consumer: "oc_vault", purpose: "share" }), {
      itemId: ref.id,
      principalType: "agent",
      principalId: "worker-b",
      actions: ["discover", "use"],
    });

    const again = payload(
      await asker.execute("del-2", { action: "delete", ref, confirm: tokenOf(first.message), reason: "temp key" }),
    );
    expect(again).toMatchObject({ ok: false, error: "confirm_required" });
    expect(again.message).toContain("who has access to it changed since that token was issued");
    expect(again.message).toContain("Bob in “Garden” may find and use it");
    expect(await exists(ref.id)).toBe(true);
  });

  it("does not take a token shown for one item on another", async () => {
    const first = await make("worker-a", "Temp probe key");
    const second = await make("worker-a", "Second probe key");
    const asker = tool("worker-a");
    const shown = payload(await asker.execute("del-1", { action: "delete", ref: first }));

    const other = payload(
      await asker.execute("del-2", { action: "delete", ref: second, confirm: tokenOf(shown.message), reason: "x" }),
    );
    expect(other).toMatchObject({ ok: false, error: "confirm_required" });
    expect(other.message).toContain("that token was issued for a different call");
    expect(await exists(second.id)).toBe(true);
  });

  it("refuses another agent's item off the operator's own turn", async () => {
    const ref = await make("worker-a", "Temp probe key");
    const result = payload(await tool("worker-b").execute("del-1", { action: "delete", ref }));
    expect(result).toMatchObject({ ok: false, error: "access_denied", reason: "not_yours" });
    expect(result.message).toContain("Nothing was deleted.");
    expect(await exists(ref.id)).toBe(true);
  });

  it("refuses Main another agent's item off the operator's own turn: its standing rights are unchanged", async () => {
    const ref = await make("worker-a", "Temp probe key");
    const result = payload(await tool("main").execute("del-1", { action: "delete", ref }));
    expect(result).toMatchObject({ ok: false, error: "access_denied", reason: "not_yours" });
    expect(await exists(ref.id)).toBe(true);
  });

  it("deletes another agent's item on the operator's own turn, saying it acts on the operator's request", async () => {
    const ref = await make("worker-a", "Temp probe key");
    const asker = tool("worker-b", { operatorsOwn: true });

    const first = payload(await asker.execute("del-1", { action: "delete", ref }));
    expect(first).toMatchObject({ ok: false, error: "confirm_required" });
    expect(first.message).toContain(
      `the Vault item “Temp probe key” (${ref.id}), as the operator's own request in this chat`,
    );
    const done = payload(
      await asker.execute("del-2", { action: "delete", ref, confirm: tokenOf(first.message), reason: "asked to" }),
    );
    expect(done).toMatchObject({ ok: true, status: "deleted" });
    expect(await exists(ref.id)).toBe(false);
    // The audit names the agent that did it, not the operator.
    expect(await deleteAudit(ref.id)).toEqual([
      expect.objectContaining({ principalType: "agent", principalId: "worker-b", detailCode: "asked to" }),
    ]);
  });

  it("uses the agent's own right on the operator's turn when it has one, and says nothing of the operator", async () => {
    const ref = await make("worker-a", "Temp probe key");
    const first = payload(await tool("worker-a", { operatorsOwn: true }).execute("del-1", { action: "delete", ref }));
    expect(first).toMatchObject({ ok: false, error: "confirm_required" });
    expect(first.message).not.toContain("operator's own request");
  });

  // A migrated legacy item: the store records Main as its creator and gives Main the creator's grant, delete included
  // (the pre-ACL backfill), but no agent made it (D-1216 (b)).
  async function migratedLegacyItem(title: string) {
    const service = await getVaultService();
    const item = await service.createItem(
      createVaultOperatorContext(
        { senderIsOwner: true, operatorUi: true, projectId: "project-a" },
        { consumer: "migration", purpose: "migrate" },
      ),
      {
        metadata: {
          kind: "api-key",
          title,
          tags: [],
          aliases: ["EXAMPLE_PROVIDER_API_KEY"],
          provenance: { sourceType: "process-env", sourceId: "EXAMPLE_PROVIDER_API_KEY" },
        },
        material: Buffer.from("example-provider-key-value"),
        creator: { principalType: "agent", principalId: "main", projectId: "project-a" },
      },
    );
    return { source: "vault" as const, provider: "player-one" as const, id: item.id };
  }

  it("refuses Main a migrated item it is only the recorded creator of, off the operator's own turn", async () => {
    const ref = await migratedLegacyItem("Provider key (migrated)");
    const result = payload(await tool("main").execute("del-1", { action: "delete", ref }));
    expect(result).toMatchObject({ ok: false, error: "access_denied", reason: "not_yours" });
    expect(await exists(ref.id)).toBe(true);
  });

  it("deletes a migrated item on the operator's own turn, as the operator's request", async () => {
    const ref = await migratedLegacyItem("Provider key (migrated)");
    const asker = tool("main", { operatorsOwn: true });
    const first = payload(await asker.execute("del-1", { action: "delete", ref }));
    expect(first.message).toContain(
      `the Vault item “Provider key (migrated)” (${ref.id}), as the operator's own request in this chat`,
    );
    const done = payload(
      await asker.execute("del-2", { action: "delete", ref, confirm: tokenOf(first.message), reason: "retired key" }),
    );
    expect(done).toMatchObject({ ok: true, status: "deleted" });
    expect(await exists(ref.id)).toBe(false);
  });

  it("refuses an agent given owner access to another agent's item, off the operator's own turn", async () => {
    const ref = await make("worker-a", "Temp probe key");
    const service = await getVaultService();
    await service.grantItem(createVaultAgentContext(context("worker-a"), { consumer: "oc_vault", purpose: "share" }), {
      itemId: ref.id,
      principalType: "agent",
      principalId: "worker-b",
      actions: ["discover", "use", "manage", "share", "delete"],
    });
    const result = payload(await tool("worker-b").execute("del-1", { action: "delete", ref }));
    expect(result).toMatchObject({ ok: false, error: "access_denied", reason: "not_yours" });
    expect(await exists(ref.id)).toBe(true);
  });

  it("refuses another project's item even on the operator's own turn", async () => {
    const ref = await make("worker-a", "Workshop key", "project-b");
    const result = payload(await tool("worker-b", { operatorsOwn: true }).execute("del-1", { action: "delete", ref }));
    expect(result).toMatchObject({ ok: false, error: "access_denied", reason: "other_project" });
    expect(await exists(ref.id)).toBe(true);
  });

  it("refuses an outside turn, even for the agent's own item", async () => {
    const ref = await make("worker-a", "Temp probe key");
    const result = payload(await tool("worker-a", { outside: true }).execute("del-1", { action: "delete", ref }));
    expect(result).toMatchObject({ ok: false, error: "access_denied", reason: "owner_only" });
    expect(result.message).toContain("somebody on a channel who is not the operator");
    expect(await exists(ref.id)).toBe(true);
  });

  it("refuses an outside turn by the real inside rule: a webhook's run", async () => {
    const ref = await make("worker-a", "Temp probe key");
    const release = holdRunTurnOrigin("run-hook", { origin: "hook", passedOn: false }, "agent:worker-a:main");
    try {
      const real = createOcVaultTool({ ...context("worker-a"), runId: "run-hook" });
      const result = payload(await real?.execute("del-1", { action: "delete", ref }));
      expect(result).toMatchObject({ ok: false, error: "access_denied", reason: "owner_only" });
      expect(result.message).toContain("came in from outside this installation");
    } finally {
      release();
    }
    expect(await exists(ref.id)).toBe(true);
  });

  it("deletes nothing in a turn a share member's words have joined, and does in the next one", async () => {
    const own = await make("worker-a", "Temp probe key");
    const named = await make("worker-b", "Other key");
    const turnRuns = (turnStartId: string) => setActiveEmbeddedRun("sid-vault", { turnStartId } as never);
    const asks = (ref: typeof own) =>
      createOcVaultTool(
        { ...context("worker-a"), sessionId: "sid-vault" },
        { delete: { turnDenial: () => undefined, operatorsOwnTurn: () => true } },
      )?.execute("del-1", { action: "delete", ref });
    try {
      turnRuns("turn-1");
      expect(payload(await asks(own))).toMatchObject({ error: "confirm_required" });
      const words = followShareMemberWords("sid-vault");
      words.queued();
      words.read();
      for (const ref of [own, named]) {
        const result = payload(await asks(ref));
        expect(result).toMatchObject({ ok: false, error: "access_denied", reason: "share_member_in_turn" });
        for (const said of ["Nothing was deleted.", "Tell the operator now", "next message", "on the Vault page"]) {
          expect(result.message).toContain(said);
        }
        expect(await exists(ref.id)).toBe(true);
      }
      turnRuns("turn-2");
      expect(payload(await asks(named))).toMatchObject({ error: "confirm_required" });
    } finally {
      activeRuns.resetActiveEmbeddedRuns();
    }
  });

  it("deletes in a turn a share's wake starts as in any other turn of the operator's", async () => {
    const ref = await make("worker-a", "Temp probe key");
    const vault = createOcVaultTool(
      { ...context("worker-a"), sessionId: "sid-vault" },
      { delete: { turnDenial: () => undefined, operatorsOwnTurn: () => true } },
    );
    try {
      carryShareMemberWordsOver({ turnStartId: "turn-wake", inputSystemEntry: { type: "share-wake" } });
      setActiveEmbeddedRun("sid-vault", { turnStartId: "turn-wake" } as never);
      const result = payload(await vault?.execute("del-1", { action: "delete", ref }));
      expect(result).toMatchObject({ error: "confirm_required" });
    } finally {
      activeRuns.resetActiveEmbeddedRuns();
    }
  });

  it("refuses a call with no turn", async () => {
    const ref = await make("worker-a", "Temp probe key");
    // The turn rules pass, so only the missing run stops it.
    const bare = createOcVaultTool(
      { ...context("worker-a"), runId: undefined },
      { delete: { turnDenial: () => undefined, operatorsOwnTurn: () => true } },
    );
    const result = payload(await bare?.execute("del-1", { action: "delete", ref }));
    expect(result).toMatchObject({ ok: false, error: "access_denied", reason: "owner_only" });
    expect(await exists(ref.id)).toBe(true);
  });

  it("refuses a coding harness in the delete itself, not only in the harness's own form of the tool", async () => {
    const ref = await make("worker-a", "Temp probe key");
    const result = payload(
      await deleteVaultItem(
        { action: "delete", ref },
        { ...context("worker-a"), harness: { recipientId: "claude" } },
        { turnDenial: () => undefined, operatorsOwnTurn: () => true },
      ),
    );
    expect(result).toMatchObject({ ok: false, error: "access_denied", reason: "not_for_a_harness" });
    expect(await exists(ref.id)).toBe(true);
  });

  it("refuses a sandboxed agent", async () => {
    const ref = await make("worker-a", "Temp probe key");
    const result = payload(await tool("worker-a", { sandboxed: true }).execute("del-1", { action: "delete", ref }));
    expect(result).toMatchObject({ ok: false, error: "access_denied", reason: "sandboxed_agent" });
    expect(await exists(ref.id)).toBe(true);
  });
});

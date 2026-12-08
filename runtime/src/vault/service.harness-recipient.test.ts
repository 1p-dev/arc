import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createVaultHarnessContext, resolveVaultHarnessId, validateVaultAccessRequestIdentities } from "./access.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { authorizeVaultAction } from "./policy.js";
import { VaultAccessDeniedError, VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import { isVaultReadAudit, type VaultAccessRequest, type VaultAuthorizationContext, type VaultGrant } from "./types.js";

/**
 * A coding harness is a Vault recipient of its own (Frank, 2026-11-17: "harness
 * keys good"): the grant's id is the harness, so an agent that shares its name
 * shares nothing, and the grant carries a file's worth of rights, no more.
 */

const mainContext = (): VaultAuthorizationContext => ({
  principalType: "agent",
  principalId: "main",
  agentId: "main",
  projectId: "project-a",
  sessionKey: "main-session",
  runtimeIdentity: "uid:gateway",
  consumer: "agent-tool",
  purpose: "vault management",
  mainAgent: true,
});

const operatorContext = (): VaultAuthorizationContext => ({
  principalType: "operator",
  principalId: "operator-ui",
  projectId: "project-a",
  consumer: "vault-ui",
  purpose: "operator vault management",
  operator: true,
});

const workerContext = (overrides: Partial<VaultAuthorizationContext> = {}): VaultAuthorizationContext => ({
  principalType: "agent",
  principalId: "worker-a",
  agentId: "worker-a",
  projectId: "project-a",
  sessionKey: "worker-session",
  runtimeIdentity: "uid:22001",
  consumer: "agent-tool",
  purpose: "request access",
  ...overrides,
});

const harnessContext = (overrides: Partial<Parameters<typeof createVaultHarnessContext>[0]> = {}) =>
  createVaultHarnessContext({
    harnessId: "claude",
    sessionKey: "agent:claude:acp:one",
    projectId: "project-a",
    runtimeIdentity: "uid:22001",
    consumer: "harness-key-file",
    purpose: "a key file for one harness turn",
    ...overrides,
  });

const grant = (overrides: Partial<VaultGrant>): VaultGrant => ({
  id: "grant-a",
  itemId: "item-a",
  principalType: "harness",
  principalId: "claude",
  projectId: "project-a",
  effect: "allow",
  actions: ["discover", "use"],
  createdBy: { principalType: "operator", principalId: "operator-ui" },
  createdAt: 1,
  ...overrides,
});

describe("vault policy: a harness is its own recipient", () => {
  it("matches only a harness context with the same id", () => {
    const grants = [grant({})];
    expect(authorizeVaultAction(grants, "use", harnessContext())).toBe(true);
    expect(authorizeVaultAction(grants, "discover", harnessContext())).toBe(true);
    expect(authorizeVaultAction(grants, "use", harnessContext({ harnessId: "codex" }))).toBe(false);
  });

  it("does not let an agent named like the harness use its grant", () => {
    const agentClaude = workerContext({ principalId: "claude", agentId: "claude" });
    expect(authorizeVaultAction([grant({})], "use", agentClaude)).toBe(false);
    expect(authorizeVaultAction([grant({})], "discover", agentClaude)).toBe(false);
  });

  it("does not let the harness use what is shared to its project or to every trusted agent", () => {
    const projectWide = grant({ principalType: "project", principalId: "project-a" });
    const trusted = grant({ principalType: "trusted-agents", principalId: undefined, projectId: undefined });
    const main = grant({ principalType: "main-agent", principalId: undefined });
    expect(authorizeVaultAction([projectWide, trusted, main], "use", harnessContext())).toBe(false);
  });

  it("keeps the grant to its project, and lets a deny beat it", () => {
    expect(authorizeVaultAction([grant({})], "use", harnessContext({ projectId: "project-b" }))).toBe(false);
    const deny = grant({ id: "grant-b", effect: "deny" });
    expect(authorizeVaultAction([grant({}), deny], "use", harnessContext())).toBe(false);
  });

  it("is handed a file and nothing else, whatever the grant says", () => {
    const everything = grant({ actions: ["discover", "use", "read", "manage", "share", "delete"] });
    for (const action of ["read", "manage", "share", "delete"] as const) {
      expect(authorizeVaultAction([everything], action, harnessContext())).toBe(false);
    }
  });
});

describe("a harness recipient in the Vault service", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-harness-recipient-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 7) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store });
    await service.initialize();
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // The operator's own item: Main, the asker in these tests, holds nothing on it.
  async function newItem(title = "Deploy token") {
    return await service.createItem(operatorContext(), {
      metadata: { kind: "api-key", title, tags: [], aliases: [] },
      material: Buffer.from("harness-file-secret"),
    });
  }

  const harnessTarget = { principalType: "harness" as const, principalId: "claude", projectId: "project-a" };

  it("takes a request for a harness, and the approved grant is the harness's alone", async () => {
    const item = await newItem();
    // Nobody holds anything on it to begin with: its creator's own grants and the project's are removed.
    for (const existing of store.listGrants(item.id)) {
      await service.revokeGrant(operatorContext(), existing.id);
    }
    const requested = await service.requestAccess(mainContext(), {
      itemId: item.id,
      target: harnessTarget,
      actions: ["discover", "use"],
      reason: "the release needs it",
    });
    if (requested.status !== "pending") {
      throw new Error("Expected a pending request");
    }
    expect(requested.request.target).toEqual(harnessTarget);

    const approved = await service.decideAccessRequest(operatorContext(), requested.request.id, {
      decision: "approve",
    });
    expect(store.getGrant(approved.grantId!)).toMatchObject({ ...harnessTarget, effect: "allow" });

    await expect(service.checkItemAccess(harnessContext(), { itemId: item.id, mode: "use" })).resolves.toMatchObject({
      allowed: true,
    });
    // The asker and an agent named like the harness hold nothing.
    await expect(service.checkItemAccess(mainContext(), { itemId: item.id, mode: "use" })).resolves.toMatchObject({
      allowed: false,
    });
    expect(store.listGrants(item.id).filter((entry) => entry.principalType === "agent")).toEqual([]);
    const agentClaude = workerContext({ principalId: "claude", agentId: "claude" });
    await expect(service.checkItemAccess(agentClaude, { itemId: item.id, mode: "use" })).rejects.toBeInstanceOf(
      VaultAccessDeniedError,
    );
  });

  // Security review of arc/ha-int, L15: an agent made later under a deleted harness agent's id inherits nothing.
  it("forgets every grant to a deleted harness agent, and no other recipient's", async () => {
    const item = await newItem();
    const other = await newItem("Other token");
    for (const id of [item.id, other.id]) {
      for (const existing of store.listGrants(id)) {
        await service.revokeGrant(operatorContext(), existing.id);
      }
    }
    const robin = { ...harnessTarget, principalId: "robin" };
    await service.grantItem(operatorContext(), {
      itemId: item.id,
      ...robin,
      actions: ["discover", "use"],
    });
    await service.grantItem(operatorContext(), {
      itemId: other.id,
      ...robin,
      actions: ["discover"],
    });
    await service.grantItem(operatorContext(), {
      itemId: item.id,
      ...harnessTarget,
      actions: ["discover", "use"],
    });

    expect(await service.forgetHarnessRecipient(" Robin ")).toBe(2);

    expect(store.listGrantsForPrincipal("harness", "robin")).toEqual([]);
    expect(store.listGrantsForPrincipal("harness", "claude")).toHaveLength(1);
    expect(store.listGrants(other.id).filter((entry) => entry.principalId === "robin")).toEqual([]);
    expect(await service.forgetHarnessRecipient("robin")).toBe(0);
  });

  it("hands a harness agent's MCP server a value only for an item it holds use on, as itself", async () => {
    const item = await newItem();
    for (const existing of store.listGrants(item.id)) {
      await service.revokeGrant(operatorContext(), existing.id);
    }
    // Not yet granted: refused, and refused to an agent context whatever it holds.
    await expect(service.resolveForHarnessMcp(harnessContext(), item.id)).rejects.toBeInstanceOf(
      VaultAccessDeniedError,
    );
    await service.grantItem(operatorContext(), { itemId: item.id, ...harnessTarget, actions: ["discover", "use"] });

    const value = await service.resolveForHarnessMcp(harnessContext(), item.id);
    expect(value.toString("utf8")).toBe("harness-file-secret");
    // Another harness agent on the same harness, and an agent of the same name, get nothing.
    await expect(service.resolveForHarnessMcp(harnessContext({ harnessId: "robin" }), item.id)).rejects.toBeInstanceOf(
      VaultAccessDeniedError,
    );
    await expect(service.resolveForHarnessMcp(mainContext(), item.id)).rejects.toBeInstanceOf(VaultAccessDeniedError);
    // One audit row per value handed over, a read kept as reads are.
    const rows = store.listAudit(1000).filter((row) => row.action === "harness_mcp_value" && row.itemId === item.id);
    expect(rows.map((row) => row.outcome)).toContain("allowed");
    expect(isVaultReadAudit("harness_mcp_value", "allowed")).toBe(true);
  });

  it("hands a backup unlock a value only for an agent or harness holding use, never an operator context", async () => {
    const item = await newItem();
    for (const existing of store.listGrants(item.id)) {
      await service.revokeGrant(operatorContext(), existing.id);
    }
    // Nobody holds use yet: the agent and the harness are refused.
    await expect(service.resolveForBackupUnlock(workerContext(), item.id)).rejects.toBeInstanceOf(
      VaultAccessDeniedError,
    );
    await expect(service.resolveForBackupUnlock(harnessContext(), item.id)).rejects.toBeInstanceOf(
      VaultAccessDeniedError,
    );
    // An operator context, or an agent's flagged as the operator, would pass the
    // policy before any grant is read: refused outright.
    await expect(service.resolveForBackupUnlock(operatorContext(), item.id)).rejects.toBeInstanceOf(
      VaultAccessDeniedError,
    );
    await expect(service.resolveForBackupUnlock(workerContext({ operator: true }), item.id)).rejects.toBeInstanceOf(
      VaultAccessDeniedError,
    );

    await service.grantItem(operatorContext(), {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      projectId: "project-a",
      actions: ["discover", "use"],
    });
    const value = await service.resolveForBackupUnlock(workerContext(), item.id);
    expect(value.toString("utf8")).toBe("harness-file-secret");
    // Another agent gets nothing from worker-a's grant.
    await expect(
      service.resolveForBackupUnlock(workerContext({ principalId: "worker-b", agentId: "worker-b" }), item.id),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
    const rows = store.listAudit(1000).filter((row) => row.action === "backup_unlock" && row.itemId === item.id);
    expect(rows.map((row) => row.outcome)).toContain("allowed");
    expect(rows.map((row) => row.outcome)).toContain("denied");
    expect(JSON.stringify(rows)).not.toContain("harness-file-secret");
    expect(isVaultReadAudit("backup_unlock", "allowed")).toBe(true);
  });

  it("mints backup unlock and move code items as operator-owned with zero grants, and audits under distinct actions", async () => {
    // Non-operator contexts are refused from minting or storing backup export codes.
    await expect(service.mintBackupPassphrase(workerContext(), { title: "Denied unlock" })).rejects.toBeInstanceOf(
      VaultAccessDeniedError,
    );
    await expect(
      service.mintBackupPassphrase(harnessContext(), { title: "Denied harness unlock" }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
    await expect(
      service.storeBackupMoveCode(workerContext(), {
        code: "player-one-move-1.denied",
        title: "Denied move",
        exportId: "exp-denied",
        expiresAt: Date.now() + 60_000,
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);

    const unlock = await service.mintBackupPassphrase(operatorContext(), {
      title: "host.example.com backup unlock code (2026-12-08)",
      description: "Unlock code for host.example.com backup.",
      projectId: "project-a",
      exportId: "exp-1",
    });
    const unlockValue = unlock.material.toString("utf8");
    unlock.material.fill(0);
    expect(unlockValue.length).toBe(32);
    expect(unlock.item.accessMode).toBe("operator-managed");
    expect(unlock.item.metadata.exposure).toBe("secure-only");
    expect(store.listGrants(unlock.item.id)).toEqual([]);
    expect(JSON.stringify(unlock.item.metadata)).not.toContain(unlockValue);

    const moveCodeSentinel = "player-one-move-1.SENTINEL_MOVE_CODE_42";
    const move = await service.storeBackupMoveCode(operatorContext(), {
      code: moveCodeSentinel,
      title: "host.example.com move code (2026-12-08)",
      description: "One-time move code for host.example.com.",
      projectId: "project-a",
      exportId: "exp-1",
      expiresAt: Date.now() + 3_600_000,
    });
    expect(move.item.accessMode).toBe("operator-managed");
    expect(move.item.metadata.exposure).toBe("secure-only");
    expect(store.listGrants(move.item.id)).toEqual([]);
    expect(JSON.stringify(move.item.metadata)).not.toContain(moveCodeSentinel);

    // Neither the calling agent, main agent, nor a harness can read or use either item.
    for (const id of [unlock.item.id, move.item.id]) {
      for (const ctx of [workerContext(), mainContext(), harnessContext()]) {
        await expect(service.resolveForBackupUnlock(ctx, id)).rejects.toBeInstanceOf(VaultAccessDeniedError);
        await expect(service.resolveForBackupMoveCode(ctx, id)).rejects.toBeInstanceOf(VaultAccessDeniedError);
      }
    }

    const audit = store.listAudit(1000);
    expect(
      audit.some(
        (row) =>
          row.action === "backup_export_passphrase" && row.itemId === unlock.item.id && row.outcome === "allowed",
      ),
    ).toBe(true);
    expect(
      audit.some(
        (row) => row.action === "backup_move_code_mint" && row.itemId === move.item.id && row.outcome === "allowed",
      ),
    ).toBe(true);
    expect(isVaultReadAudit("backup_export_passphrase", "allowed")).toBe(false);
    expect(isVaultReadAudit("backup_move_code_mint", "allowed")).toBe(false);
    expect(JSON.stringify(audit)).not.toContain(unlockValue);
    expect(JSON.stringify(audit)).not.toContain(moveCodeSentinel);
  });

  it("resolves a backup move code only for an agent or harness holding use, never an operator context", async () => {
    const moveCodeSentinel = "player-one-move-1.RESOLVE_MOVE_CODE_99";
    const stored = await service.storeBackupMoveCode(operatorContext(), {
      code: moveCodeSentinel,
      title: "host.example.com move code (2026-12-08)",
      projectId: "project-a",
      exportId: "exp-2",
      expiresAt: Date.now() + 3_600_000,
    });
    // Without a grant, agent and harness are refused; operator contexts are always refused.
    await expect(service.resolveForBackupMoveCode(workerContext(), stored.item.id)).rejects.toBeInstanceOf(
      VaultAccessDeniedError,
    );
    await expect(service.resolveForBackupMoveCode(harnessContext(), stored.item.id)).rejects.toBeInstanceOf(
      VaultAccessDeniedError,
    );
    await expect(service.resolveForBackupMoveCode(operatorContext(), stored.item.id)).rejects.toBeInstanceOf(
      VaultAccessDeniedError,
    );
    await expect(
      service.resolveForBackupMoveCode(workerContext({ operator: true }), stored.item.id),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);

    // Grant `use` to worker-a: worker-a resolves it, worker-b stays refused, audit records backup_move_code.
    await service.grantItem(operatorContext(), {
      itemId: stored.item.id,
      principalType: "agent",
      principalId: "worker-a",
      projectId: "project-a",
      actions: ["discover", "use"],
    });
    const resolved = await service.resolveForBackupMoveCode(workerContext(), stored.item.id);
    expect(resolved.toString("utf8")).toBe(moveCodeSentinel);
    resolved.fill(0);
    await expect(
      service.resolveForBackupMoveCode(workerContext({ principalId: "worker-b", agentId: "worker-b" }), stored.item.id),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);

    const rows = store
      .listAudit(1000)
      .filter((row) => row.action === "backup_move_code" && row.itemId === stored.item.id);
    expect(rows.map((row) => row.outcome)).toContain("allowed");
    expect(rows.map((row) => row.outcome)).toContain("denied");
    expect(JSON.stringify(rows)).not.toContain(moveCodeSentinel);
    expect(isVaultReadAudit("backup_move_code", "allowed")).toBe(true);
  });

  it("reveals only live minted backup codes to the operator, locks backup provenance across create/edit/replace/restore, and blocks every agent/harness read path", async () => {
    const unlock = await service.mintBackupPassphrase(operatorContext(), {
      title: "host.example.com backup unlock code (2026-12-08)",
      description: "Unlock code for host.example.com backup.",
      projectId: "project-a",
      exportId: "exp-reveal-1",
    });
    const unlockValue = unlock.material.toString("utf8");
    unlock.material.fill(0);

    const moveCodeSentinel = "player-one-move-1.REVEAL_LIVE_MOVE_CODE_77";
    const move = await service.storeBackupMoveCode(operatorContext(), {
      code: moveCodeSentinel,
      title: "host.example.com move code (2026-12-08)",
      description: "One-time move code for host.example.com (valid 1 hour).",
      projectId: "project-a",
      exportId: "exp-reveal-1",
      expiresAt: Date.now() + 3_600_000,
    });

    const expiredMove = await service.storeBackupMoveCode(operatorContext(), {
      code: "player-one-move-1.REVEAL_EXPIRED_MOVE_CODE_88",
      title: "host.example.com move code expired (2026-12-08)",
      projectId: "project-a",
      exportId: "exp-reveal-expired",
      expiresAt: Date.now() - 1000,
    });

    // Both minted values remain masked by listMaskableSecrets().
    const maskable = await service.listMaskableSecrets();
    const allMaskedValues = maskable.flatMap((entry) => entry.values);
    expect(allMaskedValues).toContain(unlockValue);
    expect(allMaskedValues).toContain(moveCodeSentinel);

    // Operator can read both live backup codes through readBackupCodeForOperator, audited forever with zero value in audit.
    const revealedUnlock = await service.readBackupCodeForOperator(operatorContext(), unlock.item.id);
    expect(revealedUnlock.toString("utf8")).toBe(unlockValue);
    revealedUnlock.fill(0);
    const revealedMove = await service.readBackupCodeForOperator(operatorContext(), move.item.id);
    expect(revealedMove.toString("utf8")).toBe(moveCodeSentinel);
    revealedMove.fill(0);

    // Expired move code is refused (`expired`).
    await expect(service.readBackupCodeForOperator(operatorContext(), expiredMove.item.id)).rejects.toMatchObject({
      reason: "expired",
    });

    // Non-operator contexts (agent, main agent, harness, integration) are always refused (`operator_required`).
    const integrationCtx: VaultAuthorizationContext = {
      principalType: "integration",
      principalId: "backup",
      consumer: "test-integration",
      purpose: "test denied",
    };
    for (const ctx of [workerContext(), mainContext(), harnessContext(), integrationCtx]) {
      await expect(service.readBackupCodeForOperator(ctx, unlock.item.id)).rejects.toMatchObject({
        reason: "operator_required",
      });
    }

    // Agent oc_vault read, access_request with read, operator grant with read, manage grant adding read, and harness file use are all refused/closed.
    for (const id of [unlock.item.id, move.item.id]) {
      expect(store.listGrants(id)).toEqual([]);
      await expect(service.getItem(mainContext(), { itemId: id, mode: "read" })).rejects.toBeInstanceOf(
        VaultAccessDeniedError,
      );
      await expect(
        service.requestAccess(mainContext(), {
          itemId: id,
          target: { principalType: "agent", principalId: "main", projectId: "project-a" },
          actions: ["discover", "read"],
        }),
      ).rejects.toThrow(/read grant|secure-note/iu);
      await expect(
        service.grantItem(operatorContext(), {
          itemId: id,
          principalType: "agent",
          principalId: "main",
          projectId: "project-a",
          actions: ["discover", "read"],
        }),
      ).rejects.toThrow(/read grant|secure-note/iu);
      await expect(service.resolveForRemoteHarnessKeyFile(harnessContext(), id)).rejects.toBeInstanceOf(
        VaultAccessDeniedError,
      );
    }

    // Granting `manage` to an agent on a backup code never auto-adds `read`.
    const manageGrant = await service.grantItem(operatorContext(), {
      itemId: unlock.item.id,
      principalType: "agent",
      principalId: "worker-a",
      projectId: "project-a",
      actions: ["discover", "manage"],
    });
    expect(manageGrant.actions).not.toContain("read");
    await service.revokeGrant(operatorContext(), manageGrant.id);

    // Non-backup Vault items (ordinary password, secret-text, api-key, secure-note) are refused (`not_backup_code`).
    for (const kind of ["password", "secret-text", "api-key", "secure-note"] as const) {
      const ordinary = await service.createItem(operatorContext(), {
        metadata: { kind, title: `Ordinary ${kind}`, tags: ["backup-unlock-code"], aliases: [] },
        material: Buffer.from(`ordinary-${kind}-secret`),
      });
      await expect(service.readBackupCodeForOperator(operatorContext(), ordinary.id)).rejects.toMatchObject({
        reason: "not_backup_code",
      });
    }

    // No item can reach backup-export or backup-move provenance after mint: create, updateItemMetadata, replaceItem, and importItemFromBackup.
    for (const sourceType of ["backup-export", "backup-move"] as const) {
      await expect(
        service.createItem(operatorContext(), {
          metadata: {
            kind: "password",
            title: "Forged backup code",
            tags: ["backup-unlock-code", "backup-move-code"],
            aliases: [],
            provenance: { sourceType },
          },
          material: Buffer.from("forged-secret"),
        }),
      ).rejects.toMatchObject({ reason: "provenance_source_fixed" });

      const ordinary = await service.createItem(operatorContext(), {
        metadata: { kind: "password", title: `Ordinary before ${sourceType}`, tags: [], aliases: [] },
        material: Buffer.from("ordinary-secret"),
      });
      await expect(
        service.updateItemMetadata(operatorContext(), ordinary.id, {
          ...ordinary.metadata,
          tags: ["backup-unlock-code", "backup-move-code"],
          provenance: { sourceType },
        }),
      ).rejects.toMatchObject({ reason: "provenance_source_fixed" });
      await expect(
        service.replaceItem(operatorContext(), ordinary.id, {
          metadata: {
            ...ordinary.metadata,
            tags: ["backup-unlock-code", "backup-move-code"],
            provenance: { sourceType },
          },
          material: Buffer.from("replaced-secret"),
        }),
      ).rejects.toMatchObject({ reason: "provenance_source_fixed" });
      await expect(
        service.updateItemMetadataIfVersion(operatorContext(), ordinary.id, ordinary.currentVersion, {
          ...ordinary.metadata,
          tags: ["backup-unlock-code", "backup-move-code"],
          provenance: { sourceType },
        }),
      ).rejects.toMatchObject({ reason: "provenance_source_fixed" });

      // Crafted backup archive import carrying backup-export / backup-move provenance has it stripped so it cannot be revealed.
      const imported = await service.importItemFromBackup(operatorContext(), {
        id: `archive-${sourceType}-1`,
        metadata: {
          kind: "password",
          title: "Crafted archive item",
          tags: ["backup-unlock-code", "backup-move-code"],
          aliases: [],
          provenance: { sourceType, sourceId: "crafted-export" },
        },
        material: Buffer.from("crafted-archive-secret"),
        status: "active",
        grants: [],
        projectId: "project-a",
        accessMode: "operator-managed",
        creator: { principalType: "operator", principalId: "operator-ui" },
      });
      expect(imported.status).toBe("imported");
      if (imported.status === "imported") {
        expect(imported.item.metadata.provenance?.sourceType).toBe("backup-restored");
        await expect(service.readBackupCodeForOperator(operatorContext(), imported.item.id)).rejects.toMatchObject({
          reason: "not_backup_code",
        });
      }
    }

    // Disabled backup code is refused (`not_found`).
    await service.setItemEnabled(operatorContext(), unlock.item.id, false);
    await expect(service.readBackupCodeForOperator(operatorContext(), unlock.item.id)).rejects.toMatchObject({
      reason: "not_found",
    });

    // Audit records `backup_code_reveal` (kept forever, not a trimmable read) with zero secret values.
    const revealAudit = store.listAudit(1000).filter((row) => row.action === "backup_code_reveal");
    expect(revealAudit.some((row) => row.itemId === unlock.item.id && row.outcome === "allowed")).toBe(true);
    expect(revealAudit.some((row) => row.itemId === move.item.id && row.outcome === "allowed")).toBe(true);
    expect(isVaultReadAudit("backup_code_reveal", "allowed")).toBe(false);
    expect(JSON.stringify(revealAudit)).not.toContain(unlockValue);
    expect(JSON.stringify(revealAudit)).not.toContain(moveCodeSentinel);
  });

  it("leaves a request for a harness to Main or to an agent that may share the item", async () => {
    const item = await newItem();
    await expect(
      service.requestAccess(workerContext(), {
        itemId: item.id,
        target: harnessTarget,
        actions: ["discover", "use"],
      }),
    ).rejects.toThrow(/request_target_denied/u);
    expect(store.listAccessRequests({ itemId: item.id })).toEqual([]);
  });

  it("grants a harness discover and use only", async () => {
    const item = await newItem();
    await expect(
      service.requestAccess(mainContext(), { itemId: item.id, target: harnessTarget, actions: ["use", "manage"] }),
    ).rejects.toThrow(/discover and use only/u);
    await expect(
      service.grantItem(operatorContext(), {
        itemId: item.id,
        principalType: "harness",
        principalId: "claude",
        projectId: "project-a",
        actions: ["discover", "use", "share"],
      }),
    ).rejects.toThrow(/discover and use only/u);
    expect(store.listGrants(item.id).filter((entry) => entry.principalType === "harness")).toEqual([]);
  });

  it("refuses a request for a harness with no id or no project", async () => {
    const item = await newItem();
    await expect(
      service.requestAccess(mainContext(), {
        itemId: item.id,
        target: { principalType: "harness", projectId: "project-a" },
        actions: ["discover", "use"],
      }),
    ).rejects.toThrow("vault_access_request_target_invalid");
    await expect(
      service.requestAccess(mainContext(), {
        itemId: item.id,
        target: { principalType: "harness", principalId: "claude" },
        actions: ["discover", "use"],
      }),
    ).resolves.toMatchObject({ status: "pending", request: { target: harnessTarget } });
  });

  it("gives the harness a use binding of its own, out of an agent's reach", async () => {
    const item = await newItem();
    await service.grantItem(operatorContext(), { itemId: item.id, ...harnessTarget, actions: ["discover", "use"] });

    const turn = harnessContext();
    const first = await service.requestUse(turn, { itemId: item.id, policy: { protocol: "command" } });
    expect(first.binding).toMatchObject({ principalType: "harness", principalId: "claude", projectId: "project-a" });

    const agentClaude = workerContext({ principalId: "claude", agentId: "claude", runtimeIdentity: "uid:22001" });
    await expect(service.getAvailableUseBinding(agentClaude, first.binding.id)).rejects.toThrow();

    const opened = await service.openUseSession(turn, { bindingId: first.binding.id });
    const authorized = await service.authorizeUseSession(opened.capability, turn);
    expect(authorized.material.toString("utf8")).toBe("harness-file-secret");
  });

  it("answers whether the harness still holds use, for the check of a live file, without writing an audit row", async () => {
    const item = await newItem();
    const before = store.listAudit(1000).length;
    await expect(service.harnessHoldsUse(harnessContext(), item.id)).resolves.toBe(false);

    const granted = await service.grantItem(operatorContext(), {
      itemId: item.id,
      ...harnessTarget,
      actions: ["discover", "use"],
    });
    const afterGrant = store.listAudit(1000).length;
    await expect(service.harnessHoldsUse(harnessContext(), item.id)).resolves.toBe(true);
    // Another harness, another project, an agent of the same name and a missing item hold nothing.
    await expect(service.harnessHoldsUse(harnessContext({ harnessId: "codex" }), item.id)).resolves.toBe(false);
    await expect(service.harnessHoldsUse(harnessContext({ projectId: "project-b" }), item.id)).resolves.toBe(false);
    await expect(
      service.harnessHoldsUse(workerContext({ principalId: "claude", agentId: "claude" }), item.id),
    ).resolves.toBe(false);
    await expect(service.harnessHoldsUse(harnessContext(), "no-such-item")).resolves.toBe(false);
    expect(store.listAudit(1000).length).toBe(afterGrant);
    expect(afterGrant).toBeGreaterThanOrEqual(before);

    await service.revokeGrant(operatorContext(), granted.id);
    await expect(service.harnessHoldsUse(harnessContext(), item.id)).resolves.toBe(false);
  });

  it("stops serving the file once the grant is revoked", async () => {
    const item = await newItem();
    const granted = await service.grantItem(operatorContext(), {
      itemId: item.id,
      ...harnessTarget,
      actions: ["discover", "use"],
    });
    const turn = harnessContext();
    const bound = await service.requestUse(turn, { itemId: item.id, policy: { protocol: "command" } });
    const opened = await service.openUseSession(turn, { bindingId: bound.binding.id });

    await service.revokeGrant(operatorContext(), granted.id);

    await expect(service.authorizeUseSession(opened.capability, turn)).rejects.toThrow();
    await expect(service.requestUse(turn, { itemId: item.id, policy: { protocol: "command" } })).rejects.toThrow();
  });
});

describe("the audit of a harness's key file", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;
  let itemId: string;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-harness-audit-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 8) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store });
    await service.initialize();
    itemId = (
      await service.createItem(operatorContext(), {
        metadata: { kind: "api-key", title: "Deploy token", tags: [], aliases: [] },
        material: Buffer.from("audit-test-material"),
      })
    ).id;
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const rows = (action: string) => store.listAudit(1000).filter((row) => row.action === action);

  it("keeps a row for a harness started with the key, naming who started it and the folder, and nothing else", () => {
    service.recordHarnessKeyFile(harnessContext(), {
      itemId,
      folder: "/home/user/work/shop/.worktrees/parser",
      startedBy: "main",
    });

    const [row] = rows("harness_key_file_start");
    expect(row).toMatchObject({
      itemId,
      principalType: "harness",
      principalId: "claude",
      consumer: "harness-key-file",
      outcome: "allowed",
      detailCode: "folder:parser by:main",
    });
    // The trim removes reads only: the row of a start stays.
    expect(isVaultReadAudit(row.action, row.outcome)).toBe(false);
    expect(JSON.stringify(row)).not.toMatch(/audit-test-material|agent:claude:acp|\/home\/user/u);
  });

  it("keeps a row for each file written for a session, a read the trim may remove", () => {
    service.recordHarnessKeyFile(harnessContext(), { itemId, folder: "/work/docs/" });

    const [row] = rows("harness_key_file");
    expect(row).toMatchObject({ principalType: "harness", principalId: "claude", detailCode: "folder:docs" });
    expect(isVaultReadAudit(row.action, row.outcome)).toBe(true);
  });

  it("records the folder as one plain token, however odd the path", () => {
    service.recordHarnessKeyFile(harnessContext(), { itemId, folder: "/work/we ird\nfolder; rm -rf" });
    service.recordHarnessKeyFile(harnessContext(), { itemId, folder: `/work/${"x".repeat(300)}` });
    service.recordHarnessKeyFile(harnessContext(), { itemId, folder: "/" });

    const details = rows("harness_key_file").map((row) => row.detailCode ?? "");
    expect(details).toEqual(expect.arrayContaining(["folder:-"]));
    for (const detail of details) {
      expect(detail).toMatch(/^folder:[\p{L}\p{N}._-]{1,60}$/u);
    }
  });

  it("writes it for a harness and for nobody else", () => {
    expect(() => service.recordHarnessKeyFile(workerContext(), { itemId, folder: "/work/docs" })).toThrow(
      /harness_required/u,
    );
    expect(rows("harness_key_file").filter((row) => row.outcome === "allowed")).toEqual([]);
  });
});

describe("a harness id as a grant names it", () => {
  const request = (target: VaultAccessRequest["target"]): VaultAccessRequest => ({
    id: "request-a",
    itemId: "item-a",
    requester: { principalType: "agent", principalId: "main", projectId: "project-a" },
    target,
    effect: "allow",
    actions: ["discover", "use"],
    status: "pending",
    createdAt: 1,
    expiresAt: 2,
  });
  const resolver = (value: string) => (value === "project-a" ? "project-a" : undefined);
  const config = { agents: { list: [{ id: "main", default: true }] } };

  it("is the lower-case id, whichever agents exist", () => {
    expect(resolveVaultHarnessId(config, "Claude")).toBe("claude");
    expect(resolveVaultHarnessId(config, " codex ")).toBe("codex");
  });

  it("refuses text that is not an id, and a harness the operator did not allow", () => {
    expect(resolveVaultHarnessId(config, "")).toBeUndefined();
    expect(resolveVaultHarnessId(config, "../claude")).toBeUndefined();
    expect(resolveVaultHarnessId(config, "claude code")).toBeUndefined();
    const limited = { ...config, acp: { allowedAgents: ["codex"] } };
    expect(resolveVaultHarnessId(limited, "claude")).toBeUndefined();
    expect(resolveVaultHarnessId(limited, "codex")).toBe("codex");
  });

  it("is a harness agent of the operator's own by its agent id, allowed when its harness is", () => {
    // As its `agent_harness` row says: robin runs on Claude Code; main is an ordinary agent.
    const harnessOf = (agentId: string) => ({ robin: "claude" })[agentId] ?? agentId;
    expect(resolveVaultHarnessId(config, "Robin", harnessOf)).toBe("robin");
    expect(resolveVaultHarnessId({ ...config, acp: { allowedAgents: ["claude"] } }, "robin", harnessOf)).toBe("robin");
    expect(resolveVaultHarnessId({ ...config, acp: { allowedAgents: ["codex"] } }, "robin", harnessOf)).toBeUndefined();
  });

  it("is never an ordinary agent, so a harness grant cannot reach one", () => {
    const harnessOf = (agentId: string) => agentId;
    expect(resolveVaultHarnessId(config, "main", harnessOf)).toBeUndefined();
    expect(resolveVaultHarnessId(config, "aider", harnessOf)).toBeUndefined();
  });

  it("is checked again when the operator approves", () => {
    const target = { principalType: "harness" as const, principalId: "claude", projectId: "project-a" };
    expect(validateVaultAccessRequestIdentities(config, request(target), resolver)).toEqual({ ok: true });
    expect(
      validateVaultAccessRequestIdentities({ ...config, acp: { allowedAgents: ["codex"] } }, request(target), resolver),
    ).toEqual({ ok: false, reason: "target_harness_not_found" });
    expect(
      validateVaultAccessRequestIdentities(config, request({ ...target, projectId: "project-gone" }), resolver),
    ).toEqual({ ok: false, reason: "target_project_not_found" });
  });
});

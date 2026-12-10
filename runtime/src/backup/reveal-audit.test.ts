// Unit and gateway-dispatch tests for `backup.export.revealCode` refusal audit
// (`reveal-audit.ts`, `reauth.ts`, `vault/provenance.ts`, `vault/service.ts`,
// `gateway/server-methods.ts`).

import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProcessPlayerOneAuthServiceForTest } from "../gateway/player-one-auth-process.js";
import type { PlayerOneAuthService, PlayerOneAuthUser } from "../gateway/player-one-auth-service.js";
import { handleGatewayRequest } from "../gateway/server-methods.js";
import type { GatewayRequestContext } from "../gateway/server-methods/types.js";
import { StaticVaultKeyProvider } from "../vault/key-provider.js";
import * as vaultRuntime from "../vault/runtime.js";
import { VaultService } from "../vault/service.js";
import { VaultStore } from "../vault/store.js";
import { describeRevealActor, type BrowserRevealClient } from "./reauth.js";
import {
  BACKUP_REVEAL_CODE_METHOD,
  MAX_TOTAL_REFUSAL_AUDITS_PER_WINDOW,
  normalizeRevealRefusalDetailCode,
  recordBackupCodeRevealRefusal,
  resetRevealRefusalAuditLimiterForTests,
  REVEAL_REFUSAL_AUDIT_WINDOW_MS,
  sanitizeRevealAuditItemId,
} from "./reveal-audit.js";

const SECRET_PASSPHRASE = "AbCdEfGhIjKlMnOpQrStUvWxYz012345"; // secret-scan-ok: deterministic test canary
const SECRET_MOVE_CODE = "player-one-move-1.CANARY_MOVE_SECRET_9876543210"; // secret-scan-ok: deterministic test canary
const SECRET_BEARER_TOKEN = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.CANARY_PAYLOAD.CANARY_SIG"; // secret-scan-ok: deterministic test canary

describe("backup code reveal refusal audit helpers", () => {
  it("sanitizes item ids: keeps valid UUIDs or existing safe items, drops hostile and secret-like inputs", () => {
    const validUuid = randomUUID();
    expect(sanitizeRevealAuditItemId(`  ${validUuid}  `)).toBe(validUuid);
    expect(sanitizeRevealAuditItemId(validUuid.toUpperCase())).toBe(validUuid.toUpperCase());

    // Hostile or secret-like inputs are never echoed.
    const rejected = [
      "",
      "   ",
      null,
      undefined,
      42,
      {},
      "<script>alert(1)</script>",
      "../../etc/passwd",
      "item-id\nforged:row",
      "a".repeat(200),
      SECRET_PASSPHRASE,
      SECRET_MOVE_CODE,
      SECRET_BEARER_TOKEN,
      "non-existent-short-id",
    ];
    for (const candidate of rejected) {
      expect(
        sanitizeRevealAuditItemId(candidate, () => undefined),
        JSON.stringify(candidate),
      ).toBeUndefined();
    }

    // Existing safe short id resolves when the store recognizes it.
    expect(sanitizeRevealAuditItemId("unlock-1", (id) => (id === "unlock-1" ? "unlock-1" : undefined))).toBe(
      "unlock-1",
    );
    // Secret passphrase never resolves even if passed alongside a resolver.
    expect(sanitizeRevealAuditItemId(SECRET_PASSPHRASE, () => undefined)).toBeUndefined();
  });

  it("normalizes refusal codes while preserving exact caller codes", () => {
    for (const code of [
      "INVALID_REQUEST",
      "sign_in_required",
      "browser_operator_required",
      "invalid_request",
      "vault_unavailable",
      "APP_METHOD_REFUSED",
    ]) {
      expect(normalizeRevealRefusalDetailCode(code)).toBe(code);
    }
    expect(normalizeRevealRefusalDetailCode("bad code\nwith spaces")).toBe("refused");
    expect(normalizeRevealRefusalDetailCode("x".repeat(100))).toBe("refused");
    expect(normalizeRevealRefusalDetailCode("")).toBe("refused");
  });

  it("classifies actor by non-browser connection kind first, else signed-in user id, else connection kind", () => {
    const adminUser = { id: "admin-1", username: "admin", role: "admin", isSeedUser: false } as PlayerOneAuthUser;
    const memberUser = { id: "member-1", username: "member", role: "user", isSeedUser: false } as PlayerOneAuthUser;
    const authService = {
      getUserByDeviceId: (deviceId: string) =>
        deviceId === "dev-admin" ? adminUser : deviceId === "dev-member" ? memberUser : null,
    } as unknown as PlayerOneAuthService;

    const deviceConnect = { scopes: ["operator.admin"], device: { id: "dev-admin" } };
    expect(describeRevealActor({ connect: deviceConnect, internal: { localHostOperator: true } }, authService)).toEqual(
      { principalType: "integration", principalId: "local-host-operator" },
    );
    expect(
      describeRevealActor({ connect: deviceConnect, internal: { localRuntimeCapability: { id: "c1" } } }, authService),
    ).toEqual({ principalType: "integration", principalId: "local-runtime-capability" });
    expect(describeRevealActor({ connect: deviceConnect, internal: { app: { id: "app-1" } } }, authService)).toEqual({
      principalType: "integration",
      principalId: "arc-app",
    });
    expect(
      describeRevealActor({ connect: deviceConnect, internal: { apiKeyCaller: { keyId: "k1" } } }, authService),
    ).toEqual({ principalType: "integration", principalId: "api-key" });
    expect(
      describeRevealActor({ connect: deviceConnect, internal: { platformToken: { sub: "u1" } } }, authService),
    ).toEqual({ principalType: "integration", principalId: "platform-token" });
    expect(
      describeRevealActor({ connect: deviceConnect, internal: { platformCaller: { actor: "p" } } }, authService),
    ).toEqual({ principalType: "integration", principalId: "platform-caller" });

    // Unmarked connections resolve signed-in user id when present.
    expect(describeRevealActor({ connect: deviceConnect }, authService)).toEqual({
      principalType: "operator",
      principalId: "admin-1",
    });
    expect(describeRevealActor({ connect: { device: { id: "dev-member" } } }, authService)).toEqual({
      principalType: "operator",
      principalId: "member-1",
    });

    // Unauthenticated connection kinds.
    expect(describeRevealActor({ connect: deviceConnect }, null)).toEqual({
      principalType: "integration",
      principalId: "no-sign-in",
    });
    expect(describeRevealActor({ connect: { scopes: ["operator.admin"] } }, authService)).toEqual({
      principalType: "integration",
      principalId: "token-connection",
    });
    expect(describeRevealActor({ connect: { device: { id: "unpaired-dev" } } }, authService)).toEqual({
      principalType: "integration",
      principalId: "unsigned-device",
    });
    expect(describeRevealActor(null, authService)).toEqual({
      principalType: "integration",
      principalId: "unknown-connection",
    });
  });
});

describe("backup code reveal refusal audit rate cap, locked fallback, and gateway dispatch", () => {
  let root: string;
  let vaultStore: VaultStore;
  let vaultService: VaultService;

  beforeEach(async () => {
    resetRevealRefusalAuditLimiterForTests();
    root = mkdtempSync(path.join(tmpdir(), "reveal-refusal-audit-"));
    const keyProvider = new StaticVaultKeyProvider({
      activeKeyId: "test-key",
      keys: { "test-key": Buffer.alloc(32, 9) },
      protection: "memory",
    });
    vaultStore = new VaultStore({ dbPath: path.join(root, "vault.db"), keyProvider });
    vaultService = new VaultService({ store: vaultStore });
    await vaultService.initialize();
    vi.spyOn(vaultRuntime, "getOpenVaultServiceForMasking").mockReturnValue(vaultService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vaultRuntime.closeVaultRuntimeForTests();
    resetRevealRefusalAuditLimiterForTests();
    setProcessPlayerOneAuthServiceForTest(undefined);
    vaultStore.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("caps repeated identical refusals per connection, code and minute, including concurrent bursts and varying item ids", async () => {
    const cliConn: BrowserRevealClient = {
      connId: "conn-cli-1",
      connect: { scopes: ["operator.admin"] },
      internal: { localHostOperator: true },
    };
    const otherCliConn: BrowserRevealClient = {
      connId: "conn-cli-2",
      connect: { scopes: ["operator.admin"] },
      internal: { localHostOperator: true },
    };
    const t0 = Date.now();

    // 20 concurrent calls on the same connection with distinct UUIDs -> exactly 1 audit row.
    const burst = await Promise.all(
      Array.from({ length: 20 }, () =>
        recordBackupCodeRevealRefusal({
          client: cliConn,
          code: "browser_operator_required",
          rawItemId: randomUUID(),
          nowMs: t0,
        }),
      ),
    );
    expect(burst.filter(Boolean)).toHaveLength(1);

    // Another call 59s later on the same connection and code -> still capped.
    expect(
      await recordBackupCodeRevealRefusal({
        client: cliConn,
        code: "browser_operator_required",
        rawItemId: randomUUID(),
        nowMs: t0 + REVEAL_REFUSAL_AUDIT_WINDOW_MS - 1,
      }),
    ).toBe(false);

    // Same connection with a different refusal code -> recorded.
    expect(
      await recordBackupCodeRevealRefusal({
        client: cliConn,
        code: "INVALID_REQUEST",
        rawItemId: randomUUID(),
        nowMs: t0 + 1_000,
      }),
    ).toBe(true);

    // A second connection with the first refusal code -> recorded.
    expect(
      await recordBackupCodeRevealRefusal({
        client: otherCliConn,
        code: "browser_operator_required",
        rawItemId: randomUUID(),
        nowMs: t0 + 2_000,
      }),
    ).toBe(true);

    // After the 1-minute window passes, the first connection and code records again.
    expect(
      await recordBackupCodeRevealRefusal({
        client: cliConn,
        code: "browser_operator_required",
        rawItemId: randomUUID(),
        nowMs: t0 + REVEAL_REFUSAL_AUDIT_WINDOW_MS,
      }),
    ).toBe(true);

    const rows = vaultStore.listAudit(100).filter((row) => row.action === "backup_code_reveal");
    expect(rows).toHaveLength(4);
    expect(rows.every((row) => row.outcome === "denied" && row.consumer === "backup-code-reveal")).toBe(true);
  });

  it("caps global refusal audit volume across distinct connections, logs at most one counted warning per minute, and reopens after the window", async () => {
    const t0 = Date.now();
    const warnings: string[] = [];
    let written = 0;
    for (let i = 0; i < MAX_TOTAL_REFUSAL_AUDITS_PER_WINDOW + 5; i += 1) {
      const ok = await recordBackupCodeRevealRefusal({
        client: {
          connId: `conn-flood-${i}`,
          connect: { scopes: ["operator.admin"] },
          internal: { localHostOperator: true },
        },
        code: "browser_operator_required",
        rawItemId: randomUUID(),
        nowMs: t0 + i,
        warn: (message) => warnings.push(message),
      });
      if (ok) {
        written += 1;
      }
    }
    expect(written).toBe(MAX_TOTAL_REFUSAL_AUDITS_PER_WINDOW);
    expect(vaultStore.listAudit(200).filter((row) => row.action === "backup_code_reveal")).toHaveLength(
      MAX_TOTAL_REFUSAL_AUDITS_PER_WINDOW,
    );
    // 5 excess calls within one minute produce exactly one counted warning.
    expect(warnings).toEqual([
      `evt=backup_code_reveal_refusal_audit_global_cap_reached dropped=1 limit=${MAX_TOTAL_REFUSAL_AUDITS_PER_WINDOW} windowMs=${REVEAL_REFUSAL_AUDIT_WINDOW_MS}`,
    ]);

    // Once the rolling minute clears, a fresh connection records again and logs the remaining dropped count.
    const afterWindow = await recordBackupCodeRevealRefusal({
      client: {
        connId: "conn-after-flood",
        connect: { scopes: ["operator.admin"] },
        internal: { localHostOperator: true },
      },
      code: "browser_operator_required",
      rawItemId: randomUUID(),
      nowMs: t0 + REVEAL_REFUSAL_AUDIT_WINDOW_MS + MAX_TOTAL_REFUSAL_AUDITS_PER_WINDOW + 10,
      warn: (message) => warnings.push(message),
    });
    expect(afterWindow).toBe(true);
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toBe(
      `evt=backup_code_reveal_refusal_audit_global_cap_recovered dropped=4 limit=${MAX_TOTAL_REFUSAL_AUDITS_PER_WINDOW} windowMs=${REVEAL_REFUSAL_AUDIT_WINDOW_MS}`,
    );
  });

  it("falls back to the already-open VaultStore when VaultService is not open, without calling getVaultService", async () => {
    vi.restoreAllMocks();
    const getVaultSpy = vi.spyOn(vaultRuntime, "getVaultService");
    vi.spyOn(vaultRuntime, "getOpenVaultServiceForMasking").mockReturnValue(undefined);
    vi.spyOn(vaultRuntime, "getOpenVaultStoreForMaintenance").mockReturnValue(vaultStore);

    const targetUuid = randomUUID();
    const written = await recordBackupCodeRevealRefusal({
      client: { connId: "conn-locked-1", internal: { localHostOperator: true } },
      code: "browser_operator_required",
      rawItemId: targetUuid,
    });
    expect(written).toBe(true);
    expect(getVaultSpy).not.toHaveBeenCalled();

    const rows = vaultStore.listAudit(50).filter((row) => row.action === "backup_code_reveal");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "backup_code_reveal",
      outcome: "denied",
      detailCode: "browser_operator_required",
      itemId: targetUuid,
      principalType: "integration",
      principalId: "local-host-operator",
      consumer: "backup-code-reveal",
    });
  });

  it("never creates vault.db or a key ring when no Vault is open on the host", async () => {
    vi.restoreAllMocks();
    const freshDir = mkdtempSync(path.join(tmpdir(), "reveal-audit-unopened-vault-"));
    const vaultDbPath = path.join(freshDir, "vault.db");
    try {
      vaultRuntime.setVaultRuntimeOptionsForTests({ dbPath: vaultDbPath, env: {} });
      expect(vaultRuntime.getOpenVaultServiceForMasking()).toBeUndefined();
      expect(vaultRuntime.getOpenVaultStoreForMaintenance()).toBeUndefined();

      const warnings: string[] = [];
      const written = await recordBackupCodeRevealRefusal({
        client: { connId: "conn-unopened-1", internal: { localHostOperator: true } },
        code: "browser_operator_required",
        rawItemId: randomUUID(),
        warn: (message) => warnings.push(message),
      });
      expect(written).toBe(false);
      expect(warnings).toEqual(["evt=backup_code_reveal_refusal_audit_skipped reason=vault_not_open"]);

      const stubContext = {
        chatAbortControllers: new Map(),
      } as unknown as GatewayRequestContext;
      let response: { ok: boolean; error?: { code: string; message: string } } | undefined;
      await handleGatewayRequest({
        req: { type: "req", id: randomUUID(), method: BACKUP_REVEAL_CODE_METHOD, params: { itemId: randomUUID() } },
        client: {
          connId: "conn-unopened-2",
          connect: { role: "operator", scopes: ["operator.read"] } as never,
        },
        isWebchatConnect: () => false,
        context: stubContext,
        respond: (ok, _payload, error) => {
          response = { ok, error: error ? { code: error.code, message: error.message } : undefined };
        },
      });
      expect(response).toEqual({
        ok: false,
        error: { code: "INVALID_REQUEST", message: "missing scope: operator.admin" },
      });

      // Neither vault.db nor any key ring file was created as a side effect.
      expect(existsSync(vaultDbPath)).toBe(false);
      expect(readdirSync(freshDir)).toEqual([]);
      expect(vaultRuntime.getOpenVaultStoreForMaintenance()).toBeUndefined();
      expect(vaultRuntime.getOpenVaultServiceForMasking()).toBeUndefined();
    } finally {
      vaultRuntime.closeVaultRuntimeForTests();
      rmSync(freshDir, { recursive: true, force: true });
    }
  });

  it("audits pre-handler gateway refusals of backup.export.revealCode in handleGatewayRequest", async () => {
    const memberUser = { id: "member-42", username: "member", role: "user", isSeedUser: false } as PlayerOneAuthUser;
    const authService = {
      getUserByDeviceId: (deviceId: string) => (deviceId === "browser-member-42" ? memberUser : null),
    } as unknown as PlayerOneAuthService;
    setProcessPlayerOneAuthServiceForTest(authService);

    const targetUuid = randomUUID();
    const stubContext = {
      chatAbortControllers: new Map(),
    } as unknown as GatewayRequestContext;

    const dispatch = async (
      client: Parameters<typeof handleGatewayRequest>[0]["client"],
      params: Record<string, unknown> = { itemId: targetUuid },
    ) => {
      let response: { ok: boolean; error?: { code: string; message: string } } | undefined;
      await handleGatewayRequest({
        req: { type: "req", id: randomUUID(), method: BACKUP_REVEAL_CODE_METHOD, params },
        client,
        isWebchatConnect: () => false,
        context: stubContext,
        respond: (ok, _payload, error) => {
          response = { ok, error: error ? { code: error.code, message: error.message } : undefined };
        },
      });
      return response!;
    };

    // 1) Signed-in user missing operator.admin scope (stopped by authorizeGatewayMethod).
    const missingScope = await dispatch({
      connId: "ws-missing-scope",
      connect: { role: "operator", scopes: ["operator.read"], device: { id: "browser-member-42" } } as never,
    });
    expect(missingScope.ok).toBe(false);
    expect(missingScope.error?.code).toBe("INVALID_REQUEST");

    // 2) API key caller without revealCode in allowedMethods (stopped by authorizeGatewayMethod).
    const apiKeyRefused = await dispatch({
      connId: "ws-api-key",
      connect: { role: "operator", scopes: ["operator.admin"] } as never,
      internal: { apiKeyCaller: { keyId: "k-1", allowedMethods: new Set(["health"]) } as never },
    });
    expect(apiKeyRefused.ok).toBe(false);
    expect(apiKeyRefused.error?.code).toBe("INVALID_REQUEST");

    // 3) localRuntimeCapability caller (stopped by authorizeGatewayMethod).
    const localCapRefused = await dispatch({
      connId: "ws-local-cap",
      connect: { role: "operator", scopes: ["operator.admin"] } as never,
      internal: { localRuntimeCapability: { capabilityId: "unknown-cap" } as never },
    });
    expect(localCapRefused.ok).toBe(false);
    expect(localCapRefused.error?.code).toBe("INVALID_REQUEST");

    // 4) platformCaller refused at checkMethod (with hostile secret-like itemId -> stripped).
    const platformRefused = await dispatch(
      {
        connId: "ws-platform-caller",
        connect: { role: "operator", scopes: ["operator.admin"] } as never,
        internal: {
          platformCaller: {
            checkMethod: async () => ({
              ok: false as const,
              error: { code: "PLATFORM_CALLER_FORBIDDEN", message: "forbidden" },
            }),
          } as never,
        },
      },
      { itemId: SECRET_MOVE_CODE },
    );
    expect(platformRefused.ok).toBe(false);
    expect(platformRefused.error?.code).toBe("PLATFORM_CALLER_FORBIDDEN");

    const rows = vaultStore.listAudit(50).filter((row) => row.action === "backup_code_reveal");
    expect(rows).toHaveLength(4);
    expect(
      rows.map((row) => ({
        outcome: row.outcome,
        detailCode: row.detailCode,
        principalType: row.principalType,
        principalId: row.principalId,
        itemId: row.itemId,
      })),
    ).toEqual(
      expect.arrayContaining([
        {
          outcome: "denied",
          detailCode: "INVALID_REQUEST",
          principalType: "operator",
          principalId: "member-42",
          itemId: targetUuid,
        },
        {
          outcome: "denied",
          detailCode: "INVALID_REQUEST",
          principalType: "integration",
          principalId: "api-key",
          itemId: targetUuid,
        },
        {
          outcome: "denied",
          detailCode: "INVALID_REQUEST",
          principalType: "integration",
          principalId: "local-runtime-capability",
          itemId: targetUuid,
        },
        {
          outcome: "denied",
          detailCode: "PLATFORM_CALLER_FORBIDDEN",
          principalType: "integration",
          principalId: "platform-caller",
          itemId: undefined,
        },
      ]),
    );
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain(SECRET_MOVE_CODE);
    expect(serialized).not.toContain(SECRET_PASSPHRASE);
    expect(serialized).not.toContain(SECRET_BEARER_TOKEN);
  });

  it("never triggers reveal refusal audit or touches Vault for scope refusals of other RPC methods", async () => {
    const getOpenServiceSpy = vi.spyOn(vaultRuntime, "getOpenVaultServiceForMasking");
    const getVaultSpy = vi.spyOn(vaultRuntime, "getVaultService");
    getOpenServiceSpy.mockClear();
    getVaultSpy.mockClear();
    const stubContext = {
      chatAbortControllers: new Map(),
    } as unknown as GatewayRequestContext;

    let response: { ok: boolean; error?: { code: string; message: string } } | undefined;
    await handleGatewayRequest({
      req: { type: "req", id: randomUUID(), method: "config.set", params: { raw: "{}" } },
      client: {
        connId: "ws-other-method",
        connect: { role: "operator", scopes: ["operator.read"] } as never,
      },
      isWebchatConnect: () => false,
      context: stubContext,
      respond: (ok, _payload, error) => {
        response = { ok, error: error ? { code: error.code, message: error.message } : undefined };
      },
    });
    expect(response?.ok).toBe(false);
    expect(response?.error?.code).toBe("INVALID_REQUEST");
    expect(getOpenServiceSpy).not.toHaveBeenCalled();
    expect(getVaultSpy).not.toHaveBeenCalled();
    expect(vaultStore.listAudit(50)).toHaveLength(0);
  });

  it("never alters the refusal response or throws when writing the audit row fails", async () => {
    vi.restoreAllMocks();
    vi.spyOn(vaultRuntime, "getOpenVaultServiceForMasking").mockImplementation(() => {
      throw new Error("vault service crashed");
    });
    vi.spyOn(vaultRuntime, "getOpenVaultStoreForMaintenance").mockImplementation(() => {
      throw new Error("maintenance store unavailable");
    });

    const stubContext = {
      chatAbortControllers: new Map(),
    } as unknown as GatewayRequestContext;

    let response: { ok: boolean; error?: { code: string; message: string } } | undefined;
    await expect(
      handleGatewayRequest({
        req: { type: "req", id: randomUUID(), method: BACKUP_REVEAL_CODE_METHOD, params: { itemId: randomUUID() } },
        client: {
          connId: "ws-audit-fails",
          connect: { role: "operator", scopes: ["operator.read"] } as never,
        },
        isWebchatConnect: () => false,
        context: stubContext,
        respond: (ok, _payload, error) => {
          response = { ok, error: error ? { code: error.code, message: error.message } : undefined };
        },
      }),
    ).resolves.toBeUndefined();
    expect(response).toEqual({
      ok: false,
      error: { code: "INVALID_REQUEST", message: "missing scope: operator.admin" },
    });
  });
});

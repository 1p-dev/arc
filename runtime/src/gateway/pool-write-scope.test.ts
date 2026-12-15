import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  listAccountPools,
  readAccountPool,
  writeAccountPool,
} from "../agents/routing/pools-store.js";
import { closeRoutingStore } from "../agents/routing/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { createProject } from "../projects/store.js";
import {
  ADMIN_SCOPE,
  authorizeOperatorScopesForMethod,
  READ_SCOPE,
  resolveRequiredOperatorScopeForMethod,
  WRITE_SCOPE,
} from "./method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "./protocol/client-info.js";
import { handleGatewayRequest } from "./server-methods.js";
import { onboardHandlers } from "./server-methods/onboard.js";
import { poolsHandlers } from "./server-methods/pools.js";
import type { GatewayClient } from "./server-methods/types.js";

/**
 * Which pool pays for a project's or an agent's chats is the operator's decision, as one chat's pool is
 * (`sessions.patch` is admin scope): a connection that may only write could otherwise widen a project's allowed pools,
 * which is what makes an agent's pool pick ask first (T-1208). Each case goes through `handleGatewayRequest`, the gate
 * every frame takes, with a stand-in handler, so a refusal shows as a handler never reached.
 */

const POOL_BINDING_METHODS = ["pools.assignProject", "pools.assignAgent"] as const;

function operatorClient(scopes: readonly string[]): GatewayClient {
  return {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      role: "operator",
      scopes: [...scopes],
      client: { id: "webchat-ui", mode: "ui", displayName: "Arc", version: "1", platform: "web" },
    },
    connId: "operator-conn",
  } as GatewayClient;
}

async function call(method: string, client: GatewayClient, params: Record<string, unknown>) {
  const respond = vi.fn();
  const handler = vi.fn(({ respond: answer }: { respond: (ok: boolean, payload?: unknown) => void }) => {
    answer(true, { ok: true });
  });
  await handleGatewayRequest({
    req: { type: "req", id: "1", method, params },
    respond,
    client,
    isWebchatConnect: () => false,
    context: { logGateway: { warn: vi.fn() } } as never,
    extraHandlers: { [method]: handler as never },
  });
  const [ok, payload, error] = respond.mock.calls[0] ?? [];
  return { ok, payload, error, reached: handler.mock.calls.length > 0 };
}

describe("binding a project's or an agent's account pool", () => {
  it("needs the admin scope, the scope that stores one chat's pool", () => {
    for (const method of POOL_BINDING_METHODS) {
      expect(resolveRequiredOperatorScopeForMethod(method), method).toBe(ADMIN_SCOPE);
    }
    expect(resolveRequiredOperatorScopeForMethod("sessions.patch")).toBe(ADMIN_SCOPE);
  });

  it("refuses a connection that may only read, or read and write, naming the scope it lacks", () => {
    for (const method of POOL_BINDING_METHODS) {
      for (const scopes of [[READ_SCOPE], [READ_SCOPE, WRITE_SCOPE]]) {
        expect(authorizeOperatorScopesForMethod(method, scopes), `${method} with ${scopes.join(",")}`).toEqual({
          allowed: false,
          missingScope: ADMIN_SCOPE,
        });
      }
      expect(authorizeOperatorScopesForMethod(method, [ADMIN_SCOPE]), method).toEqual({ allowed: true });
    }
  });

  it("never reaches the handler for a write-scope connection, and reaches it for an admin one", async () => {
    const params: Record<string, Record<string, unknown>> = {
      "pools.assignProject": { projectId: "p1", allowedPools: ["default", "g1"] },
      "pools.assignAgent": { agentId: "main", poolId: "g1" },
    };
    for (const method of POOL_BINDING_METHODS) {
      const refused = await call(method, operatorClient([READ_SCOPE, WRITE_SCOPE]), params[method]);
      expect(refused.reached, `${method} reached by a write-scope connection`).toBe(false);
      expect(refused.ok).toBe(false);
      expect(JSON.stringify(refused.error)).toContain("missing scope: operator.admin");

      const allowed = await call(method, operatorClient([READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE]), params[method]);
      expect(allowed, method).toMatchObject({ ok: true, reached: true });
    }
  });
});

describe("owner-flag gate on pools.* writes and onboard.auth.remove (T-1208)", () => {
  let stateDir: string;
  let prevStateDir: string | undefined;

  const OWNER_WEB_UI = {
    connect: {
      role: "operator",
      scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
      client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
    },
  } as unknown as GatewayClient;

  const OWNER_APP = {
    connect: {
      role: "operator",
      scopes: [READ_SCOPE, WRITE_SCOPE],
      client: { id: "arc-app", displayName: "Org Map" },
    },
    internal: {
      app: {
        source: "arc",
        name: "arc-live",
        scopeProjectId: "p",
        credential: `appcred_${"0".repeat(32)}`, // secret-scan-ok -- synthetic test mark
        mintedByOwner: true,
      },
    },
  } as unknown as GatewayClient;

  const NON_OWNERS: Record<string, GatewayClient | null> = {
    "write-only operator connection (no operator.admin)": {
      connect: {
        role: "operator",
        scopes: [READ_SCOPE, WRITE_SCOPE],
        client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Write Device" },
      },
    } as unknown as GatewayClient,
    "outside Arc app (not owner-minted)": {
      connect: {
        role: "operator",
        scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
        client: { id: "arc-app", displayName: "Third-party App" },
      },
      internal: {
        app: {
          source: "arc",
          name: "downloaded",
          scopeProjectId: "p",
          credential: `appcred_${"1".repeat(32)}`, // secret-scan-ok -- synthetic test mark
        },
      },
    } as unknown as GatewayClient,
    "non-owner API key (without mcp.owner)": {
      connect: {
        role: "operator",
        scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
        client: { id: GATEWAY_CLIENT_IDS.CLI, displayName: "Key Client" },
      },
      internal: {
        apiKeyCaller: {
          keyId: "ak_1",
          contactId: "c_1",
          displayName: "Harness",
          scopes: ["mcp.chat"],
          allowedMethods: new Set(["pools.update", "onboard.auth.remove"]),
        },
      },
    } as unknown as GatewayClient,
    "software platform caller": {
      connect: {
        role: "operator",
        scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
        client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Software" },
      },
      internal: { platformCaller: {} },
    } as unknown as GatewayClient,
    "loopback agent tool client (gateway-client)": {
      connect: {
        role: "operator",
        scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
        client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, displayName: "Player One Internal Network" },
      },
    } as unknown as GatewayClient,
    "local runtime capability": {
      connect: {
        role: "operator",
        scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
        client: { id: GATEWAY_CLIENT_IDS.CLI, displayName: "Cap" },
      },
      internal: { localRuntimeCapability: { capabilityId: "cap_1" } },
    } as unknown as GatewayClient,
    "non-operator role (role='node') with CLI id and admin scope": {
      connect: {
        role: "node",
        scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
        client: { id: GATEWAY_CLIENT_IDS.CLI, displayName: "Node" },
      },
    } as unknown as GatewayClient,
    "missing client (null)": null,
  };

  async function invokePool(
    method: keyof typeof poolsHandlers,
    params: Record<string, unknown>,
    client: GatewayClient | null,
  ) {
    let result: { ok: boolean; payload?: unknown; error?: { code?: string; message?: string; details?: unknown } } = {
      ok: false,
    };
    await poolsHandlers[method]?.({
      params,
      respond: (ok, payload, error) => {
        result = { ok, payload, error: error as typeof result.error };
      },
      client,
      context: {} as never,
      req: { type: "req", id: "1", method, params } as never,
      isWebchatConnect: () => false,
    });
    return result;
  }

  async function invokeOnboardRemove(params: Record<string, unknown>, client: GatewayClient | null) {
    let result: { ok: boolean; payload?: unknown; error?: { code?: string; message?: string; details?: unknown } } = {
      ok: false,
    };
    await onboardHandlers["onboard.auth.remove"]({
      params,
      respond: (ok, payload, error) => {
        result = { ok, payload, error: error as typeof result.error };
      },
      client,
      context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
      req: { type: "req", id: "1", method: "onboard.auth.remove", params },
      isWebchatConnect: () => false,
    });
    return result;
  }

  beforeEach(() => {
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    stateDir = mkdtempSync(join(tmpdir(), "pool-owner-gate-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(join(stateDir, "1p.db"));
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:a", "anthropic:g1"],
      strategy: { kind: "inherit" },
    });
  });

  afterEach(() => {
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

  const POOL_WRITE_CASES: Array<{ method: keyof typeof poolsHandlers; params: () => Record<string, unknown> }> = [
    { method: "pools.create", params: () => ({ name: "Sneaky", accountOrder: ["anthropic:g1"] }) },
    { method: "pools.update", params: () => ({ id: "default", accountOrder: ["anthropic:a", "anthropic:g1"] }) },
    { method: "pools.delete", params: () => ({ id: "g1", moveOrphansTo: DEFAULT_ACCOUNT_POOL_ID }) },
    { method: "pools.assignProject", params: () => ({ projectId: "p1", allowedPools: ["default", "g1"] }) },
    { method: "pools.assignAgent", params: () => ({ agentId: "main", poolId: "g1" }) },
    { method: "pools.removeAccount", params: () => ({ profileId: "anthropic:a", poolId: "g1" }) },
    { method: "pools.setAddTarget", params: () => ({ poolId: "g1" }) },
  ];

  for (const { method, params } of POOL_WRITE_CASES) {
    it(`refuses ${method} for every non-owner caller and leaves pools unchanged`, async () => {
      const before = listAccountPools();
      for (const [who, client] of Object.entries(NON_OWNERS)) {
        const res = await invokePool(method, params(), client);
        expect(res.ok, `${method} for ${who}`).toBe(false);
        expect(res.error, `${method} for ${who}`).toMatchObject({
          details: { code: "owner_only" },
        });
        expect(res.error?.message).toMatch(/owner-only/i);
      }
      expect(listAccountPools()).toEqual(before);
    });
  }

  it("refuses onboard.auth.remove for every non-owner caller with a plain owner-only error", async () => {
    for (const [who, client] of Object.entries(NON_OWNERS)) {
      const res = await invokeOnboardRemove({ profileId: "anthropic:a" }, client);
      expect(res.ok, `onboard.auth.remove for ${who}`).toBe(false);
      expect(res.error, `onboard.auth.remove for ${who}`).toMatchObject({
        details: { code: "owner_only" },
      });
      expect(res.error?.message).toMatch(/owner-only/i);
    }
  });

  it("keeps pools.* writes working for the owner UI and owner-minted installation apps, and keeps pools.list readable", async () => {
    const project = createProject({ name: "Owner Project" });

    // Non-owner can still read pools.list.
    const listed = await invokePool("pools.list", {}, NON_OWNERS["write-only operator connection (no operator.admin)"]);
    expect(listed.ok).toBe(true);

    // Owner UI succeeds across every pool write.
    expect((await invokePool("pools.create", { name: "Owner Created" }, OWNER_WEB_UI)).ok).toBe(true);
    expect((await invokePool("pools.update", { id: "g1", placement: "fill" }, OWNER_WEB_UI)).ok).toBe(true);
    expect(readAccountPool("g1")?.placement).toBe("fill");
    expect((await invokePool("pools.setAddTarget", { poolId: "g1" }, OWNER_WEB_UI)).ok).toBe(true);
    expect(
      (
        await invokePool(
          "pools.assignProject",
          { projectId: project.id, allowedPools: ["default", "g1"] },
          OWNER_WEB_UI,
        )
      ).ok,
    ).toBe(true);
    expect((await invokePool("pools.assignAgent", { agentId: "main", poolId: "g1" }, OWNER_WEB_UI)).ok).toBe(true);
    expect((await invokePool("pools.removeAccount", { profileId: "anthropic:a", poolId: "g1" }, OWNER_WEB_UI)).ok).toBe(
      true,
    );
    expect((await invokePool("pools.delete", { id: "owner-created" }, OWNER_WEB_UI)).ok).toBe(true);

    // Owner-minted installation app keeps write access too.
    expect((await invokePool("pools.setAddTarget", { poolId: null }, OWNER_APP)).ok).toBe(true);
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "./types.js";

const logged = vi.hoisted(() => ({ info: [] as string[] }));

vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => {
      const real = actual.createSubsystemLogger(name);
      return name === "gateway/pools" ? { ...real, info: (line: string) => logged.info.push(line) } : real;
    },
  };
});

const mockAuthStore = vi.hoisted(() => ({
  current: {
    version: 1,
    profiles: {
      "anthropic:sub": {
        type: "oauth" as const,
        provider: "anthropic",
        access: "tok-secret-value",
        refresh: "ref-secret-value",
        expires: Date.now() + 3_600_000,
      },
      "openai:api": {
        type: "api_key" as const,
        provider: "openai",
        key: "sk-secret-api-key",
      },
      "anthropic:alice@example.com": {
        type: "oauth" as const,
        provider: "anthropic",
        access: "tok-alice-secret",
        refresh: "ref-alice-secret",
        expires: Date.now() + 3_600_000,
      },
      "openai:bob@example.com": {
        type: "api_key" as const,
        provider: "openai",
        key: "sk-bob-secret-key",
      },
    },
  },
}));

vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => mockAuthStore.current,
}));

const { closeProvidersStore } = await import("../../agents/providers/store.js");
const { setRouteEventSink } = await import("../../agents/routing/events.js");
const { closeRoutingStore } = await import("../../agents/routing/store.js");
const { redactIdentifier } = await import("../../logging/redact-identifier.js");
const { closePlayerOneDb, setPlayerOneDbPathForTests } = await import("../../player-one-db/database.js");
const { ADMIN_SCOPE } = await import("../method-scopes.js");
const { GATEWAY_CLIENT_IDS } = await import("../protocol/client-info.js");
const { poolsHandlers } = await import("./pools.js");

const WEB_APP_CLIENT = {
  connect: {
    role: "operator",
    scopes: [ADMIN_SCOPE],
    client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
  },
} as unknown as GatewayClient;

const ARC_APP_CLIENT = {
  connect: {
    role: "operator",
    scopes: [ADMIN_SCOPE],
    client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Billing Board" },
  },
  internal: {
    app: {
      source: "arc",
      name: "billing-board",
      mintedByOwner: true,
    },
  },
} as unknown as GatewayClient;

const CLI_CLIENT = {
  connect: {
    role: "operator",
    scopes: [ADMIN_SCOPE],
    client: { id: GATEWAY_CLIENT_IDS.CLI, displayName: "Arc CLI" },
  },
} as unknown as GatewayClient;

async function invoke(
  method: keyof typeof poolsHandlers,
  params: Record<string, unknown>,
  client: GatewayClient = WEB_APP_CLIENT,
) {
  let result: { ok: boolean; payload?: Record<string, unknown>; error?: Record<string, unknown> } = { ok: false };
  await poolsHandlers[method]?.({
    params,
    respond: (ok, payload, error) => {
      result = {
        ok,
        payload: payload as Record<string, unknown> | undefined,
        error: error as Record<string, unknown> | undefined,
      };
    },
    client,
    context: {} as never,
    req: { id: "1", method, params } as never,
    isWebchatConnect: () => false,
  });
  return result;
}

describe("pools.* audit log lines", () => {
  let stateDir: string;
  let prevStateDir: string | undefined;

  beforeEach(() => {
    logged.info.length = 0;
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    stateDir = mkdtempSync(join(tmpdir(), "pools-audit-log-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    closeProvidersStore();
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(join(stateDir, "1p.db"));
  });

  afterEach(() => {
    setRouteEventSink(null);
    closeProvidersStore();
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

  it("logs owner web app actor and before/after account order across create, update, and delete", async () => {
    expect(
      (
        await invoke("pools.create", {
          name: "Studio",
          accountOrder: ["anthropic:sub", "openai:api"],
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await invoke("pools.update", {
          id: "studio",
          accountOrder: ["openai:api", "anthropic:sub"],
        })
      ).ok,
    ).toBe(true);
    expect((await invoke("pools.delete", { id: "studio" })).ok).toBe(true);

    expect(logged.info).toHaveLength(3);
    expect(logged.info[0]).toContain("evt=pool-created id=studio");
    expect(logged.info[0]).toContain("order=anthropic:sub,openai:api by=owner-web-app");
    expect(logged.info[1]).toContain("evt=pool-updated id=studio");
    expect(logged.info[1]).toContain("before=anthropic:sub,openai:api after=openai:api,anthropic:sub by=owner-web-app");
    expect(logged.info[2]).toBe("evt=pool-deleted id=studio by=owner-web-app");
    expect(logged.info.join("\n")).not.toContain("chat=");
  });

  it("names an owner-minted Arc app or CLI client without leaking credentials", async () => {
    expect(
      (await invoke("pools.create", { name: "App Pool", accountOrder: ["anthropic:sub"] }, ARC_APP_CLIENT)).ok,
    ).toBe(true);
    expect((await invoke("pools.delete", { id: "app-pool" }, CLI_CLIENT)).ok).toBe(true);

    expect(logged.info[0]).toContain("evt=pool-created id=app-pool");
    expect(logged.info[0]).toContain("order=anthropic:sub by=app:arc:billing-board");
    expect(logged.info[1]).toBe("evt=pool-deleted id=app-pool by=owner:cli");
    const joined = logged.info.join("\n");
    expect(joined).not.toContain("chat=");
  });

  it("redacts legacy email-bearing account ids with redactIdentifier and never logs keys or emails", async () => {
    const aliceId = "anthropic:alice@example.com";
    const bobId = "openai:bob@example.com";
    const aliceRedacted = redactIdentifier(aliceId);
    const bobRedacted = redactIdentifier(bobId);

    expect(
      (
        await invoke("pools.create", {
          name: "Legacy",
          accountOrder: [aliceId, bobId],
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await invoke("pools.update", {
          id: "legacy",
          accountOrder: [bobId, aliceId],
        })
      ).ok,
    ).toBe(true);

    expect(logged.info[0]).toContain(`order=${aliceRedacted},${bobRedacted} by=owner-web-app`);
    expect(logged.info[1]).toContain(
      `before=${aliceRedacted},${bobRedacted} after=${bobRedacted},${aliceRedacted} by=owner-web-app`,
    );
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
    ]) {
      expect(joined).not.toContain(forbidden);
    }
  });
});

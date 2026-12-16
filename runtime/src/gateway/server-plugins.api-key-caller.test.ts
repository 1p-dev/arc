import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { createPluginRegistry, type PluginRecord } from "../plugins/registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import { type ApiKeyCaller, resolveCallerIdentity } from "./api-key-caller.js";
import { ADMIN_SCOPE, READ_SCOPE, setPluginGatewayMethodScopes, WRITE_SCOPE } from "./method-scopes.js";
import { handleGatewayRequest, registerCoreGatewayHandler } from "./server-methods.js";
import type { GatewayRequestContext, GatewayRequestOptions } from "./server-methods/types.js";
import { __testing, dispatchGatewayMethodAs, setFallbackGatewayContext } from "./server-plugins.js";

/**
 * A coding harness calls the gateway in-process as its key, over the REAL
 * dispatcher and the REAL authorization (private-repo/1p/plans/easy-mcp/PLAN.md, "The
 * caller identity" and "The allowlist").
 *
 * The case that bites is the one where the synthetic client's own authority
 * would have let a call through: it holds `operator.write`, which opens
 * `chat.send` and every other write method, so only the allowlist stands
 * between a read-only key and them.
 */

const WHOAMI = "test.mcp.whoami";
const seen: Array<GatewayRequestOptions["client"]> = [];

/** A method the key may call, whose handler dispatches another in-process, as `chat.send` hands a turn to the queue. */
const OUTER = "test.mcp.outer";
/** The nested method: outside every key's allowlist, as `agent` is. */
const INNER = "test.mcp.inner";
const innerClients: Array<GatewayRequestOptions["client"]> = [];

function caller(allowed: readonly string[]): ApiKeyCaller {
  return {
    keyId: "ak_test",
    contactId: "contact_test",
    displayName: "Claude Code (laptop)",
    scopes: ["mcp.read"],
    allowedMethods: new Set(allowed),
  };
}

beforeAll(() => {
  registerCoreGatewayHandler(WHOAMI, ({ client, respond }) => {
    seen.push(client);
    respond(true, { ok: true });
  });
  registerCoreGatewayHandler(OUTER, async ({ respond }) => {
    // Through the ambient request scope, exactly as a plugin runtime or the
    // session-input queue dispatches from inside a handler.
    const nested = await __testing.dispatchGatewayMethod<{ ran: boolean }>(
      INNER,
      {},
      { allowRemoteAuthorAttribution: true },
    );
    respond(true, { nested });
  });
  registerCoreGatewayHandler(INNER, ({ client, respond }) => {
    innerClients.push(client);
    respond(true, { ran: true });
  });
  setFallbackGatewayContext({} as GatewayRequestContext);
});

describe("dispatchGatewayMethodAs", () => {
  beforeAll(() => {
    setPluginGatewayMethodScopes({
      [WHOAMI]: WRITE_SCOPE,
      [OUTER]: WRITE_SCOPE,
      [INNER]: WRITE_SCOPE,
    });
  });

  afterAll(() => {
    setPluginGatewayMethodScopes(undefined);
  });
  it("dispatches as the key: the handler's client resolves to the caller, with its name and operator.write", async () => {
    const harness = caller([WHOAMI]);
    seen.length = 0;

    await expect(dispatchGatewayMethodAs(WHOAMI, {}, harness)).resolves.toEqual({ ok: true });

    expect(seen).toHaveLength(1);
    const client = seen[0];
    expect(resolveCallerIdentity(client)).toEqual({ kind: "api-key", caller: harness });
    expect(client?.connect?.role).toBe("operator");
    expect(client?.connect?.scopes).toEqual(["operator.write"]);
    expect(client?.connect?.client.displayName).toBe("Claude Code (laptop)");
  });

  it("refuses a method outside the allowlist before its handler runs", async () => {
    seen.length = 0;
    await expect(dispatchGatewayMethodAs(WHOAMI, {}, caller(["agents.list"]))).rejects.toThrow(
      /not permitted for this API key/,
    );
    expect(seen).toHaveLength(0);
  });

  it("never lends the harness's client to what its methods dispatch in-process: the nested call runs as the runtime", async () => {
    innerClients.length = 0;
    const harness = caller([OUTER]);

    await expect(dispatchGatewayMethodAs(OUTER, {}, harness)).resolves.toEqual({ nested: { ran: true } });

    expect(innerClients).toHaveLength(1);
    const inner = innerClients[0];
    expect(resolveCallerIdentity(inner)).toEqual({ kind: "connection" });
    expect(inner?.internal?.apiKeyCaller).toBeUndefined();
    expect(inner?.connect?.client.displayName).toBeUndefined();
    // The synthetic runtime client, with the permission the nested caller asked for.
    expect(inner?.connect?.scopes).toEqual(["operator.write"]);
    expect(inner?.internal?.allowRemoteAuthorAttribution).toBe(true);
    // The harness itself still cannot call the nested method.
    await expect(dispatchGatewayMethodAs(INNER, {}, harness)).rejects.toThrow(/not permitted for this API key/);
    expect(innerClients).toHaveLength(1);
  });

  it("keeps a read-only key off chat.send and off configuration, although operator.write would open them", async () => {
    const readOnly = caller(["agents.list", "chat.history.page"]);
    for (const method of ["chat.send", "sessions.delete", "config.patch", "apikeys.create", "health"]) {
      const refusal = await dispatchGatewayMethodAs(method, {}, readOnly).catch((error: unknown) => error);
      expect(refusal, method).toBeInstanceOf(Error);
      expect((refusal as Error).message, method).toMatch(/not permitted for this API key/);
      expect((refusal as Error & { gatewayCode?: string }).gatewayCode, method).toBe("INVALID_REQUEST");
    }
  });
});

function makePluginRecord(id = "test-plugin"): PluginRecord {
  return {
    id,
    name: id,
    source: `/plugins/${id}/index.mjs`,
    rootDir: `/plugins/${id}`,
    origin: "global",
    enabled: true,
    status: "loaded",
    toolNames: [],
    hookNames: [],
    channelIds: [],
    providerIds: [],
    speechProviderIds: [],
    mediaUnderstandingProviderIds: [],
    imageGenerationProviderIds: [],
    webSearchProviderIds: [],
    gatewayMethods: [],
    cliCommands: [],
    services: [],
    commands: [],
    httpRoutes: 0,
    hookCount: 0,
    configSchema: false,
  };
}

async function dispatchWithScopes(params: {
  method: string;
  scopes: string[];
  extraHandlers?: Record<string, (opts: { respond: (ok: boolean, payload?: unknown) => void }) => void>;
}) {
  let result: { ok: boolean; payload?: unknown; error?: { code: string; message: string } } | undefined;
  const client: GatewayRequestOptions["client"] = {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      client: { id: "gateway-client", version: "1", platform: "node", mode: "backend" },
      role: "operator",
      scopes: params.scopes,
    },
  };
  await handleGatewayRequest({
    req: { type: "req", id: "req-1", method: params.method, params: {} },
    client,
    isWebchatConnect: () => false,
    respond: (ok, payload, error) => {
      result = { ok, payload, error };
    },
    context: {} as GatewayRequestContext,
    ...(params.extraHandlers ? { extraHandlers: params.extraHandlers as never } : {}),
  });
  return result;
}

describe("plugin-declared gateway method scopes", () => {
  afterEach(() => {
    resetPluginRuntimeStateForTest();
  });

  it("refuses a write client on an undeclared plugin method with a helpful error and passes an admin client", async () => {
    const { registry, createApi } = createPluginRegistry({
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      runtime: {} as PluginRuntime,
      suppressGlobalCommands: true,
    });
    const api = createApi(makePluginRecord(), { config: {} as PlayerOneConfig });
    api.registerGatewayMethod("demoPlugin.undeclared", ({ respond }) => {
      respond(true, { ok: true });
    });
    setActivePluginRegistry(registry);

    const writeRes = await dispatchWithScopes({
      method: "demoPlugin.undeclared",
      scopes: [WRITE_SCOPE],
      extraHandlers: registry.gatewayHandlers as never,
    });
    expect(writeRes?.ok).toBe(false);
    expect(writeRes?.error?.code).toBe("INVALID_REQUEST");
    expect(writeRes?.error?.message).toBe(
      'plugin method demoPlugin.undeclared has no declared scope, so it needs operator.admin; the plugin can declare scope: "operator.write" at registration',
    );

    const adminRes = await dispatchWithScopes({
      method: "demoPlugin.undeclared",
      scopes: [ADMIN_SCOPE],
      extraHandlers: registry.gatewayHandlers as never,
    });
    expect(adminRes).toEqual({ ok: true, payload: { ok: true }, error: undefined });
  });

  it("passes a write client when a plugin declares scope: operator.write", async () => {
    const { registry, createApi } = createPluginRegistry({
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      runtime: {} as PluginRuntime,
      suppressGlobalCommands: true,
    });
    const api = createApi(makePluginRecord(), { config: {} as PlayerOneConfig });
    api.registerGatewayMethod(
      "demoPlugin.writeAction",
      ({ respond }) => {
        respond(true, { written: true });
      },
      { scope: "operator.write" },
    );
    setActivePluginRegistry(registry);

    const readRes = await dispatchWithScopes({
      method: "demoPlugin.writeAction",
      scopes: [READ_SCOPE],
      extraHandlers: registry.gatewayHandlers as never,
    });
    expect(readRes?.ok).toBe(false);
    expect(readRes?.error?.message).toBe("missing scope: operator.write");

    const writeRes = await dispatchWithScopes({
      method: "demoPlugin.writeAction",
      scopes: [WRITE_SCOPE],
      extraHandlers: registry.gatewayHandlers as never,
    });
    expect(writeRes).toEqual({ ok: true, payload: { written: true }, error: undefined });
  });

  it("never allows a plugin to lower a core or prefix-classified method's scope", async () => {
    const { registry, createApi } = createPluginRegistry({
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      runtime: {} as PluginRuntime,
      suppressGlobalCommands: true,
    });
    const api = createApi(makePluginRecord(), { config: {} as PlayerOneConfig });
    // Even if a plugin registers a method already classified in the static table
    // or by prefix with a lower scope, the static table must win.
    api.registerGatewayMethod(
      "config.patch",
      ({ respond }) => {
        respond(true, { lowered: true });
      },
      { scope: "operator.read" },
    );
    api.registerGatewayMethod(
      "sessions.delete",
      ({ respond }) => {
        respond(true, { lowered: true });
      },
      { scope: "operator.write" },
    );
    setActivePluginRegistry(registry);

    for (const method of ["config.patch", "sessions.delete"]) {
      const writeRes = await dispatchWithScopes({
        method,
        scopes: [READ_SCOPE, WRITE_SCOPE],
        extraHandlers: registry.gatewayHandlers as never,
      });
      expect(writeRes?.ok, method).toBe(false);
      expect(writeRes?.error?.message, method).toBe("missing scope: operator.admin");
    }
  });
});

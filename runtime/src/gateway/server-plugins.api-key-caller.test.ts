import { beforeAll, describe, expect, it } from "vitest";
import { type ApiKeyCaller, resolveCallerIdentity } from "./api-key-caller.js";
import { registerCoreGatewayHandler } from "./server-methods.js";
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

import { beforeAll, describe, expect, it } from "vitest";
import { type ApiKeyCaller, resolveCallerIdentity } from "./api-key-caller.js";
import { registerCoreGatewayHandler } from "./server-methods.js";
import type { GatewayRequestContext, GatewayRequestOptions } from "./server-methods/types.js";
import { dispatchGatewayMethodAs, setFallbackGatewayContext } from "./server-plugins.js";

/**
 * A coding harness calls the gateway in-process as its key, over the REAL
 * dispatcher and the REAL authorization (planning/easy-mcp/README.md, "The
 * caller identity" and "The allowlist").
 *
 * The case that bites is the one where the synthetic client's own authority
 * would have let a call through: it holds `operator.write`, which opens
 * `chat.send` and every other write method, so only the allowlist stands
 * between a read-only key and them.
 */

const WHOAMI = "test.mcp.whoami";
const seen: Array<GatewayRequestOptions["client"]> = [];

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

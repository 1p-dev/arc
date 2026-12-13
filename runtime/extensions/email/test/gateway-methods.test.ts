// The dry run reached over the gateway, which is how an operator reaches it.
//
// The case that matters here is the one a live probe on mai hit on its first
// call: an account whose `filters` block sets one key and leaves the rest to
// the schema. `resolveAccount` hands the account back as configured, defaults
// not applied, and a tier gate then indexed its table with undefined and threw
// "Cannot read properties of undefined (reading 'includes')". The live pipeline
// never saw it because the lenient channel parse applies defaults on the way
// in; the dry run reaches the account directly, so it has to parse too.

import type { PlayerOnePluginApi } from "player-one/plugin-sdk/core";
import { describe, expect, it, vi } from "vitest";
import { registerEmailGatewayMethods } from "../src/gateway-methods.js";

type Responder = (ok: boolean, payload?: unknown) => void;
type Handler = (args: {
  params?: Record<string, unknown>;
  respond: Responder;
  client?: { connect?: { scopes?: string[] } } | null;
}) => Promise<void> | void;

function accountWith(filters: Record<string, unknown>) {
  return {
    channels: {
      email: {
        defaultAccount: "support",
        accounts: {
          support: {
            address: "support@example.com",
            outbound: {
              smtp: { host: "smtp.example.com", user: "support@example.com", pass: "x" }, // secret-scan-ok -- test fixture
              from: "Support <support@example.com>",
            },
            filters,
          },
        },
      },
    },
  };
}

function registerWith(config: unknown) {
  const handlers = new Map<string, Handler>();
  const api = {
    registerGatewayMethod: (method: string, handler: Handler) => handlers.set(method, handler),
    runtime: { config: { loadConfig: async () => config } },
    logger: { info: vi.fn(), warn: vi.fn() },
  } as unknown as PlayerOnePluginApi;
  registerEmailGatewayMethods(api);
  return async (
    params: Record<string, unknown>,
    client: { connect?: { scopes?: string[] } } | null | undefined = { connect: { scopes: ["operator.admin"] } },
  ) => {
    let result: { ok: boolean; payload?: unknown } | null = null;
    await handlers.get("channels.email.filters.test")?.({
      params,
      client,
      respond: (ok, payload) => {
        result = { ok, payload };
      },
    });
    if (!result) {
      throw new Error("handler did not respond");
    }
    return result as { ok: boolean; payload?: unknown };
  };
}

describe("channels.email.filters.test", () => {
  it("answers for an account whose filter block sets one key and leaves the rest to the schema", async () => {
    const call = registerWith(accountWith({ requireSpf: "strict" }));

    const result = await call({ accountId: "support", message: { from: "alice@customer.com", spf: "fail" } });

    expect(result.ok).toBe(true);
    const payload = result.payload as { outcome: string; stage?: string; stages: Array<{ stage: string }> };
    expect(payload.outcome).toBe("reject");
    expect(payload.stage).toBe("spf");
    // Every gate is reported, including the ones the schema defaulted rather
    // than the operator writing them.
    expect(payload.stages.some((entry) => entry.stage === "dmarc")).toBe(true);
  });

  it("answers for an account with no filter block at all", async () => {
    const call = registerWith(accountWith({}));

    const result = await call({ accountId: "support", message: { from: "alice@customer.com" } });

    expect(result.ok).toBe(true);
    expect((result.payload as { outcome: string }).outcome).toBe("accept");
  });

  it("applies the schema's own defaults rather than treating an absent key as off", async () => {
    // rejectAutoSubmitted defaults to true, so an auto-submitted mail is
    // rejected even though the account never mentions the option.
    const call = registerWith(accountWith({ requireSpf: "off" }));

    const result = await call({
      accountId: "support",
      message: { from: "alice@customer.com", headers: { "auto-submitted": "auto-replied" } },
    });

    expect(result.ok).toBe(true);
    expect(result.payload).toMatchObject({ outcome: "reject", stage: "autosubmitted" });
  });

  it("falls back to the channel's default account when none is named", async () => {
    const call = registerWith(accountWith({ blockFrom: ["@spam.example"] }));

    const result = await call({ message: { from: "eve@spam.example" } });

    expect(result.ok).toBe(true);
    expect(result.payload).toMatchObject({ accountId: "support", outcome: "reject", stage: "blocked-sender" });
  });

  it("reports a missing sender and an unknown account as a failure, not as an accept", async () => {
    const call = registerWith(accountWith({}));

    expect((await call({ accountId: "support", message: {} })).ok).toBe(false);
    expect((await call({ accountId: "nope", message: { from: "a@b.com" } })).ok).toBe(false);
  });

  it("requires operator.admin scope inside the handler", async () => {
    const call = registerWith(accountWith({}));

    const writeOnly = await call(
      { accountId: "support", message: { from: "alice@example.com" } },
      { connect: { scopes: ["operator.read", "operator.write"] } },
    );
    expect(writeOnly.ok).toBe(false);
    expect(writeOnly.payload).toMatchObject({ error: "missing scope: operator.admin" });

    const missingClient = await call({ accountId: "support", message: { from: "alice@example.com" } }, null);
    expect(missingClient.ok).toBe(false);
    expect(missingClient.payload).toMatchObject({ error: "missing scope: operator.admin" });
  });
});

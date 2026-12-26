/**
 * A sandboxed caller of `routing` reads a pinned chain with stand-in account ids, and a set_* it sends back with one
 * stores the real account: a stand-in never reaches a saved route. A stand-in that maps to no account, or a real id
 * that may name the person, is refused with a plain answer and nothing is written. A trusted caller is unchanged.
 * The loopback gateway (the routing table), the auth store and the device identity are replaced.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const UUID_ID = "anthropic:5eed0001-7e57-4a11-8b0b-c0ffee000001";
const IDS = ["anthropic:default", UUID_ID];
const SIGN_IN_REASON = "Antigravity's sign-in on Pats-MacBook (~/pat) is not signed in. Nothing was started.";
const WHEN = [{ provider: "agent", value: "coder" }];

const store = vi.hoisted(() => ({
  table: {} as Record<string, unknown>,
  sets: 0,
  eligible: [] as Array<Record<string, unknown>>,
}));

vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  loadAuthProfileStore: () => ({
    version: 1,
    profiles: Object.fromEntries(IDS.map((id) => [id, { type: "oauth", provider: id.split(":")[0] }])),
  }),
}));

vi.mock("../../infra/canonical-gateway-device.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/canonical-gateway-device.js")>()),
  resolveCanonicalGatewayDeviceIdentity: () => ({
    deviceId: "device-1",
    publicKeyPem: "public",
    privateKeyPem: "fake-device-private-key",
  }),
}));

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string, params: Record<string, unknown>) => {
        if (method === "routing.get") {
          return { table: structuredClone(store.table) };
        }
        if (method === "routing.set") {
          store.sets += 1;
          store.table = structuredClone(params.table as Record<string, unknown>);
          return { diagnostics: [] };
        }
        if (method === "routing.eligibleHarnesses") {
          store.eligible.push(params);
          return {
            entry: params.entry,
            harnesses: [
              { harness: "claude", eligible: true },
              { harness: "antigravity", eligible: false, code: "pool_sign_in_not_signed_in", reason: SIGN_IN_REASON },
            ],
          };
        }
        return {};
      },
    }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

const { createRoutingTool } = await import("./routing.js");

function run(params: Record<string, unknown>, sandboxed?: boolean): Promise<Record<string, unknown>> {
  return (
    createRoutingTool({ sessionKey: "agent:main:main", ...(sandboxed === undefined ? {} : { sandboxed }) }).execute as (
      id: string,
      params: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>
  )("call", params);
}

const PINNED_CHAIN = [`anthropic/claude-opus-5@${UUID_ID}[high]`, "anthropic/claude-sonnet-5-5@anthropic:default"];

beforeEach(() => {
  store.table = { rules: [{ id: "coder", when: WHEN, use: { models: PINNED_CHAIN } }] };
  store.sets = 0;
  store.eligible = [];
});

describe("routing: pinned chains for a sandboxed caller", () => {
  it("reads the pin as a stand-in, and a set_rule sent back with it stores the real account", async () => {
    const got = await run({ action: "get" }, true);
    const text = JSON.stringify(got);
    expect(text).not.toContain("5eed0001");
    const standIn = /anthropic:acct-[0-9a-f]{10}/u.exec(text)?.[0];
    expect(standIn).toBeDefined();

    const chain = [`anthropic/claude-opus-5@${standIn}[high]`, "anthropic/claude-sonnet-5-5@anthropic:default"];
    const set = await run({ action: "set_rule", ruleId: "coder", when: WHEN, models: chain }, true);
    expect(set.status).toBe("ok");
    expect(JSON.stringify(set)).not.toContain("5eed0001");
    expect(store.table).toEqual({ rules: [{ id: "coder", when: WHEN, use: { models: PINNED_CHAIN } }] });
  });

  it("refuses a stand-in that names no account and a real id that may name the person, writing nothing", async () => {
    const forged = await run(
      {
        action: "set_rule",
        ruleId: "coder",
        when: WHEN,
        models: ["anthropic/claude-opus-5@anthropic:acct-0123456789"],
      },
      true,
    );
    expect(forged).toMatchObject({ status: "error", error: "not_found" });
    expect(String(forged.message)).toContain("anthropic:acct-0123456789");

    const real = await run({ action: "set_default", models: [`anthropic/claude-opus-5@${UUID_ID}`] }, true);
    expect(real).toMatchObject({ status: "error", error: "not_found" });
    expect(store.sets).toBe(0);
  });

  it("reads a pin as the router does: an alias, a space after the @, a dated model and an @ in the model id", async () => {
    const standIn = /anthropic:acct-[0-9a-f]{10}/u.exec(JSON.stringify(await run({ action: "get" }, true)))?.[0];
    expect(standIn).toBeDefined();
    const set = await run(
      {
        action: "set_rule",
        ruleId: "coder",
        when: WHEN,
        models: [
          `opus@${standIn}`,
          `anthropic/claude-opus-5@ ${standIn}[high]`,
          `anthropic/claude-opus-5@20250101@${standIn}`,
          `cloudflare/@cf/meta/m@${standIn}`,
        ],
      },
      true,
    );
    expect(set.status).toBe("ok");
    expect(store.table).toEqual({
      rules: [
        {
          id: "coder",
          when: WHEN,
          use: {
            models: [
              `opus@${UUID_ID}`,
              `anthropic/claude-opus-5@${UUID_ID}[high]`,
              `anthropic/claude-opus-5@20250101@${UUID_ID}`,
              `cloudflare/@cf/meta/m@${UUID_ID}`,
            ],
          },
        },
      ],
    });

    store.sets = 0;
    for (const entry of [`opus@${UUID_ID}`, `anthropic/claude-opus-5@ ${UUID_ID}`, "opus@anthropic:acct-0123456789"]) {
      const refused = await run({ action: "set_default", models: [entry] }, true);
      expect({ entry, refused }).toMatchObject({ entry, refused: { status: "error", error: "not_found" } });
    }
    expect(store.sets).toBe(0);
  });

  it("reads eligible_harnesses' entry the same way: a stand-in reaches the real account, a real id is refused", async () => {
    const standIn = /anthropic:acct-[0-9a-f]{10}/u.exec(JSON.stringify(await run({ action: "get" }, true)))?.[0];
    const entry = `anthropic/claude-opus-5@${standIn}[high,harness=claude]`;
    const answer = await run({ action: "eligible_harnesses", entry }, true);
    expect(answer).toMatchObject({ status: "ok", entry });
    expect(store.eligible).toMatchObject([{ entry: `anthropic/claude-opus-5@${UUID_ID}[high,harness=claude]` }]);

    store.eligible = [];
    for (const pin of [UUID_ID, "anthropic:acct-0123456789"]) {
      const refused = await run({ action: "eligible_harnesses", entry: `anthropic/claude-opus-5@${pin}` }, true);
      expect(refused).toMatchObject({ status: "error", error: "not_found" });
    }
    expect(store.eligible).toEqual([]);
  });

  it.each(["eligible_harnesses", "simulate"])(
    "%s: says why by code alone, naming no computer or home",
    async (action) => {
      const params = { action, entry: "anthropic/claude-opus-5" };
      const text = JSON.stringify(await run(params, true));
      expect(text).toContain("pool_sign_in_not_signed_in");
      expect(text).not.toContain("Pats-MacBook");
      expect(text).not.toContain("~/pat");
      expect(JSON.stringify(await run(params))).toContain(SIGN_IN_REASON);
    },
  );

  it("leaves a trusted caller's pins as it sends them", async () => {
    expect(JSON.stringify(await run({ action: "get" }))).toContain(UUID_ID);
    const set = await run({ action: "set_rule", ruleId: "coder", when: WHEN, models: PINNED_CHAIN }, false);
    expect(set.status).toBe("ok");
    expect(store.table).toEqual({ rules: [{ id: "coder", when: WHEN, use: { models: PINNED_CHAIN } }] });
  });
});

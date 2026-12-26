import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveAuthProfileStore } from "../../agents/auth-profiles.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * `sessions.create` and `sessions.patch` treat non-operator callers as agent-initiated when pinning a model:
 * an account used only when picked is refused for non-operator connections, routable accounts record
 * `modelInitiatedBy: "agent"`, and the operator's own connection retains person-pick semantics.
 */

const { sessionsHandlers } = await import("./sessions.js");
const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");
const { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } = await import("../../chat-catalog/store.js");
const { closeSessionsDb, setSessionsDbPathForTests } = await import("../../config/sessions/sessions-db.js");
const { loadSessionEntry } = await import("../session-utils.js");

let env: ReturnType<typeof createA2aTestEnvironment>;

const CATALOG = [{ id: "gpt-6", name: "GPT 6", provider: "openai", contextWindow: 128_000 }];

function createContext(catalog = CATALOG): GatewayRequestContext {
  return {
    broadcastToConnIds: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    loadGatewayModelCatalog: async () => catalog,
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

const OPERATOR_CLIENT = {
  connect: { role: "operator", scopes: ["operator.admin", "operator.write"], client: { id: "player-one-ui" } },
};
const NON_OWNER_APP_CLIENT = {
  connect: { role: "operator", scopes: ["operator.write"], client: { id: "player-one-ui" } },
  internal: { app: { source: "workspace", name: "app-other", mintedByOwner: false } },
};
const LOOPBACK_CLIENT = {
  connect: { role: "operator", scopes: ["operator.admin", "operator.write"], client: { id: "gateway-client" } },
};
const API_KEY_CLIENT = {
  connect: { role: "operator", scopes: ["operator.admin", "operator.write"], client: { id: "gateway-client" } },
  internal: {
    apiKeyCaller: {
      keyId: "ak_1",
      scopes: ["operator.admin"],
      allowedMethods: new Set(["sessions.patch", "sessions.create"]),
    },
  },
};

type Answer = { ok: boolean; payload?: Record<string, unknown>; error?: { message?: string } };

async function callSessionMethod(
  method: "sessions.create" | "sessions.patch",
  params: Record<string, unknown>,
  client: unknown,
  catalog = CATALOG,
): Promise<Answer> {
  let answer: Answer | undefined;
  await sessionsHandlers[method]({
    params,
    respond: ((ok: boolean, payload?: Record<string, unknown>, error?: Answer["error"]) => {
      answer = { ok, payload, error };
    }) as never,
    req: { type: "req", id: "1", method },
    client: client as never,
    isWebchatConnect: () => false,
    context: createContext(catalog),
  });
  if (!answer) {
    throw new Error(`${method} did not answer`);
  }
  return answer;
}

beforeEach(() => {
  env = createA2aTestEnvironment("sessions-account-pin-caller-");
  env.writeAgentsConfig([{ id: "main", default: true }]);
  fs.writeFileSync(
    path.join(env.directory, "1p.json"),
    `${JSON.stringify({
      agents: {
        list: [{ id: "main", default: true }],
        defaults: {
          models: {
            "openai/gpt-6": {},
            "openai/gpt-6@openai:kept": { alias: "kept-alias" },
          },
        },
      },
    })}\n`,
  );
  setSessionsDbPathForTests(path.join(env.directory, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(env.directory, "catalog.db"));
  setRoutingDbPathForTests(":memory:");
  saveAuthProfileStore({
    version: 1,
    profiles: {
      "openai:kept": { type: "api_key", provider: "openai", key: "sk-kept" }, // secret-scan-ok
      "openai:on": { type: "api_key", provider: "openai", key: "sk-on" }, // secret-scan-ok
    },
    accountPlace: { "openai:kept": "not_routable", "openai:on": "routable" },
  });
});

afterEach(() => {
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  env.dispose();
});

describe("sessions.create and sessions.patch caller attribution for named accounts", () => {
  it("refuses non-operator sessions.create naming an only-when-picked account and creates no row", async () => {
    for (const [idx, client] of [NON_OWNER_APP_CLIENT, LOOPBACK_CLIENT, API_KEY_CLIENT].entries()) {
      const key = `agent:main:aa:refused-${idx}`;
      const res = await callSessionMethod(
        "sessions.create",
        { key, agentId: "main", model: "openai/gpt-6@openai:kept" },
        client,
      );
      expect(res.ok).toBe(false);
      expect(res.error?.message).toContain("only when a person picks it");
      expect(loadSessionEntry(key).entry).toBeUndefined();
    }
  });

  it("stamps modelInitiatedBy=agent on non-operator sessions.create with a routable account", async () => {
    const key = "agent:main:aa:agent-routable";
    const res = await callSessionMethod(
      "sessions.create",
      { key, agentId: "main", model: "openai/gpt-6@openai:on" },
      NON_OWNER_APP_CLIENT,
    );
    expect(res.ok).toBe(true);
    expect(loadSessionEntry(key).entry).toMatchObject({
      authProfileOverride: "openai:on",
      modelInitiatedBy: "agent",
    });
  });

  it("allows operator sessions.create with an only-when-picked account as a person's pick", async () => {
    const key = "agent:main:aa:op-kept";
    const res = await callSessionMethod(
      "sessions.create",
      { key, agentId: "main", model: "openai/gpt-6@openai:kept" },
      OPERATOR_CLIENT,
    );
    expect(res.ok).toBe(true);
    const entry = loadSessionEntry(key).entry;
    expect(entry?.authProfileOverride).toBe("openai:kept");
    expect(entry?.modelInitiatedBy).toBeUndefined();
  });

  it("refuses non-operator sessions.patch naming an only-when-picked account directly or via alias", async () => {
    const key = "agent:main:aa:patch-target";
    expect((await callSessionMethod("sessions.create", { key, agentId: "main" }, OPERATOR_CLIENT)).ok).toBe(true);

    for (const [params, catalog] of [
      [{ key, model: "openai/gpt-6@openai:kept" }, CATALOG],
      [{ key, model: "kept-alias" }, []],
    ] as const) {
      const res = await callSessionMethod("sessions.patch", params, LOOPBACK_CLIENT, [...catalog]);
      expect(res, JSON.stringify({ params, res })).toMatchObject({
        ok: true,
        payload: {
          modelRefused: {
            kind: "MODEL_NOT_ROUTABLE",
            reason: "only_when_picked_account",
          },
        },
      });
      const entry = loadSessionEntry(key).entry;
      expect(entry?.authProfileOverride).toBeUndefined();
      expect(entry?.modelOverride).toBeUndefined();
    }
  });

  it("stamps modelInitiatedBy=agent on non-operator sessions.patch with a routable account and preserves operator picks", async () => {
    const key = "agent:main:aa:patch-routable";
    expect((await callSessionMethod("sessions.create", { key, agentId: "main" }, OPERATOR_CLIENT)).ok).toBe(true);

    const agentRes = await callSessionMethod(
      "sessions.patch",
      { key, model: "openai/gpt-6@openai:on" },
      LOOPBACK_CLIENT,
    );
    expect(agentRes.ok).toBe(true);
    expect(agentRes.payload?.modelRefused).toBeUndefined();
    expect(loadSessionEntry(key).entry).toMatchObject({
      authProfileOverride: "openai:on",
      modelInitiatedBy: "agent",
    });

    const opRes = await callSessionMethod(
      "sessions.patch",
      { key, model: "openai/gpt-6@openai:kept" },
      OPERATOR_CLIENT,
    );
    expect(opRes.ok).toBe(true);
    expect(opRes.payload?.modelRefused).toBeUndefined();
    expect(loadSessionEntry(key).entry?.authProfileOverride).toBe("openai:kept");
    expect(loadSessionEntry(key).entry?.modelInitiatedBy).toBeUndefined();
  });
});

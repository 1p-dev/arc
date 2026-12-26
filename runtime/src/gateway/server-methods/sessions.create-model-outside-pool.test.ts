import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveAuthProfileStore } from "../../agents/auth-profiles.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { writeAccountPool } from "../../agents/routing/pools-store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../../agents/routing/store.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * `sessions.create` with a model the new chat's account pool can't run: the operator's chat is still made, on its
 * route, and the answer says so. For any other caller the call fails and no chat is made.
 */

const { sessionsHandlers } = await import("./sessions.js");
const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");
const { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } = await import("../../chat-catalog/store.js");
const { closeSessionsDb, setSessionsDbPathForTests } = await import("../../config/sessions/sessions-db.js");
const { loadSessionEntry } = await import("../session-utils.js");

const MODEL = "openai/gpt-6";
const OPERATOR = {
  connect: { role: "operator", scopes: ["operator.admin", "operator.write"], client: { id: "player-one-ui" } },
};
const API_KEY = {
  connect: { role: "operator", scopes: ["operator.admin", "operator.write"], client: { id: "gateway-client" } },
  internal: {
    apiKeyCaller: { keyId: "ak_1", scopes: ["operator.admin"], allowedMethods: new Set(["sessions.create"]) },
  },
};

type Answer = { ok: boolean; payload?: Record<string, unknown>; error?: { message?: string } };

let env: ReturnType<typeof createA2aTestEnvironment>;

async function create(key: string, client: unknown): Promise<Answer> {
  let answer: Answer | undefined;
  await sessionsHandlers["sessions.create"]({
    params: { key, agentId: "main", model: MODEL },
    respond: ((ok: boolean, payload?: Record<string, unknown>, error?: Answer["error"]) => {
      answer = { ok, payload, error };
    }) as never,
    req: { type: "req", id: "1", method: "sessions.create" },
    client: client as never,
    isWebchatConnect: () => false,
    context: {
      broadcastToConnIds: vi.fn(),
      getSessionEventSubscriberConnIds: () => new Set<string>(),
      loadGatewayModelCatalog: async () => [
        { id: "gpt-6", name: "GPT 6", provider: "openai", contextWindow: 128_000 },
        { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "anthropic", contextWindow: 200_000 },
      ],
      logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
    } as unknown as GatewayRequestContext,
  });
  if (!answer) {
    throw new Error("sessions.create did not answer");
  }
  return answer;
}

beforeEach(() => {
  env = createA2aTestEnvironment("sessions-create-model-outside-pool-");
  const list = [{ id: "main", default: true }];
  env.writeAgentsConfig(list);
  fs.writeFileSync(path.join(env.directory, "1p.json"), `${JSON.stringify({ agents: { list } })}\n`);
  setSessionsDbPathForTests(path.join(env.directory, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(env.directory, "catalog.db"));
  setRoutingDbPathForTests(":memory:");
  const allowed = { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" } as const;
  saveAuthProfileStore({
    version: 1,
    profiles: {
      "anthropic:work": { type: "api_key", provider: "anthropic", key: "k-a" }, // secret-scan-ok: inert fixture
      "openai:other": { type: "api_key", provider: "openai", key: "k-o" }, // secret-scan-ok: inert fixture
    },
    accountPlace: { "anthropic:work": "routable", "openai:other": "routable" },
    arcUse: { "anthropic:work": allowed, "openai:other": allowed },
  } as AuthProfileStore);
  // The model's one account is outside the pool the new chat pays from.
  writeAccountPool({
    id: "default",
    name: "Default Pool",
    isDefault: true,
    accountOrder: ["anthropic:work"],
    strategy: { kind: "inherit" },
  });
  writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-5"] } });
  flushRouterCaches();
});

afterEach(() => {
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  flushRouterCaches();
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  env.dispose();
});

describe("sessions.create with a model the new chat's account pool can't run", () => {
  it("makes the operator's chat on its route, and says the model was refused", async () => {
    const key = "agent:main:aa:operator-outside-pool";

    const answer = await create(key, OPERATOR);

    expect(answer.error).toBeUndefined();
    expect(answer).toMatchObject({
      ok: true,
      payload: { modelRefused: { kind: "MODEL_NOT_IN_POOL", candidate: MODEL } },
    });
    const entry = loadSessionEntry(key).entry;
    expect(entry?.sessionId).toBeTruthy();
    expect(entry?.providerOverride).toBeUndefined();
    expect(entry?.modelOverride).toBeUndefined();
  });

  it("refuses an API key's call and makes no chat", async () => {
    const key = "agent:main:aa:api-key-outside-pool";

    const answer = await create(key, API_KEY);

    expect(answer.ok).toBe(false);
    expect(answer.error?.message).toContain(`Can't switch to \`${MODEL}\``);
    expect(loadSessionEntry(key).entry).toBeUndefined();
  });
});

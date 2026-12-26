import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "../gateway/server-methods/types.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "./routing/store.js";
import { resetSubagentRegistryForTests } from "./subagent-registry.js";

/**
 * End-to-end subagent spawn model pin verification through the real in-process
 * `applyOperatorSessionPatch` and the real `sessions.patch` gateway handler
 * (called as `gateway-client`, matching `callGateway` in production):
 * - operator `/subagents spawn --model provider/model@only-when-picked` (`modelNamedByOperator: true`) succeeds;
 * - operator-configured `subagents.model` naming an only-when-picked account succeeds;
 * - agent-named spawn model naming an only-when-picked account is refused and unwound.
 */

const state = vi.hoisted(() => ({
  callGateway: vi.fn(),
  catalog: [{ id: "gpt-6", name: "GPT 6", provider: "openai", contextWindow: 128_000 }],
}));

vi.mock("../gateway/call.js", () => ({
  callGateway: (opts: unknown) => state.callGateway(opts),
}));

vi.mock("./model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-catalog.js")>()),
  loadModelCatalog: async () => state.catalog,
}));

vi.mock("./subagent-announce.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./subagent-announce.js")>()),
  buildSubagentSystemPrompt: () => "system-prompt",
}));

vi.mock("./subagent-depth.js", () => ({
  getSubagentDepthFromSessionStore: () => 0,
}));

vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => ({ hasHooks: () => false }),
}));

const { spawnSubagentDirect } = await import("./subagent-spawn.js");
const { createA2aTestEnvironment } = await import("../a2a/a2a.test-helpers.js");
const { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } = await import("../chat-catalog/store.js");
const { clearConfigCache } = await import("../config/config.js");
const { closeSessionsDb, setSessionsDbPathForTests } = await import("../config/sessions/sessions-db.js");
const { sessionsHandlers } = await import("../gateway/server-methods/sessions.js");
const { loadSessionEntry } = await import("../gateway/session-utils.js");

let env: ReturnType<typeof createA2aTestEnvironment>;

const LOOPBACK_GATEWAY_CLIENT = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write"],
    client: { id: "gateway-client", mode: "backend" },
  },
  internal: {
    allowMessageOrigin: true,
    allowEphemeralSessionDelete: true,
  },
};

function createGatewayContext(): GatewayRequestContext {
  return {
    broadcastToConnIds: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    loadGatewayModelCatalog: async () => state.catalog,
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

async function dispatchRealSessionsMethod(
  method: "sessions.patch" | "sessions.delete",
  params: Record<string, unknown>,
) {
  let answer: { ok: boolean; payload?: unknown; error?: { message?: string } } | undefined;
  await sessionsHandlers[method]({
    params,
    respond: ((ok: boolean, payload?: unknown, error?: { message?: string }) => {
      answer = { ok, payload, error };
    }) as never,
    req: { type: "req", id: "1", method },
    client: LOOPBACK_GATEWAY_CLIENT as never,
    isWebchatConnect: () => false,
    context: createGatewayContext(),
  });
  if (!answer?.ok) {
    throw new Error(answer?.error?.message ?? `${method} failed`);
  }
  return answer.payload;
}

function writeTestConfig(extraDefaults: Record<string, unknown> = {}) {
  const agentsList = [{ id: "main", default: true, subagents: { allowAgents: ["beta"] } }, { id: "beta" }];
  env.writeAgentsConfig(agentsList);
  fs.writeFileSync(
    path.join(env.directory, "1p.json"),
    `${JSON.stringify({
      session: { mainKey: "main", scope: "per-sender" },
      agents: {
        list: agentsList,
        defaults: {
          workspace: env.directory,
          ...extraDefaults,
        },
      },
    })}\n`,
  );
  clearConfigCache();
}

beforeEach(() => {
  resetSubagentRegistryForTests();
  env = createA2aTestEnvironment("subagent-spawn-op-pin-");
  writeTestConfig();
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

  state.callGateway.mockReset();
  state.callGateway.mockImplementation(async (opts: { method?: string; params?: Record<string, unknown> }) => {
    if (opts.method === "sessions.patch") {
      return await dispatchRealSessionsMethod("sessions.patch", opts.params ?? {});
    }
    if (opts.method === "sessions.delete") {
      return await dispatchRealSessionsMethod("sessions.delete", opts.params ?? {});
    }
    if (opts.method === "agent") {
      return { runId: "run-1", status: "accepted", acceptedAt: Date.now() };
    }
    return {};
  });
});

afterEach(() => {
  resetSubagentRegistryForTests();
  clearConfigCache();
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  env.dispose();
});

describe("subagent spawn operator vs agent named-account pins", () => {
  it("honours an operator /subagents spawn --model naming an only-when-picked account", async () => {
    const result = await spawnSubagentDirect(
      { task: "run check", model: "openai/gpt-6@openai:kept" },
      { agentSessionKey: "agent:main:main", agentChannel: "discord", modelNamedByOperator: true },
    );

    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ status: "accepted", modelApplied: true });
    const entry = loadSessionEntry(result.childSessionKey!).entry;
    expect(entry).toMatchObject({
      providerOverride: "openai",
      modelOverride: "gpt-6",
      authProfileOverride: "openai:kept",
      authProfileOverrideSource: "user",
    });
    expect(entry?.modelInitiatedBy).toBeUndefined();
  });

  it("honours operator-configured subagents.model naming an only-when-picked account", async () => {
    writeTestConfig({ subagents: { model: "openai/gpt-6@openai:kept" } });

    const result = await spawnSubagentDirect(
      { task: "run configured default" },
      { agentSessionKey: "agent:main:main", agentChannel: "discord" },
    );

    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ status: "accepted", modelApplied: true });
    const entry = loadSessionEntry(result.childSessionKey!).entry;
    expect(entry).toMatchObject({
      providerOverride: "openai",
      modelOverride: "gpt-6",
      authProfileOverride: "openai:kept",
      authProfileOverrideSource: "user",
    });
    expect(entry?.modelInitiatedBy).toBeUndefined();
  });

  it("refuses an agent-initiated spawn naming an only-when-picked account and unwinds the child row", async () => {
    const result = await spawnSubagentDirect(
      { task: "agent spawn", model: "openai/gpt-6@openai:kept" },
      { agentSessionKey: "agent:main:main", agentChannel: "discord" },
    );

    expect(result).toMatchObject({ status: "error" });
    expect((result as { error?: string }).error).toContain("only when a person picks it");
    expect(loadSessionEntry(result.childSessionKey!).entry).toBeUndefined();
  });

  it("still refuses a direct gateway-client sessions.patch omitting initiatedBy on a named-account pin", async () => {
    await expect(
      dispatchRealSessionsMethod("sessions.patch", {
        key: "agent:beta:subagent:direct-rpc-check",
        model: "openai/gpt-6@openai:kept",
      }),
    ).rejects.toThrow(/only when a person picks it|session not found/i);
  });
});

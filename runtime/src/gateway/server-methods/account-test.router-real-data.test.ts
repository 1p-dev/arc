/**
 * Real-data router connection Test verification (T-1210, D-1209 gate step 1).
 *
 * Fake ONLY for the router's HTTP side: serves the real CLIProxyAPI `/v1/models` Claude entries (which list retired `claude-3-5-haiku-20241022` alongside active Claude 5.5 models), runs real
 * bundled `cliproxy` discovery + `loadModelCatalog` + `providers.testAccount` + `probeProviderAccount` over real
 * localhost HTTP. The fake router answers 404 then 503 for unservable retired models and 200 SSE for active Claude 5.5
 * models, matching D-1209 gate run 1.
 */

import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cliproxyPlugin from "../../../extensions/cliproxy/index.js";
import ollamaPlugin from "../../../extensions/ollama/index.js";
import playerOneModelsPlugin from "../../../extensions/player-one-models/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { loadModelCatalog, resetModelCatalogCache } from "../../agents/model-catalog.js";
import { ensurePlayerOneModelsJson } from "../../agents/models-config.js";
import { discoveredModelFromRaw, parseOpenAICompatModelEntry } from "../../agents/models-config.providers.discovery.js";
import { registerDiscoveredProviders } from "../../agents/pi-model-discovery.js";
import type { AccountTestResult } from "../../agents/providers/account-test/contract.js";
import { clearDiscoveredModelMetadata } from "../../agents/providers/discovered-model-metadata.js";
import {
  getDiscoveredModels,
  refreshProviderDiscovery,
  resetDiscoveryCacheForTests,
} from "../../agents/providers/discovery-cache.js";
import { clearRouterCapabilitiesCache } from "../../agents/providers/router-capabilities.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { resolvePlayerOneCanonicalAuthDir } from "../../canon/paths.js";
import { clearConfigCache, loadConfig } from "../../config/config.js";
import { clearPluginManifestRegistryCache } from "../../plugins/manifest-registry.js";
import { clearProviderRuntimeHookCache } from "../../plugins/provider-runtime.js";
import { createTempHomeEnv } from "../../test-utils/temp-home.js";
import { accountTestHandlers } from "./account-test.js";
import { modelsHandlers } from "./models.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([cliproxyPlugin, ollamaPlugin, playerOneModelsPlugin]);

type FixtureModel = { id: string; object: string; created: number; owned_by: string };

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REAL_ROUTER_MODELS_FIXTURE = path.resolve(
  THIS_DIR,
  "../../agents/providers/router-model-map/test-fixtures/router-models-sample.json",
);

const SERVABLE_CLAUDE_MODELS = new Set([
  "claude-haiku-5-5",
  "claude-sonnet-5-5",
  "claude-opus-5-5",
  "claude-fable-5-1",
  "claude-fable-5-2",
]);

function loadRealClaudeModels(): FixtureModel[] {
  const raw = JSON.parse(fs.readFileSync(REAL_ROUTER_MODELS_FIXTURE, "utf8")) as { data: FixtureModel[] };
  return raw.data.filter((entry) => entry.owned_by === "anthropic");
}

function sseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function anthropicOkSse(model: string): string {
  return (
    sseEvent("message_start", {
      type: "message_start",
      message: {
        id: "msg_router_test_ok",
        type: "message",
        role: "assistant",
        content: [],
        model,
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 8, output_tokens: 0 },
      },
    }) +
    sseEvent("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }) +
    sseEvent("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "OK" },
    }) +
    sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }) +
    sseEvent("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 2 },
    }) +
    sseEvent("message_stop", { type: "message_stop" })
  );
}

type FakeRouterHandle = {
  baseUrl: string;
  inferenceCalls: Array<{ path: string; model?: string; status: number }>;
  setServeActiveModels: (serve: boolean) => void;
  close: () => Promise<void>;
};

async function startFakeCliProxyRouter(params: {
  expectedKey: string;
  models: FixtureModel[];
}): Promise<FakeRouterHandle> {
  const inferenceCalls: Array<{ path: string; model?: string; status: number }> = [];
  const cooledModels = new Set<string>();
  let serveActiveModels = true;

  const server = http.createServer((req, res) => {
    const url = req.url ?? "/";
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    const apiKeyHeader = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : "";
    const authorized = auth === `Bearer ${params.expectedKey}` || apiKeyHeader === params.expectedKey;

    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (!authorized) {
        res.writeHead(401, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ error: { message: "unauthorized" } }));
        return;
      }

      if (req.method === "GET" && url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ object: "list", data: params.models }));
        return;
      }

      if (req.method === "POST" && (url === "/v1/messages" || url === "/v1/chat/completions")) {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const body = rawBody ? (JSON.parse(rawBody) as { model?: string }) : {};
        if (!body.model) {
          // Empty body `{}` is the router capability probe checking whether the wire exists.
          res.writeHead(400, { "content-type": "application/json", connection: "close" });
          res.end(
            JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "model required" } }),
          );
          return;
        }

        if (!SERVABLE_CLAUDE_MODELS.has(body.model)) {
          const status = cooledModels.has(body.model) ? 503 : 404;
          cooledModels.add(body.model);
          inferenceCalls.push({ path: url, model: body.model, status });
          res.writeHead(status, { "content-type": "application/json", connection: "close" });
          res.end(
            status === 404
              ? JSON.stringify({
                  type: "error",
                  error: { type: "not_found_error", message: `model: ${body.model}` },
                })
              : JSON.stringify({
                  type: "error",
                  error: { type: "overloaded_error", code: "model_cooldown", message: `${body.model} is cooling down` },
                }),
          );
          return;
        }

        if (!serveActiveModels) {
          inferenceCalls.push({ path: url, model: body.model, status: 503 });
          res.writeHead(503, { "content-type": "application/json", connection: "close" });
          res.end(
            JSON.stringify({
              type: "error",
              error: { type: "api_error", code: "auth_unavailable", message: "no healthy upstream credentials" },
            }),
          );
          return;
        }

        inferenceCalls.push({ path: url, model: body.model, status: 200 });
        if (url === "/v1/messages") {
          res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
          res.end(anthropicOkSse(body.model));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
        res.end(
          `data: ${JSON.stringify({
            id: "chatcmpl_router_test_ok",
            object: "chat.completion.chunk",
            created: 1764460800,
            model: body.model,
            choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
          })}\n\ndata: [DONE]\n\n`,
        );
        return;
      }

      res.writeHead(404, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("failed to bind fake router");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    inferenceCalls,
    setServeActiveModels: (serve: boolean) => {
      serveActiveModels = serve;
    },
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe("client-key-only CLIProxyAPI Test with real router model list (T-1210)", () => {
  const clientKey = "fixture-cliproxy-gate-key"; // secret-scan-ok: inert test fixture
  let tempHome: Awaited<ReturnType<typeof createTempHomeEnv>>;
  let dbDir = "";
  let fakeRouter: FakeRouterHandle | null = null;

  beforeEach(async () => {
    tempHome = await createTempHomeEnv("account-test-router-real-");
    dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "account-test-router-db-"));
    setProvidersDbPathForTests(path.join(dbDir, "providers.db"));
    setRoutingDbPathForTests(path.join(dbDir, "routing.db"));
    clearConfigCache();
    recheckAuthSingleStoreEnabled();
    clearRuntimeAuthProfileStoreSnapshots();
    resetDiscoveryCacheForTests();
    clearDiscoveredModelMetadata();
    clearRouterCapabilitiesCache();
    clearPluginManifestRegistryCache();
    clearProviderRuntimeHookCache();
    resetModelCatalogCache();
  });

  afterEach(async () => {
    if (fakeRouter) {
      await fakeRouter.close();
      fakeRouter = null;
    }
    clearRuntimeAuthProfileStoreSnapshots();
    resetDiscoveryCacheForTests();
    clearDiscoveredModelMetadata();
    clearRouterCapabilitiesCache();
    clearPluginManifestRegistryCache();
    clearProviderRuntimeHookCache();
    resetModelCatalogCache();
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    clearConfigCache();
    await tempHome.restore();
    fs.rmSync(dbDir, { recursive: true, force: true });
  });

  async function invokeTestAccount(): Promise<AccountTestResult> {
    const respond = vi.fn();
    await accountTestHandlers["providers.testAccount"]({
      params: { provider: "cliproxy", account: "cliproxy:default" },
      respond: respond as never,
      context: {
        loadGatewayModelCatalog: async () => await loadModelCatalog({ config: loadConfig(), useCache: false }),
      } as never,
      client: null,
      req: { type: "req", id: "req-test-router", method: "providers.testAccount" },
      isWebchatConnect: () => false,
    });
    const [ok, payload] = respond.mock.calls[0] as [boolean, { result: AccountTestResult }];
    expect(ok).toBe(true);
    return payload.result;
  }

  it("passes Test on claude-haiku-5-5 when the real router list includes unservable claude-3-5-haiku-20241022, and fails when active chat stops working", async () => {
    const claudeModels = loadRealClaudeModels();
    expect(claudeModels.some((m) => m.id === "claude-3-5-haiku-20241022")).toBe(true);
    expect(claudeModels.some((m) => m.id === "claude-haiku-5-5")).toBe(true);

    fakeRouter = await startFakeCliProxyRouter({ expectedKey: clientKey, models: claudeModels });

    const authDir = resolvePlayerOneCanonicalAuthDir();
    fs.mkdirSync(authDir, { recursive: true });
    const authStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": {
          type: "api_key",
          provider: "cliproxy",
          key: clientKey, // secret-scan-ok: inert test fixture
        },
      },
    };
    fs.writeFileSync(path.join(authDir, "auth-profiles.json"), JSON.stringify(authStore), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();

    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: `${fakeRouter.baseUrl}/v1`,
        api: "openai-completions",
        discovery: true,
        enabled: true,
      },
      "connect",
    );
    clearConfigCache();

    await refreshProviderDiscovery({
      resolveApiKeys: () => ({ cliproxy: { apiKey: clientKey, profileId: "cliproxy:default" } }),
      discover: {
        ollama: async () => [],
        openaiCompat: async ({ baseUrl, apiKey, onRawModels }) => {
          const response = await fetch(`${baseUrl.replace(/\/+$/u, "")}/models`, {
            headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
          });
          const payload = (await response.json()) as { data?: unknown[] };
          const raw = (payload.data ?? [])
            .map((entry) => parseOpenAICompatModelEntry(entry))
            .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
          onRawModels?.(raw);
          return raw.map((entry) => discoveredModelFromRaw(entry));
        },
      },
    });
    registerDiscoveredProviders({ registerProvider: () => {} });

    const discovered = getDiscoveredModels("cliproxy");
    expect(discovered.some((m) => m.id === "claude-3-5-haiku-20241022")).toBe(true);
    expect(discovered.some((m) => m.id === "claude-haiku-5-5")).toBe(true);

    const cfg = loadConfig();
    const agentDir = resolvePlayerOneCodingAgentDir();
    await ensurePlayerOneModelsJson(cfg, agentDir);
    resetModelCatalogCache();

    // Working router that lists retired unservable claude-3-5-haiku-20241022 alongside active Claude 5.5 models:
    // Test must pick claude-haiku-5-5 and pass without touching claude-3-5-haiku-20241022.
    const passResult = await invokeTestAccount();
    expect(passResult).toMatchObject({
      ok: true,
      provider: "cliproxy",
      account: "cliproxy:default",
      via: "chat",
      model: "cliproxy/claude-haiku-5-5",
    });
    expect(fakeRouter.inferenceCalls).toEqual([expect.objectContaining({ model: "claude-haiku-5-5", status: 200 })]);

    // `models.list` stamps `testModel: true` on the exact same model Test uses.
    const listRespond = vi.fn();
    await modelsHandlers["models.list"]({
      params: {},
      respond: listRespond as never,
      context: {
        loadGatewayModelCatalog: async () => await loadModelCatalog({ config: loadConfig(), useCache: false }),
      } as never,
      client: null,
      req: { type: "req", id: "req-models-list", method: "models.list" },
      isWebchatConnect: () => false,
    });
    const [listOk, listPayload] = listRespond.mock.calls[0] as [
      boolean,
      { models: Array<{ provider: string; id: string; testModel?: boolean }> },
    ];
    expect(listOk).toBe(true);
    expect(listPayload.models.find((m) => m.provider === "cliproxy" && m.id === "claude-haiku-5-5")?.testModel).toBe(
      true,
    );
    // Claude 3.5 Haiku is superseded (to Haiku 5.5) since catalogue revision 236; the router's dated snapshot of it is
    // still listed as the router gave it, and is never the test model.
    const retired = listPayload.models.find((m) => m.provider === "cliproxy" && m.id === "claude-3-5-haiku-20241022");
    expect(retired).toBeDefined();
    expect(retired?.testModel).toBeUndefined();

    // When active chat models stop serving (503 auth_unavailable), Test matches chat and reports failing.
    fakeRouter.setServeActiveModels(false);
    const failResult = await invokeTestAccount();
    expect(failResult).toMatchObject({
      ok: false,
      provider: "cliproxy",
      account: "cliproxy:default",
      via: "chat",
      model: "cliproxy/claude-haiku-5-5",
    });
  });
});

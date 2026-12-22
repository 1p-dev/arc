/**
 * Whole runs of a scheduled job and of a webhook whose first model fails after the prompt is stored: the run goes on
 * with the next model of its list. The provider's fetch is the only thing faked; the route, the walk, the runner, the
 * tools, the account store and the transcript are the real ones.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { realCatalogue } from "../../../test/helpers/models.js";
import { scaleTestTimeout } from "../../../test/helpers/timeout-scale.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { onAgentEvent } from "../../infra/agent-events.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin]);

const RUN_BUDGET_MS = scaleTestTimeout(120_000);
const home = fs.mkdtempSync(path.join(os.tmpdir(), "job-next-model-"));
const workspace = path.join(home, "workspace");

const FIRST = realCatalogue.recommended("anthropic");
const SECOND = realCatalogue.where(
  "another Claude chat model",
  (row) => row.provider === "anthropic" && row.id !== FIRST.id && row.alias !== undefined,
);
const THIRD = realCatalogue.where(
  "a third Claude chat model",
  (row) => row.provider === "anthropic" && row.id !== FIRST.id && row.id !== SECOND.id,
);

type Wire = { model: string; messages: Array<{ role: string; content: unknown }> };
const requests: Array<Wire & { credential: string }> = [];
/** The models at their limit. */
let limited: Set<string> = new Set();
/**
 * What the first model answers, request by request: its limit, or a tool call before it. A fresh install offers this
 * run no tool, so the call is answered with an error: what is counted is how often it is made and handed on.
 */
let firstModel: Array<"limit" | "tool-call"> = [];

const event = (type: string, data: Record<string, unknown>) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

function stream(model: string, block: Record<string, unknown>, delta: Record<string, unknown>, stopReason: string) {
  const body = [
    event("message_start", {
      message: {
        id: "msg_test",
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }),
    event("content_block_start", { index: 0, content_block: block }),
    event("content_block_delta", { index: 0, delta }),
    event("content_block_stop", { index: 0 }),
    event("message_delta", { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 1 } }),
    event("message_stop", {}),
  ].join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

async function providerFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/v1/messages")) {
    throw new TypeError(`no network in this test: ${request.method} ${request.url}`);
  }
  const wire = (await request.json()) as Wire;
  requests.push({ ...wire, credential: request.headers.get("x-api-key") ?? "" });
  if (!limited.has(wire.model)) {
    return stream(
      wire.model,
      { type: "text", text: "" },
      { type: "text_delta", text: `done by ${wire.model}` },
      "end_turn",
    );
  }
  if (wire.model === FIRST.id && firstModel.shift() === "tool-call") {
    return stream(
      wire.model,
      { type: "tool_use", id: "toolu_test", name: "write", input: {} },
      { type: "input_json_delta", partial_json: JSON.stringify({ path: "report.txt", content: "one" }) },
      "tool_use",
    );
  }
  return Response.json(
    { type: "error", error: { type: "rate_limit_error", message: "This request would exceed your rate limit." } },
    { status: 429 },
  );
}

const HOOK_STAMP = {
  kind: "internal_system",
  sourceChannel: "hook",
  sourceTool: "gateway.hooks.agent",
  origin: "hook",
} as const;

describe("an unattended run whose first model fails", () => {
  let cfg: PlayerOneConfig;
  let modules: Awaited<ReturnType<typeof load>>;
  let runs = 0;

  async function load() {
    return {
      cron: await import("../isolated-agent.js"),
      config: await import("../../config/config.js"),
      authStore: await import("../../agents/auth-profiles/store.js"),
      sessionsDb: await import("../../config/sessions/sessions-db.js"),
      routing: await import("../../agents/routing/store.js"),
      pools: await import("../../agents/routing/pools-store.js"),
      router: await import("../../agents/routing/router.js"),
      modelCatalog: await import("../../agents/model-catalog.js"),
      providers: await import("../../agents/providers/store.js"),
    };
  }

  /** One run on the saved list, from the scheduler or a webhook; the tools it ran, and how it ended. */
  async function run(from: "scheduler" | "webhook", fallbacks?: string[]) {
    runs += 1;
    const now = Date.now();
    const send = vi.fn();
    const tools: string[] = [];
    const stop = onAgentEvent((entry) => {
      if (entry.stream === "tool" && entry.data.phase === "start") {
        tools.push(String(entry.data.name));
      }
    });
    const result = await modules.cron.runCronIsolatedAgentTurn({
      cfg,
      deps: {
        sendMessageWhatsApp: send,
        sendMessageTelegram: send,
        sendMessageDiscord: send,
        sendMessageSlack: send,
        sendMessageSignal: send,
        sendMessageIMessage: send,
      },
      job: {
        id: `job-${runs}`,
        name: "daily report",
        enabled: true,
        createdAtMs: now,
        updatedAtMs: now,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: {
          kind: "agentTurn",
          message: "Send the daily report.",
          origin: "operator",
          ...(fallbacks ? { fallbacks } : {}),
        },
        delivery: { mode: "none" },
        state: {},
      },
      message: "Send the daily report.",
      lane: "cron",
      sessionKey: from === "webhook" ? `hook:${runs}` : `cron:job-${runs}`,
      ...(from === "webhook"
        ? { messageOrigin: "hook" as const, inputProvenance: HOOK_STAMP, deliveryContract: "shared" as const }
        : {}),
    });
    stop();
    return { status: result.status, error: result.error, tools };
  }

  beforeAll(async () => {
    vi.stubEnv("HOME", home);
    vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(home, ".1p"));
    vi.stubGlobal("fetch", providerFetch);
    fs.mkdirSync(path.join(home, ".1p"), { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(
      path.join(home, ".1p", "1p.json"),
      JSON.stringify({
        agents: { list: [{ id: "main" }], defaults: { workspace } },
        plugins: { enabled: true, allow: [anthropicPlugin.id] },
      }),
    );
    modules = await load();
    modules.sessionsDb.setSessionsDbPathForTests(path.join(home, "sessions.db"));
    cfg = modules.config.loadConfig();
  }, RUN_BUDGET_MS);

  beforeEach(async () => {
    vi.stubGlobal("fetch", providerFetch);
    requests.length = 0;
    firstModel = [];
    limited = new Set([FIRST.id]);
    const dir = fs.mkdtempSync(path.join(home, "install-"));
    modules.routing.setRoutingDbPathForTests(path.join(dir, "routing.db"));
    modules.providers.setProvidersDbPathForTests(path.join(dir, "providers.db"));
    const at = "2026-12-01T00:00:00Z";
    // Its own accounts for each case: a limit rests an account in memory, past the store this case starts with.
    const inPool = `anthropic:in-pool-${path.basename(dir)}`;
    const outside = `anthropic:outside-${path.basename(dir)}`;
    const ids = [inPool, outside];
    const each = <T>(value: T): Record<string, T> => Object.fromEntries(ids.map((id) => [id, value]));
    modules.authStore.saveAuthProfileStore({
      version: 1,
      profiles: {
        [inPool]: { type: "api_key", provider: "anthropic", key: "sk-ant-api03-in-pool" }, // secret-scan-ok: inert fixture
        [outside]: { type: "api_key", provider: "anthropic", key: "sk-ant-api03-outside" }, // secret-scan-ok: inert fixture
      },
      arcUse: each({ allowed: true, by: "operator", at }),
      accountPlace: each("routable"),
      ownerBilling: each({ default: { mode: "flat_rate", by: "operator", at }, models: {} }),
    } as AuthProfileStore);
    modules.pools.writeAccountPool({
      id: "default",
      name: "Default",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: [inPool],
    });
    modules.routing.writeRoutingTable({ default: { models: [FIRST.ref, SECOND.ref] } });
    modules.modelCatalog.resetModelCatalogCacheForTest();
    modules.router.flushRouterCaches();
    await modules.router.primeRouterCatalog(cfg);
  });

  afterAll(() => {
    modules.sessionsDb.setSessionsDbPathForTests(null);
    modules.routing.setRoutingDbPathForTests(null);
    modules.providers.setProvidersDbPathForTests(null);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  });

  it.each([
    ["a scheduled job, down the list it was saved with", "scheduler", [THIRD.ref], THIRD.id],
    ["a scheduled job with no list, down the default order", "scheduler", undefined, SECOND.id],
    ["a webhook's run, down the default order", "webhook", undefined, SECOND.id],
  ] as const)(
    "goes on with the next model, on the same prompt and inside the pool: %s",
    async (_name, from, fallbacks, next) => {
      expect(await run(from, fallbacks ? [...fallbacks] : undefined)).toMatchObject({ status: "ok" });
      const models = requests.map((request) => request.model);
      expect([...new Set(models)]).toEqual([FIRST.id, next]);
      expect(models.at(-1)).toBe(next);
      expect(JSON.stringify(requests.at(-1)?.messages)).toContain("Send the daily report.");
      expect(new Set(requests.map((request) => request.credential))).toEqual(new Set(["sk-ant-api03-in-pool"]));
    },
    RUN_BUDGET_MS,
  );

  it(
    "doesn't make a tool call again that the first model had made",
    async () => {
      firstModel = ["tool-call"];
      expect(await run("scheduler")).toMatchObject({ status: "ok", tools: ["write"] });
      const last = requests.at(-1);
      expect(last?.model).toBe(SECOND.id);
      // The second model sees the call and its result, once each.
      const seen = JSON.stringify(last?.messages);
      expect(seen.match(/"type":"tool_use"/g)).toHaveLength(1);
      expect(seen.match(/"type":"tool_result"/g)).toHaveLength(1);
    },
    RUN_BUDGET_MS,
  );
});

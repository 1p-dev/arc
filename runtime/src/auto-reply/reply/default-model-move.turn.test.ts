/**
 * What runs on which model, and at what level, before and after the operator answers the offer to move the saved default
 * (`gateway/default-model-move.ts`). Whole chat turns and a scheduled run: the provider's fetch is the only thing faked.
 * The Inbox entry says each of these things, so each is asked of a request as it left.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import kimiPlugin from "../../../extensions/kimi-coding/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { recommendMovedModel } from "../../../test/helpers/default-model-move.js";
import { realCatalogue } from "../../../test/helpers/models.js";
import { scaleTestTimeout } from "../../../test/helpers/timeout-scale.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import type { CronJob } from "../../cron/types.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { getActivePluginRegistry, getActivePluginRegistryKey, setActivePluginRegistry } from "../../plugins/runtime.js";
import type { MsgContext } from "../templating.js";

type PluginRegistry = NonNullable<ReturnType<typeof getActivePluginRegistry>>;

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
const PLUGINS = [anthropicPlugin, kimiPlugin];
useBundledProviderPlugins(PLUGINS);

const TURN_BUDGET_MS = scaleTestTimeout(120_000);
const home = fs.mkdtempSync(path.join(os.tmpdir(), "default-model-move-turn-"));
const configFile = path.join(home, ".1p", "1p.json");
const ACCOUNT = "anthropic:key";
const OTHER_ACCOUNT = "kimi:key";

/** Each request that left: the model it asked and the level it asked it at. */
const sent: Array<{ model: string; effort: string | undefined }> = [];
/** The models the account answers with a not-found. */
const refused = new Set<string>();

async function providerFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/v1/messages")) {
    throw new TypeError(`no network in this test: ${request.method} ${request.url}`);
  }
  const body = (await request.json()) as { model: string; output_config?: { effort?: string } };
  sent.push({ model: body.model, effort: body.output_config?.effort });
  if (refused.has(body.model)) {
    const error = { type: "not_found_error", message: `model: ${body.model}` };
    return Response.json({ type: "error", error }, { status: 404 });
  }
  const event = (type: string, data: Record<string, unknown>) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const answer = [
    event("message_start", {
      message: {
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: body.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }),
    event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
    event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "done" } }),
    event("content_block_stop", { index: 0 }),
    event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }),
    event("message_stop", {}),
  ].join("");
  return new Response(answer, { headers: { "content-type": "text/event-stream" } });
}

describe("chats, runs and levels around a move of the saved default", () => {
  let plugins: { registry: PluginRegistry; key: string } | undefined;
  let installs = 0;
  let modules: Awaited<ReturnType<typeof load>>;
  let from: string;
  let to: string;

  async function load() {
    return {
      holder: await import("../../catalog/catalogue-holder.js"),
      catalogue: await import("../../catalog/curated-models.js"),
      config: await import("../../config/config.js"),
      reply: await import("./get-reply.js"),
      cron: await import("../../cron/isolated-agent.js"),
      authStore: await import("../../agents/auth-profiles/store.js"),
      sessionsDb: await import("../../config/sessions/sessions-db.js"),
      sessions: await import("../../config/sessions.js"),
      routing: await import("../../agents/routing/store.js"),
      pools: await import("../../agents/routing/pools-store.js"),
      router: await import("../../agents/routing/router.js"),
      modelCatalog: await import("../../agents/model-catalog.js"),
      providers: await import("../../agents/providers/store.js"),
      pins: await import("../../sessions/model-overrides.js"),
      move: await import("../../gateway/default-model-move.js"),
      operator: await import("../../channels/operator/registry.js"),
      operatorDb: await import("../../player-one-db/orchestration-store.js"),
      refusals: await import("../../canon/model-account-refusal.js"),
    };
  }

  const cfg = (): PlayerOneConfig => modules.config.loadConfig();

  /** A fresh install with one key, a saved default (and whatever else the table holds) and its effort settings. */
  async function install(table: ModelRoutingConfig, defaults: Record<string, unknown> = {}): Promise<void> {
    const { authStore, config, pools, providers, router, routing } = modules;
    installs += 1;
    const dir = path.join(home, `install-${installs}`);
    fs.mkdirSync(dir, { recursive: true });
    routing.setRoutingDbPathForTests(path.join(dir, "routing.db"));
    providers.setProvidersDbPathForTests(path.join(dir, "providers.db"));
    modules.operatorDb.setOrchestrationDbPathForTests(path.join(dir, "orchestration.db"));
    modules.refusals.clearModelAccountRefusals();
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        agents: {
          list: [{ id: "main" }],
          defaults: { workspace: path.join(home, "workspace"), ...defaults },
        },
        plugins: { enabled: true, allow: PLUGINS.map((plugin) => plugin.id) },
      }),
    );
    config.clearRuntimeConfigSnapshot();
    config.clearConfigCache();
    const at = "2026-12-01T00:00:00Z";
    const each = <T>(value: T): Record<string, T> => ({ [ACCOUNT]: value, [OTHER_ACCOUNT]: value });
    authStore.saveAuthProfileStore({
      version: 1,
      profiles: {
        [ACCOUNT]: { type: "api_key", provider: "anthropic", key: "sk-ant-api03-test" }, // secret-scan-ok: inert fixture
        [OTHER_ACCOUNT]: { type: "api_key", provider: "kimi", key: "sk-kimi-test" }, // secret-scan-ok: inert fixture
      },
      arcUse: each({ allowed: true, by: "operator", at }),
      accountPlace: each("routable"),
      ownerBilling: each({ default: { mode: "flat_rate", by: "operator", at }, models: {} }),
    } as unknown as AuthProfileStore);
    pools.writeAccountPool({
      id: "default",
      name: "Default",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: [ACCOUNT, OTHER_ACCOUNT],
    });
    routing.writeRoutingTable(table);
    modules.modelCatalog.resetModelCatalogCacheForTest();
    router.flushRouterCaches();
    await router.primeRouterCatalog(cfg());
  }

  /** The operator presses Switch on the offer. */
  async function pressSwitch(): Promise<void> {
    const { move, operator, refusals } = modules;
    refusals.noteModelServedByAccount({ provider: "anthropic", modelId: to, profileId: ACCOUNT });
    move.registerDefaultModelMoveAnswer();
    expect(await move.offerDefaultModelMove()).toBe(true);
    const [entry] = operator.listOperatorRequests();
    const answered = await operator.respondToOperatorRequest({
      requestId: entry.id,
      answer: entry.options?.[0] ?? "",
      via: "in-app",
      answeredAsOperator: true,
      overOperatorConnection: true,
    });
    expect(answered.request?.outcome).toContain("Your default is now Opus 5.6.");
  }

  /** One message in `chat`: what it asked for. */
  async function say(chat: string): Promise<(typeof sent)[number][]> {
    const start = sent.length;
    await modules.reply.getReplyFromConfig(
      {
        Body: "hello",
        RawBody: "hello",
        CommandBody: "hello",
        BodyForAgent: "hello",
        SessionKey: `agent:main:webchat:${chat}`,
        Provider: "webchat",
        Surface: "webchat",
        ChatType: "direct",
        CommandAuthorized: true,
      } as MsgContext,
      {},
      cfg(),
    );
    return sent.slice(start);
  }

  function chatRow(chat: string): SessionEntry | undefined {
    const { getSessionEntry, resolveStorePath } = modules.sessions;
    return getSessionEntry(resolveStorePath(undefined, { agentId: "main" }), `agent:main:webchat:${chat}`);
  }

  async function runScheduled(): Promise<(typeof sent)[number][]> {
    const start = sent.length;
    const now = Date.now();
    const result = await modules.cron.runCronIsolatedAgentTurn({
      cfg: cfg(),
      deps: {} as never,
      job: {
        id: "job-1",
        name: "job-1",
        enabled: true,
        createdAtMs: now,
        updatedAtMs: now,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "hello", deliver: false },
        state: {},
      } as unknown as CronJob,
      message: "hello",
      sessionKey: "cron:job-1",
    });
    expect(result.status).toBe("ok");
    return sent.slice(start);
  }

  async function pick(chat: string, model: string): Promise<void> {
    const { resolveStorePath, upsertSessionStoreEntry } = modules.sessions;
    const entry: SessionEntry = { sessionId: `session-${chat}`, updatedAt: Date.now() };
    modules.pins.applyModelOverrideToSessionEntry({ entry, selection: { provider: "anthropic", model } });
    await upsertSessionStoreEntry({
      storePath: resolveStorePath(undefined, { agentId: "main" }),
      sessionKey: `agent:main:webchat:${chat}`,
      entry,
    });
  }

  beforeAll(async () => {
    vi.stubEnv("HOME", home);
    vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(home, ".1p"));
    vi.stubGlobal("fetch", providerFetch);
    fs.mkdirSync(path.join(home, ".1p"), { recursive: true });
    fs.mkdirSync(path.join(home, "workspace"), { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify({ agents: { list: [{ id: "main" }] } }));
    modules = await load();
    ({ from, to } = modules.move.DEFAULT_MODEL_MOVE);
    modules.sessionsDb.setSessionsDbPathForTests(path.join(home, "sessions.db"));
  }, TURN_BUDGET_MS);

  beforeEach(() => {
    // The global setup takes stubbed variables back after every case.
    vi.stubEnv("HOME", home);
    vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(home, ".1p"));
    if (plugins && getActivePluginRegistryKey() !== plugins.key) {
      setActivePluginRegistry(plugins.registry, plugins.key);
    }
    vi.stubGlobal("fetch", providerFetch);
    recommendMovedModel();
    refused.clear();
    sent.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    const registry = getActivePluginRegistry();
    const key = getActivePluginRegistryKey();
    if (registry && key) {
      plugins = { registry, key };
    }
    modules.holder.replaceCatalogue(modules.holder.bundledCatalogue());
  });

  afterAll(() => {
    modules.sessionsDb.setSessionsDbPathForTests(null);
    modules.operatorDb.closeOrchestrationDb();
    modules.operatorDb.setOrchestrationDbPathForTests(null);
    modules.routing.setRoutingDbPathForTests(null);
    modules.providers.setProvidersDbPathForTests(null);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  });

  it(
    "moves an open chat and a scheduled job that follow the default from their next message or run, at the new model's own level",
    async () => {
      await install({ default: { models: [`anthropic/${from}`] } });
      await pick("picked", from);
      const old = { model: from, effort: "high" };
      const moved = { model: to, effort: "medium" };
      expect(await say("open")).toEqual([old]);
      expect(await say("picked")).toEqual([old]);
      expect(await runScheduled()).toEqual([old]);

      await pressSwitch();

      expect(await say("open")).toEqual([moved]);
      expect(await say("new")).toEqual([moved]);
      expect(await runScheduled()).toEqual([moved]);
      // A chat with a model of its own stays on it.
      expect(await say("picked")).toEqual([old]);
    },
    TURN_BUDGET_MS,
  );

  it.each<[string, (ref: string) => [ModelRoutingConfig, Record<string, unknown>?], string]>([
    ["on the default's own row", (ref) => [{ default: { models: [`${ref}[xhigh]`] } }], "xhigh"],
    [
      "for the model on the Effort tab",
      (ref) => [{ default: { models: [ref] } }, { models: { [ref]: { params: { thinking: "max" } } } }],
      "max",
    ],
    ["for all models", (ref) => [{ default: { models: [ref] } }, { thinkingDefault: "low" }], "low"],
  ])(
    "keeps a level set %s",
    async (_name, setup, level) => {
      await install(...setup(`anthropic/${from}`));
      expect(await say(`level-before-${installs}`)).toEqual([{ model: from, effort: level }]);
      await pressSwitch();
      expect(await say(`level-before-${installs}`)).toEqual([{ model: to, effort: level }]);
    },
    TURN_BUDGET_MS,
  );

  it(
    "leaves a rule, and a pool with a model order of its own, on their own model",
    async () => {
      const old = `anthropic/${from}`;
      await install({
        lists: { mine: { models: [old] } },
        default: { models: [old] },
        rules: [{ id: "voice", when: [{ provider: "surface", value: "voice" }], use: { models: [old] } }],
      });
      await pressSwitch();
      const starts = (context: Record<string, unknown>) => {
        const route = modules.router.resolveRoute({ cfg: cfg(), context });
        return route.source === "none" ? [route.source] : [route.source, route.primary.model];
      };
      expect(starts({})).toEqual(["default", to]);
      expect(starts({ surface: "voice" })).toEqual(["rule", from]);

      modules.pools.writeAccountPool({
        id: "default",
        name: "Default",
        isDefault: true,
        strategy: { kind: "profile", profileId: "mine" },
        accountOrder: [ACCOUNT, OTHER_ACCOUNT],
      });
      expect(starts({})).toEqual(["pool_strategy", from]);
      expect((await say("pool-order")).map((request) => request.model)).toEqual([from]);
    },
    TURN_BUDGET_MS,
  );

  it(
    "goes on to the other provider in the saved order when the account refuses every Claude model",
    async () => {
      const other = realCatalogue.recommended("kimi");
      await install({ default: { models: [`anthropic/${from}`, other.ref] } });
      await pressSwitch();
      for (const row of modules.catalogue.curatedRowsForProvider("anthropic")) {
        refused.add(row.id);
      }
      const asked = (await say("all-refused")).map((request) => request.model);
      expect(asked.slice(0, 2)).toEqual([to, from]);
      expect(asked.at(-1)).toBe(other.id);
    },
    TURN_BUDGET_MS,
  );

  // Last: it runs a day ahead, and the caches the turns share do not expect the clock to come back.
  it(
    "answers from the older model in the same turn when the account refuses the newer one, and asks for it again a day later",
    async () => {
      const other = realCatalogue.recommended("kimi");
      await install({ default: { models: [`anthropic/${from}`, other.ref] } });
      await pressSwitch();
      const saved = modules.routing.readRoutingTable().default;
      expect(saved).toEqual({ models: [`anthropic/${to}`, other.ref] });
      const told: string[] = [];
      const stop = onAgentEvent((event) => {
        if (event.stream === "lifecycle" && event.data.phase === "fallback") {
          told.push(String(event.data.reasonSummary));
        }
      });

      refused.add(to);
      // The same account, before the other provider's model that is next in the saved order.
      expect(await say("refused")).toEqual([
        { model: to, effort: "medium" },
        { model: from, effort: "high" },
      ]);
      expect((await say("refused")).map((request) => request.model)).toEqual([from]);
      expect(told).toEqual(["Your Claude connection doesn't offer Claude Opus 5.6 yet"]);
      stop();
      // What the operator chose stands, and the chat keeps following it.
      expect(modules.routing.readRoutingTable().default).toEqual(saved);
      expect(chatRow("refused")?.modelOverride).toBeUndefined();

      refused.clear();
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 25 * 60 * 60 * 1000 });
      expect(await say("refused")).toEqual([{ model: to, effort: "medium" }]);
      expect(await say("new-a-day-later")).toEqual([{ model: to, effort: "medium" }]);
    },
    TURN_BUDGET_MS,
  );
});

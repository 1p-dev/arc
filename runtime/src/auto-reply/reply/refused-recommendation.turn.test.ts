/**
 * Whole chat turns on an install that follows the recommended model, when its connection refuses that model or doesn't
 * list it. The provider's fetch is the only thing faked: the route, the walk, the runner, the account store and the
 * chat's row are the real ones, on this build's own catalogue with one newer model put in front as recommended.
 *
 * The refusals are the providers' own shapes: Anthropic's 404 and its client-version 400 (a sign-in asking for a model
 * newer than the client it claims), and a CLIProxyAPI router's 400 for a model it has no account for.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import cliproxyPlugin from "../../../extensions/cliproxy/index.js";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import kimiPlugin from "../../../extensions/kimi-coding/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { realCatalogue } from "../../../test/helpers/models.js";
import { scaleTestTimeout } from "../../../test/helpers/timeout-scale.js";
import type { AuthProfileCredential, AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { getActivePluginRegistry, getActivePluginRegistryKey, setActivePluginRegistry } from "../../plugins/runtime.js";
import type { MsgContext } from "../templating.js";

type PluginRegistry = NonNullable<ReturnType<typeof getActivePluginRegistry>>;

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
const PLUGINS = [anthropicPlugin, anthropicSubscriptionPlugin, cliproxyPlugin, kimiPlugin];
useBundledProviderPlugins(PLUGINS);

const home = fs.mkdtempSync(path.join(os.tmpdir(), "refused-recommendation-"));
const TURN_BUDGET_MS = scaleTestTimeout(120_000);

/** The model the catalogue recommended until now, and the newer one it recommends in this file. */
const BEFORE = realCatalogue.recommended("anthropic");
const NEWEST = { id: "claude-test-newest", name: "Claude Test Newest" };

type Refusal = { status: number; body: unknown };
const NOT_FOUND: Refusal = {
  status: 404,
  body: { type: "error", error: { type: "not_found_error", message: `model: ${NEWEST.id}` } },
};
const CLIENT_VERSION: Refusal = {
  status: 400,
  body: {
    type: "error",
    error: {
      type: "invalid_request_error",
      message:
        "Claude Code 2.1.75 does not support this model; version 2.1.251 or newer is required. Run 'claude update' to update.",
    },
  },
};
const ROUTER_UNKNOWN: Refusal = {
  status: 400,
  body: {
    error: {
      message: `unknown provider for model ${NEWEST.id}`,
      type: "invalid_request_error",
      code: "model_not_found",
    },
  },
};
const RATE_LIMIT: Refusal = {
  status: 429,
  body: { type: "error", error: { type: "rate_limit_error", message: "This request would exceed your rate limit." } },
};

const sent: string[] = [];
/** The credential each request in `sent` carried. */
const sentWith: string[] = [];
let refusal: Refusal | undefined;
/** A limit on one account, whatever model it is asked for: the credential it is on. */
let limited: string | undefined;

function answer(model: string): string {
  const event = (type: string, data: Record<string, unknown>) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  return [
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
    event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
    event("content_block_delta", { index: 0, delta: { type: "text_delta", text: `answer from ${model}` } }),
    event("content_block_stop", { index: 0 }),
    event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }),
    event("message_stop", {}),
  ].join("");
}

async function providerFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/v1/messages")) {
    throw new TypeError(`no network in this test: ${request.method} ${request.url}`);
  }
  const { model } = (await request.json()) as { model: string };
  sent.push(model);
  sentWith.push(request.headers.get("authorization") ?? request.headers.get("x-api-key") ?? "");
  if (limited && sentWith.at(-1)?.endsWith(limited) && !model.endsWith(NEWEST.id)) {
    return Response.json(RATE_LIMIT.body, { status: RATE_LIMIT.status });
  }
  if (refusal && model.endsWith(NEWEST.id)) {
    return Response.json(refusal.body, { status: refusal.status });
  }
  return new Response(answer(model), { headers: { "content-type": "text/event-stream" } });
}

const KEY: AuthProfileCredential = { type: "api_key", provider: "anthropic", key: "sk-ant-api03-test" }; // secret-scan-ok: inert fixture
const SIGN_IN: AuthProfileCredential = {
  type: "oauth",
  provider: "anthropic",
  access: "sk-ant-oat01-test", // secret-scan-ok: inert fixture
  refresh: "sk-ant-ort01-test", // secret-scan-ok: inert fixture
  expires: Date.now() + 86_400_000,
};
const SECOND_SIGN_IN: AuthProfileCredential = {
  type: "oauth",
  provider: "anthropic",
  access: "sk-ant-oat01-second", // secret-scan-ok: inert fixture
  refresh: "sk-ant-ort01-second", // secret-scan-ok: inert fixture
  expires: Date.now() + 86_400_000,
};
const OTHER_PROVIDER: AuthProfileCredential = { type: "api_key", provider: "kimi", key: "sk-kimi-test" }; // secret-scan-ok: inert fixture
const ROUTER: AuthProfileCredential = { type: "api_key", provider: "cliproxy", key: "router-test-key" }; // secret-scan-ok: inert fixture

function routerAccount(servedModels: string[]): AuthProfileCredential {
  return {
    type: "api_key",
    provider: "anthropic",
    key: "router-test-key", // secret-scan-ok: inert fixture
    accountKind: "subscription",
    servedModels,
    servedKinds: ["chat"],
    display: { plan: "max", status: "active" },
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a1",
      ref: "a1",
      label: "CLIProxyAPI",
    },
  };
}

describe("a turn on the recommended model its connection refuses", () => {
  let cfg: PlayerOneConfig;
  /** The plugin registry the turns load. The global setup swaps it for a stub after every case. */
  let plugins: { registry: PluginRegistry; key: string } | undefined;
  let installs = 0;
  let modules: Awaited<ReturnType<typeof load>>;

  async function load() {
    return {
      format: await import("../../catalog/catalogue-format.js"),
      holder: await import("../../catalog/catalogue-holder.js"),
      config: await import("../../config/config.js"),
      reply: await import("./get-reply.js"),
      command: await import("../../commands/agent.js"),
      authStore: await import("../../agents/auth-profiles/store.js"),
      sessionsDb: await import("../../config/sessions/sessions-db.js"),
      sessions: await import("../../config/sessions.js"),
      routing: await import("../../agents/routing/store.js"),
      pools: await import("../../agents/routing/pools-store.js"),
      router: await import("../../agents/routing/router.js"),
      adapters: await import("../../agents/providers/virtual-account-adapter.js"),
      modelCatalog: await import("../../agents/model-catalog.js"),
      providers: await import("../../agents/providers/store.js"),
      refusals: await import("../../canon/model-account-refusal.js"),
      pins: await import("../../sessions/model-overrides.js"),
    };
  }

  /** This build's catalogue with a newer Anthropic model recommended in front of the one it recommends now. */
  function recommendNewest(): void {
    const { catalogueSourceDir, readCatalogueSources, buildCatalogueSnapshot, replaceCatalogue } = modules.holder;
    const { index, files } = readCatalogueSources(catalogueSourceDir());
    const file = structuredClone(files.get("anthropic")) as { models: Array<Record<string, unknown>> };
    const before = file.models.find((row) => row.id === BEFORE.id);
    if (!before) {
      throw new Error("the recommended Anthropic row is not in the source file");
    }
    const { alias: _alias, harnessNames: _names, otherIds: _ids, defaultFrom: _claim, ...row } = before;
    // The new row alone claims the default, by the flag or by a build capability.
    for (const each of file.models) {
      delete each.recommended;
      delete each.defaultFrom;
    }
    // The latest of its peers, as the model recommended until now is.
    before.releasedAt = "2098-01-01";
    file.models.unshift({ ...row, ...NEWEST, recommended: true, releasedAt: "2099-01-01" });
    const published = modules.format.buildPublishedCatalogue(index, new Map([...files, ["anthropic", file]]));
    const snapshot = buildCatalogueSnapshot({
      index: published.index,
      indexBytes: published.indexBytes,
      files: new Map(published.providers.map((provider) => [provider.id, provider.bytes])),
      origin: "bundled",
    });
    if (!snapshot.ok) {
      throw new Error(snapshot.errors.join("\n"));
    }
    replaceCatalogue(snapshot.value);
  }

  /** A fresh install holding `profiles`, all in the Default pool and used automatically, with `saved` as its default. */
  async function install(profiles: Record<string, AuthProfileCredential>, saved?: string[]): Promise<void> {
    const { authStore, pools, providers, refusals, router, routing } = modules;
    installs += 1;
    const dir = path.join(home, `install-${installs}`);
    fs.mkdirSync(dir, { recursive: true });
    routing.setRoutingDbPathForTests(path.join(dir, "routing.db"));
    providers.setProvidersDbPathForTests(path.join(dir, "providers.db"));
    refusals.clearModelAccountRefusals();
    if (profiles["cliproxy:default"]) {
      providers.upsertProvider(
        { id: "cliproxy", type: "cliproxy", enabled: true, discovery: false, baseUrl: "http://127.0.0.1:8317/v1" },
        "operator",
      );
    }
    const ids = Object.keys(profiles);
    const at = "2026-12-01T00:00:00Z";
    const each = <T>(value: T): Record<string, T> => Object.fromEntries(ids.map((id) => [id, value]));
    authStore.saveAuthProfileStore({
      version: 1,
      profiles,
      arcUse: each({ allowed: true, by: "operator", at }),
      accountPlace: each("routable"),
      ownerBilling: each({ default: { mode: "flat_rate", by: "operator", at }, models: {} }),
    } as AuthProfileStore);
    pools.writeAccountPool({
      id: "default",
      name: "Default",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: ids.filter((id) => id !== "cliproxy:default"),
    });
    if (saved) {
      routing.writeRoutingTable({ default: { models: saved } });
    }
    // As connecting an account does: the model list holds the rows of the providers connected when it was read.
    modules.modelCatalog.resetModelCatalogCacheForTest();
    // A turn by the agent command loads the plugins again, and leaves the router's adapter unregistered for the next.
    modules.adapters.registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
    router.flushRouterCaches();
    await router.primeRouterCatalog(cfg);
  }

  /** One message in `chat`; the models asked, in order, what the person reads, and the chat's row after it. */
  async function say(
    chat: string,
    surface = "webchat",
  ): Promise<{ asked: string[]; text: string; told: string[]; row: SessionEntry | undefined }> {
    const told: string[] = [];
    const stop = onAgentEvent((event) => {
      if (event.stream === "lifecycle" && event.data.phase === "fallback") {
        told.push(String(event.data.reasonSummary));
      }
    });
    const sessionKey = `agent:main:webchat:${chat}`;
    const from = sent.length;
    const reply = await modules.reply.getReplyFromConfig(
      {
        Body: "hello",
        RawBody: "hello",
        CommandBody: "hello",
        BodyForAgent: "hello",
        SessionKey: sessionKey,
        Provider: surface,
        Surface: surface,
        ChatType: "direct",
        CommandAuthorized: true,
      } as MsgContext,
      {},
      cfg,
    );
    stop();
    const { getSessionEntry, resolveStorePath } = modules.sessions;
    return {
      told,
      asked: sent.slice(from),
      text: [reply]
        .flat()
        .map((payload) => payload?.text ?? "")
        .join("\n"),
      row: getSessionEntry(resolveStorePath(undefined, { agentId: "main" }), sessionKey),
    };
  }

  /** The same message by the agent command, which the web app's chats and the API run. */
  async function sayByCommand(
    chat: string,
  ): Promise<{ asked: string[]; told: string[]; row: SessionEntry | undefined }> {
    const sessionKey = `agent:main:webchat:${chat}`;
    const told: string[] = [];
    const stop = onAgentEvent((event) => {
      if (event.stream === "lifecycle" && event.data.phase === "fallback") {
        told.push(String(event.data.reasonSummary));
      }
    });
    const from = sent.length;
    const quiet = () => {};
    await modules.command.agentCommand(
      { message: "hello", sessionKey, printReply: false },
      { log: quiet, error: quiet, exit: quiet },
    );
    stop();
    const { getSessionEntry, resolveStorePath } = modules.sessions;
    return {
      asked: sent.slice(from),
      told,
      row: getSessionEntry(resolveStorePath(undefined, { agentId: "main" }), sessionKey),
    };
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
    fs.writeFileSync(
      path.join(home, ".1p", "1p.json"),
      JSON.stringify({
        agents: { list: [{ id: "main" }], defaults: { workspace: path.join(home, "workspace") } },
        // Under vitest a config that says nothing of plugins has them off, and a provider whose plugin is off never
        // enters a route.
        plugins: { enabled: true, allow: PLUGINS.map((plugin) => plugin.id) },
      }),
    );
    modules = await load();
    modules.sessionsDb.setSessionsDbPathForTests(path.join(home, "sessions.db"));
    cfg = modules.config.loadConfig();
  }, TURN_BUDGET_MS);

  beforeEach(() => {
    if (plugins && getActivePluginRegistryKey() !== plugins.key) {
      setActivePluginRegistry(plugins.registry, plugins.key);
    }
    vi.stubGlobal("fetch", providerFetch);
    recommendNewest();
    refusal = undefined;
    limited = undefined;
    sent.length = 0;
    sentWith.length = 0;
  });

  afterEach(() => {
    const registry = getActivePluginRegistry();
    const key = getActivePluginRegistryKey();
    if (registry && key) {
      plugins = { registry, key };
    }
    vi.useRealTimers();
    modules.holder.replaceCatalogue(modules.holder.bundledCatalogue());
    modules.refusals.clearModelAccountRefusals();
  });

  afterAll(() => {
    modules.sessionsDb.setSessionsDbPathForTests(null);
    modules.routing.setRoutingDbPathForTests(null);
    modules.providers.setProvidersDbPathForTests(null);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  });

  it(
    "serves the recommended model when nothing refuses it",
    async () => {
      await install({ "anthropic:key": KEY });
      const turn = await say("control");
      expect(turn.asked).toEqual([NEWEST.id]);
      expect(turn.text).toBe(`answer from ${NEWEST.id}`);
    },
    TURN_BUDGET_MS,
  );

  it.each([
    ["an API key, model not found", { "anthropic:key": KEY }, NOT_FOUND],
    ["a sign-in, model not found", { "anthropic:sign-in": SIGN_IN }, NOT_FOUND],
    ["a sign-in, client version refused", { "anthropic:sign-in": SIGN_IN }, CLIENT_VERSION],
    ["another provider connected too", { "anthropic:key": KEY, "kimi:key": OTHER_PROVIDER }, NOT_FOUND],
  ])(
    "answers from the model before it, in the same turn: %s",
    async (_name, profiles, refused) => {
      await install(profiles);
      refusal = refused;
      const first = await say(`refused-${installs}`);
      expect(first.asked).toEqual([NEWEST.id, BEFORE.id]);
      expect(first.text).toBe(`answer from ${BEFORE.id}`);
      // The chat says what happened in plain words, and is not pinned to the model that answered.
      expect(first.row?.fallbackNoticeReason).toBe(`Your Claude connection doesn't offer ${NEWEST.name} yet`);
      expect(first.told).toEqual([`Your Claude connection doesn't offer ${NEWEST.name} yet`]);
      expect(first.row?.modelOverride).toBeUndefined();
      expect((await say(`refused-${installs}`)).told).toEqual([]);

      const later = await say(`later-${installs}`);
      expect(later.asked).toEqual([BEFORE.id]);
      expect(later.text).toBe(`answer from ${BEFORE.id}`);
      const usage = modules.authStore.ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }).usageStats;
      expect(Object.values(usage ?? {}).filter((stats) => stats.cooldownUntil || stats.disabledUntil)).toEqual([]);
    },
    TURN_BUDGET_MS,
  );

  it.each([
    ["model not found", NOT_FOUND],
    ["client version refused", CLIENT_VERSION],
  ])(
    "stays on the connection that refused it, before any other connection: %s",
    async (_name, refused) => {
      await install({ "anthropic:sign-in": SIGN_IN, "anthropic:key": KEY });
      refusal = refused;
      const turn = await say(`two-connections-${installs}`);
      expect(turn.asked).toEqual([NEWEST.id, BEFORE.id]);
      expect(sentWith).toEqual(["Bearer sk-ant-oat01-test", "Bearer sk-ant-oat01-test"]);
    },
    TURN_BUDGET_MS,
  );

  it(
    "goes on to the next connection when the one that refused is at its limit, and saves neither on the chat",
    async () => {
      await install({ "anthropic:first": SIGN_IN, "anthropic:second": SECOND_SIGN_IN });
      refusal = NOT_FOUND;
      limited = "oat01-test";
      const chat = `limited-connection-${installs}`;
      const before = modules.sessions.getSessionEntry(
        modules.sessions.resolveStorePath(undefined, { agentId: "main" }),
        `agent:main:webchat:${chat}`,
      );
      expect(before).toBeUndefined();
      const turn = await say(chat);
      expect(turn.text).toBe(`answer from ${BEFORE.id}`);
      expect(turn.asked[0]).toBe(NEWEST.id);
      expect(new Set(turn.asked.slice(1))).toEqual(new Set([BEFORE.id]));
      // The first connection is asked first for both models; only then does the second answer.
      expect(sentWith.slice(0, 2)).toEqual(["Bearer sk-ant-oat01-test", "Bearer sk-ant-oat01-test"]);
      expect(sentWith.at(-1)).toBe("Bearer sk-ant-oat01-second");
      expect(turn.row?.authProfileOverrideSource).not.toBe("user");
      expect(turn.row?.modelOverride).toBeUndefined();
    },
    TURN_BUDGET_MS,
  );

  it(
    "asks a router only for a model it lists, and the recommended one once it lists that",
    async () => {
      await install({ "cliproxy:default": ROUTER, "anthropic:via:cliproxy:a1": routerAccount([BEFORE.id]) });
      const unlisted = await say("unlisted");
      expect(unlisted.asked).toEqual([`a1/${BEFORE.id}`]);
      expect(unlisted.told).toEqual([`Your Claude connection doesn't offer ${NEWEST.name} yet`]);
      // Said once: the chat's next turn has nothing new to tell.
      expect((await say("unlisted")).told).toEqual([]);

      await install({
        "cliproxy:default": ROUTER,
        "anthropic:via:cliproxy:a1": routerAccount([BEFORE.id, NEWEST.id]),
      });
      expect((await say("unlisted")).asked).toEqual([`a1/${NEWEST.id}`]);

      refusal = ROUTER_UNKNOWN;
      expect((await say("listed-but-refused")).asked).toEqual([`a1/${NEWEST.id}`, `a1/${BEFORE.id}`]);
    },
    TURN_BUDGET_MS,
  );

  it.each([
    ["refused", () => ({ "anthropic:key": KEY }), NOT_FOUND],
    [
      "unlisted",
      () => ({ "cliproxy:default": ROUTER, "anthropic:via:cliproxy:a1": routerAccount([BEFORE.id]) }),
      undefined,
    ],
  ] as const)(
    "leaves a channel chat the one-time notice its next reply carries: %s",
    async (_name, profiles, refused) => {
      await install(profiles());
      refusal = refused;
      const first = await say(`channel-${installs}`, "telegram");
      expect(first.row?.repinNotice).toMatchObject({
        oldModel: `anthropic/${NEWEST.id}`,
        newModel: BEFORE.ref,
        reason: `Your Claude connection doesn't offer ${NEWEST.name} yet.`,
      });
      const again = await say(`channel-${installs}`, "telegram");
      expect(again.row?.repinNotice).toEqual(first.row?.repinNotice);
      expect((await say(`web-${installs}`)).row?.repinNotice).toBeUndefined();
    },
    TURN_BUDGET_MS,
  );

  it(
    "says so once by the agent command when the router doesn't list it",
    async () => {
      await install({ "cliproxy:default": ROUTER, "anthropic:via:cliproxy:a1": routerAccount([BEFORE.id]) });
      const unlisted = await sayByCommand("command-unlisted");
      expect(unlisted.asked).toEqual([`a1/${BEFORE.id}`]);
      expect(unlisted.told).toEqual([`Your Claude connection doesn't offer ${NEWEST.name} yet`]);
      expect((await sayByCommand("command-unlisted")).told).toEqual([]);
    },
    TURN_BUDGET_MS,
  );

  it(
    "answers and says so once by the agent command too, and pins nothing",
    async () => {
      await install({ "anthropic:key": KEY });
      refusal = NOT_FOUND;
      const refused = await sayByCommand("command-refused");
      expect(refused.asked).toEqual([NEWEST.id, BEFORE.id]);
      expect(refused.told).toEqual([`Your Claude connection doesn't offer ${NEWEST.name} yet`]);
      expect(refused.row?.modelOverride).toBeUndefined();
      const next = await sayByCommand("command-refused");
      expect(next.asked).toEqual([BEFORE.id]);
      expect(next.told).toEqual([]);
    },
    TURN_BUDGET_MS,
  );

  it(
    "leaves limits to the walk: a limited model goes to the next provider, never to its provider's other model",
    async () => {
      await install({ "anthropic:key": KEY, "kimi:key": OTHER_PROVIDER });
      refusal = RATE_LIMIT;
      const turn = await say("limited");
      expect(turn.asked).toContain(NEWEST.id);
      expect(turn.asked).not.toContain(BEFORE.id);
      expect(turn.asked.at(-1), turn.text).not.toContain("claude");
    },
    TURN_BUDGET_MS,
  );

  it(
    "never swaps a model a person picked, and says why it cannot serve",
    async () => {
      await install({ "anthropic:key": KEY }, [BEFORE.ref]);
      refusal = NOT_FOUND;
      await pick("picked", NEWEST.id);
      const turn = await say("picked");
      expect(turn.asked).toEqual([NEWEST.id]);
      expect(turn.text).toContain(`Your Claude connection doesn't offer ${NEWEST.name} yet.`);
      expect(turn.row?.modelOverride).toBe(NEWEST.id);

      // Still asked for on every turn, the refusal on record or not.
      refusal = undefined;
      expect((await say("picked")).asked).toEqual([NEWEST.id]);
    },
    TURN_BUDGET_MS,
  );

  it(
    "keeps a saved default on its own model",
    async () => {
      await install({ "anthropic:key": KEY }, [BEFORE.ref]);
      expect((await say("saved")).asked).toEqual([BEFORE.id]);
    },
    TURN_BUDGET_MS,
  );

  it(
    "moves a pick its router doesn't list within the same provider, though the default leads with another",
    async () => {
      const kimi = realCatalogue.recommended("kimi").ref;
      await install(
        {
          "cliproxy:default": ROUTER,
          "anthropic:via:cliproxy:a1": routerAccount([BEFORE.id]),
          "kimi:key": OTHER_PROVIDER,
        },
        [kimi],
      );
      await pick("unlisted-pick", NEWEST.id);
      const turn = await say("unlisted-pick");
      expect(turn.asked).toEqual([`a1/${BEFORE.id}`]);
      expect(turn.row?.repinNotice).toMatchObject({
        newModel: BEFORE.ref,
        reason: `Your Claude connection doesn't offer ${NEWEST.name} yet.`,
      });
    },
    TURN_BUDGET_MS,
  );

  // Last: it runs days ahead, and the caches the turns share do not expect the clock to come back.
  it(
    "asks for the recommended model again a day after it was refused",
    async () => {
      await install({ "anthropic:key": KEY });
      refusal = NOT_FOUND;
      await say("day-0");
      expect((await say("same-day")).asked).toEqual([BEFORE.id]);

      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 25 * 60 * 60 * 1000 });
      expect((await say("still-refused")).asked).toEqual([NEWEST.id, BEFORE.id]);
      expect((await say("resting-again")).asked).toEqual([BEFORE.id]);

      vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
      refusal = undefined;
      expect((await say("offered-now")).asked).toEqual([NEWEST.id]);
    },
    TURN_BUDGET_MS,
  );
});

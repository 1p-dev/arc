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
import { CONTEXT_RECOVERY_PRESERVED_NOTICE } from "../../canon/displacement.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { getActivePluginRegistry, getActivePluginRegistryKey, setActivePluginRegistry } from "../../plugins/runtime.js";
import type { MsgContext } from "../templating.js";
import type { GetReplyOptions } from "../types.js";

type PluginRegistry = NonNullable<ReturnType<typeof getActivePluginRegistry>>;

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
/** Accounts read as past their plan's own early stop. Empty: the readings decide. */
const pastStop = vi.hoisted(() => new Set<string>());
vi.mock("../../agents/auth-profiles/plan-own-stop.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/auth-profiles/plan-own-stop.js")>();
  return {
    ...actual,
    planOwnStopMatcher: (params: Parameters<typeof actual.planOwnStopMatcher>[0]) =>
      pastStop.size > 0 ? (id: string) => pastStop.has(id) : actual.planOwnStopMatcher(params),
  };
});
const PLUGINS = [anthropicPlugin, anthropicSubscriptionPlugin, cliproxyPlugin, kimiPlugin];
useBundledProviderPlugins(PLUGINS);

const home = fs.mkdtempSync(path.join(os.tmpdir(), "refused-recommendation-"));
const TURN_BUDGET_MS = scaleTestTimeout(120_000);

/** The model the catalogue recommended until now, and the newer one it recommends in this file. */
const BEFORE = realCatalogue.recommended("anthropic");
const NEWEST = { id: "claude-test-newest", name: "Claude Test Newest" };
/** The name an operator types for the recommended model, whichever row holds it. */
const NAME = "opus";

type Refusal = { status: number; body: unknown };
const NOT_FOUND: Refusal = {
  status: 404,
  body: { type: "error", error: { type: "not_found_error", message: `model: ${NEWEST.id}` } },
};
/** A permission refusal of one model, as against one of the whole key or organisation. */
const NO_PERMISSION: Refusal = {
  status: 403,
  body: {
    type: "error",
    error: { type: "permission_error", message: "Your account does not have permission to use this model." },
  },
};
/** What the router answers with itself after its account got a 404 for the model. */
const ROUTER_QUOTES_NOT_FOUND: Refusal = {
  status: 503,
  body: {
    type: "error",
    error: {
      type: "api_error",
      message: `auth_unavailable: no auth available (providers=claude, model=a1/${NEWEST.id}; last upstream error: not_found_error: model: ${NEWEST.id})`,
    },
  },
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

const TOO_LONG: Refusal = {
  status: 400,
  body: {
    type: "error",
    error: { type: "invalid_request_error", message: "prompt is too long: 250000 tokens > 200000 maximum" },
  },
};

/** The model `refusal` answers. */
let refusedModel = NEWEST.id;

const sent: string[] = [];
/** The credential each request in `sent` carried. */
const sentWith: string[] = [];
/** The effort each request in `sent` asked for. */
const sentEffort: Array<string | undefined> = [];
/** Everything each request in `sent` told the model. */
const sentBodies: string[] = [];
let refusal: Refusal | undefined;
/** A limit on an account, whatever model it is asked for: the credentials that are at one. */
let limited: string | string[] | undefined;
/** Every request is longer than its model takes. */
let tooLong = false;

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
  const body = (await request.json()) as { model: string; output_config?: { effort?: string } };
  const { model, output_config } = body;
  sent.push(model);
  sentBodies.push(JSON.stringify(body));
  sentEffort.push(output_config?.effort);
  sentWith.push(request.headers.get("authorization") ?? request.headers.get("x-api-key") ?? "");
  if (tooLong) {
    return Response.json(TOO_LONG.body, { status: TOO_LONG.status });
  }
  if (
    !model.endsWith(NEWEST.id) &&
    [limited ?? []].flat().some((credential) => sentWith.at(-1)?.endsWith(credential))
  ) {
    return Response.json(RATE_LIMIT.body, { status: RATE_LIMIT.status });
  }
  if (refusal && model.endsWith(refusedModel)) {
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
  let jobs = 0;
  let modules: Awaited<ReturnType<typeof load>>;

  async function load() {
    return {
      format: await import("../../catalog/catalogue-format.js"),
      holder: await import("../../catalog/catalogue-holder.js"),
      config: await import("../../config/config.js"),
      reply: await import("./get-reply.js"),
      command: await import("../../commands/agent.js"),
      cron: await import("../../cron/isolated-agent.js"),
      authStore: await import("../../agents/auth-profiles/store.js"),
      places: await import("../../agents/auth-profiles/account-place.js"),
      sessionsDb: await import("../../config/sessions/sessions-db.js"),
      sessions: await import("../../config/sessions.js"),
      routing: await import("../../agents/routing/store.js"),
      pools: await import("../../agents/routing/pools-store.js"),
      router: await import("../../agents/routing/router.js"),
      adapters: await import("../../agents/providers/virtual-account-adapter.js"),
      modelCatalog: await import("../../agents/model-catalog.js"),
      providers: await import("../../agents/providers/store.js"),
      refusals: await import("../../canon/model-account-refusal.js"),
      kindRefusals: await import("../../canon/model-kind-refusal.js"),
      pins: await import("../../sessions/model-overrides.js"),
      fallback: await import("../../agents/model-fallback.js"),
      refusal: await import("../../agents/model-refusal.js"),
      images: await import("../../agents/tools/image-tool.helpers.js"),
      pdfs: await import("../../agents/tools/pdf-tool.js"),
      agentPaths: await import("../../agents/agent-paths.js"),
      rests: await import("../../agents/auth-profiles/account-rest.js"),
      usage: await import("../../agents/auth-profiles/usage.js"),
    };
  }

  /**
   * This build's catalogue with a newer Anthropic model recommended in front of the one it recommends now. With
   * `named`, the name an operator types for that model (`opus`) moves to the newer one too.
   */
  function recommendNewest(named = false, startsAt?: string, viaDefaultFrom = false): void {
    const { catalogueSourceDir, readCatalogueSources, buildCatalogueSnapshot, replaceCatalogue } = modules.holder;
    const { index, files } = readCatalogueSources(catalogueSourceDir());
    const file = structuredClone(files.get("anthropic")) as { models: Array<Record<string, unknown>> };
    const before = file.models.find((row) => row.id === BEFORE.id);
    if (!before) {
      throw new Error("the recommended Anthropic row is not in the source file");
    }
    // A row that took the default from another took its name too: in this file it holds it outright.
    const {
      alias: ownName,
      harnessNames: _names,
      otherIds: _ids,
      defaultFrom: claim,
      recommended: _recommended,
      ...row
    } = before;
    const alias = (claim as { alias?: string } | undefined)?.alias ?? ownName;
    for (const each of file.models) {
      if (each.alias === alias) {
        delete each.alias;
      }
    }
    if (!named || viaDefaultFrom) {
      before.alias = alias;
    }
    // The new row alone claims the default, by the flag or by a build capability.
    for (const each of file.models) {
      delete each.recommended;
      delete each.defaultFrom;
    }
    if (viaDefaultFrom) {
      before.recommended = true;
    }
    // The latest of its peers, as the model recommended until now is.
    before.releasedAt = "2098-01-01";
    // An image's or a PDF's next model is the first in the file that serves it: the model recommended until now leads there.
    file.models.splice(file.models.indexOf(before), 1);
    file.models.unshift(before);
    const newestPromotion = viaDefaultFrom
      ? {
          defaultFrom: {
            requires: "default-model-fallback",
            recommended: true,
            ...(named && typeof alias === "string" ? { alias } : {}),
          },
        }
      : { ...(named ? { alias } : {}), recommended: true };
    file.models.unshift({
      ...row,
      ...NEWEST,
      ...(startsAt ? { effort: { ...(row.effort as object), default: startsAt } } : {}),
      ...newestPromotion,
      releasedAt: "2099-01-01",
    });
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
  async function install(
    profiles: Record<string, AuthProfileCredential>,
    saved?: string[],
    placement?: "fill",
  ): Promise<void> {
    const { authStore, pools, providers, refusals, router, routing } = modules;
    installs += 1;
    const dir = path.join(home, `install-${installs}`);
    fs.mkdirSync(dir, { recursive: true });
    routing.setRoutingDbPathForTests(path.join(dir, "routing.db"));
    providers.setProvidersDbPathForTests(path.join(dir, "providers.db"));
    refusals.clearModelAccountRefusals();
    modules.kindRefusals.clearModelKindRefusals();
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
      // Scheduled jobs are unattended work, which some providers have off by default.
      unattendedUse: each({ allowed: true, by: "operator", at }),
      accountPlace: each("routable"),
      ownerBilling: each({ default: { mode: "flat_rate", by: "operator", at }, models: {} }),
    } as AuthProfileStore);
    pools.writeAccountPool({
      id: "default",
      name: "Default",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: ids.filter((id) => id !== "cliproxy:default"),
      ...(placement ? { placement } : {}),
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
    options: GetReplyOptions = {},
    message = "hello",
    from: Partial<MsgContext> = {},
  ): Promise<{
    asked: string[];
    text: string;
    told: string[];
    row: SessionEntry | undefined;
    /** What the channel does once the reply was sent. */
    delivered: () => Promise<void>;
  }> {
    const told: string[] = [];
    const stop = onAgentEvent((event) => {
      if (event.stream === "lifecycle" && event.data.phase === "fallback") {
        told.push(String(event.data.reasonSummary));
      }
    });
    const sessionKey = chat.startsWith("agent:") ? chat : `agent:main:webchat:${chat}`;
    const before = sent.length;
    const reply = await modules.reply.getReplyFromConfig(
      {
        Body: message,
        RawBody: message,
        CommandBody: message,
        BodyForAgent: message,
        SessionKey: sessionKey,
        Provider: surface,
        Surface: surface,
        ChatType: "direct",
        CommandAuthorized: true,
        ...from,
      } as MsgContext,
      options,
      cfg,
    );
    stop();
    const { getSessionEntry, resolveStorePath } = modules.sessions;
    return {
      told,
      asked: sent.slice(before),
      text: [reply]
        .flat()
        .map((payload) => payload?.text ?? "")
        .join("\n"),
      row: getSessionEntry(resolveStorePath(undefined, { agentId: "main" }), sessionKey),
      delivered: async () => {
        for (const payload of [reply].flat()) {
          await payload?.onDelivered?.();
        }
      },
    };
  }

  /** The same message by the agent command, which the web app's chats and the API run. */
  async function sayByCommand(
    chat: string,
    scope?: string,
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
      { message: "hello", sessionKey, printReply: false, ...(scope ? { runContext: { routing: { scope } } } : {}) },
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

  /** One run of a scheduled job; the models asked, in order, and how the run ended. */
  async function runJob(payload: { model?: string; fallbacks?: string[] }, chat?: string) {
    jobs += 1;
    const from = sent.length;
    const now = Date.now();
    const send = vi.fn();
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
        id: `job-${jobs}`,
        name: "a job",
        enabled: true,
        createdAtMs: now,
        updatedAtMs: now,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: chat ? `session:agent:main:webchat:${chat}` : "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "hello", ...payload },
        delivery: { mode: "none" },
        state: {},
      },
      message: "hello",
      sessionKey: chat ? `agent:main:webchat:${chat}` : `cron:job-${jobs}`,
      lane: "cron",
    });
    return { asked: sent.slice(from), status: result.status, error: result.error };
  }

  async function pick(
    chat: string,
    model: string,
    initiatedBy?: "auto" | "agent",
    origin: { via: "auto" | "classified"; route?: string; rule?: string } = { via: "auto" },
  ): Promise<void> {
    const { resolveStorePath, upsertSessionStoreEntry } = modules.sessions;
    const entry: SessionEntry = { sessionId: `session-${chat}`, updatedAt: Date.now() };
    modules.pins.applyModelOverrideToSessionEntry({
      entry,
      selection: { provider: "anthropic", model },
      ...(initiatedBy ? { initiatedBy } : {}),
    });
    if (initiatedBy === "auto") {
      entry.autoModelChoice = { ...origin, model: `anthropic/${model}` };
    }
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
        // Kept back only in a pool on the "reserve" placement.
        auth: { placement: { reserve: "anthropic:reserved" } },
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
    // The test config undoes every stub before each case, so a stub made once would leave the cases on the shared home.
    vi.stubEnv("HOME", home);
    vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(home, ".1p"));
    vi.stubGlobal("fetch", providerFetch);
    recommendNewest();
    refusal = undefined;
    refusedModel = NEWEST.id;
    limited = undefined;
    tooLong = false;
    sent.length = 0;
    sentWith.length = 0;
    sentEffort.length = 0;
    sentBodies.length = 0;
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
    ["an API key, no permission for the model", { "anthropic:key": KEY }, NO_PERMISSION],
    ["a sign-in, no permission for the model", { "anthropic:sign-in": SIGN_IN }, NO_PERMISSION],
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
    ["Anthropic's 404, passed on", NOT_FOUND],
    ["the router's own answer afterwards, which quotes it", ROUTER_QUOTES_NOT_FOUND],
    ["a permission refusal of the model", NO_PERMISSION],
  ])(
    "answers from the model before it when a router lists the newest and its account doesn't have it: %s",
    async (_name, refused) => {
      await install({
        "cliproxy:default": ROUTER,
        "anthropic:via:cliproxy:a1": routerAccount([BEFORE.id, NEWEST.id]),
      });
      refusal = refused;
      const chat = `router-lacks-${installs}`;
      const first = await say(chat);
      // A 503 is asked a few times more by the wire client before the turn hears of it.
      expect([...new Set(first.asked)]).toEqual([`a1/${NEWEST.id}`, `a1/${BEFORE.id}`]);
      expect(first.text).toBe(`answer from a1/${BEFORE.id}`);
      expect(first.told).toEqual([`Your Claude connection doesn't offer ${NEWEST.name} yet`]);
      expect(first.row?.modelOverride).toBeUndefined();
      // The account isn't asked for it again today, in this chat or a new one, and nothing of it rests.
      expect((await say(chat)).asked).toEqual([`a1/${BEFORE.id}`]);
      expect((await say(`${chat}-later`)).asked).toEqual([`a1/${BEFORE.id}`]);
      const usage = modules.authStore.ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }).usageStats;
      expect(
        Object.values(usage ?? {}).filter(
          (stats) => stats.cooldownUntil || stats.disabledUntil || stats.modelCooldowns,
        ),
      ).toEqual([]);
    },
    TURN_BUDGET_MS,
  );

  describe("a new default beside an account that bills", () => {
    // A newer row taking the default from the shipped recommended row through `defaultFrom`.
    const HELD = BEFORE.id;
    const TAKEN = NEWEST.id;
    const PLAN = "router-test-key";
    const BILLS = "sk-ant-api03-test";
    /** A plan's account that lists `listed`, then a key, filled in that order: a new chat starts on the plan's. */
    const installMixed = (listed: string[]) =>
      install(
        {
          "cliproxy:default": ROUTER,
          "anthropic:via:cliproxy:a1": {
            ...routerAccount(listed),
            servedKinds: ["chat", "image-description", "pdf-reading"],
          } as AuthProfileCredential,
          "anthropic:key": KEY,
        },
        undefined,
        "fill",
      );
    /** The models asked over two messages of a new chat, each with the credential that paid. */
    async function asked(): Promise<Array<[string, string]>> {
      const from = sent.length;
      await say(`mixed-${installs}`);
      await say(`mixed-${installs}`);
      return sent.slice(from).map((model, index) => [model.replace("a1/", ""), sentWith[from + index]]);
    }

    beforeEach(() => {
      recommendNewest(true, undefined, true);
      expect(HELD).not.toBe("");
      const current = modules.holder
        .currentCatalogue()
        .providers.find((provider) => provider.id === "anthropic")
        ?.models.find((row) => row.recommended);
      expect(current?.id).toBe(TAKEN);
      expect(current?.defaultFromTaken?.recommended).toBe(HELD);
      refusedModel = TAKEN;
    });

    it(
      "stays on the model before it where the plan's account offers only that one",
      async () => {
        await installMixed([HELD]);
        expect(await asked()).toEqual([
          [HELD, PLAN],
          [HELD, PLAN],
        ]);
        // Work placed on another of the pool's accounts follows the same default.
        expect((await runJob({})).asked.map((model) => model.replace("a1/", ""))).toEqual([HELD]);
      },
      TURN_BUDGET_MS,
    );

    it.each([
      ["not found", NOT_FOUND],
      ["no permission for the model", NO_PERMISSION],
    ])(
      "stays on the plan's account when that refuses it, in the same turn and after: %s",
      async (_name, refused) => {
        await installMixed([HELD, TAKEN]);
        refusal = refused;
        expect(await asked()).toEqual([
          [TAKEN, PLAN],
          [HELD, PLAN],
          [HELD, PLAN],
        ]);
      },
      TURN_BUDGET_MS,
    );

    it.each<[string, string[], [string, string]]>([
      ["the plan's account offers it", [HELD, TAKEN], [TAKEN, PLAN]],
      ["the plan's account offered neither, so the key served the one before", ["claude-haiku-5-5"], [TAKEN, BILLS]],
    ])(
      "is taken where nothing moves onto the bill: %s",
      async (_name, listed, expected) => {
        await installMixed(listed);
        expect(await asked()).toEqual([expected, expected]);
      },
      TURN_BUDGET_MS,
    );

    it(
      "stays on a default's named account where a key behind the same router would answer for it",
      async () => {
        const entry = [`${NAME}@anthropic:via:cliproxy:a1`];
        const k1 = "anthropic:via:cliproxy:k1";
        const behind = routerAccount([HELD, TAKEN]) as AuthProfileCredential & { via: object };
        const router = {
          "cliproxy:default": ROUTER,
          "anthropic:via:cliproxy:a1": routerAccount([HELD]),
          [k1]: { ...behind, via: { ...behind.via, prefix: "k1", ref: "k1" } } as AuthProfileCredential,
        };
        // Both on a plan: the one that has the newer model answers.
        await install(router, entry, "fill");
        expect((await say(`named-${installs}`)).asked).toEqual([`k1/${TAKEN}`]);
        await install(router, entry, "fill");
        const store = modules.authStore.ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
        store.ownerBilling = {
          ...store.ownerBilling,
          [k1]: { default: { mode: "pay_per_use", by: "operator", at: "2026-12-01T00:00:00Z" }, models: {} },
        };
        modules.authStore.saveAuthProfileStore(store);
        modules.router.flushRouterCaches();
        await modules.router.primeRouterCatalog(cfg);
        expect((await say(`named-${installs}`)).asked).toEqual([`a1/${HELD}`]);
      },
      TURN_BUDGET_MS,
    );

    it(
      "is still a person's to pick, whoever pays",
      async () => {
        await installMixed([HELD]);
        await pick("picked-newest", TAKEN);
        expect((await say("picked-newest")).asked).toEqual([TAKEN]);
        expect(sentWith.at(-1)).toBe(BILLS);
      },
      TURN_BUDGET_MS,
    );

    describe("a chat on an account of its own", () => {
      const PLANS = "anthropic:via:cliproxy:a1";
      const OWN: Array<[string, () => Promise<void>, "user" | "auto"]> = [
        [
          "the plan's account, used only when picked",
          async () => {
            const store = modules.authStore.ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
            store.accountPlace = { ...store.accountPlace, [PLANS]: "not_routable" };
            modules.authStore.saveAuthProfileStore(store);
          },
          "user",
        ],
        [
          "the plan's account, where the default names the key",
          async () => modules.routing.writeRoutingTable({ default: { models: [`${NAME}@anthropic:key`] } }),
          "auto",
        ],
      ];
      /** The models one message by `path` asks, each with the credential that paid. */
      async function askedBy(path: string, chat: string): Promise<Array<[string, string]>> {
        if (path === "side question") {
          // It asks about something said before.
          await say(chat);
        }
        const from = sent.length;
        if (path === "command") {
          await sayByCommand(chat);
        } else if (path === "job") {
          await runJob({}, chat);
        } else {
          await say(chat, "webchat", {}, path === "side question" ? "/btw what is this about?" : "hello");
        }
        return sent.slice(from).map((model, index) => [model.replace("a1/", ""), sentWith[from + index]]);
      }
      async function onOwnAccount(
        listed: string[],
        arrange: () => Promise<void>,
        source: "user" | "auto",
        path: string,
      ): Promise<string> {
        await installMixed(listed);
        await arrange();
        modules.router.flushRouterCaches();
        await modules.router.primeRouterCatalog(cfg);
        const chat = `own-${installs}-${path.replace(" ", "-")}`;
        await modules.sessions.upsertSessionStoreEntry({
          storePath: modules.sessions.resolveStorePath(undefined, { agentId: "main" }),
          sessionKey: `agent:main:webchat:${chat}`,
          entry: {
            sessionId: `session-${chat}`,
            updatedAt: Date.now(),
            authProfileOverride: PLANS,
            authProfileOverrideSource: source,
          },
        });
        return chat;
      }
      const CASES = OWN.flatMap(([name, arrange, source]) =>
        // A job runs on the account the default names, before one the chat was placed on.
        ["channel", "command", "side question", ...(source === "user" ? ["job"] : [])].map((path) => ({
          name,
          arrange,
          source,
          path,
        })),
      );

      it.each(CASES)(
        "stays on it, with the model it offers: $name, $path",
        async ({ arrange, source, path }) => {
          const chat = await onOwnAccount([HELD], arrange, source, path);
          expect(await askedBy(path, chat)).toEqual([[HELD, PLAN]]);
          expect(await askedBy(path, chat)).toEqual([[HELD, PLAN]]);
        },
        TURN_BUDGET_MS,
      );

      it.each(CASES.filter(({ path }) => path !== "side question"))(
        "stays on it when it refuses the new one: $name, $path",
        async ({ arrange, source, path }) => {
          const chat = await onOwnAccount([HELD, TAKEN], arrange, source, path);
          refusal = NOT_FOUND;
          expect(await askedBy(path, chat)).toEqual([
            [TAKEN, PLAN],
            [HELD, PLAN],
          ]);
          expect(await askedBy(path, chat)).toEqual([[HELD, PLAN]]);
        },
        TURN_BUDGET_MS,
      );

      it(
        "stays on it where its channel's model is written as a name",
        async () => {
          const [, arrange, source] = OWN[0];
          const chat = await onOwnAccount([HELD], arrange, source, "channel");
          const storePath = modules.sessions.resolveStorePath(undefined, { agentId: "main" });
          const sessionKey = `agent:main:webchat:${chat}`;
          const row = modules.sessions.getSessionEntry(storePath, sessionKey);
          await modules.sessions.upsertSessionStoreEntry({
            storePath,
            sessionKey,
            entry: { ...(row as SessionEntry), channel: "telegram", groupId: "42" },
          });
          const before = cfg;
          cfg = { ...cfg, channels: { ...cfg.channels, modelByChannel: { telegram: { "*": NAME } } } };
          try {
            for (let turn = 0; turn < 2; turn += 1) {
              expect((await say(chat, "telegram")).asked).toEqual([`a1/${HELD}`]);
            }
            expect(new Set(sentWith)).toEqual(new Set([PLAN]));
          } finally {
            cfg = before;
          }
        },
        TURN_BUDGET_MS,
      );

      it.each(OWN)(
        "keeps the model it is on when a person picks that one by name: %s",
        async (name, arrange, source) => {
          const chat = await onOwnAccount([HELD], arrange, source, "channel");
          expect(await askedBy("channel", chat)).toEqual([[HELD, PLAN]]);
          const { text, row } = await say(chat, "webchat", {}, `/model anthropic/${HELD}`);
          expect(text).toContain("Model set to");
          expect(row).toMatchObject({ providerOverride: "anthropic", modelOverride: HELD });
          // A pick that names no account leaves that to the pool: the plan's, unless it is used only when picked.
          const paying = name.includes("only when picked") ? BILLS : PLAN;
          expect(await askedBy("channel", chat)).toEqual([[HELD, paying]]);
          expect(await askedBy("command", chat)).toEqual([[HELD, paying]]);
        },
        TURN_BUDGET_MS,
      );

      it.each(OWN)(
        "goes back to the default when a person picks that by name: %s",
        async (_name, arrange, source) => {
          const chat = await onOwnAccount([HELD], arrange, source, "channel");
          const { text, row } = await say(chat, "webchat", {}, `/model anthropic/${TAKEN}`);
          expect(text).toContain("Model reset to default");
          expect(row?.modelOverride).toBeUndefined();
        },
        TURN_BUDGET_MS,
      );

      it(
        "leaves a job in the chat on the account the default names",
        async () => {
          const [, arrange, source] = OWN[1];
          const chat = await onOwnAccount([HELD], arrange, source, "job");
          expect(await askedBy("job", chat)).toEqual([[TAKEN, BILLS]]);
        },
        TURN_BUDGET_MS,
      );

      it.each(OWN)(
        "moves to the new one where it offers it: %s",
        async (_name, arrange, source) => {
          const chat = await onOwnAccount([HELD, TAKEN], arrange, source, "channel");
          expect(await askedBy("channel", chat)).toEqual([[TAKEN, PLAN]]);
        },
        TURN_BUDGET_MS,
      );
    });

    it("gives way for describing images and reading PDFs too", async () => {
      await installMixed([HELD]);
      const agentDir = modules.agentPaths.resolvePlayerOneCodingAgentDir();
      expect(modules.images.listedImageModelConfig(cfg, agentDir).primary).toBe(`anthropic/${HELD}`);
      expect(modules.pdfs.resolvePdfModelConfigForTool({ cfg, agentDir })?.primary).toBe(`anthropic/${HELD}`);
      // A key off for describing images takes none of that work, though it is on for the rest.
      const store = modules.authStore.ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      store.accountKindPlaces = { "anthropic:key": { places: { "image-description": "not_routable" } } };
      modules.authStore.saveAuthProfileStore(store);
      expect(modules.images.listedImageModelConfig(cfg, agentDir).primary).toBe(`anthropic/${HELD}`);
      expect(modules.pdfs.resolvePdfModelConfigForTool({ cfg, agentDir })?.primary).toBe(`anthropic/${HELD}`);
      // One off for chats alone still would.
      await installMixed([HELD]);
      const other = modules.authStore.ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      other.accountPlace = { ...other.accountPlace, "anthropic:key": "not_routable" };
      modules.authStore.saveAuthProfileStore(other);
      expect(modules.images.listedImageModelConfig(cfg, agentDir).primary).toBe(`anthropic/${HELD}`);
      await installMixed([HELD, TAKEN]);
      expect(modules.images.listedImageModelConfig(cfg, agentDir).primary).toBe(`anthropic/${TAKEN}`);
    });
  });

  it.each([
    ["refused", () => ({ "anthropic:key": KEY }), NOT_FOUND],
    [
      "unlisted",
      () => ({ "cliproxy:default": ROUTER, "anthropic:via:cliproxy:a1": routerAccount([BEFORE.id]) }),
      undefined,
    ],
  ] as const)(
    "tells the owner of a channel chat once, ahead of the reply: %s",
    async (_name, profiles, refused) => {
      await install(profiles());
      refusal = refused;
      const owner = { SessionOwnerAuthority: true };
      const contacts = await say(`channel-${installs}`, "telegram");
      expect(contacts.text).toMatch(/^answer from /);
      const first = await say(`channel-${installs}`, "telegram", {}, "hello", owner);
      expect(first.row?.repinNotice).toMatchObject({
        oldModel: `anthropic/${NEWEST.id}`,
        newModel: BEFORE.ref,
        reason: `Your Claude connection doesn't offer ${NEWEST.name} yet.`,
      });
      expect(first.text).toMatch(/^Switched from /);
      await first.delivered();
      const again = await say(`channel-${installs}`, "telegram", {}, "hello", owner);
      expect(again.row?.repinNotice).toEqual(first.row?.repinNotice);
      expect(again.text).not.toContain("Switched from");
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

  it.each(["channel", "command"])(
    "goes on to the next provider when the model that stands in is at its limit: %s",
    async (path) => {
      // An account of its own: its limit rests it in memory, past this case.
      await install({ [`anthropic:limited-${path}`]: KEY, "kimi:key": OTHER_PROVIDER });
      refusal = NOT_FOUND;
      const chat = `stand-in-limited-${path}`;
      const turn = async () => (path === "channel" ? await say(chat) : await sayByCommand(chat));
      expect((await turn()).asked).toEqual([NEWEST.id, BEFORE.id]);
      limited = "api03-test";
      const next = await turn();
      // The refused model is off the route, not skipped on the way, so the stand-in's failure still finds the prompt.
      expect(next.asked[0]).toBe(BEFORE.id);
      expect(next.asked.at(-1)).toContain("kimi");
      expect(next.asked).not.toContain(NEWEST.id);
    },
    TURN_BUDGET_MS,
  );

  describe("a level written on the entry that gives way", () => {
    const LEVEL = "xhigh";
    const offered = () => {
      const ref = `anthropic/${NEWEST.id}`;
      modules.routing.writeRoutingTable({ default: { models: [`${ref}[${LEVEL}]`] }, defaultFromOffer: ref });
    };

    it.each(["channel", "command", "job"])(
      "holds for the model that stands in for it, in the refused turn and after: %s",
      async (path) => {
        await install({ "anthropic:key": KEY });
        offered();
        refusal = NOT_FOUND;
        const chat = `level-${path}`;
        const turn = async () => {
          const { asked } =
            path === "channel" ? await say(chat) : path === "command" ? await sayByCommand(chat) : await runJob({});
          return asked;
        };
        expect([await turn(), await turn()]).toEqual([[NEWEST.id, BEFORE.id], [BEFORE.id]]);
        expect(sentEffort).toEqual([LEVEL, LEVEL, LEVEL]);
      },
      TURN_BUDGET_MS,
    );

    it.each(["channel", "command", "job"])(
      "written nowhere, leaves the stand-in at its own default in the refused turn as after it: %s",
      async (path) => {
        await install({ "anthropic:key": KEY });
        const ref = `anthropic/${NEWEST.id}`;
        modules.routing.writeRoutingTable({ default: { models: [ref] }, defaultFromOffer: ref });
        recommendNewest(false, "low");
        refusal = NOT_FOUND;
        const chat = `level-default-${path}`;
        const turn = async () => {
          const { asked } =
            path === "channel" ? await say(chat) : path === "command" ? await sayByCommand(chat) : await runJob({});
          return asked;
        };
        expect([await turn(), await turn()]).toEqual([[NEWEST.id, BEFORE.id], [BEFORE.id]]);
        expect(sentEffort[0]).toBe("low");
        expect(sentEffort[1]).toBe(BEFORE.row.effort?.default);
        expect(sentEffort[2]).toBe(sentEffort[1]);
      },
      TURN_BUDGET_MS,
    );

    it.each(["channel", "command"])(
      "leaves a chat on the older model by choice at its own level: %s",
      async (path) => {
        await install({ "anthropic:key": KEY });
        const chat = `level-own-${path}`;
        await pick(chat, BEFORE.id);
        const turn = async () => (path === "channel" ? await say(chat) : await sayByCommand(chat));
        await turn();
        offered();
        await turn();
        // Also once the newer model is on record as refused, by another chat.
        refusal = NOT_FOUND;
        await say(`${chat}-other`);
        const from = sent.length;
        expect((await turn()).asked).toEqual([BEFORE.id]);
        expect(new Set([sentEffort[0], sentEffort[1], ...sentEffort.slice(from)]).size).toBe(1);
        expect(sentEffort[0]).not.toBe(LEVEL);
      },
      TURN_BUDGET_MS,
    );

    it(
      "gives way to the level the chat has",
      async () => {
        await install({ "anthropic:key": KEY });
        offered();
        refusal = NOT_FOUND;
        const chat = "level-of-the-chat";
        await modules.sessions.upsertSessionStoreEntry({
          storePath: modules.sessions.resolveStorePath(undefined, { agentId: "main" }),
          sessionKey: `agent:main:webchat:${chat}`,
          entry: { sessionId: `session-${chat}`, updatedAt: Date.now(), thinkingLevel: "low" },
        });
        expect((await say(chat)).asked).toEqual([NEWEST.id, BEFORE.id]);
        expect(sentEffort).toEqual(["low", "low"]);
      },
      TURN_BUDGET_MS,
    );

    it(
      "leaves the older model at its own level where it is an entry of its own",
      async () => {
        await install({ "anthropic:level-limited": KEY });
        const ref = `anthropic/${NEWEST.id}`;
        modules.routing.writeRoutingTable({
          default: { models: [`${ref}[${LEVEL}]`, BEFORE.ref] },
          defaultFromOffer: ref,
        });
        refusal = RATE_LIMIT;
        const turn = await say("level-second");
        expect(turn.asked.at(-1)).toBe(BEFORE.id);
        expect(sentEffort[0]).toBe(LEVEL);
        expect(sentEffort.at(-1)).not.toBe(LEVEL);
      },
      TURN_BUDGET_MS,
    );
  });

  describe("a model the operator set for a channel or for heartbeats", () => {
    /** Turns of a chat whose channel, or whose heartbeats, run on `model`. */
    const runOn = async (where: string, model: string, body: (turn: () => ReturnType<typeof say>) => Promise<void>) => {
      const before = cfg;
      if (where === "a channel") {
        cfg = { ...cfg, channels: { ...cfg.channels, modelByChannel: { telegram: { "*": model } } } };
      }
      try {
        const chat = `set-${where.replace(" ", "-")}-${installs}`;
        // A model by channel is for that channel's group chats.
        await modules.sessions.upsertSessionStoreEntry({
          storePath: modules.sessions.resolveStorePath(undefined, { agentId: "main" }),
          sessionKey: `agent:main:webchat:${chat}`,
          entry: { sessionId: `session-${chat}`, updatedAt: Date.now(), channel: "telegram", groupId: "42" },
        });
        await body(() =>
          say(chat, "telegram", where === "a channel" ? {} : { isSentry: true, sentryModelOverride: model }),
        );
      } finally {
        cfg = before;
      }
    };

    it.each(["a channel", "heartbeats"])(
      "stays when it is refused, and is told of nothing else: %s",
      async (where) => {
        recommendNewest(true);
        await install({ "anthropic:key": KEY }, [NAME]);
        refusal = NOT_FOUND;
        await runOn(where, `anthropic/${NEWEST.id}`, async (turn) => {
          expect((await turn()).asked).toEqual([NEWEST.id]);
          const again = await turn();
          expect(again.asked).not.toContain(BEFORE.id);
          expect(again.told).toEqual([]);
        });
      },
      TURN_BUDGET_MS,
    );

    it.each(["a channel", "heartbeats"])(
      "gives way to the model before it when it is written as a name: %s",
      async (where) => {
        recommendNewest(true);
        // The default order is another model's, so nothing but the name can lead here.
        await install({ "anthropic:key": KEY, "kimi:key": OTHER_PROVIDER }, [realCatalogue.recommended("kimi").ref]);
        refusal = NOT_FOUND;
        await runOn(where, NAME, async (turn) => {
          const first = await turn();
          expect(first.asked).toEqual([NEWEST.id, BEFORE.id]);
          // Heartbeats on a model of their own have nothing to tell the chat about its own.
          expect(first.told).toEqual(
            where === "a channel" ? [`Your Claude connection doesn't offer ${NEWEST.name} yet`] : [],
          );
          const next = await turn();
          expect(next.asked).toEqual([BEFORE.id]);
          expect(next.told).toEqual([]);
        });
      },
      TURN_BUDGET_MS,
    );

    it.each(["a channel", "heartbeats"])(
      "never uses an account kept for hand picks for a name: %s",
      async (where) => {
        await install({ "anthropic:key": KEY, "kimi:key": OTHER_PROVIDER }, [realCatalogue.recommended("kimi").ref]);
        const { ensureAuthProfileStore, saveAuthProfileStore } = modules.authStore;
        const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
        saveAuthProfileStore({ ...store, accountPlace: { ...store.accountPlace, "anthropic:key": "not_routable" } });
        modules.router.flushRouterCaches();
        await modules.router.primeRouterCatalog(cfg);
        await runOn(where, NAME, async (turn) => void (await turn()));
        expect(sentWith).not.toContain("sk-ant-api03-test");
      },
      TURN_BUDGET_MS,
    );

    it(
      "starts on the model before it, and says so once, when another chat was refused first",
      async () => {
        recommendNewest(true);
        await install({ "anthropic:key": KEY, "kimi:key": OTHER_PROVIDER }, [realCatalogue.recommended("kimi").ref]);
        refusal = NOT_FOUND;
        await runOn("heartbeats", NAME, async (turn) => void (await turn()));
        await runOn("a channel", NAME, async (turn) => {
          const first = await turn();
          expect(first.asked).toEqual([BEFORE.id]);
          expect(first.told).toEqual([`Your Claude connection doesn't offer ${NEWEST.name} yet`]);
          expect((await turn()).told).toEqual([]);
        });
      },
      TURN_BUDGET_MS,
    );
  });

  it.each([{}, { sentryModelOverride: `anthropic/${BEFORE.id}` }])(
    "beats on another account than one an agent named that only a person picks, and leaves the row: %o",
    async (options) => {
      await install({ "anthropic:first": SIGN_IN, "anthropic:second": SECOND_SIGN_IN });
      const { ensureAuthProfileStore, saveAuthProfileStore } = modules.authStore;
      const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      saveAuthProfileStore({ ...store, accountPlace: { ...store.accountPlace, "anthropic:first": "not_routable" } });
      const beat = async (chat: string, initiatedBy?: "agent") => {
        const entry: SessionEntry = { sessionId: `session-${chat}`, updatedAt: Date.now() };
        modules.pins.applyModelOverrideToSessionEntry({
          entry,
          selection: { provider: "anthropic", model: BEFORE.id },
          profileOverride: "anthropic:first",
          ...(initiatedBy ? { initiatedBy } : {}),
        });
        await modules.sessions.upsertSessionStoreEntry({
          storePath: modules.sessions.resolveStorePath(undefined, { agentId: "main" }),
          sessionKey: `agent:main:webchat:${chat}`,
          entry,
        });
        const turn = await say(chat, "webchat", { isSentry: true, ...options });
        expect(turn.asked).toEqual([BEFORE.id]);
        expect(turn.row?.authProfileOverride).toBe("anthropic:first");
        return sentWith.at(-1);
      };
      const suffix = "sentryModelOverride" in options ? "own-model" : "chat-model";
      expect(await beat(`beat-agent-${suffix}`, "agent")).toContain("oat01-second");
      expect(await beat(`beat-person-${suffix}`)).toContain("oat01-test");
    },
    TURN_BUDGET_MS,
  );

  it(
    "tells a channel chat once, with heartbeats on a model of their own in between",
    async () => {
      recommendNewest(true);
      await install({ "anthropic:key": KEY });
      refusal = NOT_FOUND;
      const chat = "told-with-heartbeats";
      const beat = () => say(chat, "telegram", { isSentry: true, sentryModelOverride: `anthropic/${BEFORE.id}` });
      const owned = () => say(chat, "telegram", {}, "hello", { SessionOwnerAuthority: true });
      const first = await owned();
      expect(first.told).toHaveLength(1);
      await first.delivered();
      for (const heard of [await beat(), await owned(), await beat(), await owned()]) {
        expect(heard.asked).toEqual([BEFORE.id]);
        expect(heard.told).toEqual([]);
        expect(heard.text).not.toContain("Switched from");
      }
    },
    TURN_BUDGET_MS,
  );

  it(
    "gives way in a rule for the message's channel too",
    async () => {
      recommendNewest(true);
      const kimi = realCatalogue.recommended("kimi").ref;
      await install({ "anthropic:key": KEY, "kimi:key": OTHER_PROVIDER }, [kimi]);
      modules.routing.writeRoutingTable({
        default: { models: [kimi] },
        rules: [{ id: "telegram", when: [{ provider: "channel", value: "telegram" }], use: { models: [NAME] } }],
      });
      refusal = NOT_FOUND;
      const first = await say("channel-rule", "telegram");
      expect(first.asked).toEqual([NEWEST.id, BEFORE.id]);
      expect(first.told).toEqual([`Your Claude connection doesn't offer ${NEWEST.name} yet`]);
      expect((await say("channel-rule", "telegram")).told).toEqual([]);
    },
    TURN_BUDGET_MS,
  );

  describe("a rule for a channel", () => {
    /** On Telegram the other provider follows; everywhere else what the general default says. */
    const ruled = async (account: string, general: string[]) => {
      await install({ [`anthropic:${account}`]: KEY, "kimi:key": OTHER_PROVIDER });
      modules.routing.writeRoutingTable({
        default: { models: [BEFORE.ref, ...general] },
        rules: [
          {
            id: "telegram",
            when: [{ provider: "channel", value: "telegram" }],
            use: { models: [BEFORE.ref, realCatalogue.recommended("kimi").ref] },
          },
        ],
      });
      limited = "api03-test";
    };
    const newest = `anthropic/${NEWEST.id}`;

    it.each([
      ["the main chat", "agent:main:main"],
      ["a direct chat", "agent:main:telegram:direct:7"],
      ["a group", "agent:main:telegram:group:-1007"],
      ["a topic in a group", "agent:main:telegram:group:-1007:topic:5"],
    ])(
      "falls back along its own list: %s",
      async (name, key) => {
        const account = `rule-${name.replaceAll(" ", "-")}`;
        await ruled(account, [newest]);
        const turn = await say(key, "telegram");
        expect(turn.asked[0]).toBe(BEFORE.id);
        expect(turn.asked.at(-1)).toContain("kimi");
        expect(turn.asked).not.toContain(NEWEST.id);
      },
      TURN_BUDGET_MS,
    );

    it(
      "falls back along its own list when the general default has nothing behind its model",
      async () => {
        await ruled("rule-alone", []);
        expect((await say("agent:main:telegram:direct:8", "telegram")).asked.at(-1)).toContain("kimi");
      },
      TURN_BUDGET_MS,
    );

    describe("when all its models fail", () => {
      /** The direct chats of the owner, whom the settings name on the channel. Any other is a contact's. */
      const OWNER = ["9", "15", "17"];
      beforeAll(async () => {
        // As the gateway registers it when it starts.
        const { registerChannelChatOwnerCheck } = await import("../../agents/tools/policy/inside-session.js");
        registerChannelChatOwnerCheck(({ channel, peerId }) => channel === "telegram" && OWNER.includes(peerId));
      });
      const SENTENCE = "Sorry, I can't answer right now. Please try again later.";
      const RULE = 'your routing rule "telegram"';
      const failed = async (id: string, mayCompact?: boolean) => {
        const shared = cfg;
        cfg = {
          ...shared,
          channels: { telegram: { botToken: "test", allowFrom: ["*"] } },
          commands: {
            ...shared.commands,
            ownerAllowFrom: OWNER,
            ...(mayCompact === true ? { allowFrom: { "*": ["*"] } } : {}),
            ...(mayCompact === false ? { allowFrom: { telegram: OWNER } } : {}),
          },
        };
        try {
          return await say(direct(id), "telegram", {}, "hello", { SenderId: id, From: `telegram:${id}` });
        } finally {
          cfg = shared;
        }
      };
      const direct = (id: string) => `agent:main:telegram:direct:${id}`;
      /** The failure's cards in the chat, as its owner sees them in the web app. */
      const cards = (row: SessionEntry | undefined): string[] => {
        const file = modules.sessions.resolveSessionFilePath(row?.sessionId ?? "", row, { agentId: "main" });
        return fs
          .readFileSync(file, "utf8")
          .split("\n")
          .filter((line) => line.includes('"cardOnly":true'));
      };
      const alone = () => {
        modules.routing.writeRoutingTable({
          default: { models: [BEFORE.ref, newest] },
          rules: [
            { id: "telegram", when: [{ provider: "channel", value: "telegram" }], use: { models: [BEFORE.ref] } },
          ],
        });
      };

      it(
        "tells the owner which rule the chat follows, and that it lists one model",
        async () => {
          await ruled("rule-one-owner", [newest]);
          alone();
          const { text } = await failed("9");
          expect(text).toContain('This chat follows your routing rule "telegram", which lists only this model.');
        },
        TURN_BUDGET_MS,
      );

      it(
        "tells an outside contact one sentence, and puts the full reason on a card the agent never reads",
        async () => {
          await ruled("rule-one-contact", [newest]);
          alone();
          const { text, row } = await failed("10");
          expect(text).toBe(SENTENCE);
          await vi.waitFor(() => expect(cards(row)).toHaveLength(1));
          expect(JSON.parse(cards(row)[0]).message.playerOneSystem.data.modelFailure.message).toContain(RULE);

          // The rule now names a model that answers. What the agent is sent holds the chat, and nothing of the failure.
          modules.routing.writeRoutingTable({
            default: { models: [realCatalogue.recommended("kimi").ref] },
            rules: [],
          });
          sentBodies.length = 0;
          await say(direct("10"), "telegram", {}, "and what did I ask before?");
          expect(sentBodies.join()).toContain("and what did I ask before?");
          expect(sentBodies.join()).not.toMatch(/routing rule|rate limit|every model|lists only/i);
          expect(sentBodies.join()).not.toContain(BEFORE.id);
        },
        TURN_BUDGET_MS,
      );

      it(
        "leaves the card when a chat's first message finds the account already at its limit",
        async () => {
          await ruled("rule-one-resting", [newest]);
          alone();
          await failed("12");
          const { text, row } = await failed("13");
          expect(text).toBe(SENTENCE);
          await vi.waitFor(() => expect(cards(row)).toHaveLength(1));
        },
        TURN_BUDGET_MS,
      );

      it.each([
        ["18", true],
        ["19", false],
      ])(
        "in a chat too long for its model, tells only a contact who may run /compact what repairs it (%s: %s)",
        async (id, may) => {
          await install({ [`anthropic:too-long-${id}`]: KEY }, [BEFORE.ref]);
          tooLong = true;
          const { text, row } = await failed(id, may);
          expect(text).toBe(may ? CONTEXT_RECOVERY_PRESERVED_NOTICE : SENTENCE);
          await vi.waitFor(() => expect(cards(row)).toHaveLength(1));
        },
        TURN_BUDGET_MS,
      );

      it.each(["no model", "a pool that is gone"])(
        "tells a contact the same when the turn is refused before a run, and the owner why: %s",
        async (why) => {
          const [contact, owner] = why === "no model" ? ["14", "15"] : ["16", "17"];
          await install(why === "no model" ? {} : { "anthropic:gone-pool": KEY });
          if (why !== "no model") {
            for (const id of [contact, owner]) {
              await modules.sessions.upsertSessionStoreEntry({
                storePath: modules.sessions.resolveStorePath(undefined, { agentId: "main" }),
                sessionKey: direct(id),
                entry: {
                  sessionId: `session-gone-pool-${id}`,
                  updatedAt: Date.now(),
                  poolId: "gone",
                  poolAssignedBy: "operator",
                },
              });
            }
          }
          const { text, asked, row } = await failed(contact);
          expect({ text, asked }).toEqual({ text: SENTENCE, asked: [] });
          await vi.waitFor(() => expect(cards(row)).toHaveLength(1));
          const told = (await failed(owner)).text;
          expect(told).not.toBe(SENTENCE);
          expect(JSON.parse(cards(row)[0]).message.playerOneSystem.data.rawError).toBe(told);
        },
        TURN_BUDGET_MS,
      );

      it(
        "tells a contact the same without any rule",
        async () => {
          await install({ "anthropic:no-rule-contact": KEY }, [BEFORE.ref]);
          limited = "api03-test";
          expect((await failed("11")).text).toBe(SENTENCE);
        },
        TURN_BUDGET_MS,
      );
    });

    it(
      "leaves other chats on the general default's list",
      async () => {
        await ruled("rule-elsewhere", [newest]);
        const turn = await say("rule-elsewhere");
        expect(turn.asked.at(-1)).toBe(NEWEST.id);
      },
      TURN_BUDGET_MS,
    );
  });

  describe("a helper doing coding or research", () => {
    it.each(["coding", "reasoning"])(
      "answers from the model before it on the one connection, whatever default is saved: %s",
      async (scope) => {
        await install({ "anthropic:key": KEY }, [BEFORE.ref]);
        refusal = NOT_FOUND;
        const chat = `helper-${scope}`;
        const first = await sayByCommand(chat, scope);
        expect(first.asked).toEqual([NEWEST.id, BEFORE.id]);
        expect(first.told).toEqual([`Your Claude connection doesn't offer ${NEWEST.name} yet`]);
        expect(first.row?.modelOverride).toBeUndefined();
        const next = await sayByCommand(chat, scope);
        expect(next.asked).toEqual([BEFORE.id]);
        expect(next.told).toEqual([]);
      },
      TURN_BUDGET_MS,
    );

    it(
      "stays on the connection that refused it, before any other connection or provider",
      async () => {
        await install({ "anthropic:sign-in": SIGN_IN, "anthropic:key": KEY, "kimi:key": OTHER_PROVIDER });
        refusal = CLIENT_VERSION;
        expect((await sayByCommand("helper-connections", "coding")).asked).toEqual([NEWEST.id, BEFORE.id]);
        expect(sentWith).toEqual(["Bearer sk-ant-oat01-test", "Bearer sk-ant-oat01-test"]);
      },
      TURN_BUDGET_MS,
    );
  });

  describe("a scheduled job", () => {
    it(
      "with no model of its own goes on to the model before the recommended one",
      async () => {
        await install({ "anthropic:key": KEY });
        refusal = NOT_FOUND;
        expect(await runJob({})).toMatchObject({ asked: [NEWEST.id, BEFORE.id], status: "ok" });
      },
      TURN_BUDGET_MS,
    );

    it(
      "goes down its list when the first model is at its limit",
      async () => {
        await install({ "anthropic:key": KEY }, [`anthropic/${NEWEST.id}`, BEFORE.ref]);
        refusal = RATE_LIMIT;
        const run = await runJob({});
        expect(run).toMatchObject({ status: "ok" });
        expect(run.asked.at(-1)).toBe(BEFORE.id);
      },
      TURN_BUDGET_MS,
    );

    it(
      "that lists its own fallbacks and no model answers from the model before it, ahead of those fallbacks",
      async () => {
        const kimi = realCatalogue.recommended("kimi").ref;
        await install({ "anthropic:key": KEY, "kimi:key": OTHER_PROVIDER });
        refusal = NOT_FOUND;
        expect(await runJob({ fallbacks: [kimi] })).toMatchObject({ asked: [NEWEST.id, BEFORE.id], status: "ok" });

        await install({ "anthropic:key": KEY });
        expect(await runJob({ fallbacks: [BEFORE.ref] })).toMatchObject({
          asked: [NEWEST.id, BEFORE.id],
          status: "ok",
        });
      },
      TURN_BUDGET_MS,
    );

    it(
      "saved with a name answers from the model before the one the name means now, and asks once",
      async () => {
        recommendNewest(true);
        await install({ "anthropic:key": KEY }, [BEFORE.ref]);
        refusal = NOT_FOUND;
        expect(await runJob({ model: NAME })).toMatchObject({ asked: [NEWEST.id, BEFORE.id], status: "ok" });
        expect(await runJob({ model: NAME })).toMatchObject({ asked: [BEFORE.id], status: "ok" });
      },
      TURN_BUDGET_MS,
    );

    it(
      "saved with a name asks only for a model its router lists",
      async () => {
        recommendNewest(true);
        await install({ "cliproxy:default": ROUTER, "anthropic:via:cliproxy:a1": routerAccount([BEFORE.id]) });
        expect(await runJob({ model: NAME })).toMatchObject({ asked: [`a1/${BEFORE.id}`], status: "ok" });
      },
      TURN_BUDGET_MS,
    );

    it(
      "saved with the exact model stays on it",
      async () => {
        await install({ "anthropic:key": KEY });
        refusal = NOT_FOUND;
        expect(await runJob({ model: `anthropic/${NEWEST.id}` })).toMatchObject({
          asked: [NEWEST.id],
          status: "error",
        });
      },
      TURN_BUDGET_MS,
    );
  });

  describe("a saved default taken from Arc's offer to move to the newest model", () => {
    it.each([
      // The sign-in is what the turn is placed on by itself; the key is asked only because the entry names it.
      ["a plain entry", "", "Bearer sk-ant-oat01-test"],
      ["an entry with an account and a level", "@anthropic:key[xhigh]", "sk-ant-api03-test"],
    ])(
      "answers from the model before it on the same connection, says so once, and stays on the newest: %s",
      async (_name, held, credential) => {
        const kimi = realCatalogue.recommended("kimi").ref;
        const ref = `anthropic/${NEWEST.id}`;
        const saved = { default: { models: [`${ref}${held}`, kimi] }, defaultFromOffer: ref };
        await install({ "anthropic:key": KEY, "anthropic:sign-in": SIGN_IN, "kimi:key": OTHER_PROVIDER });
        modules.routing.writeRoutingTable(saved);
        refusal = NOT_FOUND;
        const chat = `offered-${installs}`;
        const turn = async () => (held ? await sayByCommand(chat) : await say(chat));
        const first = await turn();
        expect(first.asked).toEqual([NEWEST.id, BEFORE.id]);
        expect(first.told).toEqual([`Your Claude connection doesn't offer ${NEWEST.name} yet`]);
        expect(first.row?.modelOverride).toBeUndefined();
        const next = await turn();
        expect(next.asked).toEqual([BEFORE.id]);
        expect(next.told).toEqual([]);
        expect(new Set(sentWith)).toEqual(new Set([credential]));
        expect(modules.routing.readRoutingTable()).toMatchObject(saved);
      },
      TURN_BUDGET_MS,
    );

    it(
      "is read the same way when the default is kept in a list, and stays off a rule that uses that list",
      async () => {
        const ref = `anthropic/${NEWEST.id}`;
        await install({ "anthropic:key": KEY });
        modules.routing.writeRoutingTable({
          lists: { main: { models: [ref] } },
          default: { list: "main" },
          rules: [{ id: "code", when: [{ provider: "scope", value: "coding" }], use: { list: "main" } }],
          defaultFromOffer: ref,
        });
        const unpicked = (scope?: string) =>
          modules.router.resolveRoute({ cfg, context: scope ? { scope } : {} }).primaryUnpicked;
        expect([unpicked(), unpicked("coding")]).toEqual([true, undefined]);
        refusal = NOT_FOUND;
        expect((await say(`offered-list-${installs}`)).asked).toEqual([NEWEST.id, BEFORE.id]);
      },
      TURN_BUDGET_MS,
    );

    it(
      "is forgotten when the default is rewritten without it",
      async () => {
        const ref = `anthropic/${NEWEST.id}`;
        await install({ "anthropic:key": KEY });
        modules.routing.writeRoutingTable({ default: { models: [ref, BEFORE.ref] }, defaultFromOffer: ref });
        // As removing the account an entry names does.
        await modules.routing.rewriteStoredModelChains((models) => models.filter((model) => model !== ref));
        expect(modules.routing.readRoutingTable().defaultFromOffer).toBeUndefined();
        const { commitRoutingTable } = await import("../../agents/routing/table-commit.js");
        commitRoutingTable({ default: { models: [ref] } });
        expect(modules.routing.readRoutingTable().defaultFromOffer).toBeUndefined();
      },
      TURN_BUDGET_MS,
    );

    it(
      "becomes the operator's own choice once they write another first entry",
      async () => {
        const ref = `anthropic/${NEWEST.id}`;
        await install({ "anthropic:key": KEY });
        const { commitRoutingTable } = await import("../../agents/routing/table-commit.js");
        const offered = () => modules.routing.readRoutingTable().defaultFromOffer;
        expect(commitRoutingTable({ default: { models: [ref] } }, { defaultFromOffer: ref }).ok).toBe(true);
        expect(offered()).toBe(ref);
        // Another edit of the table keeps the record; another first entry ends it.
        commitRoutingTable({ default: { models: [ref, BEFORE.ref] }, providerOrder: ["anthropic"] });
        expect(offered()).toBe(ref);
        commitRoutingTable({ default: { models: [BEFORE.ref] } });
        // Put back by hand, it is their choice, also from a page that still holds the table it read before.
        expect(commitRoutingTable({ default: { models: [ref] }, defaultFromOffer: ref }).ok).toBe(true);
        expect(offered()).toBeUndefined();
        refusal = NOT_FOUND;
        expect((await say(`own-${installs}`)).asked).toEqual([NEWEST.id]);
      },
      TURN_BUDGET_MS,
    );
  });

  describe("a default or a rule written as a name", () => {
    it(
      "answers from the model before the one the name means now, says so once, and pins nothing",
      async () => {
        const kimi = realCatalogue.recommended("kimi").ref;
        recommendNewest(true);
        await install({ "anthropic:key": KEY, "kimi:key": OTHER_PROVIDER }, [NAME, kimi]);
        refusal = NOT_FOUND;
        const first = await say(`named-${installs}`);
        expect(first.asked).toEqual([NEWEST.id, BEFORE.id]);
        expect(first.told).toEqual([`Your Claude connection doesn't offer ${NEWEST.name} yet`]);
        expect(first.row?.modelOverride).toBeUndefined();
        const next = await say(`named-${installs}`);
        expect(next.asked).toEqual([BEFORE.id]);
        expect(next.told).toEqual([]);

        // A rule for the agent is read the same way.
        modules.routing.writeRoutingTable({
          rules: [{ id: "main", when: [{ provider: "agent", value: "main" }], use: { models: [NAME] } }],
        });
        expect((await say(`ruled-${installs}`)).asked).toEqual([BEFORE.id]);
      },
      TURN_BUDGET_MS,
    );

    it(
      "answers a rule's own first refusal, also when the config labels the model with the name",
      async () => {
        recommendNewest(true);
        const unlabelled = cfg;
        // What loading a config does to a model it lists.
        const models = { [`anthropic/${NEWEST.id}`]: { alias: NAME }, [BEFORE.ref]: {} };
        cfg = { ...cfg, agents: { ...cfg.agents, defaults: { ...cfg.agents?.defaults, models } } };
        try {
          await install({ "anthropic:key": KEY });
          modules.routing.writeRoutingTable({
            rules: [{ id: "main", when: [{ provider: "agent", value: "main" }], use: { models: [NAME] } }],
          });
          refusal = NOT_FOUND;
          expect((await say(`rule-first-${installs}`)).asked).toEqual([NEWEST.id, BEFORE.id]);
        } finally {
          cfg = unlabelled;
        }
      },
      TURN_BUDGET_MS,
    );

    it(
      "tells an exact entry from a name that means the same model",
      async () => {
        recommendNewest(true);
        await install({ "anthropic:key": KEY, "anthropic:sign-in": SIGN_IN });
        const primary = (models: string[]) => {
          modules.routing.writeRoutingTable({ default: { models } });
          return modules.router.resolveRoute({ cfg, context: {} }).primaryUnpicked;
        };
        const exact = `anthropic/${NEWEST.id}@anthropic:key`;
        const name = `${NAME}@anthropic:sign-in`;
        expect([primary([exact, name]), primary([name, exact])]).toEqual([undefined, true]);
      },
      TURN_BUDGET_MS,
    );

    it(
      "stands in on a router account that doesn't list the model, though another account may have it",
      async () => {
        recommendNewest(true);
        await install(
          {
            "cliproxy:default": ROUTER,
            "anthropic:via:cliproxy:a1": routerAccount([BEFORE.id]),
            "anthropic:key": KEY,
          },
          [`${NAME}@anthropic:via:cliproxy:a1`],
        );
        expect((await sayByCommand(`named-router-${installs}`)).asked).toEqual([`a1/${BEFORE.id}`]);
      },
      TURN_BUDGET_MS,
    );

    it(
      "keeps to the account the entry names",
      async () => {
        recommendNewest(true);
        // The key comes after the sign-in, so only the entry puts the turn on it.
        await install({ "anthropic:sign-in": SIGN_IN, "anthropic:key": KEY }, [`${NAME}@anthropic:key`]);
        refusal = NOT_FOUND;
        expect((await sayByCommand(`named-account-${installs}`)).asked).toEqual([NEWEST.id, BEFORE.id]);
        expect((await sayByCommand(`named-account-${installs}`)).asked).toEqual([BEFORE.id]);
        expect(new Set(sentWith)).toEqual(new Set(["sk-ant-api03-test"]));
      },
      TURN_BUDGET_MS,
    );

    it(
      "leaves an entry written as the exact model where it is",
      async () => {
        recommendNewest(true);
        await install({ "anthropic:key": KEY }, [`anthropic/${NEWEST.id}`]);
        refusal = NOT_FOUND;
        const turn = await say(`exact-${installs}`);
        expect(turn.asked).toEqual([NEWEST.id]);
        expect(turn.text).toContain(`Your Claude connection doesn't offer ${NEWEST.name} yet.`);
      },
      TURN_BUDGET_MS,
    );
  });

  describe("a saved default that names an account", () => {
    const KEY_ALONE = new Set(["sk-ant-api03-test"]);
    const SIGN_IN_ALONE = new Set(["Bearer sk-ant-oat01-test"]);
    /** The key comes after the sign-in in the pool, so only the default puts a turn on it. */
    const named = () =>
      install({ "anthropic:sign-in": SIGN_IN, "anthropic:key": KEY }, [`${BEFORE.ref}@anthropic:key`]);

    it.each(["channel", "command", "job"])(
      "runs a new chat on that account, turn after turn: %s",
      async (path) => {
        await named();
        const chat = `default-account-${path}`;
        const turn = async () =>
          path === "channel" ? await say(chat) : path === "command" ? await sayByCommand(chat) : await runJob({});
        expect((await turn()).asked).toEqual([BEFORE.id]);
        const second = await turn();
        expect(second.asked).toEqual([BEFORE.id]);
        expect(new Set(sentWith)).toEqual(KEY_ALONE);
      },
      TURN_BUDGET_MS,
    );

    it.each(["channel", "command"])(
      "never uses one that is kept for hand picks: %s",
      async (path) => {
        await named();
        const { ensureAuthProfileStore, saveAuthProfileStore } = modules.authStore;
        const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
        saveAuthProfileStore({ ...store, accountPlace: { ...store.accountPlace, "anthropic:key": "not_routable" } });
        modules.router.flushRouterCaches();
        await modules.router.primeRouterCatalog(cfg);
        const chat = `default-account-kept-${path}`;
        await (path === "channel" ? say(chat) : sayByCommand(chat));
        expect(new Set(sentWith)).toEqual(SIGN_IN_ALONE);
      },
      TURN_BUDGET_MS,
    );

    it(
      "keeps the chat on it after a side question",
      async () => {
        await named();
        const chat = "default-account-side";
        await say(chat);
        await say(chat, "webchat", {}, "/btw what is this about?");
        expect((await say(chat)).row?.authProfileOverride).toBeUndefined();
        expect(sentWith).toHaveLength(3);
        expect(new Set(sentWith)).toEqual(KEY_ALONE);
      },
      TURN_BUDGET_MS,
    );

    it(
      "keeps a channel's chat on the account its rule names after a side question",
      async () => {
        await install({ "anthropic:sign-in": SIGN_IN, "anthropic:key": KEY }, [BEFORE.ref]);
        modules.routing.writeRoutingTable({
          default: { models: [BEFORE.ref] },
          rules: [
            {
              id: "telegram",
              when: [{ provider: "channel", value: "telegram" }],
              use: { models: [`${BEFORE.ref}@anthropic:key`] },
            },
          ],
        });
        const chat = "rule-account-side";
        await say(chat, "telegram");
        await say(chat, "telegram", {}, "/btw what is this about?");
        expect((await say(chat, "telegram")).row?.authProfileOverride).toBeUndefined();
        expect(sentWith).toHaveLength(3);
        expect(new Set(sentWith)).toEqual(KEY_ALONE);
      },
      TURN_BUDGET_MS,
    );

    it(
      "pays for a message and a side question alike when the picked account is another provider's",
      async () => {
        await install({ "anthropic:sign-in": SIGN_IN, "anthropic:key": KEY, "kimi:key": OTHER_PROVIDER }, [
          `${BEFORE.ref}@anthropic:key`,
        ]);
        const chat = "default-account-other-provider-pick";
        const storePath = modules.sessions.resolveStorePath(undefined, { agentId: "main" });
        const sessionKey = `agent:main:webchat:${chat}`;
        const pickOther = async () => {
          const row = modules.sessions.getSessionEntry(storePath, sessionKey);
          await modules.sessions.upsertSessionStoreEntry({
            storePath,
            sessionKey,
            entry: {
              ...(row ?? { sessionId: `session-${chat}` }),
              updatedAt: Date.now(),
              authProfileOverride: "kimi:key",
              authProfileOverrideSource: "user",
            },
          });
        };
        await pickOther();
        await say(chat);
        expect(sentWith).toHaveLength(1);
        await pickOther();
        await say(chat, "webchat", {}, "/btw what is this about?");
        expect(sentWith).toHaveLength(2);
        expect(new Set(sentWith)).toEqual(KEY_ALONE);
      },
      TURN_BUDGET_MS,
    );

    it.each(["channel", "command", "job", "side question"])(
      "never overrules an account someone picked for the chat: %s",
      async (path) => {
        await named();
        const chat = `default-account-picked-${path.replace(" ", "-")}`;
        await modules.sessions.upsertSessionStoreEntry({
          storePath: modules.sessions.resolveStorePath(undefined, { agentId: "main" }),
          sessionKey: `agent:main:webchat:${chat}`,
          entry: {
            sessionId: `session-${chat}`,
            updatedAt: Date.now(),
            authProfileOverride: "anthropic:sign-in",
            authProfileOverrideSource: "user",
          },
        });
        if (path === "command") {
          await sayByCommand(chat);
        } else if (path === "job") {
          await runJob({}, chat);
        } else {
          await say(chat);
          if (path === "side question") {
            await say(chat, "webchat", {}, "/btw what is this about?");
          }
        }
        expect(sentWith).toHaveLength(path === "side question" ? 2 : 1);
        expect(new Set(sentWith)).toEqual(SIGN_IN_ALONE);
      },
      TURN_BUDGET_MS,
    );

    it.each(["channel", "command", "job", "side question"])(
      "goes to an account the owner keeps back only when the pool's others have no room: %s",
      async (path) => {
        const own = path.replace(" ", "-");
        const [key, other] = [`anthropic:held-key-${own}`, `anthropic:held-other-${own}`];
        await install({ "anthropic:reserved": SIGN_IN, [key]: KEY, [other]: SECOND_SIGN_IN }, [`${BEFORE.ref}@${key}`]);
        modules.pools.writeAccountPool({
          id: "default",
          name: "Default",
          isDefault: true,
          strategy: { kind: "inherit" },
          accountOrder: ["anthropic:reserved", key, other],
          placement: "reserve",
        });
        const turn = async (chat: string) => {
          sentWith.length = 0;
          await (path === "channel"
            ? say(chat)
            : path === "command"
              ? sayByCommand(chat)
              : path === "job"
                ? runJob({})
                : say(chat, "webchat", {}, "/btw what is this about?"));
          return sentWith.at(-1);
        };
        const chats = [`held-first-${own}`, `held-second-${own}`] as const;
        if (path === "side question") {
          await say(chats[0]);
          await say(chats[1]);
        }
        limited = "api03-test";
        expect(await turn(chats[0])).toBe("Bearer sk-ant-oat01-second");
        limited = ["api03-test", "oat01-second"];
        expect(await turn(chats[1])).toBe("Bearer sk-ant-oat01-test");
      },
      TURN_BUDGET_MS,
    );

    it.each(["channel", "command", "job", "side question"])(
      "goes on to the pool's other account at its limit, before the next model: %s",
      async (path) => {
        // A limit rests an account for the whole file, so each path has accounts of its own.
        const own = path.replace(" ", "-");
        const kimi = realCatalogue.recommended("kimi").ref;
        await install(
          { [`anthropic:sign-in-${own}`]: SIGN_IN, [`anthropic:key-${own}`]: KEY, "kimi:key": OTHER_PROVIDER },
          [`${BEFORE.ref}@anthropic:key-${own}`, kimi],
        );
        const chat = `default-account-limit-${own}`;
        if (path === "side question") {
          await say(chat);
        }
        limited = "api03-test";
        if (path === "channel" || path === "command") {
          const { row } = path === "channel" ? await say(chat) : await sayByCommand(chat);
          // The default's account is no pick for this chat: the chat stays where it moved.
          expect(row).toMatchObject({
            authProfileOverride: `anthropic:sign-in-${own}`,
            authProfileOverrideSource: "auto",
            authProfileMove: { from: `anthropic:key-${own}` },
          });
        } else if (path === "job") {
          await runJob({});
        } else {
          const side = await say(chat, "webchat", {}, "/btw what is this about?");
          expect(side.text).toBe(`answer from ${BEFORE.id}`);
        }
        expect([...new Set(sentWith)]).toEqual(["sk-ant-api03-test", "Bearer sk-ant-oat01-test"]);
        expect(new Set(sent)).toEqual(new Set([BEFORE.id]));
      },
      TURN_BUDGET_MS,
    );

    it(
      "asks a channel chat's own account before them",
      async () => {
        const id = (name: string) => `anthropic:${name}-own`;
        await install({ [id("placed")]: SIGN_IN, [id("second")]: SECOND_SIGN_IN, [id("first")]: KEY }, [BEFORE.ref]);
        const chat = "default-accounts-own";
        expect((await say(chat)).row?.authProfileOverride).toBe(id("placed"));
        modules.routing.writeRoutingTable({
          default: { models: [`${BEFORE.ref}@${id("first")}`, `${BEFORE.ref}@${id("second")}`] },
        });
        const from = sent.length;
        limited = ["oat01-test", "api03-test"];
        await say(chat);
        const accounts = sentWith.slice(from);
        expect(accounts.filter((account, index) => account !== accounts[index - 1])).toEqual([
          "Bearer sk-ant-oat01-test",
          "sk-ant-api03-test",
          "Bearer sk-ant-oat01-second",
        ]);
      },
      TURN_BUDGET_MS,
    );

    it.each(["channel", "command", "job", "side question"])(
      "never goes on to an account kept for hand picks: %s",
      async (path) => {
        const own = path.replace(" ", "-");
        const [key, kept] = [`anthropic:key-kept-${own}`, `anthropic:kept-${own}`];
        await install({ [kept]: SIGN_IN, [key]: KEY, "kimi:key": OTHER_PROVIDER }, [
          `${BEFORE.ref}@${key}`,
          realCatalogue.recommended("kimi").ref,
        ]);
        const { ensureAuthProfileStore, saveAuthProfileStore } = modules.authStore;
        const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
        saveAuthProfileStore({ ...store, accountPlace: { ...store.accountPlace, [kept]: "not_routable" } });
        modules.router.flushRouterCaches();
        await modules.router.primeRouterCatalog(cfg);
        const chat = `default-account-limit-kept-${own}`;
        if (path === "side question") {
          await say(chat);
        }
        limited = "api03-test";
        await (path === "channel"
          ? say(chat)
          : path === "command"
            ? sayByCommand(chat)
            : path === "job"
              ? runJob({})
              : say(chat, "webchat", {}, "/btw what is this about?"));
        expect(sentWith[0]).toBe("sk-ant-api03-test");
        expect(sentWith).not.toContain("Bearer sk-ant-oat01-test");
        if (path !== "side question") {
          expect(sent.at(-1)).not.toBe(BEFORE.id);
        }
      },
      TURN_BUDGET_MS,
    );

    it.each(["channel", "command", "job", "side question"])(
      "asks the accounts the list names first, in its order, then the pool's others, each once: %s",
      async (path) => {
        const kimi = realCatalogue.recommended("kimi").ref;
        const id = (name: string) => `anthropic:${name}-list-${path.replace(" ", "-")}`;
        await install(
          {
            [id("third")]: SIGN_IN,
            [id("second")]: SECOND_SIGN_IN,
            [id("first")]: KEY,
            "kimi:key": OTHER_PROVIDER,
          },
          [`${BEFORE.ref}@${id("first")}`, kimi, `${BEFORE.ref}@${id("second")}`],
        );
        const chat = `default-accounts-${path.replace(" ", "-")}`;
        if (path === "side question") {
          await say(chat);
        }
        const from = sent.length;
        limited = ["api03-test", "oat01-second", "oat01-test"];
        await (path === "channel"
          ? say(chat)
          : path === "command"
            ? sayByCommand(chat)
            : path === "job"
              ? runJob({})
              : say(chat, "webchat", {}, "/btw what is this about?"));
        const accounts = sentWith.filter((_, index) => index >= from && sent[index] === BEFORE.id);
        const changes = accounts.filter((account, index) => account !== accounts[index - 1]);
        expect(changes).toEqual(["sk-ant-api03-test", "Bearer sk-ant-oat01-second", "Bearer sk-ant-oat01-test"]);
        // Only then the next model, which a side question doesn't have.
        if (path !== "side question") {
          expect(sent.at(-1)).not.toBe(BEFORE.id);
        }
      },
      TURN_BUDGET_MS,
    );

    it.each(["message", "side question", "command"])(
      "leaves a chat on the account it already has: %s",
      async (path) => {
        await install({ "anthropic:sign-in": SIGN_IN, "anthropic:key": KEY }, [BEFORE.ref]);
        const chat = `default-account-later-${path.replace(" ", "-")}`;
        const placed = await say(chat);
        expect(placed.row?.authProfileOverride).toBe("anthropic:sign-in");
        modules.routing.writeRoutingTable({ default: { models: [`${BEFORE.ref}@anthropic:key`] } });
        const next =
          path === "command"
            ? await sayByCommand(chat)
            : path === "side question"
              ? await say(chat, "webchat", {}, "/btw what is this about?")
              : await say(chat);
        expect(next.row?.authProfileOverride).toBe("anthropic:sign-in");
        expect(sentWith).toHaveLength(2);
        expect(new Set(sentWith)).toEqual(SIGN_IN_ALONE);
      },
      TURN_BUDGET_MS,
    );

    describe("when Arc moves a chat to it from a model whose account was switched off", () => {
      const storePath = () => modules.sessions.resolveStorePath(undefined, { agentId: "main" });

      const rowOf = (chat: string) => modules.sessions.getSessionEntry(storePath(), `agent:main:webchat:${chat}`);

      /**
       * A pool of `order`, the default on `account`, and a chat on Kimi whose only account is off in Arc. A limit rests
       * an account for the whole file, so a case with one has accounts of its own (`own`).
       */
      async function movedChat(
        chat: string,
        params: {
          order: string[];
          account: string;
          placement: "spread" | "fill" | "reserve";
          bills?: string;
          own?: string;
        },
      ): Promise<void> {
        const kimi = realCatalogue.recommended("kimi");
        const own = params.own ?? "";
        await install(
          { [`anthropic:sign-in${own}`]: SIGN_IN, [`anthropic:key${own}`]: KEY, "kimi:key": OTHER_PROVIDER },
          [`${BEFORE.ref}@${params.account}`],
        );
        modules.pools.writeAccountPool({
          id: "default",
          name: "Default",
          isDefault: true,
          strategy: { kind: "inherit" },
          accountOrder: [...params.order, "kimi:key"],
          placement: params.placement,
        });
        const { ensureAuthProfileStore, saveAuthProfileStore } = modules.authStore;
        const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
        const at = "2026-12-02T00:00:00Z";
        saveAuthProfileStore({
          ...store,
          arcUse: { ...store.arcUse, "kimi:key": { allowed: false, by: "operator", at } },
          ...(params.bills
            ? {
                ownerBilling: {
                  ...store.ownerBilling,
                  [params.bills]: { default: { mode: "pay_per_use", by: "operator", at }, models: {} },
                },
              }
            : {}),
        } as AuthProfileStore);
        modules.router.flushRouterCaches();
        await modules.router.primeRouterCatalog(cfg);
        const sessionKey = `agent:main:webchat:${chat}`;
        await modules.sessions.upsertSessionStoreEntry({
          storePath: storePath(),
          sessionKey,
          entry: {
            sessionId: `session-${chat}`,
            updatedAt: Date.now(),
            providerOverride: "kimi",
            modelOverride: kimi.id,
          },
        });
      }

      it.each([
        ["spread", "first"],
        ["spread", "last"],
        ["fill", "first"],
        ["fill", "last"],
        ["reserve", "first"],
        ["reserve", "last"],
      ] as const)(
        "pays for its first message and the next from that account: pool on %s, the account %s in it",
        async (placement, place) => {
          const others = ["anthropic:sign-in"];
          const order = place === "first" ? ["anthropic:key", ...others] : [...others, "anthropic:key"];
          const chat = `default-account-moved-${placement}-${place}`;
          await movedChat(chat, { order, account: "anthropic:key", placement });
          expect((await say(chat)).asked).toEqual([BEFORE.id]);
          const next = await say(chat);
          expect(next.asked).toEqual([BEFORE.id]);
          expect(new Set(sentWith)).toEqual(KEY_ALONE);
          expect(next.row).toMatchObject({ modelOverride: `${BEFORE.id}@anthropic:key`, modelAccountByArc: true });
        },
        TURN_BUDGET_MS,
      );

      it.each(["spread", "fill"] as const)(
        "stays on a plan the default names while the pool's first account bills per use: pool on %s",
        async (placement) => {
          const chat = `default-account-moved-plan-${placement}`;
          await movedChat(chat, {
            order: ["anthropic:key", "anthropic:sign-in"],
            account: "anthropic:sign-in",
            placement,
            bills: "anthropic:key",
          });
          await say(chat);
          await say(chat);
          expect(sentWith).toHaveLength(2);
          expect(new Set(sentWith)).toEqual(SIGN_IN_ALONE);
        },
        TURN_BUDGET_MS,
      );

      it.each(["the chat", "a thread of it"])(
        "goes on with another account at a limit, and back to the plan once that can serve: %s",
        async (where) => {
          const own = where === "the chat" ? "-back" : "-back-thread";
          const [plan, key] = [`anthropic:sign-in${own}`, `anthropic:key${own}`];
          const moved = `default-account-moved${own}`;
          const chat = where === "the chat" ? moved : `${moved}:thread:1`;
          await movedChat(moved, { order: [key, plan], account: plan, placement: "fill", bills: key, own });
          await say(moved);
          await say(chat);
          expect(new Set(sentWith)).toEqual(SIGN_IN_ALONE);

          limited = "oat01-test";
          await say(chat);
          expect(sentWith.at(-1)).toBe("sk-ant-api03-test");
          await vi.waitFor(() =>
            expect(rowOf(chat)).toMatchObject({
              authProfileOverride: key,
              authProfileOverrideSource: "auto",
              authProfileMove: { from: plan, to: key, cause: "limit" },
            }),
          );

          limited = undefined;
          sentWith.length = 0;
          await say(chat);
          expect(new Set(sentWith)).toEqual(KEY_ALONE);

          const store = modules.authStore.ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
          await modules.usage.clearAuthProfileCooldown({ store, profileId: plan });
          sentWith.length = 0;
          await say(chat);
          expect(new Set(sentWith)).toEqual(SIGN_IN_ALONE);
          expect(rowOf(chat)?.authProfileMove).toMatchObject({ from: key, to: plan, cause: "back_to_plan" });

          // A day later nothing of the chat is in a cache any more, and the pool still fills the key first.
          await vi.waitFor(() => expect(rowOf(chat)?.lastTurn?.request.authProfileId).toBe(plan));
          const row = rowOf(chat)!;
          const lastTurn = row.lastTurn!;
          const request = { ...lastTurn.request, startedAt: Date.now() - 24 * 60 * 60 * 1000 };
          await modules.sessions.upsertSessionStoreEntry({
            storePath: storePath(),
            sessionKey: `agent:main:webchat:${chat}`,
            entry: { ...row, lastTurn: { ...lastTurn, request } },
          });
          sentWith.length = 0;
          await say(chat);
          expect(new Set(sentWith)).toEqual(SIGN_IN_ALONE);
          expect(rowOf(chat)?.authProfileOverride).toBe(plan);
        },
        TURN_BUDGET_MS,
      );

      it(
        "stays on the account that answered during a short overload",
        async () => {
          const own = "-overload";
          const [named, other] = [`anthropic:key${own}`, `anthropic:sign-in${own}`];
          const chat = `default-account-moved${own}`;
          await movedChat(chat, { order: [named, other], account: named, placement: "spread", own });
          await say(chat);
          expect(new Set(sentWith)).toEqual(KEY_ALONE);
          sentWith.length = 0;
          modules.rests.noteAccountResting({ profileId: named, modelId: BEFORE.id, until: Date.now() + 60_000 });
          try {
            await say(chat);
          } finally {
            modules.rests.clearRestingAccountsForTests();
          }
          await vi.waitFor(() =>
            expect(rowOf(chat)).toMatchObject({
              authProfileOverride: other,
              authProfileMove: { from: named, to: other, cause: "unavailable" },
            }),
          );
          await say(chat);
          expect(sentWith).toHaveLength(2);
          expect(new Set(sentWith)).toEqual(SIGN_IN_ALONE);
        },
        TURN_BUDGET_MS,
      );

      it.each(["command", "job", "side question"])(
        "pays for what follows in the chat from that account too: %s",
        async (path) => {
          const chat = `default-account-moved-then-${path.replace(" ", "-")}`;
          const order = ["anthropic:sign-in", "anthropic:key"];
          await movedChat(chat, { order, account: "anthropic:key", placement: "spread" });
          await say(chat);
          await (path === "command"
            ? sayByCommand(chat)
            : path === "job"
              ? runJob({}, chat)
              : say(chat, "webchat", {}, "/btw what is this about?"));
          expect(sentWith).toHaveLength(2);
          expect(new Set(sentWith)).toEqual(KEY_ALONE);
        },
        TURN_BUDGET_MS,
      );
    });

    it(
      "keeps a chat that came back to it there after a quiet time, in a pool that fills another account first",
      async () => {
        await install({ "anthropic:key": KEY, "anthropic:sign-in": SIGN_IN }, [`${BEFORE.ref}@anthropic:sign-in`]);
        modules.pools.writeAccountPool({
          id: "default",
          name: "Default",
          isDefault: true,
          strategy: { kind: "inherit" },
          accountOrder: ["anthropic:key", "anthropic:sign-in"],
          placement: "fill",
        });
        const chat = "default-account-quiet";
        const sessionKey = `agent:main:webchat:${chat}`;
        const storePath = modules.sessions.resolveStorePath(undefined, { agentId: "main" });
        const rowOf = () => modules.sessions.getSessionEntry(storePath, sessionKey);
        await modules.sessions.upsertSessionStoreEntry({
          storePath,
          sessionKey,
          entry: {
            sessionId: `session-${chat}`,
            updatedAt: Date.now(),
            authProfileOverride: "anthropic:sign-in",
            authProfileOverrideSource: "auto",
            authProfileMove: {
              from: "anthropic:key",
              to: "anthropic:sign-in",
              at: Date.now(),
              cause: "back_to_plan",
            },
          },
        });
        await say(chat);
        // The last request, a day ago: nothing of the chat is in a cache any more.
        await vi.waitFor(() => expect(rowOf()?.lastTurn?.request).toBeDefined());
        const row = rowOf()!;
        const lastTurn = row.lastTurn!;
        const request = { ...lastTurn.request, startedAt: Date.now() - 24 * 60 * 60 * 1000 };
        await modules.sessions.upsertSessionStoreEntry({
          storePath,
          sessionKey,
          entry: { ...row, lastTurn: { ...lastTurn, request } },
        });
        expect((await say(chat)).row?.authProfileOverride).toBe("anthropic:sign-in");
        expect(sentWith).toHaveLength(2);
        expect(new Set(sentWith)).toEqual(SIGN_IN_ALONE);
      },
      TURN_BUDGET_MS,
    );

    it(
      "holds only the default's own model to it, not one set for a channel",
      async () => {
        await named();
        const before = cfg;
        const chat = "default-account-channel-model";
        await modules.sessions.upsertSessionStoreEntry({
          storePath: modules.sessions.resolveStorePath(undefined, { agentId: "main" }),
          sessionKey: `agent:main:webchat:${chat}`,
          entry: { sessionId: `session-${chat}`, updatedAt: Date.now(), channel: "telegram", groupId: "42" },
        });
        const model = `anthropic/${NEWEST.id}`;
        cfg = { ...cfg, channels: { ...cfg.channels, modelByChannel: { telegram: { "*": model } } } };
        try {
          expect((await say(chat, "telegram")).asked).toEqual([NEWEST.id]);
          expect(new Set(sentWith)).toEqual(SIGN_IN_ALONE);
        } finally {
          cfg = before;
        }
      },
      TURN_BUDGET_MS,
    );
  });

  it.each(["channel", "command", "job"])(
    "starts a chat on an account the owner keeps back only when the pool's others have no room: %s",
    async (path) => {
      const other = `anthropic:room-${path}`;
      await install({ "anthropic:reserved": SIGN_IN, [other]: SECOND_SIGN_IN }, [BEFORE.ref]);
      modules.pools.writeAccountPool({
        id: "default",
        name: "Default",
        isDefault: true,
        strategy: { kind: "inherit" },
        accountOrder: ["anthropic:reserved", other],
        placement: "reserve",
      });
      const start = async (chat: string) => {
        sentWith.length = 0;
        await (path === "channel" ? say(chat) : path === "command" ? sayByCommand(chat) : runJob({}));
        return sentWith.at(-1);
      };
      expect(await start(`room-first-${path}`)).toBe("Bearer sk-ant-oat01-second");
      limited = "oat01-second";
      expect(await start(`room-second-${path}`)).toBe("Bearer sk-ant-oat01-test");
    },
    TURN_BUDGET_MS,
  );

  describe("a side question while the chat's account rests after an overload", () => {
    const OWN = "anthropic:own";
    const [OWN_KEY, OTHER_KEY] = ["sk-ant-api03-test", "Bearer sk-ant-oat01-test"];
    const RESERVED_KEY = "Bearer sk-ant-oat01-second";

    /** A chat on `OWN` with `resting` accounts, and the account its side question is asked on. */
    const ask = async (chat: string, by: "auto" | "user", resting: string[]) => {
      const storePath = modules.sessions.resolveStorePath(undefined, { agentId: "main" });
      await modules.sessions.upsertSessionStoreEntry({
        storePath,
        sessionKey: `agent:main:webchat:${chat}`,
        entry: {
          sessionId: `session-${chat}`,
          updatedAt: Date.now(),
          authProfileOverride: OWN,
          authProfileOverrideSource: by,
        },
      });
      await say(chat);
      for (const profileId of resting) {
        modules.rests.noteAccountResting({ profileId, modelId: BEFORE.id, until: Date.now() + 60_000 });
      }
      sentWith.length = 0;
      const { row, text } = await say(chat, "webchat", {}, "/btw what is this about?");
      expect(text).toBe(`answer from ${BEFORE.id}`);
      expect(row?.authProfileOverride).toBe(OWN);
      return sentWith;
    };
    const accounts = { "anthropic:other": SIGN_IN, [OWN]: KEY };

    afterEach(() => {
      modules.rests.clearRestingAccountsForTests();
      pastStop.clear();
    });

    describe("when the account that would answer can't", () => {
      /** Accounts of one case, in the pool's order, each with a key of its own. The chat is on `own`, which rests. */
      const among = (name: string, order: string[]) => {
        const id = (account: string) => `anthropic:${name}-${account}`;
        const key = (account: string) => `sk-ant-api03-${name}-${account}`; // secret-scan-ok: inert fixture
        const profiles = Object.fromEntries(
          order.map((account) => [id(account), { type: "api_key", provider: "anthropic", key: key(account) } as const]),
        );
        const asked = async (surface = "webchat", sender: Partial<MsgContext> = {}, then?: () => void) => {
          const sessionKey = `agent:main:${surface}:direct:${name}`;
          await modules.sessions.upsertSessionStoreEntry({
            storePath: modules.sessions.resolveStorePath(undefined, { agentId: "main" }),
            sessionKey,
            entry: {
              sessionId: `session-${name}`,
              updatedAt: Date.now(),
              authProfileOverride: id("own"),
              authProfileOverrideSource: "auto",
            },
          });
          await say(sessionKey, surface, {}, "hello", sender);
          then?.();
          modules.rests.noteAccountResting({
            profileId: id("own"),
            modelId: BEFORE.id,
            until: Date.now() + 60_000,
          });
          sentWith.length = 0;
          const { row } = await say(sessionKey, surface, {}, "/btw what is this about?", sender);
          expect(row?.authProfileOverride).toBe(id("own"));
          return sentWith;
        };
        return { id, key, profiles, asked };
      };
      const reserving = async <T>(reserve: string, run: () => Promise<T>): Promise<T> => {
        const shared = cfg;
        cfg = { ...shared, auth: { placement: { strategy: "reserve", reserve } } };
        try {
          return await run();
        } finally {
          cfg = shared;
        }
      };

      it(
        "chooses again by the same rules when it gives no key, the reserved account still last",
        async () => {
          const { id, key, profiles, asked } = among("no-key", ["reserved", "broken", "good", "own"]);
          const keyRef = { source: "file", provider: "missing", id: "/key" } as const;
          await install({ ...profiles, [id("broken")]: { type: "api_key", provider: "anthropic", keyRef } }, [
            BEFORE.ref,
          ]);
          expect(await reserving(id("reserved"), () => asked())).toEqual([key("good")]);
        },
        TURN_BUDGET_MS,
      );

      it(
        "chooses again when the account isn't for other people and an outside sender asks",
        async () => {
          const { id, key, profiles, asked } = among("others", ["reserved", "mine", "good", "own"]);
          await install(profiles, [BEFORE.ref]);
          const { ensureAuthProfileStore, saveAuthProfileStore } = modules.authStore;
          const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
          const use = (allowed: boolean) => ({ allowed, by: "operator" as const, at: "2026-12-01T00:00:00Z" });
          saveAuthProfileStore({
            ...store,
            othersUse: {
              [id("reserved")]: use(true),
              [id("mine")]: use(false),
              [id("good")]: use(true),
              [id("own")]: use(true),
            },
          });
          modules.router.flushRouterCaches();
          const contact = { SenderId: "31", From: "telegram:31" };
          expect(await reserving(id("reserved"), () => asked("telegram", contact))).toEqual([key("good")]);
        },
        TURN_BUDGET_MS,
      );

      it(
        "leaves out an account that already refused the model",
        async () => {
          const { id, key, profiles, asked } = among("refused", ["refusing", "good", "own"]);
          await install(profiles, [BEFORE.ref]);
          modules.refusals.noteModelRefusedByAccount({
            provider: "anthropic",
            modelId: BEFORE.id,
            profileId: id("refusing"),
          });
          expect(await asked()).toEqual([key("good")]);
        },
        TURN_BUDGET_MS,
      );

      it(
        "asks the chat's own when it refused the model and every other is at its limit",
        async () => {
          const { id, key, profiles, asked } = among("cooled", ["limited", "own"]);
          await install(profiles, [BEFORE.ref]);
          const answered = await asked("webchat", {}, () => {
            const { ensureAuthProfileStore, saveAuthProfileStore } = modules.authStore;
            const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
            saveAuthProfileStore({
              ...store,
              usageStats: { ...store.usageStats, [id("limited")]: { cooldownUntil: Date.now() + 600_000 } },
            });
            modules.refusals.noteModelRefusedByAccount({
              provider: "anthropic",
              modelId: BEFORE.id,
              profileId: id("own"),
            });
          });
          expect(answered).toEqual([key("own")]);
        },
        TURN_BUDGET_MS,
      );

      it.each([
        ["another has room", ["past"], "good"],
        ["none has room", ["past", "good"], "past"],
      ] as const)(
        "asks an account past its plan's early stop only when no other can: %s",
        async (name, past, answers) => {
          const { id, key, profiles, asked } = among(`stop-${name.split(" ")[0]}`, ["past", "good", "own"]);
          await install(profiles, [BEFORE.ref]);
          for (const account of past) {
            pastStop.add(id(account));
          }
          expect(await asked()).toEqual([key(answers)]);
        },
        TURN_BUDGET_MS,
      );
    });

    it.each([
      ["asks another account the chat may use, and the chat keeps its own", "auto", [OWN], OTHER_KEY],
      ["asks the chat's own when every account rests", "auto", [OWN, "anthropic:other"], OWN_KEY],
      ["never passes over an account someone picked", "user", [OWN], OWN_KEY],
      ["asks the chat's own when nothing rests", "auto", [], OWN_KEY],
    ] as const)(
      "%s",
      async (name, by, resting, asked) => {
        await install(accounts, [BEFORE.ref]);
        expect(await ask(`side-rest-${name.replaceAll(/\W+/g, "-")}`, by, [...resting])).toEqual([asked]);
      },
      TURN_BUDGET_MS,
    );

    it(
      "leaves a reserved account alone while another has room",
      async () => {
        await install({ "anthropic:reserved": SECOND_SIGN_IN, ...accounts }, [BEFORE.ref]);
        const shared = cfg;
        cfg = { ...shared, auth: { placement: { strategy: "reserve", reserve: "anthropic:reserved" } } };
        try {
          expect(await ask("side-rest-reserve", "auto", [OWN])).toEqual([OTHER_KEY]);
          modules.rests.clearRestingAccountsForTests();
          expect(await ask("side-rest-reserve-last", "auto", [OWN, "anthropic:other"])).toEqual([RESERVED_KEY]);
        } finally {
          cfg = shared;
        }
      },
      TURN_BUDGET_MS,
    );
  });

  describe("a chat whose account is set to only when picked later, with no other of its provider on", () => {
    const PAID = "sk-ant-api03-test"; // secret-scan-ok: inert fixture
    const STILL_ON = "sk-kimi-test"; // secret-scan-ok: inert fixture
    const WAYS = {
      "a channel message": async (chat: string) => void (await say(chat)),
      "a web message": async (chat: string) => void (await sayByCommand(chat)),
      "a scheduled job aimed at the chat": async (chat: string) => {
        expect(await runJob({}, chat)).toMatchObject({ status: "ok" });
      },
    };
    type Way = keyof typeof WAYS;

    /** The keys that paid for one turn of `chat`, each once. */
    async function paidBy(way: Way, chat: string): Promise<string[]> {
      const from = sentWith.length;
      await WAYS[way](chat);
      return [...new Set(sentWith.slice(from).map((credential) => credential.replace("Bearer ", "")))];
    }

    function changeStore(change: Partial<AuthProfileStore>): void {
      const { ensureAuthProfileStore, saveAuthProfileStore } = modules.authStore;
      const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      saveAuthProfileStore({ ...store, ...change });
      modules.router.flushRouterCaches({ keepPrimedCatalog: true });
    }

    /** A chat on the key's model, its first turn paid by that key; then the owner sets the key to only when picked. */
    async function switchedOffAfter(
      way: Way,
      by?: "auto" | "agent" | "fallback",
      others: Record<string, AuthProfileCredential> = {},
      key: Partial<AuthProfileStore> = {},
    ): Promise<string> {
      await install({ "anthropic:key": KEY, ...others, "kimi:key": OTHER_PROVIDER }, undefined, "fill");
      changeStore(key);
      const chat = `off-later-${by ?? "person"}-${installs}`;
      await pick(chat, BEFORE.id, by === "fallback" ? undefined : by);
      if (by === "fallback") {
        // As a saved fallback is written: the model, and the one that failed.
        const storePath = modules.sessions.resolveStorePath(undefined, { agentId: "main" });
        const sessionKey = `agent:main:webchat:${chat}`;
        const row = modules.sessions.getSessionEntry(storePath, sessionKey)!;
        const entry = { ...row, modelPromotedFrom: "kimi/earlier" };
        await modules.sessions.upsertSessionStoreEntry({ storePath, sessionKey, entry });
      }
      expect(await paidBy(way, chat)).toEqual([PAID]);
      const placed = await modules.places.placeAccountForKind({ profileId: "anthropic:key", place: "not_routable" });
      expect(placed.found).toBe(true);
      modules.router.flushRouterCaches({ keepPrimedCatalog: true });
      return chat;
    }

    it.each(Object.keys(WAYS) as Way[])(
      "Auto's chat is no longer paid by it: %s",
      async (way) => {
        const chat = await switchedOffAfter(way, "auto");
        expect(await paidBy(way, chat)).toEqual([STILL_ON]);
      },
      TURN_BUDGET_MS,
    );

    it.each(Object.keys(WAYS) as Way[])(
      "nor by one that bills and whose last step of adding is still open: %s",
      async (way) => {
        const stepOpen = { accountKindPlaces: { "anthropic:key": { stepOpenAt: 1 } } };
        const chat = await switchedOffAfter(way, "auto", {}, stepOpen);
        expect(await paidBy(way, chat)).toEqual([STILL_ON]);
      },
      TURN_BUDGET_MS,
    );

    it(
      "a key that is on and only waits for the owner's yes moves no chat",
      async () => {
        await install({ "anthropic:key": KEY, "kimi:key": OTHER_PROVIDER });
        changeStore({ accountYesSince: 1 });
        await pick("waits-for-yes", BEFORE.id, "auto");
        const { row } = await say("waits-for-yes");
        expect(row).toMatchObject({ modelOverride: BEFORE.id, modelInitiatedBy: "auto" });
        expect(row?.repinNotice).toBeUndefined();
        expect(sentWith.at(-1)).toContain(PAID);
      },
      TURN_BUDGET_MS,
    );

    it.each([
      ["a fallback Arc saved on the chat moves", "fallback", STILL_ON],
      ["an agent's model stays, as the owner may have allowed it", "agent", PAID],
    ] as const)(
      "%s",
      async (_name, by, payer) => {
        const chat = await switchedOffAfter("a channel message", by);
        expect(await paidBy("a channel message", chat)).toEqual([payer]);
      },
      TURN_BUDGET_MS,
    );

    it.each(Object.keys(WAYS) as Way[])(
      "another account of the provider that is on pays, and the chat keeps its model: %s",
      async (way) => {
        const chat = await switchedOffAfter(way, "auto", { "anthropic:sign-in": SIGN_IN });
        expect(await paidBy(way, chat)).toEqual(["sk-ant-oat01-test"]);
        const { row } = await say(chat);
        expect(row).toMatchObject({ modelOverride: BEFORE.id, modelInitiatedBy: "auto" });
        expect(row?.repinNotice).toBeUndefined();
      },
      TURN_BUDGET_MS,
    );

    it.each(Object.keys(WAYS) as Way[])(
      "it doesn't pay either while another account of the provider is on outside the chat's pool: %s",
      async (way) => {
        const chat = await switchedOffAfter(way, "auto", { "anthropic:sign-in": SIGN_IN });
        const pool = { strategy: { kind: "inherit" as const } };
        modules.pools.writeAccountPool({
          ...pool,
          id: "default",
          name: "Default",
          isDefault: true,
          accountOrder: ["anthropic:key", "kimi:key"],
        });
        modules.pools.writeAccountPool({
          ...pool,
          id: "other",
          name: "Other",
          isDefault: false,
          accountOrder: ["anthropic:sign-in"],
        });
        modules.router.flushRouterCaches({ keepPrimedCatalog: true });
        expect(await paidBy(way, chat)).toEqual([STILL_ON]);
      },
      TURN_BUDGET_MS,
    );

    it.each([
      ["its own message", false],
      ["a scheduled job", true],
    ])(
      "the chat stays on Auto and says once that it moved: %s",
      async (_name, byJob) => {
        const chat = await switchedOffAfter("a channel message", "auto");
        if (byJob) {
          // The shared test setup turns this on, and a job then saves nothing to the chat's row.
          vi.stubEnv("PLAYER_ONE_TEST_FAST", undefined);
          expect(await paidBy("a scheduled job aimed at the chat", chat)).toEqual([STILL_ON]);
          vi.stubEnv("PLAYER_ONE_TEST_FAST", "1");
        }
        const hear = () => say(chat, "telegram", {}, "hello", { SessionOwnerAuthority: true });
        const first = await hear();
        expect(first.text).toMatch(new RegExp(`^Switched from ${BEFORE.ref} to kimi/`));
        expect(first.row).toMatchObject({ providerOverride: "kimi", modelInitiatedBy: "auto" });
        await first.delivered();
        const again = await hear();
        expect(again.text).not.toContain("Switched from");
        expect(again.row?.repinNotice).toEqual(first.row?.repinNotice);
        expect(again.row?.modelInitiatedBy).toBe("auto");
        expect(sentWith.at(-1)).toContain(STILL_ON);
      },
      TURN_BUDGET_MS,
    );

    it(
      "a new chat isn't paid by it, and one whose model a person picked still is",
      async () => {
        const chat = await switchedOffAfter("a channel message");
        expect(await paidBy("a channel message", `new-${installs}`)).toEqual([STILL_ON]);
        expect(await paidBy("a channel message", chat)).toEqual([PAID]);
      },
      TURN_BUDGET_MS,
    );
  });

  describe("a chat on a model Auto picked", () => {
    const kimiRef = () => realCatalogue.recommended("kimi").ref;

    it(
      "moves only within the models Auto may choose from",
      async () => {
        await install({ "anthropic:key": KEY, "kimi:key": OTHER_PROVIDER });
        modules.routing.writeRoutingTable({
          default: { auto: true, models: [`anthropic/${NEWEST.id}`, kimiRef()] },
        });
        refusal = NOT_FOUND;
        await pick("auto-narrow", NEWEST.id, "auto");
        const turn = await say("auto-narrow");
        expect(turn.asked).not.toContain(BEFORE.id);
        expect(turn.row?.modelOverride).not.toBe(BEFORE.id);
      },
      TURN_BUDGET_MS,
    );

    it.each([
      ["an exact model there stays", () => `anthropic/${NEWEST.id}`, false],
      ["a name there may move", () => NAME, true],
    ])(
      "follows the rule Auto took the model from: %s",
      async (_name, entry, moves) => {
        recommendNewest(true);
        await install({ "anthropic:key": KEY });
        modules.routing.writeRoutingTable({
          rules: [{ id: "code", when: [{ provider: "scope", value: "coding" }], use: { models: [entry()] } }],
        });
        refusal = NOT_FOUND;
        const chat = `auto-rule-${moves}`;
        await pick(chat, NEWEST.id, "auto", { via: "classified", route: "coding" });
        const other = `${chat}-other`;
        await pick(other, NEWEST.id, "auto", { via: "classified", route: "coding" });
        expect((await say(chat)).asked).toEqual(moves ? [NEWEST.id, BEFORE.id] : [NEWEST.id]);
        // Another chat pinned through the same rule before that refusal moves as well, and stays moved.
        expect((await say(other)).asked).toEqual(moves ? [NEWEST.id, BEFORE.id] : [NEWEST.id]);
        expect((await say(other)).asked).toEqual(moves ? [BEFORE.id] : [NEWEST.id]);
      },
      TURN_BUDGET_MS,
    );

    it.each([
      ["the only model Auto may choose", () => [`anthropic/${NEWEST.id}`], false],
      ["one of two, written with a level", () => [`anthropic/${NEWEST.id}[high]`, `${BEFORE.ref}[high]`], true],
    ])(
      "keeps to the list a rule gives Auto, as it was written: %s",
      async (_name, models, moves) => {
        await install({ "anthropic:key": KEY });
        modules.routing.writeRoutingTable({
          rules: [
            { id: "code", when: [{ provider: "scope", value: "coding" }], use: { auto: true, models: models() } },
          ],
        });
        refusal = NOT_FOUND;
        const chat = `auto-list-${moves}`;
        await pick(chat, NEWEST.id, "auto", { via: "classified", route: "coding" });
        expect((await say(chat)).asked).toEqual(moves ? [NEWEST.id, BEFORE.id] : [NEWEST.id]);
        // The refusal is on record now, and the list is still the list.
        expect((await say(chat)).asked).toEqual(moves ? [BEFORE.id] : [NEWEST.id]);
      },
      TURN_BUDGET_MS,
    );

    it(
      "answers a scheduled job aimed at the chat the same way",
      async () => {
        await install({ "anthropic:key": KEY, "kimi:key": OTHER_PROVIDER });
        refusal = NOT_FOUND;
        await pick("auto-job", NEWEST.id, "auto");
        expect(await runJob({}, "auto-job")).toMatchObject({ asked: [NEWEST.id, BEFORE.id], status: "ok" });
        expect(await runJob({}, "auto-job")).toMatchObject({ asked: [BEFORE.id], status: "ok" });

        // A person's own pick is asked, and nothing stands in for it.
        await install({ "anthropic:key": KEY });
        await pick("own-job", NEWEST.id);
        expect(await runJob({}, "own-job")).toMatchObject({ asked: [NEWEST.id], status: "error" });
      },
      TURN_BUDGET_MS,
    );

    it(
      "stays Auto's choice through a heartbeat that another model answers, with what the chat was told",
      async () => {
        await install({ "anthropic:key": KEY, "kimi:key": OTHER_PROVIDER });
        refusal = NOT_FOUND;
        const chat = "auto-heartbeat";
        await pick(chat, NEWEST.id, "auto");
        const storePath = modules.sessions.resolveStorePath(undefined, { agentId: "main" });
        const sessionKey = `agent:main:webchat:${chat}`;
        const told = {
          fallbackNoticeSelectedModel: `anthropic/${NEWEST.id}`,
          fallbackNoticeActiveModel: "kimi/earlier",
          fallbackNoticeReason: "rate limit",
        };
        await modules.sessions.upsertSessionStoreEntry({
          storePath,
          sessionKey,
          entry: { ...modules.sessions.getSessionEntry(storePath, sessionKey)!, ...told },
        });
        const beat = await say(chat, "telegram", { isSentry: true });
        expect(beat.asked).toEqual([NEWEST.id, BEFORE.id]);
        expect(beat.told).toEqual([]);
        expect(beat.row).toMatchObject({
          modelOverride: NEWEST.id,
          modelInitiatedBy: "auto",
          autoModelChoice: { via: "auto", model: `anthropic/${NEWEST.id}` },
          ...told,
        });
      },
      TURN_BUDGET_MS,
    );

    it.each(["channel", "command"])(
      "goes on with the model before it, says so once, and stays there as Auto's choice: %s",
      async (path) => {
        await install({ "anthropic:sign-in": SIGN_IN, "anthropic:key": KEY, "kimi:key": OTHER_PROVIDER });
        refusal = NOT_FOUND;
        const chat = `auto-${path}`;
        await pick(chat, NEWEST.id, "auto");
        const turn = async () => (path === "channel" ? await say(chat) : await sayByCommand(chat));
        const first = await turn();
        expect(first.asked).toEqual([NEWEST.id, BEFORE.id]);
        expect(new Set(sentWith)).toEqual(new Set(["Bearer sk-ant-oat01-test"]));
        expect(first.told).toEqual([`Your Claude connection doesn't offer ${NEWEST.name} yet`]);
        expect(first.row).toMatchObject({
          providerOverride: "anthropic",
          modelOverride: BEFORE.id,
          modelInitiatedBy: "auto",
          autoModelChoice: { via: "auto", model: BEFORE.ref },
        });
        const next = await turn();
        expect(next.asked).toEqual([BEFORE.id]);
        expect(next.told).toEqual([]);
        expect(next.row?.modelInitiatedBy).toBe("auto");
      },
      TURN_BUDGET_MS,
    );

    it.each(["channel", "command"])(
      "goes on with the list of the rule Auto chose from, not with another rule's that matches the chat: %s",
      async (path) => {
        const kimi = realCatalogue.recommended("kimi");
        await install({ "anthropic:key": KEY, "kimi:key": OTHER_PROVIDER });
        const when = [{ provider: "agent", value: "main" }];
        const newest = `anthropic/${NEWEST.id}`;
        modules.routing.writeRoutingTable({
          rules: [
            { id: "earlier", when, use: { models: [newest, BEFORE.ref] } },
            { id: "chosen-from", when, use: { auto: true, models: [kimi.ref, newest] } },
          ],
        });
        modules.router.flushRouterCaches({ keepPrimedCatalog: true });
        refusal = NOT_FOUND;
        const chat = `auto-rule-${path}`;
        await pick(chat, NEWEST.id, "auto", { via: "auto", rule: "chosen-from" });
        const { asked } = path === "channel" ? await say(chat) : await sayByCommand(chat);
        expect(asked[0]).toBe(NEWEST.id);
        expect(asked).toHaveLength(2);
        expect(asked).not.toContain(BEFORE.id);
        expect(sentWith.at(-1)).toContain("sk-kimi-test");
      },
      TURN_BUDGET_MS,
    );

    it(
      "stops, and stays as Auto chose it, when the rule it chose from has nothing left, whatever another rule lists",
      async () => {
        await install({ "anthropic:key": KEY, "kimi:key": OTHER_PROVIDER });
        const when = [{ provider: "agent", value: "main" }];
        const newest = `anthropic/${NEWEST.id}`;
        modules.routing.writeRoutingTable({
          rules: [
            { id: "earlier", when, use: { models: [newest, BEFORE.ref, realCatalogue.recommended("kimi").ref] } },
            { id: "chosen-from", when, use: { auto: true, models: [newest] } },
          ],
        });
        modules.router.flushRouterCaches({ keepPrimedCatalog: true });
        refusal = NOT_FOUND;
        await pick("auto-rule-alone", NEWEST.id, "auto", { via: "auto", rule: "chosen-from" });
        const { asked, row } = await say("auto-rule-alone");
        expect(new Set(asked)).toEqual(new Set([NEWEST.id]));
        expect(row).toMatchObject({
          modelOverride: NEWEST.id,
          modelInitiatedBy: "auto",
          autoModelChoice: { via: "auto", model: newest, rule: "chosen-from" },
        });
      },
      TURN_BUDGET_MS,
    );

    it(
      "answers a thread of such a chat too, and says so once there",
      async () => {
        await install({ "anthropic:key": KEY, "kimi:key": OTHER_PROVIDER });
        await pick("auto-parent", NEWEST.id, "auto");
        refusal = NOT_FOUND;
        const thread = "auto-parent:thread:1";
        const first = await say(thread);
        expect(first.asked).toEqual([NEWEST.id, BEFORE.id]);
        expect(first.told).toEqual([`Your Claude connection doesn't offer ${NEWEST.name} yet`]);
        expect(first.row?.modelOverride).toBeUndefined();
        const next = await say(thread);
        expect(next.asked.at(-1)).toBe(BEFORE.id);
        expect(next.told).toEqual([]);
      },
      TURN_BUDGET_MS,
    );

    it(
      "answers such a thread whose channel has a model set as well",
      async () => {
        await install({ "anthropic:key": KEY });
        await pick("auto-parent-channel", NEWEST.id, "auto");
        refusal = NOT_FOUND;
        const before = cfg;
        const chat = "auto-parent-channel:thread:1";
        await modules.sessions.upsertSessionStoreEntry({
          storePath: modules.sessions.resolveStorePath(undefined, { agentId: "main" }),
          sessionKey: `agent:main:webchat:${chat}`,
          entry: { sessionId: "session-thread", updatedAt: Date.now(), channel: "telegram", groupId: "42" },
        });
        const model = `anthropic/${NEWEST.id}`;
        cfg = { ...cfg, channels: { ...cfg.channels, modelByChannel: { telegram: { "*": model } } } };
        try {
          expect((await say(chat, "telegram")).asked).toEqual([NEWEST.id, BEFORE.id]);
        } finally {
          cfg = before;
        }
      },
      TURN_BUDGET_MS,
    );

    it(
      "leaves a thread of a chat on a person's pick where it is",
      async () => {
        await install({ "anthropic:key": KEY });
        await pick("own-parent", NEWEST.id);
        refusal = NOT_FOUND;
        expect((await say("own-parent:thread:1")).asked).toEqual([NEWEST.id]);
      },
      TURN_BUDGET_MS,
    );
  });

  describe("a call outside the chat's turn", () => {
    /** The provider's own refusal, as a direct call throws it. */
    const refused = () => Object.assign(new Error(JSON.stringify(NOT_FOUND.body)), { status: 404 });

    it.each(["image-description", "pdf-reading"] as const)(
      "answers from the model before it, ahead of any other provider, and leads with that one next: %s",
      async (kind) => {
        // Another provider that reads pictures and PDFs.
        const google: AuthProfileCredential = { type: "api_key", provider: "google", key: "google-test-key" }; // secret-scan-ok: inert fixture
        await install({ "anthropic:key": KEY, "google:key": google });
        const agentDir = modules.agentPaths.resolvePlayerOneCodingAgentDir();
        const list = () => {
          const listed =
            kind === "pdf-reading"
              ? modules.pdfs.resolvePdfModelConfigForTool({ cfg, agentDir })
              : modules.images.listedImageModelConfig(cfg, agentDir);
          return listed?.primary ? [listed.primary, ...(listed.fallbacks ?? [])] : [];
        };
        const call = async (modelOverride?: string) => {
          const asked: string[] = [];
          const [primary, ...fallbacks] = list();
          const outcome = await modules.fallback
            .runWithImageModelFallback({
              cfg: { ...cfg, agents: { ...cfg.agents, defaults: { imageModel: { primary, fallbacks } } } },
              agentDir,
              kind,
              listNow: list,
              ...(modelOverride ? { modelOverride } : {}),
              run: async (provider, model) => {
                asked.push(`${provider}/${model}`);
                if (model === NEWEST.id || provider === "google") {
                  throw refused();
                }
                return model;
              },
            })
            .then((result) => result.result)
            .catch(() => undefined);
          return { asked, outcome };
        };
        expect(await call()).toEqual({ asked: [`anthropic/${NEWEST.id}`, BEFORE.ref], outcome: BEFORE.id });
        expect(await call()).toEqual({ asked: [BEFORE.ref], outcome: BEFORE.id });
        // Chat keeps the model: a refusal of an image or a PDF says nothing about it.
        expect(modules.router.resolveRoute({ cfg, context: {} }).primary).toEqual({
          provider: "anthropic",
          model: NEWEST.id,
        });
        // A model the call names is the caller's own: the list's next model doesn't answer for it.
        const named = await call(`anthropic/${NEWEST.id}`);
        expect(named.asked[0]).toBe(`anthropic/${NEWEST.id}`);

        // An order the operator wrote is kept.
        const other = realCatalogue.recommended("google").ref;
        const written = [`anthropic/${NEWEST.id}`, other, BEFORE.ref];
        await modules.routing.writeKindLists(kind, { routable: written, notRoutable: [] });
        try {
          expect(await call()).toEqual({ asked: written, outcome: BEFORE.id });
        } finally {
          await modules.routing.resetKindLists(kind);
        }
      },
      TURN_BUDGET_MS,
    );

    it(
      "gives a direct call on the default its provider's next model, only for a refusal and never for a choice",
      async () => {
        await install({ "anthropic:key": KEY });
        const ref = { provider: "anthropic", model: NEWEST.id };
        const after = (error: unknown) => modules.refusal.defaultModelAfterRefusal({ cfg, ref, error });
        expect(after(Object.assign(new Error("rate limit exceeded"), { status: 429 }))).toBeUndefined();
        expect(after(refused())).toEqual({ provider: "anthropic", model: BEFORE.id });
        // Recorded: the next call starts on it.
        expect(modules.router.resolveRoute({ cfg, context: {} }).primary).toEqual({
          provider: "anthropic",
          model: BEFORE.id,
        });

        await install({ "anthropic:key": KEY }, [`anthropic/${NEWEST.id}`]);
        expect(after(refused())).toBeUndefined();
      },
      TURN_BUDGET_MS,
    );

    it(
      "answers a side question from the model before it",
      async () => {
        await install({ "anthropic:key": KEY });
        const chat = `side-${installs}`;
        expect((await say(chat)).asked).toEqual([NEWEST.id]);
        refusal = NOT_FOUND;
        const side = await say(chat, "webchat", {}, "/btw what is this about?");
        expect(side.asked).toEqual([NEWEST.id, BEFORE.id]);
        expect(side.text).toBe(`answer from ${BEFORE.id}`);
      },
      TURN_BUDGET_MS,
    );

    it.each(["a person's pick", "Auto's pick"])(
      "answers a thread's side question by its parent chat's pin: %s",
      async (whose) => {
        const auto = whose === "Auto's pick";
        // The default is the other kind of choice, so only the parent's pin can decide.
        await install(
          { "anthropic:key": KEY, "kimi:key": OTHER_PROVIDER },
          auto ? [realCatalogue.recommended("kimi").ref] : undefined,
        );
        const parent = `side-parent-${auto ? "auto" : "own"}`;
        await pick(parent, NEWEST.id, auto ? "auto" : undefined);
        const thread = `${parent}:thread:1`;
        expect((await say(thread)).asked).toEqual([NEWEST.id]);
        refusal = NOT_FOUND;
        const side = await say(thread, "webchat", {}, "/btw what is this about?");
        expect(side.asked).toEqual(auto ? [NEWEST.id, BEFORE.id] : [NEWEST.id]);
      },
      TURN_BUDGET_MS,
    );

    it.each(["its exact id", "a name"])(
      "answers a side question by the model set for the channel: %s",
      async (written) => {
        recommendNewest(true);
        const named = written === "a name";
        await install(
          { "anthropic:key": KEY, "kimi:key": OTHER_PROVIDER },
          named ? [realCatalogue.recommended("kimi").ref] : [NAME],
        );
        const chat = `side-channel-${named ? "name" : "exact"}`;
        await modules.sessions.upsertSessionStoreEntry({
          storePath: modules.sessions.resolveStorePath(undefined, { agentId: "main" }),
          sessionKey: `agent:main:webchat:${chat}`,
          entry: { sessionId: `session-${chat}`, updatedAt: Date.now(), channel: "telegram", groupId: "42" },
        });
        const before = cfg;
        const model = named ? NAME : `anthropic/${NEWEST.id}`;
        cfg = { ...cfg, channels: { ...cfg.channels, modelByChannel: { telegram: { "*": model } } } };
        try {
          expect((await say(chat, "telegram")).asked).toEqual([NEWEST.id]);
          refusal = NOT_FOUND;
          const side = await say(chat, "telegram", {}, "/btw what is this about?");
          expect(side.asked).toEqual(named ? [NEWEST.id, BEFORE.id] : [NEWEST.id]);
        } finally {
          cfg = before;
        }
      },
      TURN_BUDGET_MS,
    );

    it(
      "leaves a side question on a model the person picked, and says why it failed",
      async () => {
        await install({ "anthropic:key": KEY });
        const chat = `side-picked-${installs}`;
        await pick(chat, NEWEST.id);
        await say(chat);
        refusal = NOT_FOUND;
        const side = await say(chat, "webchat", {}, "/btw what is this about?");
        expect(side.asked).toEqual([NEWEST.id]);
        expect(side.text).toContain("/btw failed");
      },
      TURN_BUDGET_MS,
    );

    it(
      "describes a sent image with the model before it when the chat's own model can't see",
      async () => {
        await install({ "anthropic:key": KEY });
        const runner = await import("../../media-understanding/runner.js");
        const file = path.join(home, "photo.png");
        fs.writeFileSync(file, "not a real picture: the describer never looks");
        const ctx = { MediaPath: file, MediaType: "image/png" } as MsgContext;
        const media = runner.normalizeMediaAttachments(ctx);
        const describe = async () => {
          const attachments = runner.createMediaAttachmentCache(media, { localPathRoots: [home] });
          const asked: string[] = [];
          const result = await runner.runCapability({
            capability: "image",
            cfg,
            ctx,
            attachments,
            media,
            agentDir: modules.agentPaths.resolvePlayerOneCodingAgentDir(),
            providerRegistry: runner.buildProviderRegistry({
              anthropic: {
                id: "anthropic",
                capabilities: ["image"],
                describeImage: async ({ model }) => {
                  asked.push(model);
                  if (model === NEWEST.id) {
                    throw refused();
                  }
                  return { text: `seen by ${model}`, model };
                },
              },
            }),
          });
          await attachments.cleanup();
          return { asked, text: result.outputs[0]?.text };
        };
        expect(await describe()).toEqual({ asked: [NEWEST.id, BEFORE.id], text: `seen by ${BEFORE.id}` });
        expect(await describe()).toEqual({ asked: [BEFORE.id], text: `seen by ${BEFORE.id}` });
      },
      TURN_BUDGET_MS,
    );

    it(
      "answers a phone call from the model before it, on the same account",
      async () => {
        await install({ "anthropic:sign-in": SIGN_IN, "anthropic:key": KEY });
        refusal = NOT_FOUND;
        const { generateVoiceResponse } = await import("../../../extensions/voice-call/src/response-generator.js");
        const { VoiceCallConfigSchema } = await import("../../../extensions/voice-call/src/config.js");
        const { createRuntimeAgent } = await import("../../plugins/runtime/runtime-agent.js");
        const from = sent.length;
        const answered = await generateVoiceResponse({
          voiceConfig: VoiceCallConfigSchema.parse({}),
          // Neither the line nor its project names a pool: Default pays, which holds both accounts.
          pool: {},
          coreConfig: cfg as never,
          agentRuntime: createRuntimeAgent(),
          callId: `call-${installs}`,
          from: "+15550001111",
          transcript: [{ speaker: "user", text: "hello" }],
          userMessage: "hello",
        });
        expect(answered).toEqual({ text: `answer from ${BEFORE.id}` });
        expect(sent.slice(from)).toEqual([NEWEST.id, BEFORE.id]);
        expect(new Set(sentWith).size).toBe(1);
      },
      TURN_BUDGET_MS,
    );
  });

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

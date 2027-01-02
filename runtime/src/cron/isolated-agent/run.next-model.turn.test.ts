/**
 * Whole runs of a scheduled job and of a webhook whose first model fails after the prompt is stored: the run goes on
 * with the next model of its list. The provider's fetch is the only thing faked; the route, the walk, the runner, the
 * tools, the account store and the transcript are the real ones.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { realCatalogue } from "../../../test/helpers/models.js";
import { scaleTestTimeout } from "../../../test/helpers/timeout-scale.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { getActivePluginRegistry, getActivePluginRegistryKey, setActivePluginRegistry } from "../../plugins/runtime.js";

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
/** The models that fail: at their limit, or not known to the provider when `refused`. */
let limited: Set<string> = new Set();
let refused = false;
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
  if (refused) {
    return Response.json(
      { type: "error", error: { type: "not_found_error", message: `model: ${wire.model}` } },
      { status: 404 },
    );
  }
  return Response.json(
    { type: "error", error: { type: "rate_limit_error", message: "This request would exceed your rate limit." } },
    { status: 429 },
  );
}

const CHAT_PATHS: Record<string, "command" | "heartbeat" | "timer"> = {
  "a heartbeat": "heartbeat",
  "a message by the agent command": "command",
  "a timer's callback": "timer",
};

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
  /** The plugins the last case ended on: the global setup puts a stub in their place after every case. */
  let plugins: { registry: NonNullable<ReturnType<typeof getActivePluginRegistry>>; key: string } | undefined;

  async function load() {
    return {
      cron: await import("../isolated-agent.js"),
      reply: await import("../../auto-reply/reply/get-reply.js"),
      command: await import("../../commands/agent.js"),
      usage: await import("../../agents/auth-profiles/usage.js"),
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
  async function run(
    from: "scheduler" | "webhook",
    fallbacks?: string[],
    model?: string,
    inChat?: string,
    by: { mail?: "at-the-hook" | "by-its-body" } = {},
  ) {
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
          ...(model ? { model } : {}),
          ...(by.mail ? { externalContentSource: "gmail" as const } : {}),
        },
        delivery: { mode: "none" },
        state: {},
      },
      message: "Send the daily report.",
      lane: "cron",
      sessionKey: inChat ?? (from === "webhook" ? `hook:${runs}` : `cron:job-${runs}`),
      ...(from === "webhook"
        ? {
            messageOrigin: "hook" as const,
            inputProvenance: HOOK_STAMP,
            deliveryContract: "shared" as const,
            ...(by.mail === "at-the-hook" ? { atGmailHook: true as const } : {}),
          }
        : {}),
    });
    stop();
    return { status: result.status, error: result.error, tools };
  }

  /** The same words in a chat of their own; what the person reads when no model answers. */
  async function chat(path: "channel" | "command" | "heartbeat" | "timer"): Promise<string | undefined> {
    runs += 1;
    const sessionKey = `agent:main:webchat:chat-${runs}`;
    const text = "Send the daily report.";
    if (path === "command" || path === "timer") {
      const quiet = () => {};
      await modules.command.agentCommand(
        {
          message: text,
          sessionKey,
          printReply: false,
          ...(path === "timer"
            ? { inputSystemEntry: { type: "timer-callback" as const, text, idempotencyKey: `timer:${runs}` } }
            : {}),
        },
        { log: quiet, error: quiet, exit: quiet },
      );
      return undefined;
    }
    const reply = await modules.reply.getReplyFromConfig(
      {
        Body: text,
        RawBody: text,
        CommandBody: text,
        BodyForAgent: text,
        SessionKey: sessionKey,
        Provider: path === "heartbeat" ? "heartbeat" : "webchat",
        Surface: "webchat",
        ChatType: "direct",
        CommandAuthorized: true,
        ...(path === "heartbeat"
          ? {
              InputProvenance: { kind: "internal_system", sourceChannel: "heartbeat", sourceTool: "sentry.heartbeat" },
            }
          : {}),
      } as MsgContext,
      path === "heartbeat" ? { isSentry: true } : {},
      cfg,
    );
    const answer = [reply]
      .flat()
      .map((payload) => payload?.text ?? "")
      .join("\n");
    return answer === `done by ${THIRD.id}` ? undefined : answer;
  }

  /** How often the prompt is stored as input in the transcript written last. */
  function storedPrompts(): number {
    const files = fs
      .readdirSync(home, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".jsonl") && file.includes("sessions"))
      .map((file) => path.join(home, file))
      .toSorted((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    const rows = fs.readFileSync(files[0] ?? "", "utf8").split("\n");
    return rows.filter((row) => row.includes('"role":"user"') && row.includes("Send the daily report.")).length;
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

  afterEach(() => {
    const registry = getActivePluginRegistry();
    const key = getActivePluginRegistryKey();
    if (registry && key) {
      plugins = { registry, key };
    }
  });

  beforeEach(async () => {
    if (plugins && getActivePluginRegistryKey() !== plugins.key) {
      setActivePluginRegistry(plugins.registry, plugins.key);
    }
    // The test config undoes every stub before each case, so a stub made once would leave the cases on the shared home.
    vi.stubEnv("HOME", home);
    vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(home, ".1p"));
    vi.stubGlobal("fetch", providerFetch);
    requests.length = 0;
    firstModel = [];
    refused = false;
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

  it.each(["limit", "refusal"] as const)(
    "tries the fallbacks saved on a job when nothing else is connected or saved: %s",
    async (failure) => {
      modules.routing.writeRoutingTable({});
      refused = failure === "refusal";
      expect(await run("scheduler", [THIRD.ref], FIRST.ref)).toMatchObject({ status: "ok" });
      expect([...new Set(requests.map((request) => request.model))]).toEqual([FIRST.id, THIRD.id]);
    },
    RUN_BUDGET_MS,
  );

  it(
    "goes on down a rule for scheduled jobs when the job runs in a chat, whose own route has no fallback",
    async () => {
      modules.routing.writeRoutingTable({
        rules: [
          {
            id: "scheduled-jobs",
            when: [{ provider: "scope", value: "cron" }],
            use: { models: [FIRST.ref, SECOND.ref] },
          },
        ],
        default: { models: [FIRST.ref] },
      });
      expect(await run("scheduler", undefined, undefined, "agent:main:webchat:job-chat")).toMatchObject({
        status: "ok",
      });
      expect([...new Set(requests.map((request) => request.model))]).toEqual([FIRST.id, SECOND.id]);
    },
    RUN_BUDGET_MS,
  );

  it(
    "goes on from the job's own model to the default when the default has no fallback",
    async () => {
      modules.routing.writeRoutingTable({ default: { models: [SECOND.ref] } });
      expect(await run("scheduler", undefined, FIRST.ref)).toMatchObject({ status: "ok" });
      expect([...new Set(requests.map((request) => request.model))]).toEqual([FIRST.id, SECOND.id]);
    },
    RUN_BUDGET_MS,
  );

  it(
    "goes on to the next model when the account picked for the job is at its limit",
    async () => {
      const store = modules.authStore.ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      const picked = Object.keys(store.profiles).find((id) => id.includes("in-pool")) ?? "";
      expect(await run("scheduler", undefined, `${FIRST.ref}@${picked}`)).toMatchObject({ status: "ok" });
      expect(requests[0]).toMatchObject({ model: FIRST.id, credential: "sk-ant-api03-in-pool" }); // secret-scan-ok: inert fixture
      expect([...new Set(requests.map((request) => request.model))]).toEqual([FIRST.id, SECOND.id]);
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

  describe("whose job names an account that is off in Arc", () => {
    /** Runs the job on its named account, with the pool's other one on for Chat or only when picked. */
    async function runNamed(other: "routable" | "not_routable") {
      limited = new Set();
      const store = modules.authStore.ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      const ids = Object.keys(store.profiles);
      const named = ids.find((id) => id.includes("in-pool")) ?? "";
      const rest = ids.find((id) => id.includes("outside")) ?? "";
      modules.authStore.saveAuthProfileStore({
        ...store,
        arcUse: { ...store.arcUse, [named]: { allowed: false, by: "operator", at: "2026-12-01T00:00:00Z" } },
        accountPlace: { [named]: "not_routable", [rest]: other },
      });
      modules.pools.writeAccountPool({
        id: "default",
        name: "Default",
        isDefault: true,
        strategy: { kind: "inherit" },
        accountOrder: [rest, named],
      });
      modules.router.flushRouterCaches();
      return await run("scheduler", [], `${FIRST.ref}@${named}`);
    }

    it(
      "asks no account that is only when picked",
      async () => {
        const { status, error } = await runNamed("not_routable");
        expect(requests).toEqual([]);
        expect(status).toBe("error");
        expect(error).toContain("is not used in Arc");
      },
      RUN_BUDGET_MS,
    );
  });

  describe("on an account that is only when picked, named beside the model", () => {
    const [NAMED_KEY, OTHER_KEY] = ["sk-ant-api03-in-pool", "sk-ant-api03-outside"]; // secret-scan-ok: inert fixture

    /** The model with the kept account named, in a pool whose other account is on for Chat. */
    async function keptAccountRef(): Promise<string> {
      limited = new Set();
      const store = modules.authStore.ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      const ids = Object.keys(store.profiles);
      const named = ids.find((id) => id.includes("in-pool")) ?? "";
      const other = ids.find((id) => id.includes("outside")) ?? "";
      modules.authStore.saveAuthProfileStore({
        ...store,
        accountPlace: { [named]: "not_routable", [other]: "routable" },
      });
      modules.pools.writeAccountPool({
        id: "default",
        name: "Default",
        isDefault: true,
        strategy: { kind: "inherit" },
        accountOrder: [other, named],
      });
      modules.router.flushRouterCaches();
      return `${FIRST.ref}@${named}`;
    }
    const paidBy = () => new Set(requests.map((request) => request.credential));

    it.each([
      ["at-the-hook", true],
      ["by-its-body", false],
    ] as const)(
      "runs mail on it when the Gmail hook's setting names it and the mail came in there: %s",
      async (mail, picked) => {
        const ref = await keptAccountRef();
        const shared = cfg;
        cfg = { ...shared, hooks: { ...shared.hooks, gmail: { model: ref } } };
        try {
          await run("webhook", undefined, undefined, undefined, { mail });
        } finally {
          cfg = shared;
        }
        expect(paidBy().has(NAMED_KEY)).toBe(picked);
      },
      RUN_BUDGET_MS,
    );

    it(
      "pays for a fallback from the account that is on for Chat",
      async () => {
        const ref = await keptAccountRef();
        limited = new Set([FIRST.id]);
        refused = true;
        const shared = cfg;
        cfg = { ...shared, hooks: { ...shared.hooks, gmail: { model: ref } } };
        try {
          await run("webhook", [SECOND.ref], undefined, undefined, { mail: "at-the-hook" });
        } finally {
          cfg = shared;
        }
        expect(requests[0]).toMatchObject({ model: FIRST.id, credential: NAMED_KEY });
        expect(requests.at(-1)).toMatchObject({ model: SECOND.id, credential: OTHER_KEY });
      },
      RUN_BUDGET_MS,
    );

    it.each(["scheduler", "webhook"] as const)(
      "never uses it when a job or a webhook's request names it: %s",
      async (from) => {
        await run(from, [SECOND.ref], await keptAccountRef());
        expect(paidBy()).not.toContain(NAMED_KEY);
      },
      RUN_BUDGET_MS,
    );
  });

  describe("when the first model is resting, so the second gets the prompt", () => {
    beforeEach(async () => {
      limited = new Set([FIRST.id, SECOND.id]);
      modules.routing.writeRoutingTable({ default: { models: [FIRST.ref, SECOND.ref, THIRD.ref] } });
      const store = modules.authStore.ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      await modules.usage.recordProfileModelCooldown({
        store,
        profileId: Object.keys(store.profiles).find((id) => id.includes("in-pool")) ?? "",
        modelId: FIRST.id,
        until: Date.now() + 3_600_000,
        reason: "rate_limit",
      });
    });

    it.each([
      "a scheduled job",
      "a channel's message",
      "a heartbeat",
      "a message by the agent command",
      "a timer's callback",
    ])(
      "goes on to the third when the second fails: %s",
      async (what) => {
        const error =
          what === "a scheduled job" ? (await run("scheduler")).error : await chat(CHAT_PATHS[what] ?? "channel");
        expect({ asked: [...new Set(requests.map((request) => request.model))], error }).toEqual({
          asked: [SECOND.id, THIRD.id],
          error: undefined,
        });
        // Once in the request, and once in the chat's own record.
        expect(JSON.stringify(requests.at(-1)?.messages).split("Send the daily report.")).toHaveLength(2);
        expect(storedPrompts()).toBe(1);
        expect(new Set(requests.map((request) => request.credential))).toEqual(new Set(["sk-ant-api03-in-pool"]));
      },
      RUN_BUDGET_MS,
    );
  });
});

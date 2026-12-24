/**
 * A whole chat turn that starts on a direct ChatGPT sign-in, plays a sound file, and falls back to a router account
 * partway through. The provider's fetch and the length probe are the only things faked: the route, the walk, the
 * runner, the tools and the account store are the real ones.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import cliproxyPlugin from "../../../extensions/cliproxy/index.js";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import codexPlugin from "../../../extensions/openai-codex/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { scaleTestTimeout } from "../../../test/helpers/timeout-scale.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import type { AuthProfileCredential, AuthProfileStore } from "../auth-profiles/types.js";
import { READ_TOOL_SOUND_DESCRIPTION, SOUND_NOT_ATTACHED_LINE } from "../played-sound.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
vi.mock("../../media-understanding/long-audio.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../media-understanding/long-audio.js")>()),
  probeAudioSource: async () => ({ durationMs: 2_000 }),
}));

const PLUGINS = [codexPlugin, cliproxyPlugin];
useBundledProviderPlugins(PLUGINS);

const MODEL = "gpt-6.3-astra";
const TURN_BUDGET_MS = scaleTestTimeout(120_000);
const home = fs.mkdtempSync(path.join(os.tmpdir(), "played-sound-turn-"));
const clip = path.join(home, "workspace", "clip.wav");

type RequestBody = {
  model: string;
  input: Array<{ type?: string; output?: unknown; tools?: Array<{ name?: string; description?: string }> }>;
};
const requests: Array<{ via: "sign-in" | "router"; body: RequestBody }> = [];

function sse(events: Array<Record<string, unknown>>): Response {
  return new Response(
    events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    {
      headers: { "content-type": "text/event-stream" },
    },
  );
}

function respond(item: Record<string, unknown>, more: Array<Record<string, unknown>> = []): Response {
  const response = { id: `resp_${requests.length}`, object: "response", model: MODEL };
  return sse([
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
    ...more,
    { type: "response.output_item.done", output_index: 0, item: { ...item, status: "completed" } },
    {
      type: "response.completed",
      response: {
        ...response,
        status: "completed",
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ]);
}

const callRead = () =>
  respond({
    type: "function_call",
    id: `fc_${requests.length}`,
    call_id: `call_${requests.length}`,
    name: "read",
    arguments: JSON.stringify({ path: clip }),
  });

const say = (text: string) => {
  const content = [{ type: "output_text", text, annotations: [] }];
  return respond({ type: "message", id: `msg_${requests.length}`, role: "assistant", content }, [
    {
      type: "response.content_part.added",
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
  ]);
};

async function providerFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (request.method !== "POST" || !url.pathname.endsWith("/responses")) {
    throw new TypeError(`no network in this test: ${request.method} ${request.url}`);
  }
  const sent = Buffer.from(await request.arrayBuffer());
  const json = request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(sent) : sent;
  const via = url.hostname === "chatgpt.com" ? "sign-in" : "router";
  requests.push({ via, body: JSON.parse(json.toString()) as RequestBody });
  const turn = requests.filter((each) => each.via === via).length;
  if (via === "sign-in") {
    return turn === 1
      ? callRead()
      : Response.json(
          { error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "plus" } },
          { status: 429 },
        );
  }
  return turn === 1 ? callRead() : say("done");
}

const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "acct" }, exp: 4_102_444_800 };
const SIGN_IN: AuthProfileCredential = {
  type: "oauth",
  provider: "openai-codex",
  access: ["e30", Buffer.from(JSON.stringify(claims)).toString("base64url"), "x"].join("."), // secret-scan-ok: inert fixture
  refresh: "refresh-test", // secret-scan-ok: inert fixture
  expires: Date.now() + 86_400_000,
};
const ROUTER: AuthProfileCredential = { type: "api_key", provider: "cliproxy", key: "router-test-key" }; // secret-scan-ok: inert fixture
const ROUTER_ACCOUNT: AuthProfileCredential = {
  type: "api_key",
  provider: "openai-codex",
  key: "router-test-key", // secret-scan-ok: inert fixture
  accountKind: "subscription",
  servedModels: [MODEL],
  servedKinds: ["chat"],
  display: { plan: "plus", status: "active" },
  via: {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix: "a1",
    ref: "a1",
    label: "CLIProxyAPI",
  },
};

beforeAll(() => {
  fs.mkdirSync(path.join(home, ".1p"), { recursive: true });
  fs.mkdirSync(path.dirname(clip), { recursive: true });
  fs.writeFileSync(clip, Buffer.concat([Buffer.from("RIFF\x40\0\0\0WAVEfmt "), Buffer.alloc(64)]));
  fs.writeFileSync(
    path.join(home, ".1p", "1p.json"),
    JSON.stringify({
      // The read tool is there to load, as for most agents, and not held from the start.
      agents: { list: [{ id: "main", tools: { alsoAllow: ["read"] } }], defaults: { workspace: path.dirname(clip) } },
      plugins: { enabled: true, allow: PLUGINS.map((plugin) => plugin.id) },
    }),
  );
});

// Before the case and not once for the file: the global setup puts its own home and no-network fetch back each time.
beforeEach(() => {
  vi.stubEnv("HOME", home);
  vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(home, ".1p"));
  vi.stubGlobal("fetch", providerFetch);
  // The sign-in's transport tries a WebSocket first and goes on over HTTP when it can't connect.
  vi.stubGlobal(
    "WebSocket",
    class {
      constructor() {
        throw new Error("no WebSocket in this test");
      }
    },
  );
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
});

it(
  "plays the sound on the sign-in only, and says so plainly once the turn is on the router account",
  async () => {
    // The core tools, as the gateway installs them.
    await import("../tools/core-tools-install.js");
    const { loadConfig } = await import("../../config/config.js");
    const { getReplyFromConfig } = await import("../../auto-reply/reply/get-reply.js");
    const { saveAuthProfileStore } = await import("../auth-profiles/store.js");
    const { registerVirtualAccountAdapter } = await import("../providers/virtual-account-adapter.js");
    const { upsertProvider } = await import("../providers/store.js");
    const { writeAccountPool } = await import("../routing/pools-store.js");
    const { flushRouterCaches, primeRouterCatalog } = await import("../routing/router.js");
    const { writeRoutingTable } = await import("../routing/store.js");
    const cfg = loadConfig();

    const profiles = {
      "openai-codex:default": SIGN_IN,
      "cliproxy:default": ROUTER,
      "openai-codex:via:cliproxy:a1": ROUTER_ACCOUNT,
    };
    const at = "2026-12-01T00:00:00Z";
    const each = <T>(value: T) => Object.fromEntries(Object.keys(profiles).map((id) => [id, value]));
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", enabled: true, discovery: false, baseUrl: "http://127.0.0.1:8317/v1" },
      "operator",
    );
    saveAuthProfileStore({
      version: 1,
      profiles,
      arcUse: each({ allowed: true, by: "operator", at }),
      accountPlace: each("routable"),
      ownerBilling: each({ default: { mode: "flat_rate", by: "operator", at }, models: {} }),
    } as AuthProfileStore);
    writeAccountPool({
      id: "default",
      name: "Default",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: ["openai-codex:default", "openai-codex:via:cliproxy:a1"],
    });
    writeRoutingTable({ default: { models: [`openai-codex/${MODEL}`] } });
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
    flushRouterCaches();
    await primeRouterCatalog(cfg);

    const reply = await getReplyFromConfig(
      {
        Body: "listen",
        RawBody: "listen",
        CommandBody: "listen",
        BodyForAgent: "listen",
        SessionKey: "agent:main:webchat:sound",
        Provider: "webchat",
        Surface: "webchat",
        ChatType: "direct",
        CommandAuthorized: true,
        InputProvenance: { kind: "external_user", origin: "operator" },
      } as MsgContext,
      {},
      cfg,
    );

    expect([reply].flat().map((payload) => payload?.text)).toEqual(["done"]);
    expect(requests.map((request) => request.via)).toEqual(["sign-in", "sign-in", "router", "router"]);
    // The first request holds only the loader: the read tool joins the turn with the first read, declared after it.
    const described = requests.map(
      ({ body }) =>
        body.input
          .flatMap((item) => (item.type === "tool_search_output" ? (item.tools ?? []) : []))
          .find((tool) => tool.name === "read")?.description,
    );
    expect(described.map((text) => text !== undefined)).toEqual([false, true, true, true]);
    expect(described.map((text) => text?.includes(READ_TOOL_SOUND_DESCRIPTION) === true)).toEqual([
      false,
      true,
      false,
      false,
    ]);
    expect(requests.map(({ body }) => JSON.stringify(body).includes("input_audio"))).toEqual([
      false,
      true,
      false,
      false,
    ]);
    const outputs = (requests.at(-1)?.body.input ?? [])
      .filter((item) => item.type === "function_call_output")
      .map((item) => String(item.output));
    expect(outputs).toHaveLength(2);
    expect(outputs[0]).toContain(SOUND_NOT_ATTACHED_LINE);
    expect(outputs[1]).toContain("the chat needs a direct ChatGPT sign-in");
  },
  TURN_BUDGET_MS,
);

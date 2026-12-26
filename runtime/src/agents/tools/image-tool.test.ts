import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { CURATED, curatedMediaFallbackChain } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { ModelDefinitionConfig } from "../../config/types.models.js";
import { kindPicksFromConfig } from "../../gateway/kind-lists-seed.js";
import { defaultImageModelFor } from "../../media-understanding/defaults.js";
import type { ImageDescriptionCall } from "../../media-understanding/types.js";
import { getMediaScratchRoot } from "../../media/local-roots.js";
import type {
  ImageDescriptionRequest,
  ImagesDescriptionRequest,
  MediaUnderstandingProvider,
} from "../../plugin-sdk/media-understanding.js";
import { withFetchPreconnect } from "../../test-utils/fetch-mock.js";
import { placeKindRowsFromConfig } from "../../test-utils/kind-lists.js";
import { getApiKeyForModel } from "../model-auth.js";
import * as modelFallback from "../model-fallback.js";
import type { SandboxFsBridge } from "../sandbox/fs-bridge.js";
import { createHostSandboxFsBridge } from "../test-helpers/host-sandbox-fs-bridge.js";
import { createUnsafeMountedSandbox } from "../test-helpers/unsafe-mounted-sandbox.js";
import { runInTurnUseScope } from "../turn-use-scope.js";
import { setSystemUsageSink, type SystemUsageReport } from "../usage-sink.js";
import { makeZeroUsageSnapshot } from "../usage.js";
import { __testing, createImageTool, resolveImageModelConfigForTool } from "./image-tool.js";

type PiToolsModule = typeof import("../pi-tools.js");
type CreatePlayerOneCodingToolsArgs = Parameters<PiToolsModule["createPlayerOneCodingTools"]>[0];
type MockPlayerOneToolsOptions = {
  config?: PlayerOneConfig;
  agentDir?: string;
  workspaceDir?: string;
  sandboxRoot?: string;
  sandboxFsBridge?: SandboxFsBridge;
  fsPolicy?: NonNullable<Parameters<typeof createImageTool>[0]>["fsPolicy"];
  modelHasVision?: boolean;
};

const piToolsHarness = vi.hoisted(() => ({
  createStubTool(name: string) {
    return {
      name,
      description: `${name} stub`,
      parameters: { type: "object", properties: {} },
      execute: vi.fn(),
    };
  },
}));

const imageProviderHarness = vi.hoisted(() => {
  let providers = new Map<string, MediaUnderstandingProvider>();
  return {
    setProviders(next: MediaUnderstandingProvider[]) {
      providers = new Map(next.map((provider) => [provider.id.toLowerCase(), provider]));
    },
    reset() {
      providers = new Map();
    },
    buildProviderRegistry(overrides?: Record<string, MediaUnderstandingProvider>) {
      const registry = new Map(providers);
      for (const [id, provider] of Object.entries(overrides ?? {})) {
        registry.set(id.toLowerCase(), provider);
      }
      return registry;
    },
    getMediaUnderstandingProvider(
      id: string,
      registry: Map<string, MediaUnderstandingProvider>,
    ): MediaUnderstandingProvider | undefined {
      return registry.get(id.toLowerCase()) ?? providers.get(id.toLowerCase());
    },
  };
});

vi.mock("../../media-understanding/runner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../media-understanding/runner.js")>();
  return {
    ...actual,
    buildProviderRegistry: (overrides?: Record<string, MediaUnderstandingProvider>) =>
      imageProviderHarness.buildProviderRegistry(overrides),
  };
});

vi.mock("../../media-understanding/provider-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../media-understanding/provider-registry.js")>();
  return {
    ...actual,
    getMediaUnderstandingProvider: (id: string, registry: Map<string, MediaUnderstandingProvider>) =>
      imageProviderHarness.getMediaUnderstandingProvider(id, registry),
  };
});

vi.mock("../bash-tools.js", () => ({
  createExecTool: vi.fn(() => piToolsHarness.createStubTool("exec")),
  createProcessTool: vi.fn(() => piToolsHarness.createStubTool("process")),
}));

vi.mock("../channel-tools.js", () => ({
  listChannelAgentTools: vi.fn(() => []),
}));

vi.mock("../apply-patch.js", () => ({
  createApplyPatchTool: vi.fn(() => piToolsHarness.createStubTool("apply_patch")),
}));

vi.mock("../pi-tools.before-tool-call.js", () => ({
  wrapToolWithBeforeToolCallHook: vi.fn((tool) => tool),
}));

vi.mock("../pi-tools.abort.js", () => ({
  wrapToolWithAbortSignal: vi.fn((tool) => tool),
}));

vi.mock("../player-one-tools.js", async () => {
  const { createImageTool } = await import("./image-tool.js");
  return {
    createPlayerOneTools: vi.fn((options?: MockPlayerOneToolsOptions) => {
      const imageTool = createImageTool({
        config: options?.config,
        agentDir: options?.agentDir,
        workspaceDir: options?.workspaceDir,
        sandbox:
          options?.sandboxRoot && options?.sandboxFsBridge
            ? {
                root: options.sandboxRoot,
                bridge: options.sandboxFsBridge,
              }
            : undefined,
        fsPolicy: options?.fsPolicy,
        modelHasVision: options?.modelHasVision,
      });
      return imageTool ? [imageTool] : [];
    }),
  };
});

// Auth single-store: every agent resolves the ONE canonical auth store under
// (test-isolated) HOME — a per-agentDir auth-profiles.json is ignored. Write
// the canonical file and clean it up after the test.
function canonicalAuthStorePath(): string {
  return path.join(os.homedir(), ".1p", "agents", "default", "agent", "auth-profiles.json");
}

async function writeAuthProfiles(agentDir: string, profiles: unknown) {
  const payload = `${JSON.stringify(profiles, null, 2)}\n`;
  await fs.mkdir(agentDir, { recursive: true });
  await fs.writeFile(path.join(agentDir, "auth-profiles.json"), payload, "utf8");
  const canonical = canonicalAuthStorePath();
  await fs.mkdir(path.dirname(canonical), { recursive: true });
  await fs.writeFile(canonical, payload, "utf8");
}

async function removeCanonicalAuthProfiles() {
  await fs.rm(canonicalAuthStorePath(), { force: true });
}

// A provider is connected only through the credential store (plan
// one-provider-connection, phase 7): an api_key profile per provider, beside
// any other profiles a test needs. A key in the environment is no connection.
async function connectWithApiKeys(agentDir: string, providers: string[], profiles: Record<string, unknown> = {}) {
  const apiKeyProfiles = Object.fromEntries(
    providers.map((provider) => [
      `${provider}:default`,
      { type: "api_key", provider, key: `fixture-${provider}-key` }, // secret-scan-ok: inert fixture
    ]),
  );
  await writeAuthProfiles(agentDir, { version: 1, profiles: { ...profiles, ...apiKeyProfiles } });
}

/** The Images list as the upgrade seed fills it from `cfg`, and the providers it names connected. */
async function placeImageModelsOf(cfg: PlayerOneConfig | undefined, agentDir: string | undefined) {
  await placeKindRowsFromConfig(cfg ?? {});
  const providers = kindPicksFromConfig(cfg ?? {})
    .filter((pick) => pick.kind === "image-description")
    .flatMap((pick) => pick.keys.map((key) => key.slice(0, key.indexOf("/"))));
  if (providers.length > 0 && agentDir) {
    await connectWithApiKeys(agentDir, [...new Set(providers)]);
  }
}

async function createPlayerOneCodingToolsWithFreshModules(options?: CreatePlayerOneCodingToolsArgs) {
  await placeImageModelsOf(options?.config, options?.agentDir);
  vi.resetModules();
  const { createPlayerOneCodingTools } = await import("../pi-tools.js");
  return createPlayerOneCodingTools(options);
}

async function withTempAgentDir<T>(run: (agentDir: string) => Promise<T>): Promise<T> {
  const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-image-"));
  try {
    return await run(agentDir);
  } finally {
    await fs.rm(agentDir, { recursive: true, force: true });
  }
}

const ONE_PIXEL_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/woAAn8B9FD5fHAAAAAASUVORK5CYII=";
const ONE_PIXEL_GIF_B64 = "R0lGODlhAQABAIABAP///wAAACwAAAAAAQABAAACAkQBADs=";
const ONE_PIXEL_JPEG_B64 = "QUJDRA==";

async function withTempWorkspacePng(
  cb: (args: { workspaceDir: string; imagePath: string }) => Promise<void>,
  options?: { parentDir?: string },
) {
  const parentDir = options?.parentDir ?? os.tmpdir();
  const workspaceParent = await fs.mkdtemp(path.join(parentDir, "player-one-workspace-image-"));
  try {
    const workspaceDir = path.join(workspaceParent, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
    const imagePath = path.join(workspaceDir, "photo.png");
    await fs.writeFile(imagePath, Buffer.from(ONE_PIXEL_PNG_B64, "base64"));
    await cb({ workspaceDir, imagePath });
  } finally {
    await fs.rm(workspaceParent, { recursive: true, force: true });
  }
}

function registerImageToolEnvReset(priorFetch: typeof global.fetch, keys: string[]) {
  beforeEach(() => {
    for (const key of keys) {
      vi.stubEnv(key, "");
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    global.fetch = priorFetch;
  });
}

function stubMinimaxOkFetch() {
  const fetch = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    statusText: "OK",
    headers: new Headers(),
    json: async () => ({
      content: "ok",
      base_resp: { status_code: 0, status_msg: "" },
    }),
  });
  global.fetch = withFetchPreconnect(fetch);
  vi.stubEnv("MINIMAX_API_KEY", "minimax-test");
  return fetch;
}

function stubMinimaxFetch(baseResp: { status_code: number; status_msg: string }, content = "ok") {
  const fetch = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    statusText: "OK",
    headers: new Headers(),
    json: async () => ({
      content,
      base_resp: baseResp,
    }),
  });
  global.fetch = withFetchPreconnect(fetch);
  return fetch;
}

function stubOpenAiCompletionsOkFetch(text = "ok") {
  const fetch = vi.fn().mockResolvedValue(
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          const chunks = [
            `data: ${JSON.stringify({
              id: "chatcmpl-moonshot-test",
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: "kimi-k2.5",
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: text },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: "chatcmpl-moonshot-test",
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: "kimi-k2.5",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            })}\n\n`,
            "data: [DONE]\n\n",
          ];
          for (const chunk of chunks) {
            controller.enqueue(encoder.encode(chunk));
          }
          controller.close();
        },
      }),
      {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      },
    ),
  );
  global.fetch = withFetchPreconnect(fetch);
  return fetch;
}

// MiniMax's rows, read from the catalogue when a test asks: its recommended
// row, a text-only row, and the row that describes images for it.
function minimaxRecommendedRef(): string {
  return realCatalogue.recommended("minimax").ref;
}

function minimaxTextOnlyRow(provider: string) {
  return realCatalogue.where(
    `a text-only ${provider} row`,
    (row) => row.provider === provider && !row.input.includes("image"),
  );
}

function minimaxImageRef(provider: string): string {
  return realCatalogue.where(`${provider}'s image-description default`, (row) =>
    Boolean(row.provider === provider && row.defaultFor?.includes("image-description")),
  ).ref;
}

function createMinimaxImageConfig(): PlayerOneConfig {
  return {
    agents: {
      defaults: {
        model: { primary: minimaxRecommendedRef() },
        imageModel: { primary: minimaxImageRef("minimax") },
      },
    },
    plugins: {
      entries: {
        minimax: { enabled: true },
      },
    },
  };
}

// Expected refs derive from the curated catalogue — never pin model ids in
// tests; the catalogue is the only source of model truth. One per provider, in
// catalogue order: the provider's image-description model, else its first
// image row.
function curatedImageChainFor(providers: string[]): string[] {
  return curatedMediaFallbackChain("image").flatMap((ref) => {
    const provider = ref.slice(0, ref.indexOf("/"));
    if (!providers.includes(provider)) {
      return [];
    }
    const described = defaultImageModelFor(provider);
    return [described ? `${provider}/${described}` : ref];
  });
}

// A stand-in image service for the tool tests: one request per image, so a
// test can count what the tool sent. It is not MiniMax's API; MiniMax's own
// image model goes through the generic completion like any other.
async function describeWithStubService(prompt: string, imageDataUrl: string): Promise<string> {
  const res = await fetch("https://image-stub.example/describe", {
    method: "POST",
    body: JSON.stringify({ prompt, image_url: imageDataUrl }),
  });
  const json = (await res.json()) as {
    content?: string;
    base_resp?: { status_code?: number; status_msg?: string };
  };
  if (json.base_resp?.status_code !== 0) {
    throw new Error(`stub image service error (${json.base_resp?.status_code}): ${json.base_resp?.status_msg}`);
  }
  return json.content ?? "";
}

const minimaxProvider = {
  id: "minimax",
  capabilities: ["image"],
  describeImage: async (params: ImageDescriptionRequest) => ({
    text: await describeWithStubService(
      params.prompt ?? "Describe the image.",
      `data:${params.mime ?? "image/jpeg"};base64,${params.buffer.toString("base64")}`,
    ),
    model: params.model,
  }),
  describeImages: async (params: ImagesDescriptionRequest) => {
    const parts: string[] = [];
    for (const [index, image] of params.images.entries()) {
      const text = await describeWithStubService(
        params.images.length > 1
          ? `${params.prompt ?? "Describe the image."}\n\nDescribe image ${index + 1} of ${params.images.length} independently.`
          : (params.prompt ?? "Describe the image."),
        `data:${image.mime ?? "image/jpeg"};base64,${image.buffer.toString("base64")}`,
      );
      parts.push(params.images.length > 1 ? `Image ${index + 1}:\n${text.trim()}` : text.trim());
    }
    return {
      text: parts.join("\n\n").trim(),
      model: params.model,
    };
  },
} satisfies MediaUnderstandingProvider;

async function describeMoonshotImage(params: ImageDescriptionRequest): Promise<{ text: string; model: string }> {
  const baseUrl = params.cfg.models?.providers?.moonshot?.baseUrl?.trim() ?? "https://api.moonshot.ai/v1";
  await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${process.env.MOONSHOT_API_KEY ?? ""}`,
    },
    body: JSON.stringify({
      model: params.model,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: params.prompt ?? "Describe the image." },
            {
              type: "image_url",
              image_url: {
                url: `data:${params.mime ?? "image/jpeg"};base64,${params.buffer.toString("base64")}`,
              },
            },
          ],
        },
      ],
    }),
  });
  return { text: "ok moonshot", model: params.model };
}

async function describeMoonshotImages(params: ImagesDescriptionRequest): Promise<{ text: string; model: string }> {
  const [first] = params.images;
  if (!first) {
    return { text: "", model: params.model };
  }
  return await describeMoonshotImage({
    ...params,
    buffer: first.buffer,
    fileName: first.fileName,
    mime: first.mime,
  });
}

const moonshotProvider = {
  id: "moonshot",
  capabilities: ["image"],
  describeImage: describeMoonshotImage,
  describeImages: describeMoonshotImages,
} satisfies MediaUnderstandingProvider;

function installImageUnderstandingProviderStubs(...providers: MediaUnderstandingProvider[]) {
  imageProviderHarness.setProviders(providers);
  __testing.setProviderDepsForTest({
    buildProviderRegistry: (overrides?: Record<string, MediaUnderstandingProvider>) =>
      imageProviderHarness.buildProviderRegistry(overrides),
    getMediaUnderstandingProvider: (id: string, registry: Map<string, MediaUnderstandingProvider>) =>
      imageProviderHarness.getMediaUnderstandingProvider(id, registry),
  });
}

function makeModelDefinition(id: string, input: Array<"text" | "image">): ModelDefinitionConfig {
  return {
    id,
    name: id,
    reasoning: false,
    input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
  };
}

async function expectImageToolExecOk(
  tool: {
    execute: (toolCallId: string, input: { prompt: string; image: string }) => Promise<unknown>;
  },
  image: string,
) {
  await expect(
    tool.execute("t1", {
      prompt: "Describe the image.",
      image,
    }),
  ).resolves.toMatchObject({
    content: [{ type: "text", text: "ok" }],
  });
}

function requireImageTool<T>(tool: T | null | undefined): T {
  expect(tool).not.toBeNull();
  if (!tool) {
    throw new Error("expected image tool");
  }
  return tool;
}

/**
 * The tool for a config whose old `imageModel` setting is read into the Images list, as the upgrade seed does,
 * with the providers it names connected: a row whose provider is not connected is passed over.
 */
async function createRequiredImageTool(args: Parameters<typeof createImageTool>[0]) {
  await placeImageModelsOf(args?.config, args?.agentDir);
  return requireImageTool(createImageTool(args));
}

type ImageToolInstance = Awaited<ReturnType<typeof createRequiredImageTool>>;

async function withTempSandboxState(
  run: (ctx: { stateDir: string; agentDir: string; sandboxRoot: string }) => Promise<void>,
) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-image-sandbox-"));
  const agentDir = path.join(stateDir, "agent");
  const sandboxRoot = path.join(stateDir, "sandbox");
  await fs.mkdir(agentDir, { recursive: true });
  await fs.mkdir(sandboxRoot, { recursive: true });
  try {
    await run({ stateDir, agentDir, sandboxRoot });
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
}

async function withMinimaxImageToolFromTempAgentDir(run: (tool: ImageToolInstance) => Promise<void>) {
  await withTempAgentDir(async (agentDir) => {
    const cfg = createMinimaxImageConfig();
    await run(await createRequiredImageTool({ config: cfg, agentDir }));
  });
}

function findSchemaUnionKeywords(schema: unknown, path = "root"): string[] {
  if (!schema || typeof schema !== "object") {
    return [];
  }
  if (Array.isArray(schema)) {
    return schema.flatMap((item, index) => findSchemaUnionKeywords(item, `${path}[${index}]`));
  }
  const record = schema as Record<string, unknown>;
  const out: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    const nextPath = `${path}.${key}`;
    if (key === "anyOf" || key === "oneOf" || key === "allOf") {
      out.push(nextPath);
    }
    out.push(...findSchemaUnionKeywords(value, nextPath));
  }
  return out;
}

describe("image tool implicit imageModel config", () => {
  const priorFetch = global.fetch;
  registerImageToolEnvReset(priorFetch, [
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_OAUTH_TOKEN",
    "MINIMAX_API_KEY",
    "ZAI_API_KEY",
    "Z_AI_API_KEY",
    // Avoid implicit Copilot provider discovery hitting the network in tests.
    "COPILOT_GITHUB_TOKEN",
    "GH_TOKEN",
    "GITHUB_TOKEN",
  ]);

  beforeEach(() => {
    installImageUnderstandingProviderStubs(minimaxProvider, moonshotProvider);
  });

  afterEach(async () => {
    imageProviderHarness.reset();
    __testing.setProviderDepsForTest();
    await removeCanonicalAuthProfiles();
  });

  it("leads a provider with its image-description model, the one Image Models marks as the default", async () => {
    await withTempAgentDir(async (agentDir) => {
      await connectWithApiKeys(agentDir, ["openai"]);
      const marked = realCatalogue.where("openai's image-description default", (row) =>
        Boolean(row.provider === "openai" && row.defaultFor?.includes("image-description")),
      );
      const config = resolveImageModelConfigForTool({ cfg: {}, agentDir });
      expect(config?.primary).toBe(marked.ref);
    });
  });

  it("stays disabled without auth when no pairing is possible", async () => {
    await withTempAgentDir(async (agentDir) => {
      const cfg: PlayerOneConfig = {
        agents: { defaults: { model: { primary: "openai/gpt-5.2" } } },
      };
      expect(resolveImageModelConfigForTool({ cfg, agentDir })).toBeNull();
      expect(createImageTool({ config: cfg, agentDir })).toBeNull();
    });
  });

  it("stays disabled on provider env keys alone: a key in the environment is no connection", async () => {
    await withTempAgentDir(async (agentDir) => {
      vi.stubEnv("OPENAI_API_KEY", "openai-test"); // secret-scan-ok: inert fixture
      vi.stubEnv("ANTHROPIC_API_KEY", "anthropic-test"); // secret-scan-ok: inert fixture
      vi.stubEnv("MINIMAX_API_KEY", "minimax-test"); // secret-scan-ok: inert fixture
      const cfg: PlayerOneConfig = {
        agents: { defaults: { model: { primary: minimaxTextOnlyRow("minimax").ref } } },
      };
      expect(resolveImageModelConfigForTool({ cfg, agentDir })).toBeNull();
      expect(createImageTool({ config: cfg, agentDir })).toBeNull();
    });
  });

  it("pairs a text-only minimax primary with MiniMax's own image row (and fallbacks) when auth exists", async () => {
    await withTempAgentDir(async (agentDir) => {
      await connectWithApiKeys(agentDir, ["minimax", "openai", "anthropic"]);
      const text = minimaxTextOnlyRow("minimax");
      const cfg: PlayerOneConfig = {
        agents: { defaults: { model: { primary: text.ref } } },
        models: {
          providers: {
            minimax: {
              baseUrl: "https://api.minimax.io",
              models: [makeModelDefinition(text.id, ["text"])],
            },
          },
        },
      };
      // One order, whatever the chat model: the catalogue's over the connected providers, MiniMax's own row among them.
      const chain = curatedImageChainFor(["anthropic", "openai", "minimax"]);
      expect(chain).toContain(minimaxImageRef("minimax"));
      expect(resolveImageModelConfigForTool({ cfg, agentDir })).toEqual({
        primary: chain[0],
        fallbacks: chain.slice(1),
      });
      expect(createImageTool({ config: cfg, agentDir })).not.toBeNull();
    });
  });

  it("pairs a text-only minimax-portal primary with the plan's own image row, the API keys beside it kept out", async () => {
    await withTempAgentDir(async (agentDir) => {
      // The keys were added beside the plan, so each was placed out of describing images when it was added.
      const keptOut = { places: { "image-description": "not_routable" } };
      await writeAuthProfiles(agentDir, {
        version: 1,
        profiles: {
          "minimax-portal:default": {
            type: "oauth",
            provider: "minimax-portal",
            access: "oauth-test",
            refresh: "refresh-test",
            expires: Date.now() + 60_000,
          },
          "openai:default": { type: "api_key", provider: "openai", key: "fixture-openai-key" }, // secret-scan-ok: inert fixture
          "anthropic:default": { type: "api_key", provider: "anthropic", key: "fixture-anthropic-key" }, // secret-scan-ok: inert fixture
        },
        accountKindPlaces: { "openai:default": keptOut, "anthropic:default": keptOut },
      });
      const text = minimaxTextOnlyRow("minimax-portal");
      const cfg: PlayerOneConfig = {
        agents: { defaults: { model: { primary: text.ref } } },
        models: {
          providers: {
            "minimax-portal": {
              baseUrl: "https://api.minimax.io",
              models: [makeModelDefinition(text.id, ["text"])],
            },
          },
        },
      };
      // A key added beside a plan that describes images is placed out of the kind, so the OpenAI and Anthropic keys
      // stay out of the list, and the plan's own row is all there is, with no fallbacks. The sibling test above has
      // no sign-in, so there the keys pair as fallbacks.
      expect(minimaxImageRef("minimax-portal")).toBeTruthy();
      expect(resolveImageModelConfigForTool({ cfg, agentDir })).toEqual({
        primary: minimaxImageRef("minimax-portal"),
      });
      expect(createImageTool({ config: cfg, agentDir })).not.toBeNull();
    });
  });

  it("zai primary pairs with the curated zai vision row when one exists", async () => {
    await withTempAgentDir(async (agentDir) => {
      await connectWithApiKeys(agentDir, ["zai", "openai", "anthropic"]);
      const cfg: PlayerOneConfig = {
        agents: { defaults: { model: { primary: "zai/glm-4.7" } } },
        models: {
          providers: {
            zai: {
              baseUrl: "https://api.z.ai/api/paas/v4",
              models: [makeModelDefinition("glm-4.7", ["text"])],
            },
          },
        },
      };
      // This once asserted a fall-through to the anthropic/openai flagships,
      // on the premise that zai had no curated vision row. GLM-5.3 Flash
      // (00e694ae0) is exactly that row, so the configured zai provider now
      // pairs with its OWN vision model and only then falls back. Derived from
      // the catalogue, never pinned, so the next zai vision row cannot break it.
      const zaiVision = CURATED.zai.find((model) => model.api && model.input.includes("image"));
      expect(zaiVision, "zai must still carry a curated vision row").toBeTruthy();
      // One order for describing an image, whatever the chat model: the catalogue's, over the connected providers.
      const chain = curatedImageChainFor(["zai", "openai", "anthropic"]);
      expect(chain).toContain(`zai/${zaiVision!.id}`);
      expect(resolveImageModelConfigForTool({ cfg, agentDir })).toEqual({
        primary: chain[0],
        fallbacks: chain.slice(1),
      });
      expect(createImageTool({ config: cfg, agentDir })).not.toBeNull();
    });
  });

  it("pairs a custom provider when it declares an image-capable model", async () => {
    await withTempAgentDir(async (agentDir) => {
      await writeAuthProfiles(agentDir, {
        version: 1,
        profiles: {
          "acme:default": { type: "api_key", provider: "acme", key: "sk-test" },
        },
      });
      const cfg: PlayerOneConfig = {
        agents: { defaults: { model: { primary: "acme/text-1" } } },
        models: {
          providers: {
            acme: {
              baseUrl: "https://example.com",
              models: [makeModelDefinition("text-1", ["text"]), makeModelDefinition("vision-1", ["text", "image"])],
            },
          },
        },
      };
      expect(resolveImageModelConfigForTool({ cfg, agentDir })).toEqual({
        primary: "acme/vision-1",
      });
      expect(createImageTool({ config: cfg, agentDir })).not.toBeNull();
    });
  });

  it("passes over a declared model marked for picking by hand only, and takes the next one", async () => {
    const byHand = realCatalogue.where("a manualOnly model that reads images", (row) =>
      Boolean(row.manualOnly && row.input.includes("image")),
    );
    await withTempAgentDir(async (agentDir) => {
      await writeAuthProfiles(agentDir, {
        version: 1,
        profiles: {
          "acme:default": { type: "api_key", provider: "acme", key: "sk-test" },
        },
      });
      const configWith = (models: ModelDefinitionConfig[]): PlayerOneConfig => ({
        agents: { defaults: { model: { primary: "acme/text-1" } } },
        models: { providers: { acme: { baseUrl: "https://example.com", models } } },
      });
      const marked = { ...makeModelDefinition("by-hand-1", ["text", "image"]), canonicalRef: byHand.ref };
      const plain = makeModelDefinition("vision-1", ["text", "image"]);
      expect(resolveImageModelConfigForTool({ cfg: configWith([marked, plain]), agentDir })).toEqual({
        primary: "acme/vision-1",
      });
      expect(resolveImageModelConfigForTool({ cfg: configWith([marked]), agentDir })).toBeNull();
    });
  });

  it("prefers the model the operator placed first in the Images list, which agents.defaults.imageModel was read into", async () => {
    await withTempAgentDir(async (agentDir) => {
      const cfg: PlayerOneConfig = {
        agents: {
          defaults: {
            model: { primary: "minimax/MiniMax-M2.7" },
            imageModel: { primary: "openai/gpt-5-mini" },
          },
        },
      };
      await createRequiredImageTool({ config: cfg, agentDir });
      expect(resolveImageModelConfigForTool({ cfg, agentDir })?.primary).toBe("openai/gpt-5-mini");
    });
  });

  it("keeps image tool available when primary model supports images (for explicit requests)", async () => {
    // When the primary model supports images, we still keep the tool available
    // because images are auto-injected into prompts. The tool description is
    // adjusted via modelHasVision to discourage redundant usage.
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    await withTempAgentDir(async (agentDir) => {
      const cfg: PlayerOneConfig = {
        agents: {
          defaults: {
            model: { primary: "acme/vision-1" },
            imageModel: { primary: "openai/gpt-5-mini" },
          },
        },
        models: {
          providers: {
            acme: {
              baseUrl: "https://example.com",
              models: [makeModelDefinition("vision-1", ["text", "image"])],
            },
          },
        },
      };
      // Tool should still be available for explicit image analysis requests
      const tool = await createRequiredImageTool({ config: cfg, agentDir, modelHasVision: true });
      expect(resolveImageModelConfigForTool({ cfg, agentDir })?.primary).toBe("openai/gpt-5-mini");
      expect(tool).not.toBeNull();
      expect(tool?.description).toContain("Only use this tool when images were NOT already provided");
    });
  });

  it("sends moonshot image requests with user+image payloads only", async () => {
    await withTempAgentDir(async (agentDir) => {
      vi.stubEnv("MOONSHOT_API_KEY", "moonshot-test");
      const fetch = stubOpenAiCompletionsOkFetch("ok moonshot");
      const cfg: PlayerOneConfig = {
        agents: {
          defaults: {
            model: { primary: "moonshot/kimi-k2.5" },
            imageModel: { primary: "moonshot/kimi-k2.5" },
          },
        },
        models: {
          providers: {
            moonshot: {
              api: "openai-completions",
              baseUrl: "https://api.moonshot.ai/v1",
              models: [makeModelDefinition("kimi-k2.5", ["text", "image"])],
            },
          },
        },
      };

      const tool = await createRequiredImageTool({ config: cfg, agentDir });
      const result = await tool.execute("t1", {
        prompt: "Describe this image in one word.",
        image: `data:image/png;base64,${ONE_PIXEL_PNG_B64}`,
      });

      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, init] = fetch.mock.calls[0] as [unknown, { body?: unknown }];
      expect(String(url)).toBe("https://api.moonshot.ai/v1/chat/completions");
      expect(typeof init?.body).toBe("string");
      const bodyRaw = typeof init?.body === "string" ? init.body : "";
      const payload = JSON.parse(bodyRaw) as {
        messages?: Array<{
          role?: string;
          content?: Array<{
            type?: string;
            text?: string;
            image_url?: { url?: string };
          }>;
        }>;
      };

      expect(payload.messages?.map((message) => message.role)).toEqual(["user"]);
      const userContent = payload.messages?.[0]?.content ?? [];
      expect(userContent).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "text",
            text: "Describe this image in one word.",
          }),
          expect.objectContaining({ type: "image_url" }),
        ]),
      );
      expect(userContent.find((block) => block.type === "image_url")?.image_url?.url).toContain(
        "data:image/png;base64,",
      );
      expect(bodyRaw).not.toContain('"role":"developer"');
      expect(result.content).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: "text", text: "ok moonshot" })]),
      );
    });
  });

  it("exposes an Anthropic-safe image schema without union keywords", async () => {
    await withMinimaxImageToolFromTempAgentDir(async (tool) => {
      const violations = findSchemaUnionKeywords(tool.parameters, "image.parameters");
      expect(violations).toEqual([]);

      const schema = tool.parameters as {
        properties?: Record<string, unknown>;
      };
      const imageSchema = schema.properties?.image as { type?: unknown } | undefined;
      const imagesSchema = schema.properties?.images as { type?: unknown; items?: unknown } | undefined;
      const imageItems = imagesSchema?.items as { type?: unknown } | undefined;

      expect(imageSchema?.type).toBe("string");
      expect(imagesSchema?.type).toBe("array");
      expect(imageItems?.type).toBe("string");
    });
  });

  it("keeps an Anthropic-safe image schema snapshot", async () => {
    await withMinimaxImageToolFromTempAgentDir(async (tool) => {
      expect(JSON.parse(JSON.stringify(tool.parameters))).toEqual({
        type: "object",
        properties: {
          prompt: { type: "string" },
          image: { description: "Single image path or URL.", type: "string" },
          images: {
            description: "Multiple image paths or URLs (up to maxImages, default 20).",
            type: "array",
            items: { type: "string" },
          },
          model: { type: "string" },
          maxBytesMb: { type: "number" },
          maxImages: { type: "number" },
        },
      });
    });
  });

  // Issue #423: the description used to hardcode "/tmp/player-one/managed/<job>",
  // which named a path that need not exist on the instance reading it and
  // contradicted the remedy the same tool returns on a rejected path.
  it("describes the resolved media roots instead of a hardcoded temp path", async () => {
    await withTempWorkspacePng(async ({ workspaceDir }) => {
      await withTempAgentDir(async (agentDir) => {
        const tool = await createRequiredImageTool({
          config: createMinimaxImageConfig(),
          agentDir,
          workspaceDir,
        });

        expect(tool.description).toContain(workspaceDir);
        expect(tool.description).toContain(getMediaScratchRoot());
        expect(tool.description).toContain("workspace://");
        expect(tool.description).not.toContain("<job>");
      });
    });
  });

  it("describes only the workspace root when the policy is workspace-only", async () => {
    await withTempWorkspacePng(async ({ workspaceDir }) => {
      await withTempAgentDir(async (agentDir) => {
        const tool = await createRequiredImageTool({
          config: createMinimaxImageConfig(),
          agentDir,
          workspaceDir,
          fsPolicy: { workspaceOnly: true },
        });

        expect(tool.description).toContain(workspaceDir);
        expect(tool.description).not.toContain(getMediaScratchRoot());
      });
    });
  });

  it("allows workspace images outside default local media roots", async () => {
    await withTempWorkspacePng(async ({ workspaceDir, imagePath }) => {
      const fetch = stubMinimaxOkFetch();
      await withTempAgentDir(async (agentDir) => {
        const cfg = createMinimaxImageConfig();

        const withoutWorkspace = await createRequiredImageTool({ config: cfg, agentDir });
        await expect(
          withoutWorkspace.execute("t0", {
            prompt: "Describe the image.",
            image: imagePath,
          }),
        ).resolves.toMatchObject({
          details: {
            status: "error",
            code: "local_media_path_not_allowed",
            errorContext: {
              kind: "unsupported",
              remedy: expect.stringContaining("workspace://"),
              retriable: false,
            },
          },
        });

        const withWorkspace = await createRequiredImageTool({ config: cfg, agentDir, workspaceDir });

        await expectImageToolExecOk(withWorkspace, imagePath);

        expect(fetch).toHaveBeenCalledTimes(1);
      });
    });
  });

  it.each([
    { session: "a sandboxed session", mode: "all" as const, sandboxed: true },
    { session: "a session with no sandbox", mode: "off" as const, sandboxed: undefined },
  ])("tells the model walk whether it runs for a sandboxed session: $session", async ({ mode, sandboxed }) => {
    const walk = vi.spyOn(modelFallback, "runWithImageModelFallback");
    try {
      await withTempWorkspacePng(async ({ workspaceDir, imagePath }) => {
        stubMinimaxOkFetch();
        await withTempAgentDir(async (agentDir) => {
          const base = createMinimaxImageConfig();
          const config: PlayerOneConfig = {
            ...base,
            agents: { ...base.agents, defaults: { ...base.agents?.defaults, sandbox: { mode } } },
          };
          const tool = await createRequiredImageTool({
            config,
            agentDir,
            workspaceDir,
            sessionKey: "agent:main:telegram:group:1",
          });

          await expectImageToolExecOk(tool, imagePath);

          expect(walk).toHaveBeenCalledTimes(1);
          expect(walk.mock.calls[0]?.[0].sandboxed).toBe(sandboxed);
        });
      });
    } finally {
      walk.mockRestore();
    }
  });

  it.each([
    { session: "a sandboxed session", mode: "all" as const },
    { session: "a session with no sandbox", mode: "off" as const },
  ])("words the key pick's refusal for its reader, in a scheduled job: $session", async ({ mode }) => {
    // The provider asks the real key pick, as the bundled ones do.
    const describeImage = async (req: ImageDescriptionRequest) => {
      await getApiKeyForModel({
        model: { provider: req.provider, id: req.model } as Parameters<typeof getApiKeyForModel>[0]["model"],
        cfg: req.cfg,
        agentDir: req.agentDir,
        routableFor: "image-description",
        use: req.onPurpose ? "on-purpose" : "automatic",
      });
      return { text: "ok", model: req.model };
    };
    installImageUnderstandingProviderStubs({ ...minimaxProvider, describeImage });
    await withTempWorkspacePng(async ({ workspaceDir, imagePath }) => {
      await withTempAgentDir(async (agentDir) => {
        const base = createMinimaxImageConfig();
        const config: PlayerOneConfig = {
          ...base,
          agents: { ...base.agents, defaults: { ...base.agents?.defaults, sandbox: { mode } } },
        };
        const tool = await createRequiredImageTool({
          config,
          agentDir,
          workspaceDir,
          sessionKey: "agent:main:telegram:group:1",
        });
        await writeAuthProfiles(agentDir, {
          version: 1,
          profiles: {
            "minimax:default": {
              type: "api_key",
              provider: "minimax",
              key: "fixture-minimax-key", // secret-scan-ok: inert fixture
              metadata: { displayName: "Sam" },
            },
          },
          unattendedUse: { "minimax:default": { allowed: false, by: "operator", at: "2026-01-01T00:00:00.000Z" } },
        });

        const result = await runInTurnUseScope({ outside: false, unattended: true }, () =>
          tool.execute("t1", { prompt: "Describe the image.", image: imagePath }),
        );

        const said = JSON.stringify(result);
        expect(said).toContain("used for unattended work");
        if (mode === "all") {
          expect(said).toContain("This isn't used for unattended work.");
          expect(said).not.toContain("Sam");
        } else {
          expect(said).toContain("Sam");
        }
      });
    });
  });

  it("respects fsPolicy.workspaceOnly for non-sandbox image paths", async () => {
    await withTempWorkspacePng(async ({ workspaceDir, imagePath }) => {
      const fetch = stubMinimaxOkFetch();
      await withTempAgentDir(async (agentDir) => {
        const cfg = createMinimaxImageConfig();

        const tool = await createRequiredImageTool({
          config: cfg,
          agentDir,
          workspaceDir,
          fsPolicy: { workspaceOnly: true },
        });

        // File inside workspace is allowed.
        await expectImageToolExecOk(tool, imagePath);
        expect(fetch).toHaveBeenCalledTimes(1);

        // File outside workspace is rejected even without sandbox.
        const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-outside-"));
        const outsideImage = path.join(outsideDir, "secret.png");
        await fs.writeFile(outsideImage, Buffer.from(ONE_PIXEL_PNG_B64, "base64"));
        try {
          await expect(tool.execute("t2", { prompt: "Describe.", image: outsideImage })).resolves.toMatchObject({
            details: {
              status: "error",
              code: "local_media_path_not_allowed",
            },
          });
        } finally {
          await fs.rm(outsideDir, { recursive: true, force: true });
        }
      });
    });
  });

  it("allows workspace images via createPlayerOneCodingTools when workspace root is explicit", async () => {
    await withTempWorkspacePng(async ({ workspaceDir, imagePath }) => {
      const fetch = stubMinimaxOkFetch();
      await withTempAgentDir(async (agentDir) => {
        const cfg = createMinimaxImageConfig();

        const tools = await createPlayerOneCodingToolsWithFreshModules({
          config: cfg,
          agentDir,
          workspaceDir,
        });
        const tool = requireImageTool(tools.find((candidate) => candidate.name === "image"));

        await expectImageToolExecOk(tool, imagePath);

        expect(fetch).toHaveBeenCalledTimes(1);
      });
    });
  });

  it("sandboxes image paths like the read tool", async () => {
    await withTempSandboxState(async ({ agentDir, sandboxRoot }) => {
      await fs.writeFile(path.join(sandboxRoot, "img.png"), "fake", "utf8");
      const sandbox = { root: sandboxRoot, bridge: createHostSandboxFsBridge(sandboxRoot) };

      await connectWithApiKeys(agentDir, ["openai"]);
      const cfg: PlayerOneConfig = {
        agents: { defaults: { model: { primary: "minimax/MiniMax-M2.7" } } },
      };
      const tool = await createRequiredImageTool({ config: cfg, agentDir, sandbox });

      await expect(tool.execute("t1", { image: "https://example.com/a.png" })).rejects.toThrow(
        /Sandboxed image tool does not allow remote URLs/i,
      );

      await expect(tool.execute("t2", { image: "../escape.png" })).rejects.toThrow(/escapes sandbox root/i);
    });
  });

  it("applies tools.fs.workspaceOnly to image paths in sandbox mode", async () => {
    await withTempSandboxState(async ({ agentDir, sandboxRoot }) => {
      await fs.writeFile(path.join(agentDir, "secret.png"), Buffer.from(ONE_PIXEL_PNG_B64, "base64"));
      const sandbox = createUnsafeMountedSandbox({ sandboxRoot, agentRoot: agentDir });
      const fetch = stubMinimaxOkFetch();
      const cfg: PlayerOneConfig = {
        ...createMinimaxImageConfig(),
        tools: { fs: { workspaceOnly: true } },
      };

      const tools = await createPlayerOneCodingToolsWithFreshModules({
        config: cfg,
        agentDir,
        sandbox,
        workspaceDir: sandboxRoot,
      });
      const readTool = tools.find((candidate) => candidate.name === "read");
      if (!readTool) {
        throw new Error("expected read tool");
      }
      const imageTool = requireImageTool(tools.find((candidate) => candidate.name === "image"));

      await expect(readTool.execute("t1", { path: "/agent/secret.png" })).rejects.toThrow(/Path escapes sandbox root/i);
      await expect(
        imageTool.execute("t2", {
          prompt: "Describe the image.",
          image: "/agent/secret.png",
        }),
      ).rejects.toThrow(/Path escapes sandbox root/i);
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  it("rewrites inbound absolute paths into sandbox media/inbound", async () => {
    await withTempSandboxState(async ({ agentDir, sandboxRoot }) => {
      await fs.mkdir(path.join(sandboxRoot, "media", "inbound"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(sandboxRoot, "media", "inbound", "photo.png"),
        Buffer.from(ONE_PIXEL_PNG_B64, "base64"),
      );

      const fetch = stubMinimaxOkFetch();

      const cfg: PlayerOneConfig = {
        agents: {
          defaults: {
            model: { primary: minimaxRecommendedRef() },
            imageModel: { primary: minimaxImageRef("minimax") },
          },
        },
      };
      const sandbox = { root: sandboxRoot, bridge: createHostSandboxFsBridge(sandboxRoot) };
      await placeKindRowsFromConfig(cfg);
      const tool = await createRequiredImageTool({ config: cfg, agentDir, sandbox });

      const res = await tool.execute("t1", {
        prompt: "Describe the image.",
        image: "@/Users/operator/.1p/media/inbound/photo.png",
      });

      expect(fetch).toHaveBeenCalledTimes(1);
      expect((res.details as { rewrittenFrom?: string }).rewrittenFrom).toContain("photo.png");
    });
  });
});

describe("image tool data URL support", () => {
  it("decodes base64 image data URLs", () => {
    const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/woAAn8B9FD5fHAAAAAASUVORK5CYII=";
    const out = __testing.decodeDataUrl(`data:image/png;base64,${pngB64}`);
    expect(out.kind).toBe("image");
    expect(out.mimeType).toBe("image/png");
    expect(out.buffer.length).toBeGreaterThan(0);
  });

  it("rejects non-image data URLs", () => {
    expect(() => __testing.decodeDataUrl("data:text/plain;base64,SGVsbG8=")).toThrow(/Unsupported data URL type/i);
  });
});

describe("image tool multi-image requests", () => {
  const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/woAAn8B9FD5fHAAAAAASUVORK5CYII=";
  const priorFetch = global.fetch;
  registerImageToolEnvReset(priorFetch, ["MINIMAX_API_KEY", "COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]);

  beforeEach(() => {
    installImageUnderstandingProviderStubs(minimaxProvider);
  });

  afterEach(() => {
    imageProviderHarness.reset();
    __testing.setProviderDepsForTest();
  });

  async function createStubServiceFixture(baseResp: { status_code: number; status_msg: string }) {
    const fetch = stubMinimaxFetch(baseResp, baseResp.status_code === 0 ? "ok" : "");

    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-image-multi-"));
    vi.stubEnv("MINIMAX_API_KEY", "minimax-test");
    const cfg = createMinimaxImageConfig();
    await placeKindRowsFromConfig(cfg);
    const tool = await createRequiredImageTool({ config: cfg, agentDir });
    return { fetch, tool };
  }

  it("accepts images[] for multi-image requests", async () => {
    const { fetch, tool } = await createStubServiceFixture({ status_code: 0, status_msg: "" });

    const res = await tool.execute("t1", {
      prompt: "Compare these images.",
      images: [`data:image/png;base64,${pngB64}`, `data:image/jpeg;base64,${ONE_PIXEL_JPEG_B64}`],
    });

    expect(fetch).toHaveBeenCalledTimes(2);
    const details = res.details as
      | {
          images?: Array<{ image: string }>;
        }
      | undefined;
    expect(details?.images).toHaveLength(2);
  });

  it("combines image + images with dedupe and enforces maxImages", async () => {
    const { fetch, tool } = await createStubServiceFixture({ status_code: 0, status_msg: "" });

    const deduped = await tool.execute("t1", {
      prompt: "Compare these images.",
      image: `data:image/png;base64,${pngB64}`,
      images: [
        `data:image/png;base64,${pngB64}`,
        `data:image/jpeg;base64,${ONE_PIXEL_JPEG_B64}`,
        `data:image/jpeg;base64,${ONE_PIXEL_JPEG_B64}`,
      ],
    });

    expect(fetch).toHaveBeenCalledTimes(2);
    const dedupedDetails = deduped.details as
      | {
          images?: Array<{ image: string }>;
        }
      | undefined;
    expect(dedupedDetails?.images).toHaveLength(2);

    const tooMany = await tool.execute("t2", {
      prompt: "Compare these images.",
      image: `data:image/png;base64,${pngB64}`,
      images: [`data:image/gif;base64,${ONE_PIXEL_GIF_B64}`],
      maxImages: 1,
    });

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(tooMany.details).toMatchObject({
      error: "too_many_images",
      count: 2,
      max: 1,
    });
  });

  it.each([1, 2])("counts a call on %i image(s) in the usage of the chat it is made for", async (count) => {
    const answer = async (req: Pick<ImageDescriptionRequest, "onFinishedCall">) => {
      req.onFinishedCall?.({
        model: { provider: "minimax", id: "MiniMax-VL-01" },
        message: { stopReason: "stop", usage: { input: 1_000, output: 50, cacheRead: 0, cacheWrite: 0 } }, // secret-scan-ok: token count
        profileId: "minimax:work",
      } as unknown as ImageDescriptionCall);
      return { text: "ok", model: "MiniMax-VL-01" };
    };
    installImageUnderstandingProviderStubs({
      id: "minimax",
      capabilities: ["image"],
      describeImage: answer,
      describeImages: answer,
    });
    const reports: SystemUsageReport[] = [];
    setSystemUsageSink((report) => reports.push(report));
    try {
      const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-image-usage-"));
      vi.stubEnv("MINIMAX_API_KEY", "minimax-test");
      const cfg = createMinimaxImageConfig();
      await placeKindRowsFromConfig(cfg);
      const tool = createImageTool({ config: cfg, agentDir, sessionKey: "agent:main:aa:chat" });
      const images = [`data:image/png;base64,${pngB64}`, `data:image/jpeg;base64,${ONE_PIXEL_JPEG_B64}`];
      await tool?.execute("t-usage", { prompt: "Describe.", images: images.slice(0, count) });
    } finally {
      setSystemUsageSink(null);
    }

    expect(reports).toMatchObject([
      {
        purpose: "describing images",
        model: "MiniMax-VL-01",
        inputTokens: 1_000, // secret-scan-ok: token count
        outputTokens: 50, // secret-scan-ok: token count
        sessionKey: "agent:main:aa:chat",
        accountProfileId: "minimax:work",
      },
    ]);
  });

  it("scales timeoutMs for multi-image describeImages calls instead of capping all batches at 30s", async () => {
    const seenTimeouts: number[] = [];
    const describeImages = vi.fn(async (req: { timeoutMs?: number }) => {
      seenTimeouts.push(req.timeoutMs ?? 0);
      return { text: "batch ok", model: "MiniMax-VL-01" };
    });
    __testing.setProviderDepsForTest({
      buildProviderRegistry: () =>
        new Map([
          [
            "minimax",
            {
              id: "minimax",
              capabilities: ["image"],
              describeImage: async () => ({ text: "single ok", model: "MiniMax-VL-01" }),
              describeImages,
            },
          ],
        ]),
      getMediaUnderstandingProvider: (id, registry) => registry.get(id),
    });

    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-image-timeout-"));
    vi.stubEnv("MINIMAX_API_KEY", "minimax-test");
    const cfg = createMinimaxImageConfig();
    await placeKindRowsFromConfig(cfg);
    const tool = await createRequiredImageTool({ config: cfg, agentDir });

    await tool.execute("t-batch", {
      prompt: "Inspect these screenshots.",
      images: [
        `data:image/png;base64,${pngB64}`,
        `data:image/jpeg;base64,${ONE_PIXEL_JPEG_B64}`,
        `data:image/gif;base64,${ONE_PIXEL_GIF_B64}`,
      ],
    });

    expect(describeImages).toHaveBeenCalledTimes(1);
    expect(seenTimeouts[0]).toBeGreaterThan(30_000);
    expect(seenTimeouts[0]).toBeLessThanOrEqual(180_000);
  });

  it("returns a structured error with the true failure reason when multi-image analysis fails", async () => {
    __testing.setProviderDepsForTest({
      buildProviderRegistry: () =>
        new Map([
          [
            "minimax",
            {
              id: "minimax",
              capabilities: ["image"],
              describeImage: async () => ({ text: "single ok", model: "MiniMax-VL-01" }),
              describeImages: async () => {
                throw new Error("Image model timed out after 45s (minimax/MiniMax-VL-01)");
              },
            },
          ],
        ]),
      getMediaUnderstandingProvider: (id, registry) => registry.get(id),
    });

    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-image-err-"));
    vi.stubEnv("MINIMAX_API_KEY", "minimax-test");
    const cfg = createMinimaxImageConfig();
    await placeKindRowsFromConfig(cfg);
    const tool = await createRequiredImageTool({ config: cfg, agentDir });

    const res = await tool.execute("t-fail", {
      prompt: "Inspect these screenshots.",
      images: [`data:image/png;base64,${pngB64}`, `data:image/jpeg;base64,${ONE_PIXEL_JPEG_B64}`],
    });

    expect(res.details).toMatchObject({
      status: "error",
      code: "image_analysis_failed",
      error: expect.stringContaining("Image model timed out after 45s"),
      errorContext: { kind: "transient", retriable: true },
    });
  });
});

describe("image tool response validation", () => {
  function createAssistantMessage(
    overrides: Partial<{
      api: string;
      provider: string;
      model: string;
      stopReason: string;
      errorMessage: string;
      content: unknown[];
    }>,
  ) {
    return {
      role: "assistant",
      api: "openai-responses",
      provider: "openai",
      model: "gpt-5-mini",
      stopReason: "stop",
      timestamp: Date.now(),
      usage: makeZeroUsageSnapshot(),
      content: [] as unknown[],
      ...overrides,
    };
  }

  it.each([
    {
      name: "caps image-tool max tokens by model capability",
      maxOutputTokens: 4000,
      expected: 4000,
    },
    {
      name: "keeps requested image-tool max tokens when model capability is higher",
      maxOutputTokens: 8192,
      expected: 4096,
    },
    {
      name: "falls back to requested image-tool max tokens when model capability is missing",
      maxOutputTokens: undefined,
      expected: 4096,
    },
  ])("$name", ({ maxOutputTokens, expected }) => {
    expect(__testing.resolveImageToolMaxTokens(maxOutputTokens)).toBe(expected);
  });

  it.each([
    {
      name: "rejects image-model responses with no final text",
      message: createAssistantMessage({
        content: [{ type: "thinking", thinking: "hmm" }],
      }) as never,
      expectedError: /returned no text/i,
    },
    {
      name: "surfaces provider errors from image-model responses",
      message: createAssistantMessage({
        stopReason: "error",
        errorMessage: "boom",
      }) as never,
      expectedError: /boom/i,
    },
  ])("$name", ({ message, expectedError }) => {
    expect(() =>
      __testing.coerceImageAssistantText({
        provider: "openai",
        model: "gpt-5-mini",
        message,
      }),
    ).toThrow(expectedError);
  });

  it("returns trimmed text from image-model responses", () => {
    const text = __testing.coerceImageAssistantText({
      provider: "anthropic",
      model: "claude-opus-4-5",
      message: {
        ...createAssistantMessage({
          api: "anthropic-messages",
          provider: "anthropic",
          model: "claude-opus-4-5",
        }),
        content: [{ type: "text", text: "  hello  " }],
      } as never,
    });
    expect(text).toBe("hello");
  });
});

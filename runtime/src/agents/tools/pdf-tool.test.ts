// The auth single-store auto-detects ON from the dev box's real
// ~/.1p auth-profiles.json, so a test using a temp agentDir silently
// reads the canonical HOME store and its seeded profiles never resolve. The
// decision is memoised per process, so this must run before the first path
// resolution -- module scope, above the imports.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { curatedDispatchModelId, curatedMediaFallbackChain } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { getMediaScratchRoot } from "../../media/local-roots.js";
import { placeKindRowsFromConfig } from "../../test-utils/kind-lists.js";
import { saveAuthProfileStore } from "../auth-profiles.js";
import type { SystemUsageReport } from "../usage-sink.js";
import {
  coercePdfAssistantText,
  parsePageRange,
  providerSupportsNativePdf,
  resolvePdfToolMaxTokens,
} from "./pdf-tool.helpers.js";

const completeMock = vi.hoisted(() => vi.fn());

type PdfToolModule = typeof import("./pdf-tool.js");
let createPdfTool: PdfToolModule["createPdfTool"];
let resolvePdfModelConfigForTool: PdfToolModule["resolvePdfModelConfigForTool"];

async function importPdfToolModule(): Promise<PdfToolModule> {
  vi.resetModules();
  vi.doMock("../pi-api-registry.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../pi-api-registry.js")>();
    return {
      ...actual,
      complete: completeMock,
    };
  });
  return import("./pdf-tool.js");
}

async function withTempAgentDir<T>(run: (agentDir: string) => Promise<T>): Promise<T> {
  const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-pdf-"));
  try {
    return await run(agentDir);
  } finally {
    await fs.rm(agentDir, { recursive: true, force: true });
  }
}

// A provider is connected only through the credential store (plan
// one-provider-connection, phase 7): an api_key profile in the agent dir. A
// key in the environment is no connection.
function connectWithApiKeys(agentDir: string, providers: string[]): void {
  const profiles = Object.fromEntries(
    providers.map((provider) => [
      `${provider}:default`,
      { type: "api_key" as const, provider, key: `fixture-${provider}-key` }, // secret-scan-ok: inert fixture
    ]),
  );
  saveAuthProfileStore({ version: 1, profiles }, agentDir);
}

// Catalogue-derived refs — never pin model ids in tests; the curated catalogue
// is the only source of model truth and these follow it automatically.
function pdfChainRef(provider: string): string {
  const ref = curatedMediaFallbackChain("document").find((r) => r.startsWith(`${provider}/`));
  if (!ref) {
    throw new Error(`no curated document-capable model for ${provider}`);
  }
  return ref;
}
const ANTHROPIC_PDF_MODEL = pdfChainRef("anthropic");
const OPENAI_PDF_MODEL = pdfChainRef("openai");
const TEST_PDF_INPUT = { base64: "dGVzdA==", filename: "doc.pdf" } as const;
const FAKE_PDF_MEDIA = {
  kind: "document",
  buffer: Buffer.from("%PDF-1.4 fake"),
  contentType: "application/pdf",
  fileName: "doc.pdf",
} as const;

function requirePdfTool(tool: ReturnType<typeof createPdfTool>) {
  expect(tool).not.toBeNull();
  if (!tool) {
    throw new Error("expected pdf tool");
  }
  return tool;
}

type PdfToolInstance = ReturnType<typeof requirePdfTool>;

async function withAnthropicPdfTool(run: (tool: PdfToolInstance, agentDir: string) => Promise<void>) {
  await withTempAgentDir(async (agentDir) => {
    connectWithApiKeys(agentDir, ["anthropic"]);
    const cfg = withDefaultModel(ANTHROPIC_PDF_MODEL);
    const tool = requirePdfTool(createPdfTool({ config: cfg, agentDir }));
    await run(tool, agentDir);
  });
}

function makeAnthropicAnalyzeParams(
  overrides: Partial<{
    apiKey: string;
    modelId: string;
    prompt: string;
    pdfs: Array<{ base64: string; filename: string }>;
    maxTokens: number;
    baseUrl: string;
  }> = {},
) {
  return {
    apiKey: "test-key", // pragma: allowlist secret
    modelId: "claude-opus-4-6",
    prompt: "test",
    pdfs: [TEST_PDF_INPUT],
    ...overrides,
  };
}

function makeGeminiAnalyzeParams(
  overrides: Partial<{
    apiKey: string;
    modelId: string;
    prompt: string;
    pdfs: Array<{ base64: string; filename: string }>;
    baseUrl: string;
  }> = {},
) {
  return {
    apiKey: "test-key", // pragma: allowlist secret
    modelId: "gemini-2.5-pro",
    prompt: "test",
    pdfs: [TEST_PDF_INPUT],
    ...overrides,
  };
}

function resetAuthEnv() {
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", "");
  vi.stubEnv("GEMINI_API_KEY", "");
  vi.stubEnv("GOOGLE_API_KEY", "");
  vi.stubEnv("MINIMAX_API_KEY", "");
  vi.stubEnv("ZAI_API_KEY", "");
  vi.stubEnv("Z_AI_API_KEY", "");
  vi.stubEnv("COPILOT_GITHUB_TOKEN", "");
  vi.stubEnv("GH_TOKEN", "");
  vi.stubEnv("GITHUB_TOKEN", "");
}

function withDefaultModel(primary: string): PlayerOneConfig {
  return {
    agents: { defaults: { model: { primary } } },
  } as PlayerOneConfig;
}

function withPdfModel(primary: string): PlayerOneConfig {
  return {
    agents: { defaults: { pdfModel: { primary } } },
  } as PlayerOneConfig;
}

async function stubPdfToolInfra(
  agentDir: string,
  params?: {
    provider?: string;
    input?: string[];
    modelFound?: boolean;
    model?: Record<string, unknown>;
    /** The providers connected, so the Reading PDFs list leads with their row. Absent: the stubbed provider. */
    connect?: string[];
  },
) {
  connectWithApiKeys(agentDir, params?.connect ?? [params?.provider ?? "anthropic"]);
  const webMedia = await import("../../media/web-media.js");
  const loadSpy = vi.spyOn(webMedia, "loadWebMediaRaw").mockResolvedValue(FAKE_PDF_MEDIA as never);

  const modelDiscovery = await import("../pi-model-discovery.js");
  vi.spyOn(modelDiscovery, "discoverAuthStorage").mockReturnValue({
    setRuntimeApiKey: vi.fn(),
  } as never);
  const find =
    params?.modelFound === false
      ? () => null
      : () =>
          ({
            provider: params?.provider ?? "anthropic",
            maxTokens: 8192,
            input: params?.input ?? ["text", "document"],
            ...params?.model,
          }) as never;
  vi.spyOn(modelDiscovery, "discoverModels").mockReturnValue({ find } as never);

  const modelsConfig = await import("../models-config.js");
  vi.spyOn(modelsConfig, "ensurePlayerOneModelsJson").mockResolvedValue({
    agentDir,
    wrote: false,
  });

  const modelAuth = await import("../model-auth.js");
  vi.spyOn(modelAuth, "getApiKeyForModel").mockResolvedValue({ apiKey: "test-key" } as never); // pragma: allowlist secret
  vi.spyOn(modelAuth, "requireApiKey").mockReturnValue("test-key");

  return { loadSpy };
}

// ---------------------------------------------------------------------------
// parsePageRange tests
// ---------------------------------------------------------------------------

describe("parsePageRange", () => {
  it("parses a single page number", () => {
    expect(parsePageRange("3", 20)).toEqual([3]);
  });

  it("parses a page range", () => {
    expect(parsePageRange("1-5", 20)).toEqual([1, 2, 3, 4, 5]);
  });

  it("parses comma-separated pages and ranges", () => {
    expect(parsePageRange("1,3,5-7", 20)).toEqual([1, 3, 5, 6, 7]);
  });

  it("clamps to maxPages", () => {
    expect(parsePageRange("1-100", 5)).toEqual([1, 2, 3, 4, 5]);
  });

  it("deduplicates and sorts", () => {
    expect(parsePageRange("5,3,1,3,5", 20)).toEqual([1, 3, 5]);
  });

  it("throws on invalid page number", () => {
    expect(() => parsePageRange("abc", 20)).toThrow("Invalid page number");
  });

  it("throws on invalid range (start > end)", () => {
    expect(() => parsePageRange("5-3", 20)).toThrow("Invalid page range");
  });

  it("throws on zero page number", () => {
    expect(() => parsePageRange("0", 20)).toThrow("Invalid page number");
  });

  it("throws on negative page number", () => {
    expect(() => parsePageRange("-1", 20)).toThrow("Invalid page number");
  });

  it("handles empty parts gracefully", () => {
    expect(parsePageRange("1,,3", 20)).toEqual([1, 3]);
  });
});

// ---------------------------------------------------------------------------
// providerSupportsNativePdf tests
// ---------------------------------------------------------------------------

describe("providerSupportsNativePdf", () => {
  it("returns true for anthropic", () => {
    expect(providerSupportsNativePdf("anthropic")).toBe(true);
  });

  it("returns true for google", () => {
    expect(providerSupportsNativePdf("google")).toBe(true);
  });

  it("returns false for openai", () => {
    expect(providerSupportsNativePdf("openai")).toBe(false);
  });

  it("returns false for minimax", () => {
    expect(providerSupportsNativePdf("minimax")).toBe(false);
  });

  it("is case-insensitive", () => {
    expect(providerSupportsNativePdf("Anthropic")).toBe(true);
    expect(providerSupportsNativePdf("GOOGLE")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// PDF model config resolution
// ---------------------------------------------------------------------------

describe("resolvePdfModelConfigForTool", () => {
  const priorFetch = global.fetch;

  beforeEach(async () => {
    resetAuthEnv();
    completeMock.mockReset();
    ({ resolvePdfModelConfigForTool } = await importPdfToolModule());
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    global.fetch = priorFetch;
  });

  it("returns null without any auth", async () => {
    await withTempAgentDir(async (agentDir) => {
      const cfg: PlayerOneConfig = {
        agents: { defaults: { model: { primary: "openai/gpt-5.4" } } },
      };
      expect(resolvePdfModelConfigForTool({ cfg, agentDir })).toBeNull();
    });
  });

  it("reads agents.defaults.pdfModel first, as the upgrade seed put it at the head of the Reading PDFs list", async () => {
    await withTempAgentDir(async (agentDir) => {
      connectWithApiKeys(agentDir, ["anthropic", "openai"]);
      const cfg: PlayerOneConfig = {
        agents: {
          defaults: {
            model: { primary: "openai/gpt-5.4" },
            pdfModel: { primary: OPENAI_PDF_MODEL },
          },
        },
      } as PlayerOneConfig;
      await placeKindRowsFromConfig(cfg);
      expect(resolvePdfModelConfigForTool({ cfg, agentDir })?.primary).toBe(OPENAI_PDF_MODEL);
    });
  });

  it("reads the image models the tool fell back to when no pdfModel was set, as the upgrade seed carried them", async () => {
    await withTempAgentDir(async (agentDir) => {
      connectWithApiKeys(agentDir, ["openai"]);
      const cfg: PlayerOneConfig = {
        agents: {
          defaults: {
            model: { primary: "openai/gpt-5.4" },
            imageModel: { primary: "openai/gpt-5-mini" },
          },
        },
      };
      await placeKindRowsFromConfig(cfg);
      expect(resolvePdfModelConfigForTool({ cfg, agentDir })?.primary).toBe(
        `openai/${curatedDispatchModelId("openai", "gpt-5-mini")}`,
      );
    });
  });

  it("returns null on provider env keys alone: a key in the environment is no connection", async () => {
    await withTempAgentDir(async (agentDir) => {
      vi.stubEnv("ANTHROPIC_API_KEY", "anthropic-test"); // secret-scan-ok: inert fixture
      vi.stubEnv("OPENAI_API_KEY", "openai-test"); // secret-scan-ok: inert fixture
      const cfg = withDefaultModel("openai/gpt-5.4");
      expect(resolvePdfModelConfigForTool({ cfg, agentDir })).toBeNull();
    });
  });

  it("prefers anthropic when available for native PDF support", async () => {
    await withTempAgentDir(async (agentDir) => {
      connectWithApiKeys(agentDir, ["anthropic", "openai"]);
      const cfg = withDefaultModel("openai/gpt-5.4");
      const config = resolvePdfModelConfigForTool({ cfg, agentDir });
      expect(config).not.toBeNull();
      // Should prefer anthropic for native PDF
      expect(config?.primary).toBe(ANTHROPIC_PDF_MODEL);
    });
  });

  it("uses anthropic primary when provider is anthropic", async () => {
    await withTempAgentDir(async (agentDir) => {
      connectWithApiKeys(agentDir, ["anthropic"]);
      const cfg = withDefaultModel(ANTHROPIC_PDF_MODEL);
      const config = resolvePdfModelConfigForTool({ cfg, agentDir });
      expect(config?.primary).toBe(ANTHROPIC_PDF_MODEL);
    });
  });
});

// ---------------------------------------------------------------------------
// createPdfTool
// ---------------------------------------------------------------------------

describe("createPdfTool", () => {
  const priorFetch = global.fetch;

  beforeEach(async () => {
    resetAuthEnv();
    completeMock.mockReset();
    ({ createPdfTool } = await importPdfToolModule());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    global.fetch = priorFetch;
  });

  it("returns null without agentDir and no explicit config", () => {
    expect(createPdfTool()).toBeNull();
  });

  it("returns null without any auth configured", async () => {
    await withTempAgentDir(async (agentDir) => {
      const cfg: PlayerOneConfig = {
        agents: { defaults: { model: { primary: "openai/gpt-5.4" } } },
      };
      expect(createPdfTool({ config: cfg, agentDir })).toBeNull();
    });
  });

  it("is not offered without an agent directory, whatever the config names", () => {
    const cfg = withPdfModel(ANTHROPIC_PDF_MODEL);
    expect(createPdfTool({ config: cfg })).toBeNull();
  });

  it("creates tool when auth is available", async () => {
    await withAnthropicPdfTool(async (tool) => {
      expect(tool.name).toBe("pdf");
      expect(tool.label).toBe("PDF");
      expect(tool.description).toContain("PDF documents");
    });
  });

  it("rejects when no pdf input provided", async () => {
    await withAnthropicPdfTool(async (tool) => {
      await expect(tool.execute("t1", { prompt: "test" })).rejects.toThrow("pdf required");
    });
  });

  it("rejects too many PDFs", async () => {
    await withAnthropicPdfTool(async (tool) => {
      const manyPdfs = Array.from({ length: 15 }, (_, i) => `/tmp/doc${i}.pdf`);
      const result = await tool.execute("t1", { prompt: "test", pdfs: manyPdfs });
      expect(result).toMatchObject({
        details: { error: "too_many_pdfs" },
      });
    });
  });

  it("respects fsPolicy.workspaceOnly for non-sandbox pdf paths", async () => {
    await withTempAgentDir(async (agentDir) => {
      connectWithApiKeys(agentDir, ["anthropic"]);
      const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-pdf-ws-"));
      const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-pdf-out-"));
      try {
        const cfg = withDefaultModel(ANTHROPIC_PDF_MODEL);
        const tool = requirePdfTool(
          createPdfTool({
            config: cfg,
            agentDir,
            workspaceDir,
            fsPolicy: { workspaceOnly: true },
          }),
        );

        const outsidePdf = path.join(outsideDir, "secret.pdf");
        await fs.writeFile(outsidePdf, "%PDF-1.4 fake");

        await expect(tool.execute("t1", { prompt: "test", pdf: outsidePdf })).resolves.toMatchObject({
          details: {
            status: "error",
            code: "local_media_path_not_allowed",
            errorContext: {
              kind: "unsupported",
              // Under a workspace-only policy the temp tree is unreachable, so
              // the remedy names the workspace and nothing else (#423).
              remedy: expect.stringContaining(workspaceDir),
              retriable: false,
            },
          },
        });
      } finally {
        await fs.rm(workspaceDir, { recursive: true, force: true });
        await fs.rm(outsideDir, { recursive: true, force: true });
      }
    });
  });

  // Issue #423: the PDF description carried the same hardcoded
  // "/tmp/player-one/managed/<job>" as the image one, and moves with it.
  it("describes the resolved media roots instead of a hardcoded temp path", async () => {
    await withAnthropicPdfTool(async (tool) => {
      expect(tool.description).toContain(getMediaScratchRoot());
      expect(tool.description).toContain("workspace://");
      expect(tool.description).not.toContain("<job>");
    });
  });

  it("rejects unsupported scheme references", async () => {
    await withAnthropicPdfTool(async (tool) => {
      const result = await tool.execute("t1", {
        prompt: "test",
        pdf: "ftp://example.com/doc.pdf",
      });
      expect(result).toMatchObject({
        details: { error: "unsupported_pdf_reference" },
      });
    });
  });

  it.each([
    { session: "a sandboxed session", mode: "all" as const, sandboxed: true },
    { session: "a session with no sandbox", mode: "off" as const, sandboxed: undefined },
  ])("tells the model walk whether it runs for a sandboxed session: $session", async ({ mode, sandboxed }) => {
    await withTempAgentDir(async (agentDir) => {
      await stubPdfToolInfra(agentDir, { modelFound: false });
      const modelFallback = await import("../model-fallback.js");
      const walk = vi.spyOn(modelFallback, "runWithImageModelFallback");
      const base = withPdfModel(ANTHROPIC_PDF_MODEL);
      const config: PlayerOneConfig = {
        ...base,
        agents: { ...base.agents, defaults: { ...base.agents?.defaults, sandbox: { mode } } },
      };
      const tool = requirePdfTool(createPdfTool({ config, agentDir, sessionKey: "agent:main:telegram:group:1" }));

      await expect(tool.execute("t1", { prompt: "test", pdf: "/tmp/nonexistent.pdf" })).rejects.toThrow(
        "Unknown model",
      );

      expect(walk).toHaveBeenCalledTimes(1);
      expect(walk.mock.calls[0]?.[0].sandboxed).toBe(sandboxed);
    });
  });

  it.each([
    { session: "a sandboxed session", mode: "all" as const },
    { session: "a session with no sandbox", mode: "off" as const },
  ])("words the key pick's refusal for its reader, in a scheduled job: $session", async ({ mode }) => {
    await withTempAgentDir(async (agentDir) => {
      const modelId = ANTHROPIC_PDF_MODEL.slice("anthropic/".length);
      await stubPdfToolInfra(agentDir, { model: { id: modelId, api: "anthropic-messages" } });
      // The real key pick answers.
      const modelAuth = await import("../model-auth.js");
      vi.mocked(modelAuth.getApiKeyForModel).mockRestore();
      const base = withPdfModel(ANTHROPIC_PDF_MODEL);
      const config: PlayerOneConfig = {
        ...base,
        agents: { ...base.agents, defaults: { ...base.agents?.defaults, sandbox: { mode } } },
      };
      const tool = requirePdfTool(createPdfTool({ config, agentDir, sessionKey: "agent:main:telegram:group:1" }));
      saveAuthProfileStore(
        {
          version: 1,
          profiles: {
            "anthropic:default": {
              type: "api_key",
              provider: "anthropic",
              key: "fixture-anthropic-key", // secret-scan-ok: inert fixture
              metadata: { displayName: "Sam" },
            },
          },
          unattendedUse: { "anthropic:default": { allowed: false, by: "operator", at: "2026-01-01T00:00:00.000Z" } },
        },
        agentDir,
      );
      const { runInTurnUseScope } = await import("../turn-use-scope.js");

      const failure = await runInTurnUseScope({ outside: false, unattended: true }, () =>
        tool.execute("t1", { prompt: "test", pdf: "/tmp/doc.pdf" }),
      ).then(
        () => undefined,
        (error: unknown) => error as Error,
      );

      expect(failure?.message).toContain("used for unattended work");
      if (mode === "all") {
        expect(failure?.message).toContain("This isn't used for unattended work.");
        expect(failure?.message).not.toContain("Sam");
      } else {
        expect(failure?.message).toContain("Sam");
      }
    });
  });

  it("deduplicates pdf inputs before loading", async () => {
    await withTempAgentDir(async (agentDir) => {
      const { loadSpy } = await stubPdfToolInfra(agentDir, { modelFound: false });
      const cfg = withPdfModel(ANTHROPIC_PDF_MODEL);
      const tool = requirePdfTool(createPdfTool({ config: cfg, agentDir }));

      await expect(
        tool.execute("t1", {
          prompt: "test",
          pdf: "/tmp/nonexistent.pdf",
          pdfs: ["/tmp/nonexistent.pdf"],
        }),
      ).rejects.toThrow("Unknown model");

      expect(loadSpy).toHaveBeenCalledTimes(1);
    });
  });

  it("uses native PDF path without eager extraction", async () => {
    await withTempAgentDir(async (agentDir) => {
      await stubPdfToolInfra(agentDir, { provider: "anthropic", input: ["text", "document"] });

      const nativeProviders = await import("./pdf-native-providers.js");
      vi.spyOn(nativeProviders, "anthropicAnalyzePdf").mockResolvedValue("native summary");

      const extractModule = await import("../../media/pdf-extract.js");
      const extractSpy = vi.spyOn(extractModule, "extractPdfContent");

      const cfg = withPdfModel(ANTHROPIC_PDF_MODEL);
      const tool = requirePdfTool(createPdfTool({ config: cfg, agentDir }));

      const result = await tool.execute("t1", {
        prompt: "summarize",
        pdf: "/tmp/doc.pdf",
      });

      expect(extractSpy).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        content: [{ type: "text", text: "native summary" }],
        details: { native: true, model: ANTHROPIC_PDF_MODEL },
      });
    });
  });

  it("rejects pages parameter for native PDF providers", async () => {
    await withTempAgentDir(async (agentDir) => {
      await stubPdfToolInfra(agentDir, { provider: "anthropic", input: ["text", "document"] });
      const cfg = withPdfModel(ANTHROPIC_PDF_MODEL);
      const tool = requirePdfTool(createPdfTool({ config: cfg, agentDir }));

      await expect(
        tool.execute("t1", {
          prompt: "summarize",
          pdf: "/tmp/doc.pdf",
          pages: "1-2",
        }),
      ).rejects.toThrow("pages is not supported with native PDF providers");
    });
  });

  it("opens a chat attachment by its workspace path, exactly as the message gives it", async () => {
    // A channel PDF is named by its path in the chat's workspace, as a web
    // upload is. That path used to resolve against the gateway's own working
    // directory and answer "not found" (mai, 2026-10-02).
    await withTempAgentDir(async (agentDir) => {
      const { loadSpy } = await stubPdfToolInfra(agentDir, { provider: "anthropic", input: ["text", "document"] });
      const nativeProviders = await import("./pdf-native-providers.js");
      vi.spyOn(nativeProviders, "anthropicAnalyzePdf").mockResolvedValue("native summary");
      const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-pdf-ws-"));
      try {
        const tool = requirePdfTool(
          createPdfTool({ config: withPdfModel(ANTHROPIC_PDF_MODEL), agentDir, workspaceDir }),
        );

        await tool.execute("t1", {
          prompt: "summarize",
          pdf: "media/inbound/report---6f1c2d3e-0000-4000-8000-000000000001.pdf",
        });

        expect(loadSpy.mock.calls[0]?.[0]).toBe(
          path.join(workspaceDir, "media", "inbound", "report---6f1c2d3e-0000-4000-8000-000000000001.pdf"),
        );
      } finally {
        await fs.rm(workspaceDir, { recursive: true, force: true });
      }
    });
  });

  it("says where this chat's attachments are when a guessed attachment path is missing", async () => {
    await withTempAgentDir(async (agentDir) => {
      connectWithApiKeys(agentDir, ["anthropic"]);
      const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-pdf-ws-"));
      try {
        const tool = requirePdfTool(
          createPdfTool({ config: withDefaultModel(ANTHROPIC_PDF_MODEL), agentDir, workspaceDir }),
        );

        await expect(tool.execute("t1", { prompt: "test", pdf: "media/inbound/report.pdf" })).resolves.toMatchObject({
          details: {
            status: "error",
            code: "local_media_not_found",
            errorContext: { remedy: expect.stringContaining(path.join(workspaceDir, "media", "inbound")) },
          },
        });
      } finally {
        await fs.rm(workspaceDir, { recursive: true, force: true });
      }
    });
  });

  it("uses extraction fallback for non-native models", async () => {
    await withTempAgentDir(async (agentDir) => {
      await stubPdfToolInfra(agentDir, { provider: "openai", input: ["text"] });

      const extractModule = await import("../../media/pdf-extract.js");
      const extractSpy = vi.spyOn(extractModule, "extractPdfContent").mockResolvedValue({
        text: "Extracted content",
        images: [],
      });

      completeMock.mockResolvedValue({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "fallback summary" }],
      } as never);

      const cfg = withPdfModel(OPENAI_PDF_MODEL);

      const tool = requirePdfTool(createPdfTool({ config: cfg, agentDir }));

      const result = await tool.execute("t1", {
        prompt: "summarize",
        pdf: "/tmp/doc.pdf",
      });

      expect(extractSpy).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        content: [{ type: "text", text: "fallback summary" }],
        details: { native: false, model: OPENAI_PDF_MODEL },
      });
    });
  });

  it("sends Amazon Bedrock through the shaped one-shot route, with no key on the host's own AWS credentials", async () => {
    await withTempAgentDir(async (agentDir) => {
      const bedrockRow = "global.anthropic.claude-opus-5-5";
      await stubPdfToolInfra(agentDir, {
        provider: "amazon-bedrock",
        connect: ["anthropic"],
        input: ["text", "image"],
        model: {
          id: bedrockRow,
          api: "bedrock-converse-stream",
          baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com",
        },
      });
      // The host's AWS credentials sign the call: no key, and the real key rule
      // (requireApiKeyUnlessAwsSdk) must let that through rather than throw.
      const modelAuth = await import("../model-auth.js");
      vi.spyOn(modelAuth, "getApiKeyForModel").mockResolvedValue({ source: "aws-sdk", mode: "aws-sdk" });
      const extractModule = await import("../../media/pdf-extract.js");
      vi.spyOn(extractModule, "extractPdfContent").mockResolvedValue({ text: "Extracted content", images: [] });
      completeMock.mockResolvedValue({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "bedrock summary" }],
      } as never);

      // The call names the model: it is the only one tried.
      const tool = requirePdfTool(createPdfTool({ config: withDefaultModel(ANTHROPIC_PDF_MODEL), agentDir }));
      const result = await tool.execute("t1", {
        prompt: "summarize",
        pdf: "/tmp/doc.pdf",
        model: `amazon-bedrock/${bedrockRow}`,
      });

      expect(result).toMatchObject({ content: [{ type: "text", text: "bedrock summary" }] });
      const [model, , options] = completeMock.mock.calls[0] ?? [];
      expect(String((model as { api?: string }).api)).toMatch(/^player-one-bedrock-shaped:amazon-bedrock:/);
      expect((options as { apiKey?: string }).apiKey).toBeUndefined();
    });
  });

  describe("usage", () => {
    const PRICE = { input: 1, output: 10, cacheRead: 0.1, cacheWrite: 1.25 };
    const priorFetch = global.fetch;

    afterEach(() => {
      global.fetch = priorFetch;
    });

    async function readAPdf(params: { ref: string; input: string[]; answer?: unknown }): Promise<SystemUsageReport[]> {
      const slash = params.ref.indexOf("/");
      const provider = params.ref.slice(0, slash);
      return await withTempAgentDir(async (agentDir) => {
        await stubPdfToolInfra(agentDir, {
          provider,
          input: params.input,
          model: { id: params.ref.slice(slash + 1), cost: PRICE },
        });
        const modelAuth = await import("../model-auth.js");
        vi.spyOn(modelAuth, "getApiKeyForModel").mockResolvedValue({
          apiKey: "fixture-key", // pragma: allowlist secret
          profileId: `${provider}:default`,
        } as never);
        const extractModule = await import("../../media/pdf-extract.js");
        vi.spyOn(extractModule, "extractPdfContent").mockResolvedValue({ text: "Extracted content", images: [] });
        const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => params.answer });
        global.fetch = Object.assign(fetchMock, { preconnect: vi.fn() }) as typeof global.fetch;
        const reports: SystemUsageReport[] = [];
        const { setSystemUsageSink } = await import("../usage-sink.js");
        setSystemUsageSink((report) => reports.push(report));
        const cfg = withPdfModel(params.ref);
        const tool = requirePdfTool(createPdfTool({ config: cfg, agentDir, sessionKey: "agent:main:aa:chat" }));
        await tool.execute("t1", { prompt: "summarize", pdf: "/tmp/doc.pdf" }).catch(() => undefined);
        return reports;
      });
    }

    it("reports a PDF Claude reads itself, cached tokens apart, under the chat and account", async () => {
      const usage = {
        input_tokens: 1_000_000, // secret-scan-ok: token count
        output_tokens: 100_000, // secret-scan-ok: token count
        cache_read_input_tokens: 1_000_000, // secret-scan-ok: token count
      };
      const answer = { content: [{ type: "text", text: "native summary" }], usage };

      const reports = await readAPdf({ ref: ANTHROPIC_PDF_MODEL, input: ["text", "document"], answer });

      expect(reports).toMatchObject([
        {
          purpose: "reading PDFs",
          model: ANTHROPIC_PDF_MODEL.slice("anthropic/".length),
          inputTokens: 1_000_000, // secret-scan-ok: token count
          outputTokens: 100_000, // secret-scan-ok: token count
          cacheReadTokens: 1_000_000, // secret-scan-ok: token count
          sessionKey: "agent:main:aa:chat",
          accountProfileId: "anthropic:default",
        },
      ]);
      expect(reports[0]?.costUsd).toBeCloseTo(2.1);
    });

    it("reports a PDF that was answered without text", async () => {
      const answer = { content: [], usage: { input_tokens: 500, output_tokens: 0 } }; // secret-scan-ok: token count

      const reports = await readAPdf({ ref: ANTHROPIC_PDF_MODEL, input: ["text", "document"], answer });

      expect(reports).toMatchObject([{ purpose: "reading PDFs", inputTokens: 500, outputTokens: 0 }]);
    });

    it("reports a PDF read from its extracted text", async () => {
      completeMock.mockResolvedValue({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "summary" }],
        usage: { input: 2_000, output: 300, cacheRead: 0, cacheWrite: 0, totalTokens: 2_300 }, // secret-scan-ok: token count
      } as never);

      const reports = await readAPdf({ ref: OPENAI_PDF_MODEL, input: ["text"] });

      expect(reports).toMatchObject([
        {
          purpose: "reading PDFs",
          model: OPENAI_PDF_MODEL.slice("openai/".length),
          inputTokens: 2_000,
          outputTokens: 300,
          sessionKey: "agent:main:aa:chat",
        },
      ]);
    });
  });

  it("tool parameters have correct schema shape", async () => {
    await withAnthropicPdfTool(async (tool) => {
      const schema = tool.parameters;
      expect(schema.type).toBe("object");
      expect(schema.properties).toBeDefined();
      const props = schema.properties as Record<string, { type?: string }>;
      expect(props.prompt).toBeDefined();
      expect(props.pdf).toBeDefined();
      expect(props.pdfs).toBeDefined();
      expect(props.pages).toBeDefined();
      expect(props.model).toBeDefined();
      expect(props.maxBytesMb).toBeDefined();
    });
  });
});

// ---------------------------------------------------------------------------
// Native provider detection
// ---------------------------------------------------------------------------

describe("native PDF provider API calls", () => {
  const priorFetch = global.fetch;
  const mockFetchResponse = (response: unknown) => {
    const fetchMock = vi.fn().mockResolvedValue(response);
    global.fetch = Object.assign(fetchMock, { preconnect: vi.fn() }) as typeof global.fetch;
    return fetchMock;
  };

  afterEach(() => {
    global.fetch = priorFetch;
  });

  it("anthropicAnalyzePdf sends correct request shape", async () => {
    const { anthropicAnalyzePdf } = await import("./pdf-native-providers.js");
    const fetchMock = mockFetchResponse({
      ok: true,
      json: async () => ({
        content: [{ type: "text", text: "Analysis of PDF" }],
      }),
    });

    const result = await anthropicAnalyzePdf({
      ...makeAnthropicAnalyzeParams({
        modelId: "claude-opus-4-6",
        prompt: "Summarize this document",
        maxTokens: 4096,
      }),
    });

    expect(result).toBe("Analysis of PDF");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toContain("/v1/messages");
    const body = JSON.parse(opts.body);
    expect(body.model).toBe("claude-opus-4-6");
    expect(body.messages[0].content).toHaveLength(2);
    expect(body.messages[0].content[0].type).toBe("document");
    expect(body.messages[0].content[0].source.media_type).toBe("application/pdf");
    expect(body.messages[0].content[1].type).toBe("text");
  });

  it("anthropicAnalyzePdf throws on API error", async () => {
    const { anthropicAnalyzePdf } = await import("./pdf-native-providers.js");
    mockFetchResponse({
      ok: false,
      status: 400,
      statusText: "Bad Request",
      text: async () => "invalid request",
    });

    await expect(anthropicAnalyzePdf(makeAnthropicAnalyzeParams())).rejects.toThrow("Anthropic PDF request failed");
  });

  it("anthropicAnalyzePdf throws when response has no text", async () => {
    const { anthropicAnalyzePdf } = await import("./pdf-native-providers.js");
    mockFetchResponse({
      ok: true,
      json: async () => ({
        content: [{ type: "text", text: "   " }],
      }),
    });

    await expect(anthropicAnalyzePdf(makeAnthropicAnalyzeParams())).rejects.toThrow("Anthropic PDF returned no text");
  });

  it("geminiAnalyzePdf sends correct request shape", async () => {
    const { geminiAnalyzePdf } = await import("./pdf-native-providers.js");
    const fetchMock = mockFetchResponse({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: { parts: [{ text: "Gemini PDF analysis" }] },
          },
        ],
      }),
    });

    const result = await geminiAnalyzePdf({
      ...makeGeminiAnalyzeParams({
        modelId: "gemini-2.5-pro",
        prompt: "Summarize this",
      }),
    });

    expect(result).toBe("Gemini PDF analysis");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toContain("generateContent");
    expect(url).toContain("gemini-2.5-pro");
    const body = JSON.parse(opts.body);
    expect(body.contents[0].parts).toHaveLength(2);
    expect(body.contents[0].parts[0].inline_data.mime_type).toBe("application/pdf");
    expect(body.contents[0].parts[1].text).toBe("Summarize this");
  });

  it("geminiAnalyzePdf hands on its tokens, the cached ones taken out of the prompt and thinking added to the answer", async () => {
    const { geminiAnalyzePdf } = await import("./pdf-native-providers.js");
    mockFetchResponse({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: "ok" }] } }],
        usageMetadata: {
          promptTokenCount: 1_000, // secret-scan-ok: token count
          cachedContentTokenCount: 400, // secret-scan-ok: token count
          candidatesTokenCount: 50, // secret-scan-ok: token count
          thoughtsTokenCount: 25, // secret-scan-ok: token count
        },
      }),
    });
    const onUsage = vi.fn();

    await geminiAnalyzePdf({ ...makeGeminiAnalyzeParams(), onUsage });

    expect(onUsage).toHaveBeenCalledExactlyOnceWith({ input: 600, output: 75, cacheRead: 400 });
  });

  it("geminiAnalyzePdf throws on API error", async () => {
    const { geminiAnalyzePdf } = await import("./pdf-native-providers.js");
    mockFetchResponse({
      ok: false,
      status: 500,
      statusText: "Internal Server Error",
      text: async () => "server error",
    });

    await expect(geminiAnalyzePdf(makeGeminiAnalyzeParams())).rejects.toThrow("Gemini PDF request failed");
  });

  it("geminiAnalyzePdf throws when no candidates returned", async () => {
    const { geminiAnalyzePdf } = await import("./pdf-native-providers.js");
    mockFetchResponse({
      ok: true,
      json: async () => ({ candidates: [] }),
    });

    await expect(geminiAnalyzePdf(makeGeminiAnalyzeParams())).rejects.toThrow("Gemini PDF returned no candidates");
  });

  it("anthropicAnalyzePdf supports multiple PDFs", async () => {
    const { anthropicAnalyzePdf } = await import("./pdf-native-providers.js");
    const fetchMock = mockFetchResponse({
      ok: true,
      json: async () => ({
        content: [{ type: "text", text: "Multi-doc analysis" }],
      }),
    });

    await anthropicAnalyzePdf({
      ...makeAnthropicAnalyzeParams({
        modelId: "claude-opus-4-6",
        prompt: "Compare these documents",
        pdfs: [
          { base64: "cGRmMQ==", filename: "doc1.pdf" },
          { base64: "cGRmMg==", filename: "doc2.pdf" },
        ],
      }),
    });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    // 2 document blocks + 1 text block
    expect(body.messages[0].content).toHaveLength(3);
    expect(body.messages[0].content[0].type).toBe("document");
    expect(body.messages[0].content[1].type).toBe("document");
    expect(body.messages[0].content[2].type).toBe("text");
  });

  it("anthropicAnalyzePdf authenticates an API key with x-api-key and no system block", async () => {
    const { anthropicAnalyzePdf } = await import("./pdf-native-providers.js");
    const fetchMock = mockFetchResponse({
      ok: true,
      json: async () => ({
        content: [{ type: "text", text: "ok" }],
      }),
    });

    await anthropicAnalyzePdf(
      // pragma: allowlist nextline secret
      makeAnthropicAnalyzeParams({ apiKey: "sk-ant-api03-test-key" }),
    );

    const [, opts] = fetchMock.mock.calls[0];
    // pragma: allowlist nextline secret
    expect(opts.headers["x-api-key"]).toBe("sk-ant-api03-test-key");
    expect(opts.headers.Authorization).toBeUndefined();
    expect(opts.headers["anthropic-beta"]).toBe("pdfs-2024-09-25");
    // Key auth must not carry the sign-in's first system block.
    expect(JSON.parse(opts.body).system).toBeUndefined();
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "anthropicAnalyzePdf authenticates an OAuth token as a bearer credential (old tracker #420)",
    async () => {
      const { anthropicAnalyzePdf } = await import("./pdf-native-providers.js");
      const fetchMock = mockFetchResponse({
        ok: true,
        json: async () => ({
          content: [{ type: "text", text: "ok" }],
        }),
      });

      await anthropicAnalyzePdf(
        // pragma: allowlist nextline secret
        makeAnthropicAnalyzeParams({ apiKey: "sk-ant-oat01-test-token" }), // secret-scan-ok: test fixture
      );

      const [, opts] = fetchMock.mock.calls[0];
      // A subscription token sent as x-api-key is what returned 401 "API key is invalid".
      expect(opts.headers["x-api-key"]).toBeUndefined();
      // pragma: allowlist nextline secret
      expect(opts.headers.Authorization).toBe("Bearer sk-ant-oat01-test-token");
      expect(opts.headers["user-agent"]).toMatch(/^claude-cli\//);
      expect(opts.headers["x-app"]).toBe("cli");

      const betas = opts.headers["anthropic-beta"].split(",");
      expect(betas).toContain("oauth-2025-04-20");
      expect(betas).toContain("claude-code-20250219");
      expect(betas).toContain("pdfs-2024-09-25");
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "anthropicAnalyzePdf sends the OAuth gate preamble as the first system block",
    async () => {
      const { anthropicAnalyzePdf } = await import("./pdf-native-providers.js");
      const fetchMock = mockFetchResponse({
        ok: true,
        json: async () => ({
          content: [{ type: "text", text: "ok" }],
        }),
      });

      await anthropicAnalyzePdf(
        // pragma: allowlist nextline secret
        makeAnthropicAnalyzeParams({ apiKey: "sk-ant-oat01-test-token" }), // secret-scan-ok: test fixture
      );

      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.system).toEqual([
        { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
      ]);
      // The document and prompt stay in the user turn.
      expect(body.messages[0].content[0].type).toBe("document");
      expect(body.messages[0].content.at(-1).type).toBe("text");
    },
  );

  it("geminiAnalyzePdf keeps key auth unchanged for OAuth-shaped credentials", async () => {
    const { geminiAnalyzePdf } = await import("./pdf-native-providers.js");
    const fetchMock = mockFetchResponse({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: "ok" }] } }],
      }),
    });

    // pragma: allowlist nextline secret
    await geminiAnalyzePdf(makeGeminiAnalyzeParams({ apiKey: "sk-ant-oat01-test-token" }));

    // Google authenticates on the query string; the Anthropic branch must not leak into it.
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toContain("key=sk-ant-oat01-test-token");
    expect(opts.headers).toEqual({ "Content-Type": "application/json" });
    expect(JSON.parse(opts.body).system).toBeUndefined();
  });

  it("anthropicAnalyzePdf uses custom base URL", async () => {
    const { anthropicAnalyzePdf } = await import("./pdf-native-providers.js");
    const fetchMock = mockFetchResponse({
      ok: true,
      json: async () => ({
        content: [{ type: "text", text: "ok" }],
      }),
    });

    await anthropicAnalyzePdf({
      ...makeAnthropicAnalyzeParams({ baseUrl: "https://custom.example.com" }),
    });

    expect(fetchMock.mock.calls[0][0]).toContain("https://custom.example.com/v1/messages");
  });

  it("anthropicAnalyzePdf requires apiKey", async () => {
    const { anthropicAnalyzePdf } = await import("./pdf-native-providers.js");
    await expect(anthropicAnalyzePdf(makeAnthropicAnalyzeParams({ apiKey: "" }))).rejects.toThrow("apiKey required");
  });

  it("geminiAnalyzePdf requires apiKey", async () => {
    const { geminiAnalyzePdf } = await import("./pdf-native-providers.js");
    await expect(geminiAnalyzePdf(makeGeminiAnalyzeParams({ apiKey: "" }))).rejects.toThrow("apiKey required");
  });

  it("geminiAnalyzePdf does not duplicate /v1beta when baseUrl already includes it", async () => {
    const { geminiAnalyzePdf } = await import("./pdf-native-providers.js");
    const fetchMock = mockFetchResponse({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: "ok" }] } }],
      }),
    });

    await geminiAnalyzePdf(
      makeGeminiAnalyzeParams({
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      }),
    );

    const [url] = fetchMock.mock.calls[0];
    expect(url).toContain("/v1beta/models/");
    expect(url).not.toContain("/v1beta/v1beta");
  });
});

// ---------------------------------------------------------------------------
// PDF tool helpers
// ---------------------------------------------------------------------------

describe("pdf-tool.helpers", () => {
  it("resolvePdfToolMaxTokens respects model limit", () => {
    expect(resolvePdfToolMaxTokens(2048, 4096)).toBe(2048);
    expect(resolvePdfToolMaxTokens(8192, 4096)).toBe(4096);
    expect(resolvePdfToolMaxTokens(undefined, 4096)).toBe(4096);
  });

  it("coercePdfAssistantText returns trimmed text", () => {
    const text = coercePdfAssistantText({
      provider: "anthropic",
      model: "claude-opus-4-6",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "  summary  " }],
      } as never,
    });
    expect(text).toBe("summary");
  });

  it("coercePdfAssistantText throws clear error for failed model output", () => {
    expect(() =>
      coercePdfAssistantText({
        provider: "google",
        model: "gemini-2.5-pro",
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: "bad request",
          content: [],
        } as never,
      }),
    ).toThrow("PDF model failed (google/gemini-2.5-pro): bad request");
  });
});

// ---------------------------------------------------------------------------
// Model catalog document support
// ---------------------------------------------------------------------------

describe("model catalog document support", () => {
  it("modelSupportsDocument returns true when input includes document", async () => {
    const { modelSupportsDocument } = await import("../model-catalog.js");
    expect(
      modelSupportsDocument({
        id: "test",
        name: "test",
        provider: "test",
        input: ["text", "document"],
      }),
    ).toBe(true);
  });

  it("modelSupportsDocument returns false when input lacks document", async () => {
    const { modelSupportsDocument } = await import("../model-catalog.js");
    expect(
      modelSupportsDocument({
        id: "test",
        name: "test",
        provider: "test",
        input: ["text", "image"],
      }),
    ).toBe(false);
  });

  it("modelSupportsDocument returns false for undefined entry", async () => {
    const { modelSupportsDocument } = await import("../model-catalog.js");
    expect(modelSupportsDocument(undefined)).toBe(false);
  });
});

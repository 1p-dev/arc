import type { Context } from "@earendil-works/pi-ai";
import { Type } from "@sinclair/typebox";
import type { PlayerOneConfig } from "../../config/config.js";
import { extractPdfContent, type PdfExtractedContent } from "../../media/pdf-extract.js";
import { loadWebMediaRaw } from "../../media/web-media.js";
import { resolveWorkspaceRelativeMediaPath } from "../../media/workspace-relative-path.js";
import { resolveUserPath } from "../../utils.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import { reportMediaReadMessage, reportMediaReadUsage } from "../media-read-usage.js";
import { decideOneCallModel } from "../one-call-model.js";
import { complete } from "../pi-api-registry.js";
import { BEDROCK_CONVERSE_API } from "../pi-embedded-runner/bedrock-request-shape.js";
import { resolveOutboundTransport, withStreamRoutingKind } from "../providers/outbound-transport.js";
import { withStreamAuthProfileId } from "../providers/served-model-capture.js";
import { logKindRouteDecision } from "../routing/decision-log.js";
import { describeKindPoolLack, namedPoolKeepsKindOut } from "../routing/kind-pool-refusal.js";
import { sessionSandboxedOrUnknown } from "../sandbox/runtime-status.js";
import { prepareModelForSimpleCompletion } from "../simple-completion-transport.js";
import type { ImageModelConfig } from "./image-tool.helpers.js";
import {
  applyImageModelConfigDefaults,
  buildLocalMediaPathErrorResult,
  describeMediaToolLocalRoots,
  buildTextToolResult,
  createProtectedMediaSourceReadFile,
  resolveModelFromRegistry,
  resolveMediaToolLocalRoots,
  allowedRowsOf,
  resolveModelRuntimeAuth,
  resolvePromptAndModelOverride,
} from "./media-tool-shared.js";
import { pdfReadingKindOrder } from "./pdf-kind.js";
import { anthropicAnalyzePdf, geminiAnalyzePdf } from "./pdf-native-providers.js";
import {
  coercePdfAssistantText,
  parsePageRange,
  providerSupportsNativePdf,
  resolvePdfToolMaxTokens,
} from "./pdf-tool.helpers.js";
import {
  discoverAuthStorage,
  discoverModels,
  ensurePlayerOneModelsJson,
  resolveSandboxedBridgeMediaPath,
  runWithImageModelFallback,
  type AnyAgentTool,
  type SandboxedBridgeMediaPathConfig,
  type SandboxFsBridge,
  type ToolFsPolicy,
} from "./tool-runtime.helpers.js";

const DEFAULT_PROMPT = "Analyze this PDF document.";
const DEFAULT_MAX_PDFS = 10;
/**
 * Per-PDF ceiling, in MB of raw file bytes.
 *
 * The binding constraint is the provider request limit, not our own: Anthropic
 * accepts 32 MB per request, and a PDF is base64-encoded into it, so raw bytes
 * inflate by ~4/3 on the wire. 20 MB raw is ~27 MB encoded, which leaves room
 * for the prompt and the rest of the request while roughly doubling the old
 * 10 MB allowance. Real-world PDFs (scanned contracts, reports with figures)
 * routinely exceed 10 MB, and refusing them is worse than the memory cost.
 *
 * Peak memory is this times DEFAULT_MAX_PDFS, since each PDF is read whole and
 * then encoded -- raise the two together deliberately, not independently.
 */
const DEFAULT_MAX_BYTES_MB = 20;
const DEFAULT_MAX_PAGES = 20;

const PDF_MIN_TEXT_CHARS = 200;
const PDF_MAX_PIXELS = 4_000_000;

// ---------------------------------------------------------------------------
// Model resolution (mirrors image tool pattern)
// ---------------------------------------------------------------------------

/**
 * The models a PDF is read with: the Reading PDFs list's candidates, in its
 * order (pdf-kind.ts), the one order for the kind. Null when no row can read
 * one now. Asked when the tool is built, so it is offered only where a PDF can
 * be read, and again at every call, so a change on the page applies at once.
 */
export function resolvePdfModelConfigForTool(params: {
  cfg?: PlayerOneConfig;
  agentDir: string;
}): ImageModelConfig | null {
  const order = pdfReadingKindOrder({
    cfg: params.cfg ?? {},
    agentDir: params.agentDir,
  });
  logKindRouteDecision("pdf-reading", order);
  const [primary, ...fallbacks] = order.candidates.map((row) => row.key);
  return primary ? { primary, ...(fallbacks.length > 0 ? { fallbacks } : {}) } : null;
}

// ---------------------------------------------------------------------------
// Build context for extraction fallback path
// ---------------------------------------------------------------------------

function buildPdfExtractionContext(prompt: string, extractions: PdfExtractedContent[]): Context {
  const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];

  // Add extracted text and images
  for (let i = 0; i < extractions.length; i++) {
    const extraction = extractions[i];
    if (extraction.text.trim()) {
      const label = extractions.length > 1 ? `[PDF ${i + 1} text]\n` : "[PDF text]\n";
      content.push({ type: "text", text: label + extraction.text });
    }
    for (const img of extraction.images) {
      content.push({ type: "image", data: img.data, mimeType: img.mimeType });
    }
  }

  // Add the user prompt
  content.push({ type: "text", text: prompt });

  return {
    messages: [{ role: "user", content, timestamp: Date.now() }],
  };
}

// ---------------------------------------------------------------------------
// Run PDF prompt with model fallback
// ---------------------------------------------------------------------------

type PdfSandboxConfig = {
  root: string;
  bridge: SandboxFsBridge;
};

async function runPdfPrompt(params: {
  cfg?: PlayerOneConfig;
  agentDir: string;
  /** The calling session is sandboxed: the sentences that name resting accounts name their stand-ins. */
  sandboxed?: boolean;
  /** The list's models, or none when the call names its model: a named model has nothing behind it. */
  pdfModelConfig: ImageModelConfig;
  modelOverride?: string;
  prompt: string;
  pdfBuffers: Array<{ base64: string; filename: string }>;
  pageNumbers?: number[];
  getExtractions: () => Promise<PdfExtractedContent[]>;
  sessionKey?: string;
}): Promise<{
  text: string;
  provider: string;
  model: string;
  native: boolean;
  attempts: Array<{ provider: string; model: string; error: string }>;
}> {
  const effectiveCfg = applyImageModelConfigDefaults(params.cfg, params.pdfModelConfig);

  await ensurePlayerOneModelsJson(effectiveCfg, params.agentDir);
  const authStorage = discoverAuthStorage(params.agentDir);
  const modelRegistry = await discoverModels(authStorage, params.agentDir);

  let extractionCache: PdfExtractedContent[] | null = null;
  const getExtractions = async (): Promise<PdfExtractedContent[]> => {
    if (!extractionCache) {
      extractionCache = await params.getExtractions();
    }
    return extractionCache;
  };

  const result = await runWithImageModelFallback({
    cfg: effectiveCfg,
    modelOverride: params.modelOverride,
    agentDir: params.agentDir,
    // The kind the key pick below names, so the walk counts and reports against the account it runs on.
    kind: "pdf-reading",
    ...(params.sandboxed ? { sandboxed: true } : {}),
    // The model the call named, and one the operator allowed, are chosen on purpose; the list's other rows never run
    // on a key kept out of reading PDFs.
    onPurpose: allowedRowsOf(pdfReadingKindOrder({ cfg: params.cfg ?? {}, agentDir: params.agentDir })),
    listNow: () =>
      pdfReadingKindOrder({ cfg: params.cfg ?? {}, agentDir: params.agentDir }).candidates.map((row) => row.key),
    run: async (provider, modelId, attempt) => {
      const resolvedModel = resolveModelFromRegistry({ modelRegistry, provider, modelId });
      // Amazon Bedrock goes through the shaped simple-completion route, as
      // every other one-shot call does: the request is pinned to its key's
      // region and shaped from the catalogue row (bedrock-request-shape.ts).
      const model =
        resolvedModel.api === BEDROCK_CONVERSE_API
          ? prepareModelForSimpleCompletion({ model: resolvedModel, cfg: effectiveCfg })
          : resolvedModel;
      const { apiKey, profileId } = await resolveModelRuntimeAuth({
        model,
        cfg: effectiveCfg,
        agentDir: params.agentDir,
        authStorage,
        kind: "pdf-reading",
        onPurpose: attempt.onPurpose,
        allowed: attempt.allowed === true,
      });
      const read = {
        purpose: "reading PDFs" as const,
        model,
        agentDir: params.agentDir,
        ...(profileId ? { profileId } : {}),
        ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
      };

      if (providerSupportsNativePdf(provider)) {
        if (params.pageNumbers && params.pageNumbers.length > 0) {
          throw new Error(
            `pages is not supported with native PDF providers (${provider}/${modelId}). Remove pages, or use a non-native model for page filtering.`,
          );
        }

        const pdfs = params.pdfBuffers.map((p) => ({
          base64: p.base64,
          filename: p.filename,
        }));

        if (!apiKey) {
          throw new Error(`No API key resolved for native PDF provider ${provider}.`);
        }
        const pdfAuthStore = profileId
          ? ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false })
          : undefined;
        const pdfTransport = resolveOutboundTransport(
          pdfAuthStore,
          profileId,
          `${provider}/${modelId}`,
          "pdf-reading",
          {
            api: provider === "anthropic" ? "anthropic-messages" : "google-generative-ai",
            clientToken: apiKey, // secret-scan-ok: resolved runtime credential
            cfg: params.cfg,
          },
        );
        if (!pdfTransport.ok) {
          throw new Error(pdfTransport.message);
        }
        if (provider === "anthropic") {
          const text = await anthropicAnalyzePdf({
            apiKey: pdfTransport.mode === "virtual" ? pdfTransport.token : apiKey, // secret-scan-ok: runtime credential
            modelId: pdfTransport.mode === "virtual" ? pdfTransport.wireModelId : modelId,
            prompt: params.prompt,
            pdfs,
            onUsage: (usage) => reportMediaReadUsage(read, usage),
            maxTokens: resolvePdfToolMaxTokens(model.maxTokens),
            baseUrl: pdfTransport.mode === "virtual" ? pdfTransport.baseUrl : model.baseUrl,
            ...(pdfTransport.mode === "virtual" ? { fetchFn: pdfTransport.fetch, virtualTransport: true } : {}),
          });
          return { text, provider, model: modelId, native: true };
        }

        if (provider === "google") {
          const text = await geminiAnalyzePdf({
            apiKey: pdfTransport.mode === "virtual" ? pdfTransport.token : apiKey, // secret-scan-ok: runtime credential
            modelId: pdfTransport.mode === "virtual" ? pdfTransport.wireModelId : modelId,
            prompt: params.prompt,
            pdfs,
            onUsage: (usage) => reportMediaReadUsage(read, usage),
            baseUrl: pdfTransport.mode === "virtual" ? pdfTransport.baseUrl : model.baseUrl,
            ...(pdfTransport.mode === "virtual" ? { fetchFn: pdfTransport.fetch, virtualTransport: true } : {}),
          });
          return { text, provider, model: modelId, native: true };
        }
      }

      const completeOptions = withStreamRoutingKind(
        withStreamAuthProfileId(
          {
            apiKey,
            maxTokens: resolvePdfToolMaxTokens(model.maxTokens),
          },
          profileId,
        ),
        "pdf-reading",
      );

      const extractions = await getExtractions();
      const hasImages = extractions.some((e) => e.images.length > 0);
      if (hasImages && !model.input?.includes("image")) {
        const hasText = extractions.some((e) => e.text.trim().length > 0);
        if (!hasText) {
          throw new Error(`Model ${provider}/${modelId} does not support images and PDF has no extractable text.`);
        }
        const textOnlyExtractions: PdfExtractedContent[] = extractions.map((e) => ({
          text: e.text,
          images: [],
        }));
        const context = buildPdfExtractionContext(params.prompt, textOnlyExtractions);
        const message = await complete(model, context, completeOptions);
        reportMediaReadMessage(read, message);
        const text = coercePdfAssistantText({ message, provider, model: modelId });
        return { text, provider, model: modelId, native: false };
      }

      const context = buildPdfExtractionContext(params.prompt, extractions);
      const message = await complete(model, context, completeOptions);
      reportMediaReadMessage(read, message);
      const text = coercePdfAssistantText({ message, provider, model: modelId });
      return { text, provider, model: modelId, native: false };
    },
  });

  return {
    text: result.result.text,
    provider: result.result.provider,
    model: result.result.model,
    native: result.result.native,
    attempts: result.attempts.map((a) => ({
      provider: a.provider,
      model: a.model,
      error: a.error,
    })),
  };
}

// ---------------------------------------------------------------------------
// PDF tool factory
// ---------------------------------------------------------------------------

export function createPdfTool(options?: {
  config?: PlayerOneConfig;
  agentDir?: string;
  workspaceDir?: string;
  sandbox?: PdfSandboxConfig;
  fsPolicy?: ToolFsPolicy;
  /** The session whose generated media this tool must be able to read back. */
  sessionKey?: string;
  agentId?: string;
  /** The run calling, so the one-call gate can read the operator's words in it (agents/one-call-model.ts). */
  runId?: string;
}): AnyAgentTool | null {
  const agentDir = options?.agentDir?.trim();
  if (!agentDir) {
    return null;
  }
  // Offered only where a row of the Reading PDFs list can serve now; the list is asked again at each call. When the
  // chat's own account pool is why none can, it stays, so a call says why and how to fix that.
  if (
    !resolvePdfModelConfigForTool({ cfg: options?.config, agentDir }) &&
    !namedPoolKeepsKindOut("pdf-reading", agentDir)
  ) {
    return null;
  }

  const maxBytesMbDefault = (options?.config?.agents?.defaults as Record<string, unknown> | undefined)?.pdfMaxBytesMb;
  const maxPagesDefault = (options?.config?.agents?.defaults as Record<string, unknown> | undefined)?.pdfMaxPages;
  const configuredMaxBytesMb =
    typeof maxBytesMbDefault === "number" && Number.isFinite(maxBytesMbDefault)
      ? maxBytesMbDefault
      : DEFAULT_MAX_BYTES_MB;
  const configuredMaxPages =
    typeof maxPagesDefault === "number" && Number.isFinite(maxPagesDefault)
      ? Math.floor(maxPagesDefault)
      : DEFAULT_MAX_PAGES;

  const localRoots = resolveMediaToolLocalRoots(options?.workspaceDir, {
    workspaceOnly: options?.fsPolicy?.workspaceOnly === true,
    sessionKey: options?.sessionKey,
    agentId: options?.agentId,
    config: options?.config,
    sandboxed: Boolean(options?.sandbox),
  });

  const description =
    "Analyze one or more PDF documents with a model. Supports native PDF analysis for Anthropic and Google models, with text/image extraction fallback for other providers. Use pdf for a single path/URL, or pdfs for multiple (up to 10). Provide a prompt describing what to analyze." +
    ` ${describeMediaToolLocalRoots(localRoots)}`;

  return {
    label: "PDF",
    name: "pdf",
    description,
    parameters: Type.Object({
      prompt: Type.Optional(Type.String()),
      pdf: Type.Optional(Type.String({ description: "Single PDF path or URL." })),
      pdfs: Type.Optional(
        Type.Array(Type.String(), {
          description: "Multiple PDF paths or URLs (up to 10).",
        }),
      ),
      pages: Type.Optional(
        Type.String({
          description: 'Page range to process, e.g. "1-5", "1,3,5-7". Defaults to all pages.',
        }),
      ),
      model: Type.Optional(Type.String()),
      maxBytesMb: Type.Optional(Type.Number()),
    }),
    execute: async (_toolCallId, args) => {
      const record = args && typeof args === "object" ? (args as Record<string, unknown>) : {};

      // MARK: - Normalize pdf + pdfs input
      const pdfCandidates: string[] = [];
      if (typeof record.pdf === "string") {
        pdfCandidates.push(record.pdf);
      }
      if (Array.isArray(record.pdfs)) {
        pdfCandidates.push(...record.pdfs.filter((v): v is string => typeof v === "string"));
      }

      const seenPdfs = new Set<string>();
      const pdfInputs: string[] = [];
      for (const candidate of pdfCandidates) {
        const trimmed = candidate.trim();
        if (!trimmed || seenPdfs.has(trimmed)) {
          continue;
        }
        seenPdfs.add(trimmed);
        pdfInputs.push(trimmed);
      }
      if (pdfInputs.length === 0) {
        throw new Error("pdf required: provide a path or URL to a PDF document");
      }

      // Enforce max PDFs cap
      if (pdfInputs.length > DEFAULT_MAX_PDFS) {
        return {
          content: [
            {
              type: "text",
              text: `Too many PDFs: ${pdfInputs.length} provided, maximum is ${DEFAULT_MAX_PDFS}. Please reduce the number.`,
            },
          ],
          details: { error: "too_many_pdfs", count: pdfInputs.length, max: DEFAULT_MAX_PDFS },
        };
      }

      // A check that cannot tell reads as sandboxed (`sessionSandboxedOrUnknown`).
      const sandboxed =
        Boolean(options?.sandbox) ||
        (options?.sessionKey
          ? sessionSandboxedOrUnknown({ cfg: options.config, sessionKey: options.sessionKey })
          : false);
      const { prompt: promptRaw, modelOverride } = resolvePromptAndModelOverride(record, DEFAULT_PROMPT);
      // A model the agent names for this call goes through the one-call gate (agents/one-call-model.ts).
      const gate = modelOverride
        ? await decideOneCallModel({
            kind: "pdf-reading",
            named: modelOverride,
            order: pdfReadingKindOrder({ cfg: options?.config ?? {}, agentDir }),
            caller: { cfg: options?.config, sessionKey: options?.sessionKey, runId: options?.runId },
            ...(sandboxed ? { sandboxed: true } : {}),
          })
        : undefined;
      if (gate && !gate.go) {
        throw new Error(gate.message);
      }
      const maxBytesMbRaw = typeof record.maxBytesMb === "number" ? record.maxBytesMb : undefined;
      const maxBytesMb =
        typeof maxBytesMbRaw === "number" && Number.isFinite(maxBytesMbRaw) && maxBytesMbRaw > 0
          ? maxBytesMbRaw
          : configuredMaxBytesMb;
      const maxBytes = Math.floor(maxBytesMb * 1024 * 1024);

      // Parse page range
      const pagesRaw = typeof record.pages === "string" && record.pages.trim() ? record.pages.trim() : undefined;

      const sandboxConfig: SandboxedBridgeMediaPathConfig | null =
        options?.sandbox && options.sandbox.root.trim()
          ? {
              root: options.sandbox.root.trim(),
              bridge: options.sandbox.bridge,
              workspaceOnly: options.fsPolicy?.workspaceOnly === true,
            }
          : null;
      const readSourceFile = createProtectedMediaSourceReadFile({
        localRoots,
        agentDir,
        sandbox: sandboxConfig,
        maxBytes,
      });

      // MARK: - Load each PDF
      const loadedPdfs: Array<{
        base64: string;
        buffer: Buffer;
        filename: string;
        resolvedPath: string;
        rewrittenFrom?: string;
      }> = [];

      for (const pdfRaw of pdfInputs) {
        const trimmed = pdfRaw.trim();
        const isHttpUrl = /^https?:\/\//i.test(trimmed);
        const isFileUrl = /^file:/i.test(trimmed);
        const isDataUrl = /^data:/i.test(trimmed);
        const looksLikeWindowsDrive = /^[a-zA-Z]:[\\/]/.test(trimmed);
        const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed);

        if (hasScheme && !looksLikeWindowsDrive && !isFileUrl && !isHttpUrl && !isDataUrl) {
          return {
            content: [
              {
                type: "text",
                text: `Unsupported PDF reference: ${pdfRaw}. Use a file path, file:// URL, or http(s) URL.`,
              },
            ],
            details: { error: "unsupported_pdf_reference", pdf: pdfRaw },
          };
        }

        if (sandboxConfig && isHttpUrl) {
          throw new Error("Sandboxed PDF tool does not allow remote URLs.");
        }

        const resolvedPdf = (() => {
          if (sandboxConfig) {
            return trimmed;
          }
          if (trimmed.startsWith("~")) {
            return resolveUserPath(trimmed);
          }
          return resolveWorkspaceRelativeMediaPath(trimmed, options?.workspaceDir);
        })();

        const resolvedPathInfo: { resolved: string; rewrittenFrom?: string } = sandboxConfig
          ? await resolveSandboxedBridgeMediaPath({
              sandbox: sandboxConfig,
              mediaPath: resolvedPdf,
              inboundFallbackDir: "media/inbound",
            })
          : {
              resolved: resolvedPdf.startsWith("file://") ? resolvedPdf.slice("file://".length) : resolvedPdf,
            };

        let media: Awaited<ReturnType<typeof loadWebMediaRaw>>;
        try {
          media = sandboxConfig
            ? await loadWebMediaRaw(resolvedPathInfo.resolved, {
                maxBytes,
                sandboxValidated: true,
                readFile: readSourceFile,
              })
            : await loadWebMediaRaw(resolvedPathInfo.resolved, {
                maxBytes,
                localRoots,
                readFile: readSourceFile,
              });
        } catch (error) {
          const pathError = buildLocalMediaPathErrorResult({
            error,
            mediaType: "PDF",
            reference: pdfRaw,
            localRoots,
            workspaceDir: options?.workspaceDir,
          });
          if (pathError) {
            return pathError;
          }
          throw error;
        }

        if (media.kind !== "document") {
          // Check MIME type more specifically
          const ct = (media.contentType ?? "").toLowerCase();
          if (!ct.includes("pdf") && !ct.includes("application/pdf")) {
            throw new Error(`Expected PDF but got ${media.contentType ?? media.kind}: ${pdfRaw}`);
          }
        }

        const base64 = media.buffer.toString("base64");
        const filename =
          media.fileName ??
          (isHttpUrl ? (new URL(trimmed).pathname.split("/").pop() ?? "document.pdf") : "document.pdf");

        loadedPdfs.push({
          base64,
          buffer: media.buffer,
          filename,
          resolvedPath: resolvedPathInfo.resolved,
          ...(resolvedPathInfo.rewrittenFrom ? { rewrittenFrom: resolvedPathInfo.rewrittenFrom } : {}),
        });
      }

      const pageNumbers = pagesRaw ? parsePageRange(pagesRaw, configuredMaxPages) : undefined;

      const getExtractions = async (): Promise<PdfExtractedContent[]> => {
        const extractedAll: PdfExtractedContent[] = [];
        for (const pdf of loadedPdfs) {
          const extracted = await extractPdfContent({
            buffer: pdf.buffer,
            maxPages: configuredMaxPages,
            maxPixels: PDF_MAX_PIXELS,
            minTextChars: PDF_MIN_TEXT_CHARS,
            pageNumbers,
          });
          extractedAll.push(extracted);
        }
        return extractedAll;
      };

      // A model the call names is the only one tried. Otherwise the list, as it is now.
      const pdfModelConfig = modelOverride ? {} : resolvePdfModelConfigForTool({ cfg: options?.config, agentDir });
      if (!pdfModelConfig) {
        throw new Error(
          describeKindPoolLack("pdf-reading", { agentDir }) ??
            "No model can read a PDF now: no row of the PDFs list (Routing & Models → Other Uses → Vision & PDFs) can serve. Connect a provider on the Accounts page, or name a model.",
        );
      }
      const result = await runPdfPrompt({
        cfg: options?.config,
        agentDir,
        sandboxed,
        pdfModelConfig,
        modelOverride,
        prompt: promptRaw,
        pdfBuffers: loadedPdfs.map((p) => ({ base64: p.base64, filename: p.filename })),
        pageNumbers,
        getExtractions,
        ...(options?.sessionKey ? { sessionKey: options.sessionKey } : {}),
      });

      const pdfDetails =
        loadedPdfs.length === 1
          ? {
              pdf: loadedPdfs[0].resolvedPath,
              ...(loadedPdfs[0].rewrittenFrom ? { rewrittenFrom: loadedPdfs[0].rewrittenFrom } : {}),
            }
          : {
              pdfs: loadedPdfs.map((p) => ({
                pdf: p.resolvedPath,
                ...(p.rewrittenFrom ? { rewrittenFrom: p.rewrittenFrom } : {}),
              })),
            };

      return buildTextToolResult(result, {
        native: result.native,
        ...pdfDetails,
        ...(gate?.go && gate.warning ? { warning: gate.warning } : {}),
      });
    },
  };
}

import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hasAvailableAuthForProvider } from "../agents/model-auth.js";
import { findModelInCatalog, loadModelCatalog, modelSupportsVision } from "../agents/model-catalog.js";
import { modelKey } from "../agents/model-key.js";
import { recordModelRefusal } from "../agents/model-refusal.js";
import { providerAccessStatus } from "../agents/providers/provider-access.js";
import { logKindRouteDecision } from "../agents/routing/decision-log.js";
import { type KindStoredLists, turnedOffRefusal } from "../agents/routing/kind-resolver.js";
import { isTurnedOffForKind, productionKindSources, splitKindKey } from "../agents/routing/kind-sources.js";
import type { MsgContext } from "../auto-reply/templating.js";
import { curatedDispatchModelId, curatedKindDispatchId } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { MediaUnderstandingConfig, MediaUnderstandingModelConfig } from "../config/types.tools.js";
import { logVerbose, shouldLogVerbose } from "../globals.js";
import { mergeInboundPathRoots, resolveIMessageAttachmentRoots } from "../media/inbound-path-policy.js";
import { getDefaultMediaLocalRoots } from "../media/local-roots.js";
import {
  MediaAttachmentCache,
  type MediaAttachmentCacheOptions,
  normalizeAttachments,
  selectAttachments,
} from "./attachments.js";
import { defaultMediaModelFor } from "./defaults.js";
import { isMediaUnderstandingSkipError } from "./errors.js";
import { fileExists } from "./fs.js";
import { type MediaListKind, mediaKindOrder } from "./media-kind.js";
import { buildMediaUnderstandingRegistry, normalizeMediaProviderId } from "./provider-registry.js";
import { resolveConfiguredEntries, resolveScopeDecision } from "./resolve.js";
import { buildModelDecision, formatDecisionSummary, runCliEntry, runProviderEntry } from "./runner.entries.js";
import { noteTranscriptionOutcome } from "./transcription-pool-notice.js";
import type {
  MediaAttachment,
  MediaUnderstandingCapability,
  MediaUnderstandingDecision,
  MediaUnderstandingModelDecision,
  MediaUnderstandingOutput,
  MediaUnderstandingProvider,
} from "./types.js";

export type ActiveMediaModel = {
  provider: string;
  model?: string;
};

type ProviderRegistry = Map<string, MediaUnderstandingProvider>;

export type RunCapabilityResult = {
  outputs: MediaUnderstandingOutput[];
  decision: MediaUnderstandingDecision;
};

export function buildProviderRegistry(
  overrides?: Record<string, MediaUnderstandingProvider>,
  cfg?: PlayerOneConfig,
): ProviderRegistry {
  return buildMediaUnderstandingRegistry(overrides, cfg);
}

export function normalizeMediaAttachments(ctx: MsgContext): MediaAttachment[] {
  return normalizeAttachments(ctx);
}

export function resolveMediaAttachmentLocalRoots(params: { cfg: PlayerOneConfig; ctx: MsgContext }): readonly string[] {
  return mergeInboundPathRoots(
    getDefaultMediaLocalRoots(),
    resolveIMessageAttachmentRoots({
      cfg: params.cfg,
      accountId: params.ctx.AccountId,
    }),
  );
}

export function createMediaAttachmentCache(
  attachments: MediaAttachment[],
  options?: MediaAttachmentCacheOptions,
): MediaAttachmentCache {
  return new MediaAttachmentCache(attachments, options);
}

const binaryCache = new Map<string, Promise<string | null>>();

export function clearMediaUnderstandingBinaryCacheForTests(): void {
  binaryCache.clear();
}

function expandHomeDir(value: string): string {
  if (!value.startsWith("~")) {
    return value;
  }
  const home = os.homedir();
  if (value === "~") {
    return home;
  }
  if (value.startsWith("~/")) {
    return path.join(home, value.slice(2));
  }
  return value;
}

function hasPathSeparator(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

function candidateBinaryNames(name: string): string[] {
  if (process.platform !== "win32") {
    return [name];
  }
  const ext = path.extname(name);
  if (ext) {
    return [name];
  }
  const pathext = (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => (item.startsWith(".") ? item : `.${item}`));
  const unique = Array.from(new Set(pathext));
  return [name, ...unique.map((item) => `${name}${item}`)];
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      return false;
    }
    if (process.platform === "win32") {
      return true;
    }
    await fs.access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findBinary(name: string): Promise<string | null> {
  const cached = binaryCache.get(name);
  if (cached) {
    return cached;
  }
  const resolved = (async () => {
    const direct = expandHomeDir(name.trim());
    if (direct && hasPathSeparator(direct)) {
      for (const candidate of candidateBinaryNames(direct)) {
        if (await isExecutable(candidate)) {
          return candidate;
        }
      }
    }

    const searchName = name.trim();
    if (!searchName) {
      return null;
    }
    const pathEntries = (process.env.PATH ?? "").split(path.delimiter);
    const candidates = candidateBinaryNames(searchName);
    for (const entryRaw of pathEntries) {
      const entry = expandHomeDir(entryRaw.trim().replace(/^"(.*)"$/, "$1"));
      if (!entry) {
        continue;
      }
      for (const candidate of candidates) {
        const fullPath = path.join(entry, candidate);
        if (await isExecutable(fullPath)) {
          return fullPath;
        }
      }
    }

    return null;
  })();
  binaryCache.set(name, resolved);
  return resolved;
}

async function hasBinary(name: string): Promise<boolean> {
  return Boolean(await findBinary(name));
}

async function resolveLocalWhisperCppEntry(): Promise<MediaUnderstandingModelConfig | null> {
  if (!(await hasBinary("whisper-cli"))) {
    return null;
  }
  const envModel = process.env.WHISPER_CPP_MODEL?.trim();
  const defaultModel = "/opt/homebrew/share/whisper-cpp/for-tests-ggml-tiny.bin";
  const modelPath = envModel && (await fileExists(envModel)) ? envModel : defaultModel;
  if (!(await fileExists(modelPath))) {
    return null;
  }
  return {
    type: "cli",
    command: "whisper-cli",
    args: ["-m", modelPath, "-otxt", "-of", "{{OutputBase}}", "-np", "-nt", "{{MediaPath}}"],
  };
}

async function resolveLocalWhisperEntry(): Promise<MediaUnderstandingModelConfig | null> {
  if (!(await hasBinary("whisper"))) {
    return null;
  }
  return {
    type: "cli",
    command: "whisper",
    args: [
      "--model",
      "turbo",
      "--output_format",
      "txt",
      "--output_dir",
      "{{OutputDir}}",
      "--verbose",
      "False",
      "{{MediaPath}}",
    ],
  };
}

async function resolveSherpaOnnxEntry(): Promise<MediaUnderstandingModelConfig | null> {
  if (!(await hasBinary("sherpa-onnx-offline"))) {
    return null;
  }
  const modelDir = process.env.SHERPA_ONNX_MODEL_DIR?.trim();
  if (!modelDir) {
    return null;
  }
  const tokens = path.join(modelDir, "tokens.txt");
  const encoder = path.join(modelDir, "encoder.onnx");
  const decoder = path.join(modelDir, "decoder.onnx");
  const joiner = path.join(modelDir, "joiner.onnx");
  if (!(await fileExists(tokens))) {
    return null;
  }
  if (!(await fileExists(encoder))) {
    return null;
  }
  if (!(await fileExists(decoder))) {
    return null;
  }
  if (!(await fileExists(joiner))) {
    return null;
  }
  return {
    type: "cli",
    command: "sherpa-onnx-offline",
    args: [`--tokens=${tokens}`, `--encoder=${encoder}`, `--decoder=${decoder}`, `--joiner=${joiner}`, "{{MediaPath}}"],
  };
}

async function resolveLocalAudioEntry(): Promise<MediaUnderstandingModelConfig | null> {
  const sherpa = await resolveSherpaOnnxEntry();
  if (sherpa) {
    return sherpa;
  }
  const whisperCpp = await resolveLocalWhisperCppEntry();
  if (whisperCpp) {
    return whisperCpp;
  }
  return await resolveLocalWhisperEntry();
}

/**
 * Whether `providerId` can run this media job now. Audio and video call the
 * provider's API on its connection, so the provider access seam decides, as it
 * will when the call is made (provider-connection.ts). Image description runs
 * on a chat model through chat's own dispatch (image.ts), so chat's account
 * check decides there.
 */
async function canServeNow(params: {
  providerId: string;
  capability: MediaUnderstandingCapability;
  cfg: PlayerOneConfig;
  agentDir?: string;
}): Promise<boolean> {
  if (params.capability === "image") {
    return await hasAvailableAuthForProvider({
      provider: params.providerId,
      cfg: params.cfg,
      agentDir: params.agentDir,
    });
  }
  return providerAccessStatus({ provider: params.providerId, cfg: params.cfg, agentDir: params.agentDir }).ok;
}

/** The kind whose lists each capability reads (media-kind.ts). */
const MEDIA_KIND: Readonly<Record<MediaUnderstandingCapability, MediaListKind>> = {
  image: "image-description",
  video: "video-description",
  audio: "transcription",
};

/**
 * The entries the operator wrote whose model is turned off for the kind, each with the refusal its attempt carries.
 * They run first and on purpose, so they ask the kind's off switch as a model named on purpose does: an entry that
 * names no model stands for its provider's default row, and a superseded id for the ids it is sent as. A command-line
 * entry runs no row of a list.
 */
function turnedOffEntries(
  capability: MediaUnderstandingCapability,
  entries: readonly MediaUnderstandingModelConfig[],
): ReadonlyMap<MediaUnderstandingModelConfig, string> {
  const kind = MEDIA_KIND[capability];
  // The kind's switches, read once, and only when an entry asks.
  let stored: KindStoredLists | undefined;
  const sources = { stored: () => (stored ??= productionKindSources(kind).stored()) };
  const turnedOff = new Map<MediaUnderstandingModelConfig, string>();
  for (const entry of entries) {
    const provider = normalizeMediaProviderId(entry.provider ?? "");
    if ((entry.type ?? (entry.command ? "cli" : "provider")) === "cli" || !provider) {
      continue;
    }
    const model = entry.model?.trim() || defaultMediaModelFor(capability, provider);
    if (!model) {
      continue;
    }
    // As runProviderEntry sends it: the catalogue's current id, and for transcription that id's transcription row.
    const sent = curatedDispatchModelId(provider, model);
    const transcribed = capability === "audio" ? [curatedKindDispatchId("transcription", provider, sent)] : [];
    const keys = [model, sent, ...transcribed].map((id) => modelKey(provider, id));
    const key = keys.find((candidate) => isTurnedOffForKind(kind, candidate, sources));
    if (key) {
      turnedOff.set(entry, turnedOffRefusal(kind, key));
    }
  }
  return turnedOff;
}

/**
 * The entries a media job tries when no command-line entry is configured: the
 * kind's routable list in its order (media-kind.ts; the Image Models page's
 * Vision tab for images and video, Voice Models for audio), the first row that
 * can serve first, and the next when it fails. Nothing here orders providers,
 * and nothing joins the list from outside it: the chat model's own provider
 * and a command-line Gemini on this machine were tried behind it until 4.0.29,
 * a choice no list showed and no account's place judged (routing experience,
 * lane 3). The chat model's provider is a row of the list like any other.
 *
 * Audio tries a local transcriber first and alone, as before: audio that can be
 * transcribed on this machine does not leave it. The recording chain is the
 * list's, as the voice resolver answers it (`transcriptionChain`).
 */
/**
 * The list's entries, and those of them chosen on purpose: a row the operator allowed for the kind ("always"), which
 * an account kept out of the kind may serve. Every other entry the list chose by itself, and its account picks refuse
 * a kept-out account.
 */
type AutoEntries = {
  entries: MediaUnderstandingModelConfig[];
  onPurpose: ReadonlySet<MediaUnderstandingModelConfig>;
};

async function resolveAutoEntries(params: {
  cfg: PlayerOneConfig;
  agentDir?: string;
  providerRegistry: ProviderRegistry;
  capability: MediaUnderstandingCapability;
  /** The config's own entry that runs before these, for the voice resolver's answer: its provider or command. */
  configured?: string;
}): Promise<AutoEntries> {
  const { cfg, agentDir, providerRegistry, capability } = params;
  const onPurpose = new Set<MediaUnderstandingModelConfig>();
  if (capability === "audio") {
    // Who transcribes is the voice resolver's answer (voice/resolver/transcription.ts), logged once.
    const { transcriptionChain } = await import("../voice/resolver/transcription.js");
    const localAudio = await resolveLocalAudioEntry();
    if (localAudio) {
      transcriptionChain(cfg, { local: localAudio.command ?? "local" });
      return { entries: [localAudio], onPurpose };
    }
    const chain = transcriptionChain(cfg, params.configured ? { configured: params.configured } : {});
    const entries = chain.map((transcriber) => {
      const entry: MediaUnderstandingModelConfig = {
        type: "provider" as const,
        provider: transcriber.provider,
        ...(transcriber.model ? { model: transcriber.model } : {}),
      };
      if (transcriber.allowed) {
        onPurpose.add(entry);
      }
      return entry;
    });
    return { entries, onPurpose };
  }
  const order = mediaKindOrder(MEDIA_KIND[capability], {
    cfg,
    agentDir,
    registry: providerRegistry,
  });
  logKindRouteDecision(MEDIA_KIND[capability], order);
  const allowed = new Set(
    order.routable.filter((state) => state.decidedBy === "allowed").map((state) => state.row.key),
  );
  const entries: MediaUnderstandingModelConfig[] = [];
  for (const row of order.candidates) {
    const parts = splitKindKey(row.key);
    if (parts && (await canServeNow({ providerId: row.provider, capability, cfg, agentDir }))) {
      const entry: MediaUnderstandingModelConfig = { type: "provider", provider: parts.provider, model: parts.model };
      if (allowed.has(row.key)) {
        onPurpose.add(entry);
      }
      entries.push(entry);
    }
  }
  return { entries, onPurpose };
}

/**
 * The model that describes an image for a caller outside the runner (a
 * sticker): the first row of the Vision tab's Images list that can serve now.
 * Undefined when nothing can.
 */
export async function resolveAutoImageModel(params: {
  cfg: PlayerOneConfig;
  agentDir?: string;
  /** The Telegram sticker cache still names the chat model; the list alone decides (4.0.30 moves the cache). */
  activeModel?: ActiveMediaModel;
}): Promise<(ActiveMediaModel & { allowed?: true }) | null> {
  const providerRegistry = buildProviderRegistry(undefined, params.cfg);
  const auto = await resolveAutoEntries({
    cfg: params.cfg,
    agentDir: params.agentDir,
    providerRegistry,
    capability: "image",
  });
  const [first] = auto.entries;
  if (first?.type === "cli" || !first?.provider || !first.model) {
    return null;
  }
  // A row the operator allowed takes a kept-out account only if it cannot bill (the caller passes `allowed` on to the
  // description).
  return {
    provider: first.provider,
    model: first.model,
    ...(auto.onPurpose.has(first) ? { allowed: true as const } : {}),
  };
}

async function runAttachmentEntries(params: {
  capability: MediaUnderstandingCapability;
  cfg: PlayerOneConfig;
  ctx: MsgContext;
  attachmentIndex: number;
  agentDir?: string;
  providerRegistry: ProviderRegistry;
  cache: MediaAttachmentCache;
  entries: MediaUnderstandingModelConfig[];
  /** The entries chosen on purpose: the operator wrote them. */
  onPurposeEntries?: ReadonlySet<MediaUnderstandingModelConfig>;
  /** The list's rows the operator allowed for the kind: a kept-out account serves one only if it cannot bill. */
  allowedEntries?: ReadonlySet<MediaUnderstandingModelConfig>;
  /** The entries whose model is turned off for the kind, each with its refusal: skipped, never run. */
  turnedOff?: ReadonlyMap<MediaUnderstandingModelConfig, string>;
  /** The list's own entries read again: after a refusal, the refused model's provider leads with its next one. */
  listNow?: () => Promise<MediaUnderstandingModelConfig[]>;
  config?: MediaUnderstandingConfig;
}): Promise<{
  output: MediaUnderstandingOutput | null;
  attempts: MediaUnderstandingModelDecision[];
}> {
  const { capability } = params;
  const entries = [...params.entries];
  const attempts: MediaUnderstandingModelDecision[] = [];
  for (const entry of entries) {
    const entryType = entry.type ?? (entry.command ? "cli" : "provider");
    const refusal = params.turnedOff?.get(entry);
    if (refusal) {
      attempts.push(buildModelDecision({ entry, entryType, outcome: "skipped", reason: refusal }));
      continue;
    }
    try {
      const result =
        entryType === "cli"
          ? await runCliEntry({
              capability,
              entry,
              cfg: params.cfg,
              ctx: params.ctx,
              attachmentIndex: params.attachmentIndex,
              cache: params.cache,
              config: params.config,
            })
          : await runProviderEntry({
              capability,
              entry,
              cfg: params.cfg,
              ctx: params.ctx,
              attachmentIndex: params.attachmentIndex,
              cache: params.cache,
              agentDir: params.agentDir,
              providerRegistry: params.providerRegistry,
              config: params.config,
              onPurpose: params.onPurposeEntries?.has(entry) === true,
              allowed: params.allowedEntries?.has(entry) === true,
            });
      if (result) {
        const decision = buildModelDecision({ entry, entryType, outcome: "success" });
        if (result.provider) {
          decision.provider = result.provider;
        }
        if (result.model) {
          decision.model = result.model;
        }
        attempts.push(decision);
        return { output: result, attempts };
      }
      attempts.push(buildModelDecision({ entry, entryType, outcome: "skipped", reason: "empty output" }));
    } catch (err) {
      if (isMediaUnderstandingSkipError(err)) {
        attempts.push(
          buildModelDecision({
            entry,
            entryType,
            outcome: "skipped",
            reason: `${err.reason}: ${err.message}`,
          }),
        );
        if (shouldLogVerbose()) {
          logVerbose(`Skipping ${capability} model due to ${err.reason}: ${err.message}`);
        }
        continue;
      }
      attempts.push(
        buildModelDecision({
          entry,
          entryType,
          outcome: "failed",
          reason: String(err),
        }),
      );
      if (shouldLogVerbose()) {
        logVerbose(`${capability} understanding failed: ${String(err)}`);
      }
      // A refused model of the list is answered by its provider's next one, before any other provider. An entry the
      // operator wrote names its model.
      const { provider, model } = entry;
      if (
        params.listNow &&
        provider &&
        model &&
        !params.onPurposeEntries?.has(entry) &&
        recordModelRefusal({ provider, model, error: err, kind: "image-description" })
      ) {
        const at = entries.indexOf(entry);
        const same = (a: MediaUnderstandingModelConfig, b: MediaUnderstandingModelConfig) =>
          a.provider === b.provider && a.model === b.model;
        // The list as it reads now, so an order the operator wrote is kept.
        const next = (await params.listNow()).find(
          (listed) => !entries.slice(0, at + 1).some((tried) => same(tried, listed)),
        );
        if (next?.provider === provider) {
          const later = entries.findIndex((other, index) => index > at && same(other, next));
          entries.splice(at + 1, 0, later >= 0 ? entries.splice(later, 1)[0] : next);
        }
      }
    }
  }

  return { output: null, attempts };
}

/** The attempt never reached its provider: the connection could not serve it (`MediaUnderstandingSkipError`). */
function wasRefusedConnection(attempt: MediaUnderstandingModelDecision): boolean {
  return attempt.outcome === "skipped" && attempt.reason?.startsWith("no-connection:") === true;
}

export async function runCapability(params: {
  capability: MediaUnderstandingCapability;
  cfg: PlayerOneConfig;
  ctx: MsgContext;
  attachments: MediaAttachmentCache;
  media: MediaAttachment[];
  agentDir?: string;
  providerRegistry: ProviderRegistry;
  config?: MediaUnderstandingConfig;
  activeModel?: ActiveMediaModel;
}): Promise<RunCapabilityResult> {
  const { capability, cfg, ctx } = params;
  const config = params.config ?? cfg.tools?.media?.[capability];
  if (config?.enabled === false) {
    return {
      outputs: [],
      decision: { capability, outcome: "disabled", attachments: [] },
    };
  }

  const attachmentPolicy = config?.attachments;
  const selected = selectAttachments({
    capability,
    attachments: params.media,
    policy: attachmentPolicy,
  });
  if (selected.length === 0) {
    return {
      outputs: [],
      decision: { capability, outcome: "no-attachment", attachments: [] },
    };
  }

  const scopeDecision = resolveScopeDecision({ scope: config?.scope, ctx });
  if (scopeDecision === "deny") {
    if (shouldLogVerbose()) {
      logVerbose(`${capability} understanding disabled by scope policy.`);
    }
    return {
      outputs: [],
      decision: {
        capability,
        outcome: "scope-deny",
        attachments: selected.map((item) => ({ attachmentIndex: item.index, attempts: [] })),
      },
    };
  }

  // Skip image understanding when the primary model supports vision natively.
  // The image will be injected directly into the model context instead.
  const activeProvider = params.activeModel?.provider?.trim();
  if (capability === "image" && activeProvider) {
    const catalog = await loadModelCatalog({ config: cfg });
    const entry = findModelInCatalog(catalog, activeProvider, params.activeModel?.model ?? "");
    if (modelSupportsVision(entry)) {
      if (shouldLogVerbose()) {
        logVerbose("Skipping image understanding: primary model supports vision natively");
      }
      const model = params.activeModel?.model?.trim();
      const reason = "primary model supports vision natively";
      return {
        outputs: [],
        decision: {
          capability,
          outcome: "skipped",
          attachments: selected.map((item) => {
            const attempt = {
              type: "provider" as const,
              provider: activeProvider,
              model: model || undefined,
              outcome: "skipped" as const,
              reason,
            };
            return {
              attachmentIndex: item.index,
              attempts: [attempt],
              chosen: attempt,
            };
          }),
        },
      };
    }
  }

  // Entries the operator wrote with settings of their own (a command, a pinned account, a language) run first, as
  // they always did; the provider rows are the kind's list (resolveAutoEntries), which holds what the plain
  // provider entries named (gateway/kind-lists-seed.ts).
  const configured = resolveConfiguredEntries({ cfg, capability, config, providerRegistry: params.providerRegistry });
  // An entry whose model the operator turned off for the kind is skipped, saying why, and stands for nothing below.
  const turnedOff = configured.length > 0 ? turnedOffEntries(capability, configured) : undefined;
  const running = configured.filter((entry) => !turnedOff?.has(entry));
  const entryKey = (entry: MediaUnderstandingModelConfig): string =>
    entry.type === "cli" || entry.command
      ? `cli:${entry.command ?? ""}`
      : `${normalizeMediaProviderId(entry.provider ?? "")}/${entry.model?.trim() ?? ""}`;
  const configuredKeys = new Set(running.map(entryKey));
  // An entry that names no model stands for its provider's default row: the provider's rows are not tried again.
  const configuredProviders = new Set(
    running
      .filter((entry) => !entry.model?.trim() && !entry.command && entry.type !== "cli")
      .map((entry) => normalizeMediaProviderId(entry.provider ?? "")),
  );
  const firstConfigured = running[0];
  const auto = await resolveAutoEntries({
    cfg,
    agentDir: params.agentDir,
    providerRegistry: params.providerRegistry,
    capability,
    ...(firstConfigured ? { configured: firstConfigured.command ?? firstConfigured.provider ?? "config" } : {}),
  });
  const resolvedEntries = [
    ...configured,
    // A provider entry with settings is a row of the list as well: it is not tried twice.
    ...auto.entries.filter(
      (entry) =>
        !configuredKeys.has(entryKey(entry)) &&
        !configuredProviders.has(normalizeMediaProviderId(entry.provider ?? "")),
    ),
  ];
  // Who chose each entry: one the operator wrote is chosen on purpose and may run on an account kept out of the kind. A
  // list row they allowed runs on one only if it cannot bill (Frank, 2026-11-16); the list's other rows never do.
  const onPurposeEntries = new Set<MediaUnderstandingModelConfig>(configured);
  const allowedEntries = auto.onPurpose;
  if (resolvedEntries.length === 0) {
    if (capability === "audio") {
      noteTranscriptionOutcome({ cfg, outcome: "refused" });
    }
    return {
      outputs: [],
      decision: {
        capability,
        outcome: "skipped",
        attachments: selected.map((item) => ({ attachmentIndex: item.index, attempts: [] })),
      },
    };
  }

  const outputs: MediaUnderstandingOutput[] = [];
  const attachmentDecisions: MediaUnderstandingDecision["attachments"] = [];
  for (const attachment of selected) {
    const { output, attempts } = await runAttachmentEntries({
      capability,
      cfg,
      ctx,
      attachmentIndex: attachment.index,
      agentDir: params.agentDir,
      providerRegistry: params.providerRegistry,
      cache: params.attachments,
      entries: resolvedEntries,
      onPurposeEntries,
      allowedEntries,
      turnedOff,
      ...(capability === "image"
        ? {
            listNow: async () =>
              (
                await resolveAutoEntries({
                  cfg,
                  agentDir: params.agentDir,
                  providerRegistry: params.providerRegistry,
                  capability,
                })
              ).entries,
          }
        : {}),
      config,
    });
    if (output) {
      outputs.push(output);
    }
    attachmentDecisions.push({
      attachmentIndex: attachment.index,
      attempts,
      chosen: attempts.find((attempt) => attempt.outcome === "success"),
    });
  }
  if (capability === "audio") {
    if (outputs.length > 0) {
      noteTranscriptionOutcome({ cfg, outcome: "transcribed" });
    } else if (attachmentDecisions.every(({ attempts }) => attempts.every(wasRefusedConnection))) {
      noteTranscriptionOutcome({ cfg, outcome: "refused" });
    }
  }
  const decision: MediaUnderstandingDecision = {
    capability,
    outcome: outputs.length > 0 ? "success" : "skipped",
    attachments: attachmentDecisions,
  };
  if (shouldLogVerbose()) {
    logVerbose(`Media understanding ${formatDecisionSummary(decision)}`);
  }
  return {
    outputs,
    decision,
  };
}

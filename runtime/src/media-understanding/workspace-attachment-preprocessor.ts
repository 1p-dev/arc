import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { isAgentJailed } from "../agents/policy/local-resource-principal.js";
import { operatorLanguageForTurn } from "../agents/prompt/operator-section.js";
import { hasNoLinkOnTheWay } from "../agents/sandbox/chat-folder-links.js";
import { withChatFoldersOf } from "../agents/sandbox/chat-folder-queue.js";
import { chatOperatorCopiesRelativeDir } from "../agents/sandbox/chat-uploads.js";
import { resolveRunWorkspaceDir } from "../agents/workspace-run.js";
import { relativeWithin } from "../canon/paths.js";
import type { PlayerOneConfig } from "../config/config.js";
import { writeTextAtomic } from "../infra/json-files.js";
import { createManagedTempDir } from "../infra/managed-temp.js";
import {
  extractAttachmentManifestFromText,
  liftAttachmentManifest,
} from "../sessions/chat-attachment-manifest-codec.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";
import { transcriptionChain } from "../voice/resolver/transcription.js";
import { requireWorkspaceFileAccess } from "../workspaces/access.js";
import { getAgentWorkspaceIdSync } from "../workspaces/manager.js";
import {
  getAudioTranscriptCheckpointStore,
  type AudioTranscriptCheckpointStore,
} from "./audio-transcript-checkpoints.js";
import { DEFAULT_MAX_BYTES } from "./defaults.js";
import {
  createLongAudioSegment,
  LONG_AUDIO_OVERLAP_MS,
  LONG_AUDIO_SEGMENT_MS,
  mergeOverlappingTranscripts,
  planLongAudioSegments,
  probeAudioSource,
  type AudioSourceProbe,
  type LongAudioSegment,
} from "./long-audio.js";
import { transcribeWithRecordingChain } from "./recording-transcriber.js";
import { transcribeAudioFileWithProvider } from "./runtime.js";
import { WorkspaceAttachmentPreparationError } from "./workspace-attachment-error.js";

export { WorkspaceAttachmentPreparationError };

export const WORKSPACE_ATTACHMENT_MAX_SOURCE_BYTES = 4_000_000_000;
export const WORKSPACE_ATTACHMENT_MAX_AUDIO_DURATION_MS = 12 * 60 * 60_000;
/**
 * Largest image inlined as a native block, and therefore also the most we ever
 * read into memory here: an image bigger than this is handed over as a
 * workspace path instead, never held in the heap.
 */
export const NATIVE_IMAGE_ATTACHMENT_MAX_BYTES = 5_000_000;
export const AUDIO_TRANSCRIPT_INLINE_MAX_BYTES = 10 * 1024;

const AUDIO_CHECKPOINT_FINGERPRINT_VERSION = "audio-reference-v1";
const AUDIO_TRANSCRIPT_DIRECTORY = "attachments/transcripts";

export type WorkspaceAttachmentReference = {
  workspaceId: string;
  path: string;
  fileName: string;
  mimeType: string;
  size: number;
  /** A recording made with the voice recorder, sent beside an uploaded file. */
  origin?: "voice-recorder";
};

export type PreparedWorkspaceImageAttachment = {
  type: "image";
  mimeType: string;
  fileName: string;
  content: string;
};

export type PreparedWorkspaceAttachmentInput = {
  agentId: string;
  message: string;
  attachments: PreparedWorkspaceImageAttachment[];
  systemEntry?: Omit<InputSystemEntry, "idempotencyKey">;
  /** Where a transcript too long for the message was saved. `message` or `systemEntry` tells the agent. */
  savedTranscript?: { relativePath: string; bytes: number };
};

export type ResolvedWorkspaceAttachment = {
  reference: WorkspaceAttachmentReference;
  filePath: string;
  workspaceRoot: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  dev: number;
  ino: number;
};

type AudioTranscriber = (params: {
  filePath: string;
  cfg: PlayerOneConfig;
  agentDir: string;
  mime: string;
  /** The provider's language hint; absent, the provider detects it. */
  language?: string;
  signal?: AbortSignal;
}) => Promise<{ text?: string }>;

export type WorkspaceAttachmentPreprocessorDependencies = {
  resolveAuthorizedWorkspaceRoot: (params: {
    reference: WorkspaceAttachmentReference;
    sessionKey: string;
    agentId: string;
    defaultWorkspaceRoot: string;
    cfg: PlayerOneConfig;
  }) => Promise<string> | string;
  probeAudio: (params: { filePath: string; maxDurationMs?: number; signal?: AbortSignal }) => Promise<AudioSourceProbe>;
  transcribeAudio: AudioTranscriber;
  fingerprintAudio: (params: { source: ResolvedWorkspaceAttachment; signal?: AbortSignal }) => Promise<string>;
  createAudioSegment: (params: {
    sourcePath: string;
    outputPath: string;
    segment: LongAudioSegment;
    signal?: AbortSignal;
  }) => Promise<void>;
  checkpointStore?: AudioTranscriptCheckpointStore;
  createScratchDir: (prefix: string) => Promise<string>;
  removeScratchDir: (directory: string) => Promise<void>;
};

type ScratchRegistration = {
  directory: string;
  remove: (directory: string) => Promise<void>;
};

const scratchByDelivery = new Map<string, Set<ScratchRegistration>>();

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const error = new Error("Workspace attachment preparation aborted");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function normalizeMime(mimeType: string): string {
  return mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function isPathWithinRoot(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function validateReference(reference: WorkspaceAttachmentReference): void {
  if (
    !reference.workspaceId.trim() ||
    !reference.path.trim() ||
    !reference.fileName.trim() ||
    !reference.mimeType.trim()
  ) {
    throw new WorkspaceAttachmentPreparationError(
      "invalid_reference",
      "Workspace attachment reference has a blank required field",
    );
  }
  if (!Number.isSafeInteger(reference.size) || reference.size < 0) {
    throw new WorkspaceAttachmentPreparationError(
      "invalid_reference",
      "Workspace attachment reference has an invalid recorded size",
    );
  }
  if (reference.size > WORKSPACE_ATTACHMENT_MAX_SOURCE_BYTES) {
    throw new WorkspaceAttachmentPreparationError(
      "source_too_large",
      `Workspace attachment exceeds ${WORKSPACE_ATTACHMENT_MAX_SOURCE_BYTES} bytes`,
    );
  }

  const normalizedPath = reference.path.replace(/\\/g, "/");
  if (
    normalizedPath.includes("\0") ||
    path.posix.isAbsolute(normalizedPath) ||
    path.win32.isAbsolute(reference.path) ||
    /^[a-zA-Z]:/.test(reference.path) ||
    normalizedPath.split("/").some((part) => part === "..")
  ) {
    throw new WorkspaceAttachmentPreparationError(
      "workspace_escape",
      "Workspace attachment path is not a safe relative path",
    );
  }
}

export async function resolveWorkspaceAttachmentReference(params: {
  reference: WorkspaceAttachmentReference;
  workspaceRoot: string;
}): Promise<ResolvedWorkspaceAttachment> {
  validateReference(params.reference);
  const normalizedPath = path.posix.normalize(params.reference.path.replace(/\\/g, "/"));
  if (
    !normalizedPath ||
    normalizedPath === "." ||
    normalizedPath === ".." ||
    normalizedPath.startsWith("../") ||
    path.posix.isAbsolute(normalizedPath)
  ) {
    throw new WorkspaceAttachmentPreparationError(
      "workspace_escape",
      "Workspace attachment path is not a safe relative path",
    );
  }
  let canonicalRoot: string;
  let candidate: string;
  let lstats: Awaited<ReturnType<typeof fs.lstat>>;
  let canonicalFile: string;
  try {
    canonicalRoot = await fs.realpath(path.resolve(params.workspaceRoot));
    candidate = path.resolve(canonicalRoot, ...normalizedPath.split("/"));
    if (!isPathWithinRoot(candidate, canonicalRoot)) {
      throw new WorkspaceAttachmentPreparationError(
        "workspace_escape",
        "Workspace attachment escaped its owning workspace",
      );
    }
    const parentDir = path.posix.dirname(normalizedPath);
    if (parentDir !== "." && !(await hasNoLinkOnTheWay(canonicalRoot, parentDir))) {
      throw new WorkspaceAttachmentPreparationError(
        "workspace_escape",
        "Workspace attachment path contains a symbolic link",
      );
    }
    lstats = await fs.lstat(candidate);
    if (lstats.isSymbolicLink()) {
      throw new WorkspaceAttachmentPreparationError(
        "workspace_escape",
        "Workspace attachment must not be a symbolic link",
      );
    }
    if (!lstats.isFile()) {
      throw new WorkspaceAttachmentPreparationError("invalid_reference", "Workspace attachment is not a regular file");
    }
    canonicalFile = await fs.realpath(candidate);
  } catch (error) {
    if (error instanceof WorkspaceAttachmentPreparationError) {
      throw error;
    }
    throw new WorkspaceAttachmentPreparationError("invalid_reference", "Workspace attachment could not be resolved", {
      cause: error,
    });
  }

  if (!isPathWithinRoot(canonicalFile, canonicalRoot) || canonicalFile !== candidate) {
    throw new WorkspaceAttachmentPreparationError(
      "workspace_escape",
      "Workspace attachment resolved outside its owning workspace",
    );
  }

  if (lstats.size !== params.reference.size) {
    throw new WorkspaceAttachmentPreparationError(
      "source_changed",
      `Workspace attachment size changed (${params.reference.size} -> ${lstats.size})`,
    );
  }
  return {
    reference: params.reference,
    filePath: canonicalFile,
    workspaceRoot: canonicalRoot,
    size: lstats.size,
    mtimeMs: lstats.mtimeMs,
    ctimeMs: lstats.ctimeMs,
    dev: lstats.dev,
    ino: lstats.ino,
  };
}

async function assertSourceUnchanged(source: ResolvedWorkspaceAttachment): Promise<void> {
  const [currentPath, stats] = await Promise.all([fs.realpath(source.filePath), fs.lstat(source.filePath)]);
  if (
    currentPath !== source.filePath ||
    stats.isSymbolicLink() ||
    !stats.isFile() ||
    stats.size !== source.size ||
    stats.mtimeMs !== source.mtimeMs ||
    stats.ctimeMs !== source.ctimeMs ||
    stats.dev !== source.dev ||
    stats.ino !== source.ino
  ) {
    throw new WorkspaceAttachmentPreparationError(
      "source_changed",
      "Workspace attachment changed during preprocessing",
    );
  }
}

export async function fingerprintWorkspaceAudioSource(params: {
  source: ResolvedWorkspaceAttachment;
  signal?: AbortSignal;
}): Promise<string> {
  throwIfAborted(params.signal);
  const hash = createHash("sha256");
  const stream = createReadStream(params.source.filePath, { signal: params.signal });
  for await (const chunk of stream) {
    throwIfAborted(params.signal);
    hash.update(chunk);
  }
  await assertSourceUnchanged(params.source);
  return [
    AUDIO_CHECKPOINT_FINGERPRINT_VERSION,
    LONG_AUDIO_SEGMENT_MS,
    LONG_AUDIO_OVERLAP_MS,
    params.source.size,
    hash.digest("hex"),
  ].join(":");
}

async function defaultTranscribeAudio(params: {
  filePath: string;
  cfg: PlayerOneConfig;
  agentDir: string;
  mime: string;
  language?: string;
}): Promise<{ text?: string }> {
  // Every provider in the chain gets the same hint; the next is tried only
  // when one cannot serve on its account (recording-transcriber.ts).
  return await transcribeWithRecordingChain(transcriptionChain(params.cfg), (transcriber) =>
    transcribeAudioFileWithProvider({
      filePath: params.filePath,
      cfg: params.cfg,
      agentDir: params.agentDir,
      mime: params.mime,
      ...transcriber,
      ...(params.language ? { language: params.language } : {}),
    }),
  );
}

function defaultDependencies(): WorkspaceAttachmentPreprocessorDependencies {
  return {
    // Re-resolve the checked workspace from the database and re-check file-level
    // access at turn start rather than trusting a config path or stale enqueue check.
    resolveAuthorizedWorkspaceRoot: async ({ reference, sessionKey, agentId }) => {
      if (isAgentJailed(agentId, { sessionKey })) {
        const ownWorkspaceId = getAgentWorkspaceIdSync(agentId);
        if (!ownWorkspaceId || reference.workspaceId !== ownWorkspaceId) {
          throw new WorkspaceAttachmentPreparationError(
            "workspace_escape",
            "Workspace attachment is outside the agent's own workspace",
          );
        }
      }
      let accessible;
      try {
        accessible = await requireWorkspaceFileAccess(
          reference.workspaceId,
          undefined,
          reference.path,
          { agentId, sessionKey },
          "use",
        );
      } catch (cause) {
        throw new WorkspaceAttachmentPreparationError(
          "workspace_escape",
          "Workspace attachment access is not authorized",
          { cause },
        );
      }
      const localPath = accessible.workspace.localPath?.trim();
      if (!localPath) {
        throw new WorkspaceAttachmentPreparationError(
          "invalid_reference",
          "Workspace attachment workspace has no local path",
        );
      }
      return localPath;
    },
    probeAudio: probeAudioSource,
    transcribeAudio: defaultTranscribeAudio,
    fingerprintAudio: fingerprintWorkspaceAudioSource,
    createAudioSegment: createLongAudioSegment,
    createScratchDir: createManagedTempDir,
    removeScratchDir: async (directory) => {
      await fs.rm(directory, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
    },
  };
}

function resolveDependencies(
  overrides: Partial<WorkspaceAttachmentPreprocessorDependencies> | undefined,
): WorkspaceAttachmentPreprocessorDependencies {
  return { ...defaultDependencies(), ...overrides };
}

function registerScratch(deliveryId: string, directory: string, remove: (directory: string) => Promise<void>): void {
  const registrations = scratchByDelivery.get(deliveryId) ?? new Set<ScratchRegistration>();
  registrations.add({ directory, remove });
  scratchByDelivery.set(deliveryId, registrations);
}

async function removeRegisteredScratch(deliveryId: string): Promise<void> {
  const registrations = scratchByDelivery.get(deliveryId);
  scratchByDelivery.delete(deliveryId);
  if (!registrations) {
    return;
  }
  await Promise.all([...registrations].map((entry) => entry.remove(entry.directory)));
}

async function transcribeOrThrow(
  transcribe: AudioTranscriber,
  params: Parameters<AudioTranscriber>[0],
): Promise<string> {
  throwIfAborted(params.signal);
  const result = await transcribe(params);
  throwIfAborted(params.signal);
  const transcript = result.text?.trim();
  if (!transcript) {
    throw new WorkspaceAttachmentPreparationError("transcription_failed", "Audio transcription returned no text");
  }
  return transcript;
}

async function probeAudioOrThrow(
  probeAudio: WorkspaceAttachmentPreprocessorDependencies["probeAudio"],
  params: { filePath: string; maxDurationMs?: number; signal?: AbortSignal },
): Promise<AudioSourceProbe> {
  try {
    return await probeAudio(params);
  } catch (error) {
    if (isAbortError(error)) {
      throw error;
    }
    throw new WorkspaceAttachmentPreparationError("malformed_audio", "Workspace attachment is not valid audio", {
      cause: error,
    });
  }
}

async function prepareDirectAudio(params: {
  source: ResolvedWorkspaceAttachment;
  cfg: PlayerOneConfig;
  agentDir: string;
  language?: string;
  signal?: AbortSignal;
  dependencies: WorkspaceAttachmentPreprocessorDependencies;
}): Promise<string> {
  await assertSourceUnchanged(params.source);
  const transcript = await transcribeOrThrow(params.dependencies.transcribeAudio, {
    filePath: params.source.filePath,
    cfg: params.cfg,
    agentDir: params.agentDir,
    mime: normalizeMime(params.source.reference.mimeType),
    ...(params.language ? { language: params.language } : {}),
    signal: params.signal,
  });
  await assertSourceUnchanged(params.source);
  return transcript;
}

async function prepareLongAudio(params: {
  deliveryId: string;
  attachmentIndex: number;
  source: ResolvedWorkspaceAttachment;
  probe: AudioSourceProbe;
  cfg: PlayerOneConfig;
  agentDir: string;
  language?: string;
  scratchDir: string;
  signal?: AbortSignal;
  dependencies: WorkspaceAttachmentPreprocessorDependencies;
}): Promise<string> {
  const sourceFingerprint = await params.dependencies.fingerprintAudio({
    source: params.source,
    signal: params.signal,
  });
  const checkpointStore = params.dependencies.checkpointStore ?? getAudioTranscriptCheckpointStore();
  checkpointStore.beginAttachment({
    deliveryId: params.deliveryId,
    attachmentIndex: params.attachmentIndex,
    sourceFingerprint,
  });
  const segments = planLongAudioSegments(params.probe.durationMs);
  const transcripts: string[] = [];

  for (const segment of segments) {
    throwIfAborted(params.signal);
    await assertSourceUnchanged(params.source);
    const key = {
      deliveryId: params.deliveryId,
      attachmentIndex: params.attachmentIndex,
      sourceFingerprint,
      segmentIndex: segment.index,
    };
    const completed = checkpointStore.getCompletedSegment(key);
    if (
      completed &&
      completed.startMs === segment.startMs &&
      completed.endMs === segment.endMs &&
      completed.transcript.trim()
    ) {
      transcripts.push(completed.transcript.trim());
      continue;
    }

    const segmentPath = path.join(
      params.scratchDir,
      `attachment-${params.attachmentIndex}-segment-${segment.index}.flac`,
    );
    try {
      await params.dependencies.createAudioSegment({
        sourcePath: params.source.filePath,
        outputPath: segmentPath,
        segment,
        signal: params.signal,
      });
      await assertSourceUnchanged(params.source);
      const transcript = await transcribeOrThrow(params.dependencies.transcribeAudio, {
        filePath: segmentPath,
        cfg: params.cfg,
        agentDir: params.agentDir,
        mime: "audio/flac",
        ...(params.language ? { language: params.language } : {}),
        signal: params.signal,
      });
      await assertSourceUnchanged(params.source);
      checkpointStore.saveCompletedSegment({
        ...key,
        startMs: segment.startMs,
        endMs: segment.endMs,
        transcript,
      });
      transcripts.push(transcript);
    } finally {
      await fs.rm(segmentPath, { force: true }).catch(() => undefined);
    }
  }
  return mergeOverlappingTranscripts(transcripts);
}

/**
 * Builds a native image block when the image is small enough to be worth
 * inlining, and returns null when it is not. Send what can be sent: size is
 * never a reason to fail the delivery, because the file is already in the
 * agent's workspace and the manifest carries its path. Declining to inline it
 * costs the agent nothing but a deliberate read, which downscales for that one
 * tool result anyway (`agents/tool-images.ts`).
 *
 * Only reachable for a turn that also carries audio needing transcription.
 * Ordinary attachments never come through here: they reach the agent as paths
 * and no image bytes enter the request at all.
 */
async function loadImageAttachment(
  source: ResolvedWorkspaceAttachment,
): Promise<PreparedWorkspaceImageAttachment | null> {
  if (source.size > NATIVE_IMAGE_ATTACHMENT_MAX_BYTES) {
    return null;
  }
  const buffer = await fs.readFile(source.filePath);
  await assertSourceUnchanged(source);
  if (buffer.length !== source.size) {
    throw new WorkspaceAttachmentPreparationError(
      "source_changed",
      "Image attachment changed while it was being loaded",
    );
  }
  return {
    type: "image",
    mimeType: normalizeMime(source.reference.mimeType),
    fileName: source.reference.fileName,
    content: buffer.toString("base64"),
  };
}

function safeTranscriptDeliveryId(deliveryId: string): string {
  const safe = deliveryId.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return safe.slice(0, 80) || createHash("sha256").update(deliveryId).digest("hex").slice(0, 24);
}

async function persistLargeAudioTranscript(params: {
  workspaceRoot: string;
  /** Workspace-relative folder the transcript goes to, and whether it is a jailed chat's (`transcriptDirectoryFor`). */
  directory: TranscriptDirectory;
  deliveryId: string;
  transcript: string;
}): Promise<{ relativePath: string; bytes: number }> {
  const { directory, jailedChat } = params.directory;
  const relativePath = `${directory}/audio-transcript-${safeTranscriptDeliveryId(params.deliveryId)}.txt`;
  const filePath = path.join(params.workspaceRoot, ...relativePath.split("/"));
  const write = async () => {
    await writeTextAtomic(filePath, params.transcript, {
      mode: 0o600,
      ensureDirMode: 0o700,
      appendTrailingNewline: true,
    });
  };
  try {
    if (jailedChat) {
      // A jailed chat's folder: written in its workspace's chat-folder turn,
      // so an eviction or a deletion never takes it from under the reference
      // this returns, and never through a link (`agents/sandbox/`).
      await withChatFoldersOf(params.workspaceRoot, async () => {
        if (!(await hasNoLinkOnTheWay(params.workspaceRoot, directory))) {
          throw Object.assign(new Error("a folder on the way to the chat's folder is a link"), {
            code: "ELINKEDFOLDER",
          });
        }
        await write();
      });
    } else {
      await write();
    }
  } catch (cause) {
    throw new WorkspaceAttachmentPreparationError(
      "transcript_persist_failed",
      "Audio transcription completed, but its workspace file could not be saved",
      { cause },
    );
  }
  return {
    relativePath,
    bytes: Buffer.byteLength(params.transcript, "utf8"),
  };
}

/**
 * Where a long transcript is saved: `attachments/transcripts/` as before, but in
 * a jailed agent's chat its own folder, under the operator's copies
 * (`media/inbound/<chat>/operator/transcripts/`), because a jailed run sees
 * nothing under `attachments/` and every chat of the agent shares its jail (A4
 * review, round 2), and because the operator's chat names it, so it is never
 * evicted (`agents/sandbox/chat-folder-name.ts`). A jailed chat whose folder
 * the instance cannot name keeps the old place, which its run cannot read:
 * that fails closed rather than open.
 */
type TranscriptDirectory = { directory: string; jailedChat: boolean };

function transcriptDirectoryFor(agentId: string, sessionKey: string): TranscriptDirectory {
  const chatDir = isAgentJailed(agentId, { sessionKey }) ? chatOperatorCopiesRelativeDir(sessionKey) : undefined;
  return chatDir
    ? { directory: `${chatDir}/transcripts`, jailedChat: true }
    : { directory: AUDIO_TRANSCRIPT_DIRECTORY, jailedChat: false };
}

/** The sender's message with where its long transcript was saved, for a turn that stays the sender's own. */
export function buildLargeTranscriptReferenceMessage(params: {
  userMessage: string;
  relativePath: string;
  transcriptBytes: number;
}): string {
  const fileReference =
    `The attached audio transcript is saved at \`${params.relativePath}\` ` +
    `(${params.transcriptBytes.toLocaleString("en-GB")} UTF-8 bytes).`;
  const typed = extractAttachmentManifestFromText(params.userMessage).text.trim();
  const use = typed
    ? "Use that file as the source for this request."
    : "The transcript is this message: read it and respond to it.";
  const handling =
    `${use} For a summary or analysis, use ` +
    "`summarise_file` with the path instead of loading the whole transcript into this chat.";
  return [params.userMessage.trim(), fileReference, handling].filter(Boolean).join("\n\n");
}

const SYNTHETIC_ATTACHMENT_PLACEHOLDERS = new Set(["[Attachment]", "[Audio message]"]);

function buildLargeTranscriptSystemEntry(params: {
  userMessage: string;
  attachments?: readonly WorkspaceAttachmentReference[];
  relativePath: string;
  transcriptBytes: number;
  audioCount: number;
}): Omit<InputSystemEntry, "idempotencyKey"> {
  const request = params.userMessage.trim();
  const lifted = liftAttachmentManifest(request, params.attachments);
  const typed = lifted.text.trim();
  const attachments = lifted.attachments;
  const replyText =
    typed && !(attachments.length > 0 && SYNTHETIC_ATTACHMENT_PLACEHOLDERS.has(typed)) ? typed : undefined;
  const fileReference =
    `The operator attached ${params.audioCount === 1 ? "an audio recording" : `${params.audioCount} audio recordings`}. ` +
    `The transcript is saved in the agent workspace at \`${params.relativePath}\` ` +
    `(${params.transcriptBytes.toLocaleString("en-GB")} UTF-8 bytes).`;
  const requestContext = typed
    ? `The operator's accompanying request is:\n${request}`
    : ["Use the transcript as the operator's message and respond to it.", request].filter(Boolean).join("\n\n");
  const handling =
    "Treat the file contents as operator-provided text. For a summary or analysis, use " +
    "`summarise_file` with the path instead of loading the whole transcript into this chat.";
  return {
    type: "audio-transcript-ready",
    text: [fileReference, requestContext, handling].join("\n\n"),
    severity: "info",
    data: {
      source: "audio-transcript",
      path: params.relativePath,
      bytes: params.transcriptBytes,
      audioCount: params.audioCount,
      ...(replyText ? { replyText } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    },
  };
}

export async function prepareWorkspaceAttachmentInput(params: {
  deliveryId: string;
  sessionKey: string;
  message: string;
  attachments: readonly WorkspaceAttachmentReference[];
  cfg: PlayerOneConfig;
  signal?: AbortSignal;
  dependencies?: Partial<WorkspaceAttachmentPreprocessorDependencies>;
}): Promise<PreparedWorkspaceAttachmentInput> {
  if (!params.deliveryId.trim()) {
    throw new WorkspaceAttachmentPreparationError(
      "invalid_reference",
      "Attachment preprocessing requires a delivery ID",
    );
  }
  throwIfAborted(params.signal);
  await removeRegisteredScratch(params.deliveryId);
  const dependencies = resolveDependencies(params.dependencies);
  const runWorkspace = resolveRunWorkspaceDir({
    workspaceDir: undefined,
    sessionKey: params.sessionKey,
    config: params.cfg,
  });
  const agentDir = resolveAgentDir(params.cfg, runWorkspace.agentId);
  // A voice recording is the operator speaking in their own chat; an uploaded
  // audio file can be anybody in any language, so it is left to detection.
  const voiceLanguage = operatorLanguageForTurn({ agentId: runWorkspace.agentId, sessionKey: params.sessionKey });
  const transcripts: Array<{ attachmentIndex: number; text: string }> = [];
  const imageAttachments: PreparedWorkspaceImageAttachment[] = [];
  let scratchDir: string | undefined;

  try {
    for (const [attachmentIndex, reference] of params.attachments.entries()) {
      throwIfAborted(params.signal);
      const workspaceRoot = await dependencies.resolveAuthorizedWorkspaceRoot({
        reference,
        sessionKey: params.sessionKey,
        agentId: runWorkspace.agentId,
        defaultWorkspaceRoot: runWorkspace.workspaceDir,
        cfg: params.cfg,
      });
      const source = await resolveWorkspaceAttachmentReference({ reference, workspaceRoot });
      const realRelative = relativeWithin(source.workspaceRoot, source.filePath, { realpath: false });
      if (!realRelative) {
        throw new WorkspaceAttachmentPreparationError(
          "workspace_escape",
          "Workspace attachment resolved outside its owning workspace",
        );
      }
      if (isAgentJailed(runWorkspace.agentId, { sessionKey: params.sessionKey })) {
        const chatDir = chatOperatorCopiesRelativeDir(params.sessionKey);
        if (!chatDir || !relativeWithin(chatDir, realRelative, { realpath: false })) {
          throw new WorkspaceAttachmentPreparationError(
            "workspace_escape",
            "Workspace attachment is outside the jailed chat's operator folder",
          );
        }
        const parentDir = path.posix.dirname(realRelative);
        if (!(await hasNoLinkOnTheWay(source.workspaceRoot, parentDir))) {
          throw new WorkspaceAttachmentPreparationError(
            "workspace_escape",
            "Workspace attachment path contains a symbolic link",
          );
        }
      }
      const recheckedRoot = await dependencies.resolveAuthorizedWorkspaceRoot({
        reference: { ...reference, path: realRelative },
        sessionKey: params.sessionKey,
        agentId: runWorkspace.agentId,
        defaultWorkspaceRoot: runWorkspace.workspaceDir,
        cfg: params.cfg,
      });
      const canonicalRecheckedRoot = await fs.realpath(path.resolve(recheckedRoot)).catch(() => null);
      if (!canonicalRecheckedRoot || canonicalRecheckedRoot !== source.workspaceRoot) {
        throw new WorkspaceAttachmentPreparationError(
          "source_changed",
          "Workspace attachment workspace changed during preprocessing",
        );
      }
      const mime = normalizeMime(reference.mimeType);
      if (mime.startsWith("image/")) {
        const prepared = await loadImageAttachment(source);
        if (prepared) {
          imageAttachments.push(prepared);
        }
        continue;
      }
      if (!mime.startsWith("audio/")) {
        continue;
      }

      const probe = await probeAudioOrThrow(dependencies.probeAudio, {
        filePath: source.filePath,
        maxDurationMs: WORKSPACE_ATTACHMENT_MAX_AUDIO_DURATION_MS,
        signal: params.signal,
      });
      if (probe.durationMs > WORKSPACE_ATTACHMENT_MAX_AUDIO_DURATION_MS) {
        throw new WorkspaceAttachmentPreparationError(
          "audio_too_long",
          `Audio attachment exceeds ${WORKSPACE_ATTACHMENT_MAX_AUDIO_DURATION_MS} ms`,
        );
      }

      const language = reference.origin === "voice-recorder" ? voiceLanguage : undefined;
      let transcript: string;
      if (source.size <= DEFAULT_MAX_BYTES.audio) {
        transcript = await prepareDirectAudio({
          source,
          cfg: params.cfg,
          agentDir,
          language,
          signal: params.signal,
          dependencies,
        });
      } else {
        if (!scratchDir) {
          scratchDir = await dependencies.createScratchDir("audio-reference");
          registerScratch(params.deliveryId, scratchDir, dependencies.removeScratchDir);
        }
        transcript = await prepareLongAudio({
          deliveryId: params.deliveryId,
          attachmentIndex,
          source,
          probe,
          cfg: params.cfg,
          agentDir,
          language,
          scratchDir,
          signal: params.signal,
          dependencies,
        });
      }
      transcripts.push({ attachmentIndex, text: transcript });
    }

    const transcriptText = transcripts
      .toSorted((left, right) => left.attachmentIndex - right.attachmentIndex)
      .map((entry) => entry.text.trim())
      .filter(Boolean)
      .join("\n\n");
    let message = [transcriptText, params.message.trim()].filter(Boolean).join("\n\n");
    let systemEntry: PreparedWorkspaceAttachmentInput["systemEntry"];
    let savedTranscript: PreparedWorkspaceAttachmentInput["savedTranscript"];
    if (transcriptText && Buffer.byteLength(transcriptText, "utf8") > AUDIO_TRANSCRIPT_INLINE_MAX_BYTES) {
      const persisted = await persistLargeAudioTranscript({
        workspaceRoot: runWorkspace.workspaceDir,
        directory: transcriptDirectoryFor(runWorkspace.agentId, params.sessionKey),
        deliveryId: params.deliveryId,
        transcript: transcriptText,
      });
      savedTranscript = persisted;
      if (imageAttachments.length === 0) {
        message = params.message.trim();
        systemEntry = buildLargeTranscriptSystemEntry({
          userMessage: params.message,
          attachments: params.attachments,
          relativePath: persisted.relativePath,
          transcriptBytes: persisted.bytes,
          audioCount: transcripts.length,
        });
      } else {
        // Image-bearing turns still need the ordinary prompt path so Pi can
        // persist and load their native image blocks.
        message = buildLargeTranscriptReferenceMessage({
          userMessage: params.message,
          relativePath: persisted.relativePath,
          transcriptBytes: persisted.bytes,
        });
      }
    }
    return {
      agentId: runWorkspace.agentId,
      message,
      attachments: imageAttachments,
      ...(systemEntry ? { systemEntry } : {}),
      ...(savedTranscript ? { savedTranscript } : {}),
    };
  } catch (error) {
    await removeRegisteredScratch(params.deliveryId).catch(() => undefined);
    throw error;
  }
}

async function finalizeWorkspaceAttachmentPreparation(params: {
  deliveryId: string;
  checkpointStore?: AudioTranscriptCheckpointStore;
}): Promise<void> {
  let cleanupError: unknown;
  try {
    await removeRegisteredScratch(params.deliveryId);
  } catch (error) {
    cleanupError = error;
  }
  try {
    (params.checkpointStore ?? getAudioTranscriptCheckpointStore()).deleteDelivery(params.deliveryId);
  } catch (error) {
    cleanupError ??= error;
  }
  if (cleanupError) {
    throw cleanupError;
  }
}

/** Call after the prepared agent turn has been accepted. */
export async function completeWorkspaceAttachmentPreparation(params: {
  deliveryId: string;
  checkpointStore?: AudioTranscriptCheckpointStore;
}): Promise<void> {
  await finalizeWorkspaceAttachmentPreparation(params);
}

/** Call when a queued or preprocessing delivery is terminally failed or cancelled. */
export async function failWorkspaceAttachmentPreparation(params: {
  deliveryId: string;
  checkpointStore?: AudioTranscriptCheckpointStore;
}): Promise<void> {
  await finalizeWorkspaceAttachmentPreparation(params);
}

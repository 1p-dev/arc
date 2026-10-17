import fs from "node:fs";
import path from "node:path";
import { parseSessionArchiveTimestamp, parseUsageCountedSessionIdFromFileName } from "../config/sessions/artifacts.js";
import { dropIndex } from "./chat-history-index.js";
import { resolveSessionTranscriptCandidates, restoreExactDeletedSessionTranscript } from "./session-utils.fs.js";

export const CHAT_TRASH_PROOF_VERSION = 1 as const;

export type ChatTrashParentRelation = "spawnedBy" | "parentSessionKey";
export type ChatTrashTranscriptVariantKind = "live" | "deleted" | "reset";
export type ChatTrashLineageStatus = "complete" | "current_absent" | "ambiguous" | "probe_error";

export type ChatTrashParentProof = Readonly<{
  key: string;
  relation: ChatTrashParentRelation;
}>;

export type ChatTrashTranscriptHeaderProof = Readonly<{
  id: string;
  timestamp: string;
  timestampMs: number;
  parentSession: string | null;
}>;

export type ChatTrashTranscriptHeaderAnomaly = Readonly<{
  code: "gateway_restart_duplicate_header";
  leadingSessionId: string;
}>;

export type ChatTrashTranscriptVariantProof = Readonly<{
  path: string;
  kind: ChatTrashTranscriptVariantKind;
  archiveTimestampMs: number | null;
  size: number;
  mtimeMs: number;
  header: ChatTrashTranscriptHeaderProof;
  headerAnomaly?: ChatTrashTranscriptHeaderAnomaly;
}>;

export type ChatTrashGenerationProof = Readonly<{
  sessionId: string;
  candidatePaths: readonly string[];
  headerTimestamp: string | null;
  headerTimestampMs: number | null;
  variants: readonly ChatTrashTranscriptVariantProof[];
}>;

export type ChatTrashMissingProbe = Readonly<{
  path: string;
  operation: "stat" | "readdir" | "read";
  code: "ENOENT";
}>;

export type ChatTrashProbeError = Readonly<{
  path: string;
  operation: "stat" | "readdir" | "read";
  code: string | null;
  message: string;
}>;

export type ChatTrashProofIssueCode =
  | "invalid_transcript_header"
  | "transcript_header_session_id_mismatch"
  | "generation_header_timestamp_conflict"
  | "ambiguous_reset_predecessor"
  | "reset_predecessor_cycle"
  | "generation_limit_exceeded";

export type ChatTrashProofIssue = Readonly<{
  code: ChatTrashProofIssueCode;
  sessionId: string;
  path: string | null;
  detail: string;
}>;

export type ChatTrashProofSnapshotV1 = Readonly<{
  version: typeof CHAT_TRASH_PROOF_VERSION;
  capturedAt: string;
  sessionKey: string;
  agentId: string;
  currentSessionId: string;
  parent: ChatTrashParentProof | null;
  generationIds: readonly string[];
  generations: readonly ChatTrashGenerationProof[];
  lineageStatus: ChatTrashLineageStatus;
  missing: readonly ChatTrashMissingProbe[];
  probeErrors: readonly ChatTrashProbeError[];
  issues: readonly ChatTrashProofIssue[];
}>;

export type CaptureChatTrashProofParams = {
  sessionKey: string;
  agentId: string;
  currentSessionId: string;
  storePath: string;
  sessionFile?: string;
  parentKey?: string | null;
  parentRelation?: ChatTrashParentRelation | null;
  captureContext?: ChatTrashProofCaptureContext;
};

type DirectoryInventory = {
  directory: string;
  names: string[];
  namesByCandidateBase: Map<string, string[]>;
  namesBySessionId: Map<string, string[]>;
  resetNamesByTimestamp: Map<number, string[]>;
  scanError?: unknown;
};

export type ChatTrashProofCaptureStats = {
  directoryScans: number;
  indexedNames: number;
  candidateNameLookups: number;
};

export type ChatTrashProofCaptureContext = {
  readonly inventories: Map<string, DirectoryInventory>;
  readonly stats: ChatTrashProofCaptureStats;
};

/** Reuse immutable directory listings across one proof-capture pass. */
export function createChatTrashProofCaptureContext(): ChatTrashProofCaptureContext {
  return {
    inventories: new Map(),
    stats: { directoryScans: 0, indexedNames: 0, candidateNameLookups: 0 },
  };
}

type MutableEvidence = {
  missing: ChatTrashMissingProbe[];
  probeErrors: ChatTrashProbeError[];
  issues: ChatTrashProofIssue[];
  missingKeys: Set<string>;
  errorKeys: Set<string>;
  issueKeys: Set<string>;
};

type HeaderReadResult =
  | {
      status: "ok";
      header: ChatTrashTranscriptHeaderProof;
      headerAnomaly?: ChatTrashTranscriptHeaderAnomaly;
    }
  | { status: "missing" }
  | { status: "error" }
  | { status: "mismatch" };

type VariantReadResult =
  | { status: "ok"; proof: ChatTrashTranscriptVariantProof }
  | { status: "missing" }
  | { status: "error" }
  | { status: "mismatch" };

const MAX_HEADER_BYTES = 64 * 1024;
const MAX_GENERATIONS = 128;
const RESTART_HEADER_RACE_WINDOW_MS = 10_000;

function cleanRequired(value: string, name: string): string {
  const cleaned = value.trim();
  if (!cleaned) {
    throw new Error(`${name}_required`);
  }
  return cleaned;
}

function errorCode(error: unknown): string | null {
  if (!error || typeof error !== "object" || !("code" in error)) {
    return null;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code ? code : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function canonicalPath(filePath: string): string {
  return path.resolve(filePath);
}

function addMissing(evidence: MutableEvidence, filePath: string, operation: ChatTrashMissingProbe["operation"]): void {
  const key = `${operation}\0${filePath}`;
  if (evidence.missingKeys.has(key)) {
    return;
  }
  evidence.missingKeys.add(key);
  evidence.missing.push({ path: filePath, operation, code: "ENOENT" });
}

function addProbeError(
  evidence: MutableEvidence,
  filePath: string,
  operation: ChatTrashProbeError["operation"],
  error: unknown,
): void {
  const code = errorCode(error);
  if (code === "ENOENT") {
    addMissing(evidence, filePath, operation);
    return;
  }
  const message = errorMessage(error);
  const key = `${operation}\0${filePath}\0${code ?? ""}\0${message}`;
  if (evidence.errorKeys.has(key)) {
    return;
  }
  evidence.errorKeys.add(key);
  evidence.probeErrors.push({ path: filePath, operation, code, message });
}

function addIssue(evidence: MutableEvidence, issue: ChatTrashProofIssue): void {
  const key = `${issue.code}\0${issue.sessionId}\0${issue.path ?? ""}\0${issue.detail}`;
  if (evidence.issueKeys.has(key)) {
    return;
  }
  evidence.issueKeys.add(key);
  evidence.issues.push(issue);
}

function variantKind(fileName: string): {
  kind: ChatTrashTranscriptVariantKind;
  archiveTimestampMs: number | null;
} {
  const deletedAt = parseSessionArchiveTimestamp(fileName, "deleted");
  if (deletedAt !== null) {
    return { kind: "deleted", archiveTimestampMs: deletedAt };
  }
  const resetAt = parseSessionArchiveTimestamp(fileName, "reset");
  if (resetAt !== null) {
    return { kind: "reset", archiveTimestampMs: resetAt };
  }
  return { kind: "live", archiveTimestampMs: null };
}

function parsedHeader(record: unknown): ChatTrashTranscriptHeaderProof | null {
  if (!record || typeof record !== "object") {
    return null;
  }
  const row = record as Record<string, unknown>;
  if (
    row.type !== "session" ||
    typeof row.id !== "string" ||
    !row.id.trim() ||
    typeof row.timestamp !== "string" ||
    !row.timestamp.trim()
  ) {
    return null;
  }
  const timestamp = row.timestamp.trim();
  const timestampMs = Date.parse(timestamp);
  if (!Number.isFinite(timestampMs)) {
    return null;
  }
  return {
    id: row.id.trim(),
    timestamp,
    timestampMs,
    parentSession: typeof row.parentSession === "string" && row.parentSession.trim() ? row.parentSession.trim() : null,
  };
}

/**
 * Recognize the exact duplicate-header prefix produced by the old restart
 * fallback race: a fabricated header, its gateway-restart system entry, then
 * the runner-owned header matching the transcript filename. No user or agent
 * content may appear under the fabricated identity.
 */
function knownGatewayRestartHeaderRace(text: string, expectedSessionId: string): HeaderReadResult | null {
  const lines = text.split(/\r?\n/).slice(0, 3);
  if (lines.length < 3 || lines.some((line) => !line.trim())) {
    return null;
  }

  let leadingRecord: unknown;
  let noticeRecord: unknown;
  let expectedRecord: unknown;
  try {
    leadingRecord = JSON.parse(lines[0]);
    noticeRecord = JSON.parse(lines[1]);
    expectedRecord = JSON.parse(lines[2]);
  } catch {
    return null;
  }

  const leadingHeader = parsedHeader(leadingRecord);
  const expectedHeader = parsedHeader(expectedRecord);
  if (
    !leadingHeader ||
    leadingHeader.id === expectedSessionId ||
    !expectedHeader ||
    expectedHeader.id !== expectedSessionId ||
    expectedHeader.timestampMs > leadingHeader.timestampMs ||
    leadingHeader.timestampMs - expectedHeader.timestampMs > RESTART_HEADER_RACE_WINDOW_MS ||
    !noticeRecord ||
    typeof noticeRecord !== "object"
  ) {
    return null;
  }

  const notice = noticeRecord as Record<string, unknown>;
  const message =
    notice.message && typeof notice.message === "object" ? (notice.message as Record<string, unknown>) : null;
  const provenance =
    message?.provenance && typeof message.provenance === "object"
      ? (message.provenance as Record<string, unknown>)
      : null;
  const system =
    message?.playerOneSystem && typeof message.playerOneSystem === "object"
      ? (message.playerOneSystem as Record<string, unknown>)
      : null;
  const data = system?.data && typeof system.data === "object" ? (system.data as Record<string, unknown>) : null;
  const runId = typeof data?.runId === "string" ? data.runId.trim() : "";
  const restartId = typeof data?.restartId === "string" ? data.restartId.trim() : "";
  const rootRunId = typeof data?.rootRunId === "string" ? data.rootRunId.trim() : "";
  const expectedIdempotencyKey = restartId
    ? rootRunId
      ? `${rootRunId}:gateway-restart:${restartId}`
      : ""
    : `${runId}:gateway-restart`;
  if (
    notice.type !== "message" ||
    notice.parentId !== null ||
    notice.timestamp !== leadingHeader.timestamp ||
    message?.role !== "user" ||
    message.timestamp !== leadingHeader.timestampMs ||
    provenance?.kind !== "internal_system" ||
    system?.type !== "gateway-restart" ||
    system.rollupKey !== "gateway-restart" ||
    !runId ||
    !expectedIdempotencyKey ||
    message.idempotencyKey !== expectedIdempotencyKey
  ) {
    return null;
  }

  return {
    status: "ok",
    header: expectedHeader,
    headerAnomaly: {
      code: "gateway_restart_duplicate_header",
      leadingSessionId: leadingHeader.id,
    },
  };
}

function readTranscriptHeader(
  filePath: string,
  expectedSessionId: string,
  evidence: MutableEvidence,
): HeaderReadResult {
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(filePath, "r");
    const buffer = Buffer.alloc(MAX_HEADER_BYTES);
    const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
    const text = buffer.toString("utf8", 0, bytesRead);
    const newline = text.indexOf("\n");
    const firstLine = text.slice(0, newline >= 0 ? newline : text.length).trim();
    let parsed: Record<string, unknown> | null = null;
    if (firstLine) {
      try {
        parsed = JSON.parse(firstLine) as Record<string, unknown>;
      } catch {
        addIssue(evidence, {
          code: "invalid_transcript_header",
          sessionId: expectedSessionId,
          path: filePath,
          detail: "The first JSONL record is not valid JSON.",
        });
        return { status: "error" };
      }
    }
    if (
      !parsed ||
      parsed.type !== "session" ||
      typeof parsed.id !== "string" ||
      !parsed.id.trim() ||
      typeof parsed.timestamp !== "string" ||
      !parsed.timestamp.trim()
    ) {
      addIssue(evidence, {
        code: "invalid_transcript_header",
        sessionId: expectedSessionId,
        path: filePath,
        detail: "The first JSONL record is not a complete session header.",
      });
      return { status: "error" };
    }
    const headerId = parsed.id.trim();
    if (headerId !== expectedSessionId) {
      const knownRestartRace = knownGatewayRestartHeaderRace(text, expectedSessionId);
      if (knownRestartRace) {
        return knownRestartRace;
      }
      addIssue(evidence, {
        code: "transcript_header_session_id_mismatch",
        sessionId: expectedSessionId,
        path: filePath,
        detail: `Expected ${expectedSessionId}, found ${headerId}.`,
      });
      return { status: "mismatch" };
    }
    const timestamp = parsed.timestamp.trim();
    const timestampMs = Date.parse(timestamp);
    if (!Number.isFinite(timestampMs)) {
      addIssue(evidence, {
        code: "invalid_transcript_header",
        sessionId: expectedSessionId,
        path: filePath,
        detail: `Invalid session header timestamp: ${timestamp}.`,
      });
      return { status: "error" };
    }
    return {
      status: "ok",
      header: {
        id: headerId,
        timestamp,
        timestampMs,
        parentSession:
          typeof parsed.parentSession === "string" && parsed.parentSession.trim() ? parsed.parentSession.trim() : null,
      },
    };
  } catch (error) {
    addProbeError(evidence, filePath, "read", error);
    return errorCode(error) === "ENOENT" ? { status: "missing" } : { status: "error" };
  } finally {
    if (descriptor !== undefined) {
      fs.closeSync(descriptor);
    }
  }
}

function readVariant(filePath: string, expectedSessionId: string, evidence: MutableEvidence): VariantReadResult {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    addProbeError(evidence, filePath, "stat", error);
    return errorCode(error) === "ENOENT" ? { status: "missing" } : { status: "error" };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    addProbeError(evidence, filePath, "stat", new Error("Transcript candidate is not a non-symbolic regular file."));
    return { status: "error" };
  }
  const header = readTranscriptHeader(filePath, expectedSessionId, evidence);
  if (header.status !== "ok") {
    return { status: header.status };
  }
  const classified = variantKind(path.basename(filePath));
  return {
    status: "ok",
    proof: {
      path: canonicalPath(filePath),
      kind: classified.kind,
      archiveTimestampMs: classified.archiveTimestampMs,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      header: header.header,
      ...(header.headerAnomaly ? { headerAnomaly: header.headerAnomaly } : {}),
    },
  };
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child);
  }
  return Object.freeze(value);
}

function createEvidence(): MutableEvidence {
  return {
    missing: [],
    probeErrors: [],
    issues: [],
    missingKeys: new Set(),
    errorKeys: new Set(),
    issueKeys: new Set(),
  };
}

function scanDirectory(
  directoryValue: string,
  inventories: Map<string, DirectoryInventory>,
  evidence: MutableEvidence,
  stats?: ChatTrashProofCaptureStats,
): DirectoryInventory {
  const directory = canonicalPath(directoryValue);
  const existing = inventories.get(directory);
  if (existing) {
    if (existing.scanError !== undefined) {
      addProbeError(evidence, directory, "readdir", existing.scanError);
    }
    return existing;
  }
  const inventory: DirectoryInventory = {
    directory,
    names: [],
    namesByCandidateBase: new Map(),
    namesBySessionId: new Map(),
    resetNamesByTimestamp: new Map(),
  };
  inventories.set(directory, inventory);
  try {
    inventory.names = fs
      .readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() || entry.isSymbolicLink())
      .map((entry) => entry.name)
      .toSorted((left, right) => left.localeCompare(right));
    if (stats) {
      stats.directoryScans += 1;
      stats.indexedNames += inventory.names.length;
    }
    const addName = <K>(map: Map<K, string[]>, key: K, name: string): void => {
      const names = map.get(key) ?? [];
      names.push(name);
      map.set(key, names);
    };
    for (const name of inventory.names) {
      const sessionId = parseUsageCountedSessionIdFromFileName(name);
      if (sessionId) {
        addName(inventory.namesBySessionId, sessionId, name);
      }
      const deletedMarker = name.lastIndexOf(".deleted.");
      const resetMarker = name.lastIndexOf(".reset.");
      const archiveMarker = Math.max(deletedMarker, resetMarker);
      addName(inventory.namesByCandidateBase, archiveMarker > 0 ? name.slice(0, archiveMarker) : name, name);
      const resetTimestamp = parseSessionArchiveTimestamp(name, "reset");
      if (resetTimestamp !== null) {
        addName(inventory.resetNamesByTimestamp, resetTimestamp, name);
      }
    }
  } catch (error) {
    inventory.scanError = error;
    addProbeError(evidence, directory, "readdir", error);
  }
  return inventory;
}

function resolveCandidates(
  params: CaptureChatTrashProofParams,
  sessionId: string,
  inventories: Map<string, DirectoryInventory>,
  evidence: MutableEvidence,
  captureContext?: ChatTrashProofCaptureContext,
): string[] {
  const candidates = resolveSessionTranscriptCandidates(
    sessionId,
    params.storePath,
    sessionId === params.currentSessionId ? params.sessionFile : undefined,
    params.agentId,
  )
    .map(canonicalPath)
    .filter((candidate, index, values) => values.indexOf(candidate) === index)
    .toSorted((left, right) => left.localeCompare(right));
  for (const candidate of candidates) {
    scanDirectory(path.dirname(candidate), inventories, evidence, captureContext?.stats);
  }
  return candidates;
}

function collectGenerationPaths(
  sessionId: string,
  candidatePaths: readonly string[],
  inventories: Map<string, DirectoryInventory>,
  knownPaths: ReadonlySet<string>,
  stats?: ChatTrashProofCaptureStats,
): string[] {
  const paths = new Set<string>([...knownPaths].map(canonicalPath));
  const basesByDirectory = new Map<string, Set<string>>();
  for (const candidate of candidatePaths) {
    paths.add(candidate);
    const directory = canonicalPath(path.dirname(candidate));
    const names = basesByDirectory.get(directory) ?? new Set<string>();
    names.add(path.basename(candidate));
    basesByDirectory.set(directory, names);
  }
  for (const [directory, bases] of basesByDirectory) {
    const inventory = inventories.get(directory);
    if (!inventory) {
      continue;
    }
    const matchingNames = new Set(inventory.namesBySessionId.get(sessionId) ?? []);
    for (const base of bases) {
      for (const name of inventory.namesByCandidateBase.get(base) ?? []) {
        matchingNames.add(name);
      }
    }
    if (stats) {
      stats.candidateNameLookups += matchingNames.size;
    }
    for (const name of matchingNames) {
      paths.add(canonicalPath(path.join(inventory.directory, name)));
    }
  }
  return [...paths].toSorted((left, right) => left.localeCompare(right));
}

function collectGeneration(
  params: CaptureChatTrashProofParams,
  sessionId: string,
  inventories: Map<string, DirectoryInventory>,
  knownPaths: ReadonlySet<string>,
  evidence: MutableEvidence,
): ChatTrashGenerationProof {
  const candidatePaths = resolveCandidates(params, sessionId, inventories, evidence, params.captureContext);
  const variants: ChatTrashTranscriptVariantProof[] = [];
  for (const filePath of collectGenerationPaths(
    sessionId,
    candidatePaths,
    inventories,
    knownPaths,
    params.captureContext?.stats,
  )) {
    const result = readVariant(filePath, sessionId, evidence);
    if (result.status === "ok") {
      variants.push(result.proof);
    }
  }
  const uniqueVariants = [...new Map(variants.map((variant) => [variant.path, variant])).values()].toSorted(
    (left, right) => left.path.localeCompare(right.path),
  );
  const timestamps = [
    ...new Map(uniqueVariants.map((variant) => [variant.header.timestampMs, variant.header.timestamp])).entries(),
  ];
  if (timestamps.length > 1) {
    addIssue(evidence, {
      code: "generation_header_timestamp_conflict",
      sessionId,
      path: null,
      detail: `Found ${timestamps.length} different creation timestamps for one session ID.`,
    });
  }
  const [headerTimestampMs, headerTimestamp] =
    timestamps.length === 1 ? [timestamps[0][0], timestamps[0][1]] : [null, null];
  return {
    sessionId,
    candidatePaths,
    headerTimestamp,
    headerTimestampMs,
    variants: uniqueVariants,
  };
}

function findResetPredecessors(
  generation: ChatTrashGenerationProof,
  inventories: Map<string, DirectoryInventory>,
  knownPathsByGeneration: Map<string, Set<string>>,
  evidence: MutableEvidence,
  stats?: ChatTrashProofCaptureStats,
): string[] {
  if (generation.headerTimestampMs === null) {
    return [];
  }
  const predecessorIds = new Set<string>();
  const generationDirectories = new Set([
    ...generation.candidatePaths.map((candidate) => canonicalPath(path.dirname(candidate))),
    ...generation.variants.map((variant) => canonicalPath(path.dirname(variant.path))),
  ]);
  for (const directory of generationDirectories) {
    const inventory = inventories.get(directory);
    if (!inventory) {
      continue;
    }
    const matchingNames = inventory.resetNamesByTimestamp.get(generation.headerTimestampMs) ?? [];
    if (stats) {
      stats.candidateNameLookups += matchingNames.length;
    }
    for (const name of matchingNames) {
      const predecessorId = parseUsageCountedSessionIdFromFileName(name);
      const filePath = canonicalPath(path.join(inventory.directory, name));
      if (!predecessorId) {
        addIssue(evidence, {
          code: "invalid_transcript_header",
          sessionId: generation.sessionId,
          path: filePath,
          detail: "A timestamp-matched reset archive has no valid session ID in its filename.",
        });
        continue;
      }
      const result = readVariant(filePath, predecessorId, evidence);
      if (result.status !== "ok") {
        continue;
      }
      predecessorIds.add(predecessorId);
      const paths = knownPathsByGeneration.get(predecessorId) ?? new Set<string>();
      paths.add(filePath);
      knownPathsByGeneration.set(predecessorId, paths);
    }
  }
  const ids = [...predecessorIds].toSorted((left, right) => left.localeCompare(right));
  if (ids.length > 1) {
    addIssue(evidence, {
      code: "ambiguous_reset_predecessor",
      sessionId: generation.sessionId,
      path: null,
      detail: `Found multiple reset predecessors: ${ids.join(", ")}.`,
    });
  }
  return ids;
}

function resolveLineageStatus(params: {
  current: ChatTrashGenerationProof;
  evidence: MutableEvidence;
}): ChatTrashLineageStatus {
  if (params.evidence.probeErrors.length > 0) {
    return "probe_error";
  }
  if (params.evidence.issues.length > 0) {
    return "ambiguous";
  }
  if (params.current.variants.length === 0) {
    return "current_absent";
  }
  return "complete";
}

/**
 * Capture immutable filesystem evidence for one chat generation and every
 * predecessor that can be proven through reset archive timestamps and headers.
 * The helper never mutates transcripts, indexes, or session-store state.
 */
export function captureChatTrashProof(paramsValue: CaptureChatTrashProofParams): ChatTrashProofSnapshotV1 {
  const params: CaptureChatTrashProofParams = {
    ...paramsValue,
    sessionKey: cleanRequired(paramsValue.sessionKey, "session_key"),
    agentId: cleanRequired(paramsValue.agentId, "agent_id"),
    currentSessionId: cleanRequired(paramsValue.currentSessionId, "current_session_id"),
    storePath: cleanRequired(paramsValue.storePath, "store_path"),
    sessionFile: paramsValue.sessionFile?.trim() || undefined,
    parentKey: paramsValue.parentKey?.trim() || null,
    parentRelation: paramsValue.parentRelation ?? null,
  };
  if (Boolean(params.parentKey) !== Boolean(params.parentRelation)) {
    throw new Error("parent_key_and_relation_must_be_provided_together");
  }

  const evidence = createEvidence();
  const inventories = params.captureContext?.inventories ?? new Map<string, DirectoryInventory>();
  const knownPathsByGeneration = new Map<string, Set<string>>();
  const generationIds: string[] = [];
  const generations: ChatTrashGenerationProof[] = [];
  const queued = new Set<string>([params.currentSessionId]);
  const queue = [params.currentSessionId];

  while (queue.length > 0 && generations.length < MAX_GENERATIONS) {
    const sessionId = queue.shift()!;
    generationIds.push(sessionId);
    const generation = collectGeneration(
      params,
      sessionId,
      inventories,
      knownPathsByGeneration.get(sessionId) ?? new Set(),
      evidence,
    );
    generations.push(generation);
    for (const predecessorId of findResetPredecessors(
      generation,
      inventories,
      knownPathsByGeneration,
      evidence,
      params.captureContext?.stats,
    )) {
      if (queued.has(predecessorId)) {
        if (predecessorId === sessionId) {
          addIssue(evidence, {
            code: "reset_predecessor_cycle",
            sessionId,
            path: null,
            detail: "A reset archive points back to the same generation.",
          });
        }
        continue;
      }
      queued.add(predecessorId);
      queue.push(predecessorId);
    }
  }
  if (queue.length > 0) {
    addIssue(evidence, {
      code: "generation_limit_exceeded",
      sessionId: params.currentSessionId,
      path: null,
      detail: `More than ${MAX_GENERATIONS} transcript generations were discovered.`,
    });
  }

  const current = generations[0];
  const snapshot: ChatTrashProofSnapshotV1 = {
    version: CHAT_TRASH_PROOF_VERSION,
    capturedAt: new Date().toISOString(),
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    currentSessionId: params.currentSessionId,
    parent:
      params.parentKey && params.parentRelation ? { key: params.parentKey, relation: params.parentRelation } : null,
    generationIds,
    generations,
    lineageStatus: resolveLineageStatus({ current, evidence }),
    missing: evidence.missing.toSorted((left, right) => left.path.localeCompare(right.path)),
    probeErrors: evidence.probeErrors.toSorted((left, right) => left.path.localeCompare(right.path)),
    issues: evidence.issues,
  };
  forgetFailedListings(params.captureContext);
  return deepFreeze(snapshot);
}

/**
 * A capture context hands later captures the listings that succeeded, never
 * one that failed. The capture that met the failure has recorded it as a probe
 * error. Kept, it would make every later capture in the pass report the same
 * error and come out unproven, so one transient EMFILE on a listing would
 * leave a whole reaper run's transcripts unproven, and the reaper retires an
 * unproven chat's references while leaving its files where they are (#10).
 */
function forgetFailedListings(captureContext: ChatTrashProofCaptureContext | undefined): void {
  if (!captureContext) {
    return;
  }
  for (const [directory, inventory] of captureContext.inventories) {
    if (inventory.scanError !== undefined) {
      captureContext.inventories.delete(directory);
    }
  }
}

export type ChatTrashDeletedArchiveRestoreResult = Readonly<{
  archivePath: string;
  livePath: string;
  snapshot: ChatTrashProofSnapshotV1;
}>;

function sameParent(left: ChatTrashParentProof | null, right: ChatTrashParentProof | null): boolean {
  return left?.key === right?.key && left?.relation === right?.relation;
}

/**
 * Bring one validated legacy `.deleted.*` current-generation transcript back
 * to its canonical live path. Reset archives remain lineage evidence and are
 * never restored. A fresh proof must preserve the exact generation identity
 * before the caller may record Trash state.
 */
export function restoreCapturedDeletedChatTranscript(params: {
  snapshot: ChatTrashProofSnapshotV1;
  storePath: string;
  sessionFile?: string;
}): ChatTrashDeletedArchiveRestoreResult {
  const snapshot = params.snapshot;
  if (snapshot.version !== CHAT_TRASH_PROOF_VERSION) {
    throw new Error("unsupported_trash_proof_version");
  }
  if (snapshot.lineageStatus !== "complete" || snapshot.probeErrors.length > 0 || snapshot.issues.length > 0) {
    throw new Error("deleted_archive_proof_is_not_complete");
  }
  const current = snapshot.generations[0];
  if (!current || current.sessionId !== snapshot.currentSessionId) {
    throw new Error("deleted_archive_current_generation_mismatch");
  }
  if (current.variants.length === 0 || current.variants.some((variant) => variant.kind !== "deleted")) {
    throw new Error("deleted_archive_current_variants_are_not_exclusively_deleted");
  }
  const deletedVariant = [...current.variants].toSorted(
    (left, right) =>
      (right.archiveTimestampMs ?? -1) - (left.archiveTimestampMs ?? -1) || right.path.localeCompare(left.path),
  )[0];
  if (deletedVariant.header.id !== snapshot.currentSessionId) {
    throw new Error("deleted_archive_header_identity_mismatch");
  }

  const restored = restoreExactDeletedSessionTranscript({
    sessionId: snapshot.currentSessionId,
    storePath: params.storePath,
    sessionFile: params.sessionFile,
    agentId: snapshot.agentId,
    archivePath: deletedVariant.path,
  });
  const refreshed = captureChatTrashProof({
    sessionKey: snapshot.sessionKey,
    agentId: snapshot.agentId,
    currentSessionId: snapshot.currentSessionId,
    storePath: params.storePath,
    sessionFile: params.sessionFile,
    parentKey: snapshot.parent?.key,
    parentRelation: snapshot.parent?.relation,
  });
  const refreshedCurrent = refreshed.generations[0];
  const expectedCurrentVariants = current.variants
    .map((variant) =>
      variant.path === deletedVariant.path
        ? {
            ...variant,
            path: restored.livePath,
            kind: "live" as const,
            archiveTimestampMs: null,
          }
        : variant,
    )
    .toSorted((left, right) => left.path.localeCompare(right.path));
  if (
    refreshed.lineageStatus !== "complete" ||
    refreshed.probeErrors.length > 0 ||
    refreshed.issues.length > 0 ||
    refreshed.sessionKey !== snapshot.sessionKey ||
    refreshed.agentId !== snapshot.agentId ||
    refreshed.currentSessionId !== snapshot.currentSessionId ||
    !sameParent(refreshed.parent, snapshot.parent) ||
    JSON.stringify(refreshed.generationIds) !== JSON.stringify(snapshot.generationIds) ||
    refreshed.generations.length !== snapshot.generations.length ||
    !refreshedCurrent ||
    refreshedCurrent.sessionId !== current.sessionId ||
    JSON.stringify(refreshedCurrent.candidatePaths) !== JSON.stringify(current.candidatePaths) ||
    refreshedCurrent.headerTimestamp !== current.headerTimestamp ||
    refreshedCurrent.headerTimestampMs !== current.headerTimestampMs ||
    JSON.stringify(refreshedCurrent.variants) !== JSON.stringify(expectedCurrentVariants)
  ) {
    throw new Error("deleted_archive_identity_changed_after_restore");
  }
  for (let index = 1; index < snapshot.generations.length; index += 1) {
    if (JSON.stringify(refreshed.generations[index]) !== JSON.stringify(snapshot.generations[index])) {
      throw new Error("deleted_archive_lineage_changed_after_restore");
    }
  }
  return deepFreeze({ ...restored, snapshot: refreshed });
}

export type ChatTrashRuntimeIdentity = Readonly<{
  sessionKey: string;
  sessionId: string;
  agentId: string;
  parent?: ChatTrashParentProof | null;
}>;

export type ChatTrashIdentityVerification =
  | Readonly<{ ok: true; runtimeState: "present" | "already_absent" }>
  | Readonly<{
      ok: false;
      code:
        | "unsupported_proof_version"
        | "requested_session_key_mismatch"
        | "requested_session_id_mismatch"
        | "runtime_session_key_mismatch"
        | "runtime_session_id_mismatch"
        | "runtime_agent_id_mismatch"
        | "runtime_parent_mismatch";
      expected: string;
      actual: string;
    }>;

function parentIdentity(parent: ChatTrashParentProof | null | undefined): string {
  return parent ? `${parent.relation}:${parent.key}` : "none";
}

/** Reject deletion when a mutable runtime row no longer matches the snapshot. */
export function verifyChatTrashProofIdentity(params: {
  snapshot: ChatTrashProofSnapshotV1;
  requestedSessionKey: string;
  requestedSessionId: string;
  runtime?: ChatTrashRuntimeIdentity | null;
}): ChatTrashIdentityVerification {
  const { snapshot } = params;
  if (snapshot.version !== CHAT_TRASH_PROOF_VERSION) {
    return {
      ok: false,
      code: "unsupported_proof_version",
      expected: String(CHAT_TRASH_PROOF_VERSION),
      actual: String(snapshot.version),
    };
  }
  if (params.requestedSessionKey !== snapshot.sessionKey) {
    return {
      ok: false,
      code: "requested_session_key_mismatch",
      expected: snapshot.sessionKey,
      actual: params.requestedSessionKey,
    };
  }
  if (params.requestedSessionId !== snapshot.currentSessionId) {
    return {
      ok: false,
      code: "requested_session_id_mismatch",
      expected: snapshot.currentSessionId,
      actual: params.requestedSessionId,
    };
  }
  const runtime = params.runtime;
  if (!runtime) {
    return { ok: true, runtimeState: "already_absent" };
  }
  if (runtime.sessionKey !== snapshot.sessionKey) {
    return {
      ok: false,
      code: "runtime_session_key_mismatch",
      expected: snapshot.sessionKey,
      actual: runtime.sessionKey,
    };
  }
  if (runtime.sessionId !== snapshot.currentSessionId) {
    return {
      ok: false,
      code: "runtime_session_id_mismatch",
      expected: snapshot.currentSessionId,
      actual: runtime.sessionId,
    };
  }
  if (runtime.agentId !== snapshot.agentId) {
    return {
      ok: false,
      code: "runtime_agent_id_mismatch",
      expected: snapshot.agentId,
      actual: runtime.agentId,
    };
  }
  if (runtime.parent !== undefined && parentIdentity(runtime.parent) !== parentIdentity(snapshot.parent)) {
    return {
      ok: false,
      code: "runtime_parent_mismatch",
      expected: parentIdentity(snapshot.parent),
      actual: parentIdentity(runtime.parent),
    };
  }
  return { ok: true, runtimeState: "present" };
}

export function assertChatTrashProofIdentity(
  params: Parameters<typeof verifyChatTrashProofIdentity>[0],
): ChatTrashIdentityVerification & { ok: true } {
  const result = verifyChatTrashProofIdentity(params);
  if (!result.ok) {
    throw new Error(`${result.code}: expected=${result.expected} actual=${result.actual}`);
  }
  return result;
}

export type ChatTrashAbsenceVerification = Readonly<{
  ok: boolean;
  capturedGenerationsAbsent: boolean;
  completeHistoryAbsent: boolean;
  lineageStatus: ChatTrashLineageStatus;
  generationIds: readonly string[];
  remainingPaths: readonly string[];
  missing: readonly ChatTrashMissingProbe[];
  probeErrors: readonly ChatTrashProbeError[];
}>;

/**
 * Prove that every captured generation has no live, deleted, or reset variant
 * left in any directory/candidate represented by the immutable snapshot.
 */
export function verifyCapturedChatTrashGenerationsAbsent(
  snapshot: ChatTrashProofSnapshotV1,
): ChatTrashAbsenceVerification {
  const evidence = createEvidence();
  const remaining = new Set<string>();
  const generationIds = new Set(snapshot.generationIds);
  const directories = new Set<string>();
  const exactPaths = new Set<string>();
  for (const generation of snapshot.generations) {
    for (const candidate of generation.candidatePaths) {
      exactPaths.add(candidate);
      directories.add(canonicalPath(path.dirname(candidate)));
    }
    for (const variant of generation.variants) {
      exactPaths.add(variant.path);
      directories.add(canonicalPath(path.dirname(variant.path)));
    }
  }

  for (const filePath of exactPaths) {
    try {
      if (fs.statSync(filePath).isFile()) {
        remaining.add(canonicalPath(filePath));
      }
    } catch (error) {
      addProbeError(evidence, filePath, "stat", error);
    }
  }
  for (const directory of directories) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      addProbeError(evidence, directory, "readdir", error);
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() && !entry.isSymbolicLink()) {
        continue;
      }
      const parsedSessionId = parseUsageCountedSessionIdFromFileName(entry.name);
      if (!parsedSessionId || !generationIds.has(parsedSessionId)) {
        continue;
      }
      remaining.add(canonicalPath(path.join(directory, entry.name)));
    }
  }
  const capturedGenerationsAbsent = remaining.size === 0 && evidence.probeErrors.length === 0;
  return deepFreeze({
    ok: capturedGenerationsAbsent,
    capturedGenerationsAbsent,
    completeHistoryAbsent: capturedGenerationsAbsent && snapshot.lineageStatus === "complete",
    lineageStatus: snapshot.lineageStatus,
    generationIds: [...snapshot.generationIds],
    remainingPaths: [...remaining].toSorted((left, right) => left.localeCompare(right)),
    missing: evidence.missing.toSorted((left, right) => left.path.localeCompare(right.path)),
    probeErrors: evidence.probeErrors.toSorted((left, right) => left.path.localeCompare(right.path)),
  });
}

export type ChatTrashHistoryIndexDropResult = Readonly<{
  ok: boolean;
  droppedSessionIds: readonly string[];
  failures: readonly Readonly<{ sessionId: string; message: string }>[];
}>;

/** Drop both persisted paging tables and runtime hash state for every generation. */
export function dropCapturedChatTrashHistoryIndexes(
  snapshot: ChatTrashProofSnapshotV1,
  drop: (sessionId: string) => void = dropIndex,
): ChatTrashHistoryIndexDropResult {
  const droppedSessionIds: string[] = [];
  const failures: Array<{ sessionId: string; message: string }> = [];
  for (const sessionId of snapshot.generationIds) {
    try {
      drop(sessionId);
      droppedSessionIds.push(sessionId);
    } catch (error) {
      failures.push({ sessionId, message: errorMessage(error) });
    }
  }
  return deepFreeze({
    ok: failures.length === 0,
    droppedSessionIds,
    failures,
  });
}

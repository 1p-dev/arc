import fs from "node:fs";
import path from "node:path";
import { parseSessionArchiveTimestamp, parseUsageCountedSessionIdFromFileName } from "../config/sessions/artifacts.js";
import { openTranscriptSync } from "../sessions/transcript-file.js";
import { dropIndex } from "./chat-history-index.js";
import { getSessionDirInventory } from "./session-dir-inventory-cache.js";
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

/**
 * One directory's listing, indexed. Each list holds names in name order; the
 * maps are only ever read with `get`, so the order of their keys means nothing.
 */
type DirectoryInventory = {
  directory: string;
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

/**
 * Reuse immutable directory listings across one proof-capture pass.
 * prepareChatTrashProofCapture fills it without blocking the event loop.
 */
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
    descriptor = openTranscriptSync(filePath);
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

/** An inventory being filled, with the lists that hold more than one name. */
type InventoryBuild = {
  inventory: DirectoryInventory;
  indexedNames: number;
  sharedLists: string[][];
};

function newInventoryBuild(directory: string): InventoryBuild {
  return {
    inventory: {
      directory,
      namesByCandidateBase: new Map(),
      namesBySessionId: new Map(),
      resetNamesByTimestamp: new Map(),
    },
    indexedNames: 0,
    sharedLists: [],
  };
}

function addInventoryName<K>(build: InventoryBuild, map: Map<K, string[]>, key: K, name: string): void {
  const names = map.get(key);
  if (!names) {
    map.set(key, [name]);
    return;
  }
  names.push(name);
  if (names.length === 2) {
    build.sharedLists.push(names);
  }
}

/** Index one listed file name. Its lists stay in listing order until they are sorted. */
function indexInventoryName(build: InventoryBuild, name: string): void {
  const { inventory } = build;
  build.indexedNames += 1;
  const sessionId = parseUsageCountedSessionIdFromFileName(name);
  if (sessionId) {
    addInventoryName(build, inventory.namesBySessionId, sessionId, name);
  }
  const deletedMarker = name.lastIndexOf(".deleted.");
  const resetMarker = name.lastIndexOf(".reset.");
  const archiveMarker = Math.max(deletedMarker, resetMarker);
  addInventoryName(
    build,
    inventory.namesByCandidateBase,
    archiveMarker > 0 ? name.slice(0, archiveMarker) : name,
    name,
  );
  const resetTimestamp = parseSessionArchiveTimestamp(name, "reset");
  if (resetTimestamp !== null) {
    addInventoryName(build, inventory.resetNamesByTimestamp, resetTimestamp, name);
  }
}

/**
 * Name order for a list filled from readdirSync. Until #10 the whole listing
 * was sorted with this and the lists filled from it; sorting each list on its
 * own gives the same lists, ties included, because the sort is stable and a
 * stable sort leaves any subset of the listing in the order a stable sort of
 * that subset alone gives. On a passthrough directory of 107,000 entries
 * nearly every list holds one name, so a few short lists are sorted instead
 * of the whole directory.
 */
function compareNames(left: string, right: string): number {
  return left.localeCompare(right);
}

/**
 * The same order for a list filled in any listing order. readdirSync's
 * listing comes back in byte order (libuv sorts it with strcmp), so names the
 * collation ties stay in byte order, and this breaks ties the same way. A
 * name's UTF-8 is its bytes on disk unless they were not valid UTF-8, which
 * leaves a U+FFFD in it; the asynchronous inventory hands such a directory
 * back to the synchronous scan.
 */
function compareNamesFromAnyListing(left: string, right: string): number {
  return left.localeCompare(right) || Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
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
  try {
    const cached = getSessionDirInventory(directory);
    if (stats && !cached.fromCache) {
      stats.directoryScans += 1;
      stats.indexedNames += cached.indexedCount;
    }
    const inventory: DirectoryInventory = {
      directory,
      namesBySessionId: cached.namesBySessionId as Map<string, string[]>,
      namesByCandidateBase: cached.namesByCandidateBase as Map<string, string[]>,
      resetNamesByTimestamp: cached.resetNamesByTimestamp as Map<number, string[]>,
    };
    inventories.set(directory, inventory);
    return inventory;
  } catch (error) {
    const inventory = newInventoryBuild(directory).inventory;
    inventory.scanError = error;
    inventories.set(directory, inventory);
    addProbeError(evidence, directory, "readdir", error);
    return inventory;
  }
}

// Entries the asynchronous inventory indexes, and shared lists it sorts,
// between two turns of the event loop: well under a millisecond of work each.
const INVENTORY_YIELD_EVERY = 512;
// Entries one asynchronous read hands back; the read runs off the main thread.
// Much larger is slower, not faster: Node hands buffered entries out with an
// array shift, and 16,384 took a 107,000-entry listing from 0.3s to 1.3s.
const INVENTORY_READ_BUFFER = 1_024;

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

/**
 * The inventory scanDirectory builds, built without blocking the event loop:
 * the directory is read asynchronously, and the indexing and sorting yield
 * every INVENTORY_YIELD_EVERY entries or lists. Null when the listing fails at
 * any point, so a failure is never kept as a partial inventory and the
 * synchronous scan records it with exactly the evidence it always has; null
 * too for a name that was not valid UTF-8, whose byte order this listing
 * cannot recover.
 */
async function buildDirectoryInventoryAsync(directory: string): Promise<InventoryBuild | null> {
  const build = newInventoryBuild(directory);
  try {
    const handle = await fs.promises.opendir(directory, { bufferSize: INVENTORY_READ_BUFFER });
    let listed = 0;
    // The iterator closes the handle when the loop ends, returns or throws.
    for await (const entry of handle) {
      if (entry.isFile() || entry.isSymbolicLink()) {
        if (entry.name.includes("\uFFFD")) {
          return null;
        }
        indexInventoryName(build, entry.name);
      }
      listed += 1;
      if (listed % INVENTORY_YIELD_EVERY === 0) {
        await yieldToEventLoop();
      }
    }
  } catch {
    return null;
  }
  for (let index = 0; index < build.sharedLists.length; index += 1) {
    if (index > 0 && index % INVENTORY_YIELD_EVERY === 0) {
      await yieldToEventLoop();
    }
    build.sharedLists[index].sort(compareNamesFromAnyListing);
  }
  return build;
}

function transcriptCandidatePaths(params: CaptureChatTrashProofParams, sessionId: string): string[] {
  return resolveSessionTranscriptCandidates(
    sessionId,
    params.storePath,
    sessionId === params.currentSessionId ? params.sessionFile : undefined,
    params.agentId,
  )
    .map(canonicalPath)
    .filter((candidate, index, values) => values.indexOf(candidate) === index)
    .toSorted((left, right) => left.localeCompare(right));
}

function resolveCandidates(
  params: CaptureChatTrashProofParams,
  sessionId: string,
  inventories: Map<string, DirectoryInventory>,
  evidence: MutableEvidence,
  captureContext?: ChatTrashProofCaptureContext,
): string[] {
  const candidates = transcriptCandidatePaths(params, sessionId);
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

function normaliseCaptureParams(paramsValue: CaptureChatTrashProofParams): CaptureChatTrashProofParams {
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
  return params;
}

/**
 * List, without one long synchronous stretch, the directories that
 * captureChatTrashProof with the same params lists as it starts, and leave
 * their inventories in `params.captureContext`, where that call then finds
 * them. A directory of 107,000 entries took 260 to 280ms to list in one tick
 * on a tenant; this reads it off the main thread and indexes it in short
 * stretches (#10).
 *
 * It only ever saves the capture work. The inventory is the one the
 * synchronous scan builds, the same names in the same lists in the same
 * order. A directory whose listing fails is left out, so the capture lists it
 * itself and records the failure exactly as before; so is one that predecessor
 * generations reach and the current one does not. It never throws: params the
 * capture refuses are left for the capture to refuse.
 */
export async function prepareChatTrashProofCapture(paramsValue: CaptureChatTrashProofParams): Promise<void> {
  const captureContext = paramsValue.captureContext;
  if (!captureContext) {
    return;
  }
  let directories: Set<string>;
  try {
    const params = normaliseCaptureParams(paramsValue);
    directories = new Set(
      transcriptCandidatePaths(params, params.currentSessionId).map((candidate) =>
        canonicalPath(path.dirname(candidate)),
      ),
    );
  } catch {
    return;
  }
  for (const directory of directories) {
    if (captureContext.inventories.has(directory)) {
      continue;
    }
    const build = await buildDirectoryInventoryAsync(directory);
    // A capture that listed the directory meanwhile made the pass's inventory.
    if (!build || captureContext.inventories.has(directory)) {
      continue;
    }
    captureContext.inventories.set(directory, build.inventory);
    captureContext.stats.directoryScans += 1;
    captureContext.stats.indexedNames += build.indexedNames;
  }
}

/**
 * Capture immutable filesystem evidence for one chat generation and every
 * predecessor that can be proven through reset archive timestamps and headers.
 * The helper never mutates transcripts, indexes, or session-store state.
 */
export function captureChatTrashProof(paramsValue: CaptureChatTrashProofParams): ChatTrashProofSnapshotV1 {
  const params = normaliseCaptureParams(paramsValue);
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
 * The names a set of absence checks needs from each of their directories,
 * listed once for all of them by prepareChatTrashAbsenceCheck.
 */
export type ChatTrashAbsenceListing = Readonly<{
  /** The generations the listing looked for. */
  generationIds: ReadonlySet<string>;
  /** Per directory it listed, the files and links whose names carry one of them. */
  namesByDirectory: ReadonlyMap<string, readonly string[]>;
}>;

/** The paths and directories an absence check of `snapshot` looks at. */
function absenceTargets(snapshot: ChatTrashProofSnapshotV1): { exactPaths: Set<string>; directories: Set<string> } {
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
  return { exactPaths, directories };
}

/**
 * The names in `directory` that carry one of `generationIds`, read without one
 * long synchronous stretch, as buildDirectoryInventoryAsync reads. Null when
 * the listing fails, so the absence check lists the directory itself and
 * records the failure exactly as before.
 */
async function listGenerationNamesAsync(
  directory: string,
  generationIds: ReadonlySet<string>,
): Promise<string[] | null> {
  const names: string[] = [];
  try {
    const handle = await fs.promises.opendir(directory, { bufferSize: INVENTORY_READ_BUFFER });
    let listed = 0;
    for await (const entry of handle) {
      if (entry.isFile() || entry.isSymbolicLink()) {
        const sessionId = parseUsageCountedSessionIdFromFileName(entry.name);
        if (sessionId && generationIds.has(sessionId)) {
          names.push(entry.name);
        }
      }
      listed += 1;
      if (listed % INVENTORY_YIELD_EVERY === 0) {
        await yieldToEventLoop();
      }
    }
  } catch {
    return null;
  }
  return names;
}

/**
 * List, once and without one long synchronous stretch, every directory the
 * absence checks of `snapshots` look at, so each check can use the listing
 * instead of reading a directory synchronously of its own. The reaper confirms
 * a batch's removals this way: on a passthrough directory of 107,000 entries
 * one synchronous listing took 120 to 160ms, once for every drained
 * quarantine (#10).
 *
 * Take it after the files have been removed: it is evidence of absence only
 * from the moment it starts. It never throws; a directory whose listing fails
 * is left out, and the check then lists it itself.
 */
export async function prepareChatTrashAbsenceCheck(
  snapshots: readonly ChatTrashProofSnapshotV1[],
): Promise<ChatTrashAbsenceListing> {
  const generationIds = new Set<string>();
  const directories = new Set<string>();
  for (const snapshot of snapshots) {
    for (const sessionId of snapshot.generationIds) {
      generationIds.add(sessionId);
    }
    for (const directory of absenceTargets(snapshot).directories) {
      directories.add(directory);
    }
  }
  const namesByDirectory = new Map<string, readonly string[]>();
  for (const directory of directories) {
    const names = await listGenerationNamesAsync(directory, generationIds);
    if (names) {
      namesByDirectory.set(directory, names);
    }
  }
  return { generationIds, namesByDirectory };
}

/**
 * Prove that every captured generation has no live, deleted, or reset variant
 * left in any directory/candidate represented by the immutable snapshot.
 *
 * With a `listing` from prepareChatTrashAbsenceCheck that covers the
 * snapshot's generations, a directory it listed is read from it rather than
 * listed again here; one it could not list is listed here, as before. The
 * exact paths are always stat'ed here.
 */
export function verifyCapturedChatTrashGenerationsAbsent(
  snapshot: ChatTrashProofSnapshotV1,
  listing?: ChatTrashAbsenceListing,
): ChatTrashAbsenceVerification {
  const evidence = createEvidence();
  const remaining = new Set<string>();
  const generationIds = new Set(snapshot.generationIds);
  const { exactPaths, directories } = absenceTargets(snapshot);
  const listed =
    listing && snapshot.generationIds.every((sessionId) => listing.generationIds.has(sessionId))
      ? listing.namesByDirectory
      : undefined;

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
    const names = listed?.get(directory);
    if (names) {
      for (const name of names) {
        const parsedSessionId = parseUsageCountedSessionIdFromFileName(name);
        if (!parsedSessionId || !generationIds.has(parsedSessionId)) {
          continue;
        }
        remaining.add(canonicalPath(path.join(directory, name)));
      }
      continue;
    }
    try {
      const inventory = getSessionDirInventory(directory);
      for (const sessionId of generationIds) {
        for (const name of inventory.namesBySessionId.get(sessionId) ?? []) {
          remaining.add(canonicalPath(path.join(directory, name)));
        }
      }
    } catch (error) {
      addProbeError(evidence, directory, "readdir", error);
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

import type { ChatAttachmentRef } from "@/lib/chat-attachment-store";
import { LEGACY_UI_VOICE_MEDIA_DATABASE_NAME } from "../../../runtime/src/canon/legacy-names.js";

export const VOICE_MEDIA_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const DEFAULT_DATABASE_NAME = "player-one:voice-media";
const DATABASE_VERSION = 1;
const JOBS_STORE = "jobs";
const CHUNKS_STORE = "chunks";

export type VoiceMediaStatus =
  | "recording"
  | "paused"
  | "ready"
  | "queued"
  | "uploading"
  | "uploaded"
  | "recovered";

export interface VoiceMediaUploadCheckpoint {
  uploadId: string;
  workspaceId: string;
  path: string;
  receivedBytes: number;
  totalBytes: number;
}

export type VoiceMediaWorkspaceRef = ChatAttachmentRef;

export interface VoiceMediaJob {
  version: 1;
  id: string;
  ownerId: string;
  sessionKey: string;
  mimeType: string;
  fileName?: string;
  status: VoiceMediaStatus;
  createdAt: number;
  updatedAt: number;
  chunkCount: number;
  byteLength: number;
  durationMs?: number;
  uploadCheckpoint?: VoiceMediaUploadCheckpoint;
  workspaceRef?: VoiceMediaWorkspaceRef;
}

export interface CreateVoiceMediaJobInput {
  id?: string;
  ownerId: string;
  sessionKey: string;
  mimeType: string;
  fileName?: string;
}

export interface VoiceMediaChunkInput {
  sequence: number;
  blob: Blob;
}

export interface VoiceMediaCheckpointPatch {
  status?: VoiceMediaStatus;
  durationMs?: number;
  uploadCheckpoint?: VoiceMediaUploadCheckpoint | null;
  workspaceRef?: VoiceMediaWorkspaceRef | null;
}

export type VoiceMediaStorageErrorCode =
  | "unavailable"
  | "blocked"
  | "quota-exceeded"
  | "not-found"
  | "conflict"
  | "corrupt"
  | "invalid";

export class VoiceMediaStorageError extends Error {
  readonly code: VoiceMediaStorageErrorCode;
  readonly cause?: unknown;

  constructor(code: VoiceMediaStorageErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = "VoiceMediaStorageError";
    this.code = code;
    this.cause = cause;
  }
}

export interface VoiceMediaStore {
  /** Open the durable store. Await this before starting microphone capture. */
  open: () => Promise<void>;
  close: () => void;
  /** Create the durable job that will own all subsequent recorder chunks. */
  createJob: (input: CreateVoiceMediaJobInput) => Promise<VoiceMediaJob>;
  /** Add one ordered Blob and update the job counters in the same transaction. */
  appendChunk: (jobId: string, chunk: VoiceMediaChunkInput) => Promise<VoiceMediaJob>;
  /** Commit an optional final chunk and the paused state atomically. */
  pauseJob: (jobId: string, finalChunk?: VoiceMediaChunkInput) => Promise<VoiceMediaJob>;
  /** Commit an optional final chunk and make the recording ready to send. */
  finaliseJob: (jobId: string, finalChunk?: VoiceMediaChunkInput) => Promise<VoiceMediaJob>;
  checkpointJob: (
    jobId: string,
    patch: VoiceMediaCheckpointPatch,
  ) => Promise<VoiceMediaJob>;
  getJob: (jobId: string) => Promise<VoiceMediaJob | null>;
  listByOwner: (ownerId: string) => Promise<VoiceMediaJob[]>;
  /** Convert interrupted recording/paused jobs to recovered and return all owner jobs. */
  recoverByOwner: (ownerId: string) => Promise<VoiceMediaJob[]>;
  reconstructBlob: (jobId: string) => Promise<Blob>;
  deleteJob: (jobId: string) => Promise<void>;
  /** Delete jobs whose last durable update is more than 30 days old. */
  pruneExpired: (at?: number) => Promise<number>;
}

export interface CreateVoiceMediaStoreOptions {
  indexedDB?: IDBFactory | null;
  databaseName?: string;
  /**
   * The database an older build kept its recordings in, moved into this one
   * when it is first opened (`adoptLegacyDatabase`). The old name of the
   * default database unless given; none for a database named here.
   */
  legacyDatabaseName?: string | null;
  now?: () => number;
  randomId?: () => string;
}

interface VoiceMediaChunkRecord {
  jobId: string;
  sequence: number;
  blob: Blob;
  byteLength: number;
}

const VALID_STATUSES = new Set<VoiceMediaStatus>([
  "recording",
  "paused",
  "ready",
  "queued",
  "uploading",
  "uploaded",
  "recovered",
]);

function defaultIndexedDB(): IDBFactory | null {
  try {
    return globalThis.indexedDB ?? null;
  } catch {
    return null;
  }
}

function defaultRandomId(): string {
  if (typeof globalThis.crypto?.randomUUID !== "function") {
    throw new VoiceMediaStorageError(
      "unavailable",
      "This browser could not create a safe recording identifier.",
    );
  }
  return globalThis.crypto.randomUUID();
}

function errorName(error: unknown): string {
  if (!error || typeof error !== "object" || !("name" in error)) return "";
  return typeof error.name === "string" ? error.name : "";
}

export function asVoiceMediaStorageError(
  error: unknown,
  fallbackMessage = "This browser could not save the recording safely.",
): VoiceMediaStorageError {
  if (error instanceof VoiceMediaStorageError) return error;

  switch (errorName(error)) {
    case "QuotaExceededError":
      return new VoiceMediaStorageError(
        "quota-exceeded",
        "There is not enough browser storage to save this recording safely.",
        error,
      );
    case "ConstraintError":
      return new VoiceMediaStorageError(
        "conflict",
        "This recording already contains a conflicting saved item.",
        error,
      );
    case "DataError":
      return new VoiceMediaStorageError(
        "corrupt",
        "The saved recording data is invalid.",
        error,
      );
    case "InvalidStateError":
    case "NotSupportedError":
    case "SecurityError":
      return new VoiceMediaStorageError("unavailable", fallbackMessage, error);
    default:
      return new VoiceMediaStorageError("unavailable", fallbackMessage, error);
  }
}

function invalid(message: string): VoiceMediaStorageError {
  return new VoiceMediaStorageError("invalid", message);
}

function notFound(jobId: string): VoiceMediaStorageError {
  return new VoiceMediaStorageError(
    "not-found",
    `The saved recording ${jobId} could not be found.`,
  );
}

function conflict(message: string): VoiceMediaStorageError {
  return new VoiceMediaStorageError("conflict", message);
}

function assertNonEmpty(value: string, label: string): string {
  const normalised = value.trim();
  if (!normalised) throw invalid(`${label} is required for durable voice storage.`);
  return normalised;
}

function assertFiniteTimestamp(value: number, label: string): void {
  if (!Number.isFinite(value)) throw invalid(`${label} must be a finite timestamp.`);
}

function validateUploadCheckpoint(value: VoiceMediaUploadCheckpoint): VoiceMediaUploadCheckpoint {
  const uploadId = assertNonEmpty(value.uploadId, "Upload ID");
  const workspaceId = assertNonEmpty(value.workspaceId, "Workspace ID");
  const path = assertNonEmpty(value.path, "Workspace path");
  if (
    !Number.isSafeInteger(value.receivedBytes)
    || value.receivedBytes < 0
    || !Number.isSafeInteger(value.totalBytes)
    || value.totalBytes < 0
    || value.receivedBytes > value.totalBytes
  ) {
    throw invalid("The voice upload checkpoint has invalid byte counts.");
  }
  return { uploadId, workspaceId, path, receivedBytes: value.receivedBytes, totalBytes: value.totalBytes };
}

function validateWorkspaceRef(value: VoiceMediaWorkspaceRef): VoiceMediaWorkspaceRef {
  const workspaceId = assertNonEmpty(value.workspaceId, "Workspace ID");
  const path = assertNonEmpty(value.path, "Workspace path");
  const fileName = assertNonEmpty(value.fileName, "Voice recording file name");
  const mimeType = assertNonEmpty(value.mimeType, "Voice recording MIME type");
  if (!Number.isSafeInteger(value.size) || value.size < 0) {
    throw invalid("The saved voice recording has an invalid size.");
  }
  return {
    workspaceId,
    path,
    fileName,
    mimeType,
    size: value.size,
    ...(value.origin ? { origin: value.origin } : {}),
  };
}

function parseJob(value: unknown): VoiceMediaJob {
  if (!value || typeof value !== "object") {
    throw new VoiceMediaStorageError("corrupt", "The saved recording metadata is missing.");
  }
  const job = value as Partial<VoiceMediaJob>;
  if (
    job.version !== 1
    || typeof job.id !== "string"
    || !job.id
    || typeof job.ownerId !== "string"
    || !job.ownerId
    || typeof job.sessionKey !== "string"
    || !job.sessionKey
    || typeof job.mimeType !== "string"
    || !job.mimeType
    || typeof job.status !== "string"
    || !VALID_STATUSES.has(job.status as VoiceMediaStatus)
    || typeof job.createdAt !== "number"
    || !Number.isFinite(job.createdAt)
    || typeof job.updatedAt !== "number"
    || !Number.isFinite(job.updatedAt)
    || !Number.isSafeInteger(job.chunkCount)
    || job.chunkCount < 0
    || !Number.isSafeInteger(job.byteLength)
    || job.byteLength < 0
    || (job.durationMs !== undefined && (!Number.isFinite(job.durationMs) || job.durationMs < 0))
  ) {
    throw new VoiceMediaStorageError("corrupt", "The saved recording metadata is invalid.");
  }
  if (job.uploadCheckpoint) validateUploadCheckpoint(job.uploadCheckpoint);
  if (job.workspaceRef) validateWorkspaceRef(job.workspaceRef);
  return job as VoiceMediaJob;
}

function validateChunk(chunk: VoiceMediaChunkInput): VoiceMediaChunkInput {
  if (!Number.isSafeInteger(chunk.sequence) || chunk.sequence < 0) {
    throw invalid("Voice recording chunk sequence must be a non-negative integer.");
  }
  if (!chunk.blob || typeof chunk.blob.size !== "number" || chunk.blob.size <= 0) {
    throw invalid("Voice recording chunk must contain audio data.");
  }
  return chunk;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.addEventListener("success", () => resolve(request.result), { once: true });
    request.addEventListener(
      "error",
      () => reject(request.error ?? new Error("IndexedDB request failed")),
      { once: true },
    );
  });
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve(), { once: true });
    transaction.addEventListener(
      "abort",
      () => reject(transaction.error ?? new Error("IndexedDB transaction aborted")),
      { once: true },
    );
  });
}

async function runTransaction<T>(
  transaction: IDBTransaction,
  operation: () => Promise<T>,
): Promise<T> {
  const completed = transactionComplete(transaction);
  try {
    const result = await operation();
    await completed;
    return result;
  } catch (error) {
    try {
      transaction.abort();
    } catch {
      // The transaction may already have aborted or committed.
    }
    await completed.catch(() => undefined);
    throw error;
  }
}

function readWriteTransaction(db: IDBDatabase, stores: string[]): IDBTransaction {
  try {
    return db.transaction(stores, "readwrite", { durability: "strict" });
  } catch {
    return db.transaction(stores, "readwrite");
  }
}

/**
 * The database `name` when it exists, or null, without creating it: opening a
 * name that does not exist would make an empty one, so that upgrade is aborted.
 */
function openExistingDatabase(factory: IDBFactory, name: string): Promise<IDBDatabase | null> {
  return new Promise<IDBDatabase | null>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(name);
    } catch (error) {
      reject(error);
      return;
    }
    let absent = false;
    request.addEventListener("upgradeneeded", (event) => {
      if (event.oldVersion !== 0) return;
      absent = true;
      request.transaction?.abort();
    });
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", (event) => {
      if (!absent) {
        reject(request.error ?? new Error("IndexedDB open failed"));
        return;
      }
      event.preventDefault();
      resolve(null);
    });
    request.addEventListener("blocked", () => reject(new Error("IndexedDB open blocked")));
  });
}

function deleteDatabase(factory: IDBFactory, name: string): Promise<void> {
  return new Promise<void>((resolve) => {
    try {
      const request = factory.deleteDatabase(name);
      // Blocked means another tab still has it open; it goes when that tab closes.
      for (const outcome of ["success", "error", "blocked"]) {
        request.addEventListener(outcome, () => resolve(), { once: true });
      }
    } catch {
      resolve();
    }
  });
}

/**
 * Move the recordings an older build kept under its own database name
 * (LEGACY_UI_VOICE_MEDIA_DATABASE_NAME, operator ruling 45) into `target`,
 * then delete that database. A recording that was never sent is the person's
 * own words, so the old database is deleted only after every record is safely
 * in the new one; a move that fails leaves it for the next open. A job already
 * in `target` is the newer copy and is kept, with its chunks.
 */
async function adoptLegacyDatabase(factory: IDBFactory, name: string, target: IDBDatabase): Promise<void> {
  let legacy: IDBDatabase | null;
  try {
    legacy = await openExistingDatabase(factory, name);
  } catch {
    return;
  }
  if (!legacy) return;
  try {
    const names = legacy.objectStoreNames;
    if (names.contains(JOBS_STORE) && names.contains(CHUNKS_STORE)) {
      const read = legacy.transaction([JOBS_STORE, CHUNKS_STORE], "readonly");
      const [jobs, chunks] = await runTransaction(read, () =>
        Promise.all([
          requestResult(read.objectStore(JOBS_STORE).getAll()),
          requestResult(read.objectStore(CHUNKS_STORE).getAll()) as Promise<VoiceMediaChunkRecord[]>,
        ]),
      );
      if (jobs.length > 0) {
        const write = readWriteTransaction(target, [JOBS_STORE, CHUNKS_STORE]);
        await runTransaction(write, async () => {
          const jobStore = write.objectStore(JOBS_STORE);
          const chunkStore = write.objectStore(CHUNKS_STORE);
          const adopted = new Set<string>();
          for (const job of jobs as Array<{ id?: unknown }>) {
            if (typeof job?.id !== "string") continue;
            if ((await requestResult(jobStore.get(job.id))) !== undefined) continue;
            await requestResult(jobStore.put(job));
            adopted.add(job.id);
          }
          for (const chunk of chunks) {
            if (adopted.has(chunk?.jobId)) await requestResult(chunkStore.put(chunk));
          }
        });
      }
    }
  } catch {
    legacy.close();
    return;
  }
  legacy.close();
  await deleteDatabase(factory, name);
}

function openDatabase(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let settled = false;
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(name, DATABASE_VERSION);
    } catch (error) {
      reject(asVoiceMediaStorageError(error));
      return;
    }

    request.addEventListener("upgradeneeded", (event) => {
      const db = request.result;
      if (event.oldVersion < 1) {
        const jobs = db.createObjectStore(JOBS_STORE, { keyPath: "id" });
        jobs.createIndex("ownerId", "ownerId", { unique: false });
        jobs.createIndex("updatedAt", "updatedAt", { unique: false });
        const chunks = db.createObjectStore(CHUNKS_STORE, {
          keyPath: ["jobId", "sequence"],
        });
        chunks.createIndex("jobId", "jobId", { unique: false });
      }
    });
    request.addEventListener("success", () => {
      if (settled) {
        request.result.close();
        return;
      }
      settled = true;
      resolve(request.result);
    });
    request.addEventListener("blocked", () => {
      if (settled) return;
      settled = true;
      reject(new VoiceMediaStorageError(
        "blocked",
        "Voice recording storage is busy in another Player One tab. Close the other tab and try again.",
      ));
    });
    request.addEventListener("error", () => {
      if (settled) return;
      settled = true;
      reject(asVoiceMediaStorageError(request.error));
    });
  });
}

export function createVoiceMediaStore(
  options: CreateVoiceMediaStoreOptions = {},
): VoiceMediaStore {
  const factory = options.indexedDB === undefined ? defaultIndexedDB() : options.indexedDB;
  const databaseName = options.databaseName ?? DEFAULT_DATABASE_NAME;
  const legacyDatabaseName =
    options.legacyDatabaseName !== undefined
      ? options.legacyDatabaseName
      : options.databaseName === undefined
        ? LEGACY_UI_VOICE_MEDIA_DATABASE_NAME
        : null;
  const now = options.now ?? Date.now;
  const randomId = options.randomId ?? defaultRandomId;
  let database: IDBDatabase | null = null;
  let databasePromise: Promise<IDBDatabase> | null = null;

  const getDatabase = async (): Promise<IDBDatabase> => {
    if (!factory) {
      throw new VoiceMediaStorageError(
        "unavailable",
        "This browser cannot save voice recordings safely.",
      );
    }
    if (!databasePromise) {
      databasePromise = openDatabase(factory, databaseName)
        .then(async (opened) => {
          // Before anything reads or writes it, so a recording an older build
          // kept is listed, recovered and sent like any other.
          if (legacyDatabaseName && legacyDatabaseName !== databaseName) {
            await adoptLegacyDatabase(factory, legacyDatabaseName, opened);
          }
          database = opened;
          opened.addEventListener("versionchange", () => {
            opened.close();
            if (database === opened) database = null;
            databasePromise = null;
          });
          return opened;
        })
        .catch((error) => {
          databasePromise = null;
          throw asVoiceMediaStorageError(error);
        });
    }
    return await databasePromise;
  };

  const close = (): void => {
    database?.close();
    database = null;
    databasePromise = null;
  };

  const getRequiredJob = async (
    store: IDBObjectStore,
    jobId: string,
  ): Promise<VoiceMediaJob> => {
    const raw = await requestResult(store.get(jobId));
    if (raw === undefined) throw notFound(jobId);
    return parseJob(raw);
  };

  const writeChunkAndStatus = async (
    jobId: string,
    status: "recording" | "paused" | "ready",
    chunk?: VoiceMediaChunkInput,
  ): Promise<VoiceMediaJob> => {
    const db = await getDatabase();
    const transaction = readWriteTransaction(db, [JOBS_STORE, CHUNKS_STORE]);
    try {
      return await runTransaction(transaction, async () => {
        const jobs = transaction.objectStore(JOBS_STORE);
        const chunks = transaction.objectStore(CHUNKS_STORE);
        const current = await getRequiredJob(jobs, jobId);
        let chunkCount = current.chunkCount;
        let byteLength = current.byteLength;

        if (chunk) {
          const valid = validateChunk(chunk);
          const key: IDBValidKey = [jobId, valid.sequence];
          const existing = await requestResult(chunks.get(key));
          if (existing !== undefined) {
            throw conflict(`Voice recording chunk ${valid.sequence} is already saved.`);
          }
          const record: VoiceMediaChunkRecord = {
            jobId,
            sequence: valid.sequence,
            blob: valid.blob,
            byteLength: valid.blob.size,
          };
          await requestResult(chunks.add(record));
          chunkCount += 1;
          byteLength += valid.blob.size;
        }

        if ((status === "paused" || status === "ready") && chunkCount === 0) {
          throw conflict("The recording has no saved audio to checkpoint.");
        }

        const updated: VoiceMediaJob = {
          ...current,
          status,
          updatedAt: now(),
          chunkCount,
          byteLength,
        };
        assertFiniteTimestamp(updated.updatedAt, "Recording update time");
        await requestResult(jobs.put(updated));
        return updated;
      });
    } catch (error) {
      throw asVoiceMediaStorageError(error);
    }
  };

  const deleteJobInTransaction = async (
    transaction: IDBTransaction,
    jobId: string,
  ): Promise<void> => {
    const jobs = transaction.objectStore(JOBS_STORE);
    const chunks = transaction.objectStore(CHUNKS_STORE);
    const chunkKeys = await requestResult(chunks.index("jobId").getAllKeys(jobId));
    for (const key of chunkKeys) chunks.delete(key);
    jobs.delete(jobId);
  };

  return {
    open: async () => {
      await getDatabase();
    },
    close,
    createJob: async (input) => {
      const ownerId = assertNonEmpty(input.ownerId, "Voice recording owner");
      const sessionKey = assertNonEmpty(input.sessionKey, "Voice recording session");
      const mimeType = assertNonEmpty(input.mimeType, "Voice recording MIME type");
      const id = assertNonEmpty(input.id ?? randomId(), "Voice recording ID");
      const timestamp = now();
      assertFiniteTimestamp(timestamp, "Recording creation time");
      const job: VoiceMediaJob = {
        version: 1,
        id,
        ownerId,
        sessionKey,
        mimeType,
        ...(input.fileName?.trim() ? { fileName: input.fileName.trim() } : {}),
        status: "recording",
        createdAt: timestamp,
        updatedAt: timestamp,
        chunkCount: 0,
        byteLength: 0,
        durationMs: 0,
      };

      try {
        const db = await getDatabase();
        const transaction = readWriteTransaction(db, [JOBS_STORE]);
        await runTransaction(transaction, async () => {
          await requestResult(transaction.objectStore(JOBS_STORE).add(job));
        });
        return job;
      } catch (error) {
        throw asVoiceMediaStorageError(error);
      }
    },
    appendChunk: async (jobId, chunk) => {
      return await writeChunkAndStatus(jobId, "recording", chunk);
    },
    pauseJob: async (jobId, finalChunk) => {
      return await writeChunkAndStatus(jobId, "paused", finalChunk);
    },
    finaliseJob: async (jobId, finalChunk) => {
      return await writeChunkAndStatus(jobId, "ready", finalChunk);
    },
    checkpointJob: async (jobId, patch) => {
      if (patch.status !== undefined && !VALID_STATUSES.has(patch.status)) {
        throw invalid("Voice recording checkpoint status is invalid.");
      }
      if (patch.durationMs !== undefined && (!Number.isFinite(patch.durationMs) || patch.durationMs < 0)) {
        throw invalid("Voice recording duration is invalid.");
      }
      const uploadCheckpoint = patch.uploadCheckpoint
        ? validateUploadCheckpoint(patch.uploadCheckpoint)
        : patch.uploadCheckpoint;
      const workspaceRef = patch.workspaceRef
        ? validateWorkspaceRef(patch.workspaceRef)
        : patch.workspaceRef;

      try {
        const db = await getDatabase();
        const transaction = readWriteTransaction(db, [JOBS_STORE]);
        return await runTransaction(transaction, async () => {
          const jobs = transaction.objectStore(JOBS_STORE);
          const current = await getRequiredJob(jobs, jobId);
          const updated: VoiceMediaJob = {
            ...current,
            ...(patch.status !== undefined ? { status: patch.status } : {}),
            ...(patch.durationMs !== undefined ? { durationMs: patch.durationMs } : {}),
            updatedAt: now(),
          };
          assertFiniteTimestamp(updated.updatedAt, "Recording checkpoint time");
          if (uploadCheckpoint === null) delete updated.uploadCheckpoint;
          else if (uploadCheckpoint !== undefined) updated.uploadCheckpoint = uploadCheckpoint;
          if (workspaceRef === null) delete updated.workspaceRef;
          else if (workspaceRef !== undefined) updated.workspaceRef = workspaceRef;
          if (updated.status === "uploading" && !updated.uploadCheckpoint) {
            throw conflict("An uploading recording requires a durable upload checkpoint.");
          }
          if (updated.status === "uploaded" && !updated.workspaceRef) {
            throw conflict("An uploaded recording requires a durable workspace reference.");
          }
          await requestResult(jobs.put(updated));
          return updated;
        });
      } catch (error) {
        throw asVoiceMediaStorageError(error);
      }
    },
    getJob: async (jobId) => {
      try {
        const db = await getDatabase();
        const transaction = db.transaction([JOBS_STORE], "readonly");
        const completed = transactionComplete(transaction);
        const raw = await requestResult(transaction.objectStore(JOBS_STORE).get(jobId));
        await completed;
        return raw === undefined ? null : parseJob(raw);
      } catch (error) {
        throw asVoiceMediaStorageError(error);
      }
    },
    listByOwner: async (ownerId) => {
      const validOwnerId = assertNonEmpty(ownerId, "Voice recording owner");
      try {
        const db = await getDatabase();
        const transaction = db.transaction([JOBS_STORE], "readonly");
        const completed = transactionComplete(transaction);
        const raw = await requestResult(
          transaction.objectStore(JOBS_STORE).index("ownerId").getAll(validOwnerId),
        );
        await completed;
        return raw.map(parseJob).sort((a, b) => a.createdAt - b.createdAt);
      } catch (error) {
        throw asVoiceMediaStorageError(error);
      }
    },
    recoverByOwner: async (ownerId) => {
      const validOwnerId = assertNonEmpty(ownerId, "Voice recording owner");
      try {
        const db = await getDatabase();
        const transaction = readWriteTransaction(db, [JOBS_STORE]);
        return await runTransaction(transaction, async () => {
          const jobs = transaction.objectStore(JOBS_STORE);
          const raw = await requestResult(jobs.index("ownerId").getAll(validOwnerId));
          const recovered: VoiceMediaJob[] = [];
          for (const value of raw) {
            const current = parseJob(value);
            if (current.status !== "recording" && current.status !== "paused") {
              recovered.push(current);
              continue;
            }
            const updated: VoiceMediaJob = {
              ...current,
              status: "recovered",
              updatedAt: now(),
            };
            assertFiniteTimestamp(updated.updatedAt, "Recording recovery time");
            await requestResult(jobs.put(updated));
            recovered.push(updated);
          }
          return recovered.sort((a, b) => a.createdAt - b.createdAt);
        });
      } catch (error) {
        throw asVoiceMediaStorageError(error);
      }
    },
    reconstructBlob: async (jobId) => {
      try {
        const db = await getDatabase();
        const transaction = db.transaction([JOBS_STORE, CHUNKS_STORE], "readonly");
        const completed = transactionComplete(transaction);
        const jobs = transaction.objectStore(JOBS_STORE);
        const chunks = transaction.objectStore(CHUNKS_STORE);
        const job = await getRequiredJob(jobs, jobId);
        const rawChunks = await requestResult(chunks.index("jobId").getAll(jobId));
        await completed;
        const records = (rawChunks as VoiceMediaChunkRecord[])
          .sort((a, b) => a.sequence - b.sequence);
        const byteLength = records.reduce((total, record) => total + record.byteLength, 0);
        const sequencesAreContiguous = records.every((record, index) => record.sequence === index);
        if (
          records.length !== job.chunkCount
          || byteLength !== job.byteLength
          || !sequencesAreContiguous
        ) {
          throw new VoiceMediaStorageError(
            "corrupt",
            "The saved recording is incomplete and cannot be reconstructed safely.",
          );
        }
        return new Blob(records.map((record) => record.blob), { type: job.mimeType });
      } catch (error) {
        throw asVoiceMediaStorageError(error);
      }
    },
    deleteJob: async (jobId) => {
      try {
        const db = await getDatabase();
        const transaction = readWriteTransaction(db, [JOBS_STORE, CHUNKS_STORE]);
        await runTransaction(transaction, async () => {
          await deleteJobInTransaction(transaction, jobId);
        });
      } catch (error) {
        throw asVoiceMediaStorageError(error);
      }
    },
    pruneExpired: async (at = now()) => {
      assertFiniteTimestamp(at, "Voice recording retention time");
      try {
        const db = await getDatabase();
        const transaction = readWriteTransaction(db, [JOBS_STORE, CHUNKS_STORE]);
        return await runTransaction(transaction, async () => {
          const raw = await requestResult(transaction.objectStore(JOBS_STORE).getAll());
          const expired = raw
            .map(parseJob)
            .filter((job) => at - job.updatedAt > VOICE_MEDIA_RETENTION_MS);
          for (const job of expired) {
            await deleteJobInTransaction(transaction, job.id);
          }
          return expired.length;
        });
      } catch (error) {
        throw asVoiceMediaStorageError(error);
      }
    },
  };
}

let defaultVoiceMediaStore: VoiceMediaStore | null = null;

/** Shared browser connection used by the recorder and durable chat outbox. */
export function getVoiceMediaStore(): VoiceMediaStore {
  defaultVoiceMediaStore ??= createVoiceMediaStore();
  return defaultVoiceMediaStore;
}

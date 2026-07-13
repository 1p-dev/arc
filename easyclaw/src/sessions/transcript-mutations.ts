import { randomUUID } from "node:crypto";
import path from "node:path";

export type TranscriptFileSnapshot = {
  size: number;
  mtimeNs: string;
  ctimeNs: string;
  birthtimeNs: string;
  dev: string;
  ino: string;
};

export type SessionTranscriptInvalidationReason =
  | "rewrite"
  | "truncate"
  | "replace"
  | "non_append"
  | "writer_gap"
  | "reset"
  | "evicted";

export type SessionTranscriptAppendCertificate = {
  kind: "append";
  path: string;
  epoch: string;
  generation: number;
  from: TranscriptFileSnapshot;
  to: TranscriptFileSnapshot;
  byteStart: number;
  byteEnd: number;
  appendSha256: string;
  entryId: string;
  entryType: string;
};

export type SessionTranscriptInvalidation = {
  kind: "invalidate";
  path: string;
  epoch: string;
  generation: number;
  reason: SessionTranscriptInvalidationReason;
};

export type SessionTranscriptMutation =
  | SessionTranscriptAppendCertificate
  | SessionTranscriptInvalidation;

type SessionTranscriptMutationListener = (mutation: SessionTranscriptMutation) => void;

type PathMutationState = {
  generation: number;
  lineage: number;
  head?: TranscriptFileSnapshot;
};

export type SessionTranscriptMutationCursor = {
  generation: number;
  lineage: number;
};

const MUTATION_EPOCH = randomUUID();
const MUTATION_LISTENERS = new Set<SessionTranscriptMutationListener>();
const PATH_MUTATION_STATES = new Map<string, PathMutationState>();
export const MAX_SESSION_TRANSCRIPT_MUTATION_PATHS = 1024;
let nextPathLineage = 1;

function normalizeTranscriptPath(transcriptPath: string): string {
  return path.resolve(transcriptPath);
}

function snapshotsEqual(a: TranscriptFileSnapshot, b: TranscriptFileSnapshot): boolean {
  return (
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.birthtimeNs === b.birthtimeNs &&
    a.dev === b.dev &&
    a.ino === b.ino
  );
}

function stateFor(transcriptPath: string): PathMutationState {
  let state = PATH_MUTATION_STATES.get(transcriptPath);
  if (state) {
    PATH_MUTATION_STATES.delete(transcriptPath);
    PATH_MUTATION_STATES.set(transcriptPath, state);
    return state;
  }

  while (PATH_MUTATION_STATES.size >= MAX_SESSION_TRANSCRIPT_MUTATION_PATHS) {
    const oldest = PATH_MUTATION_STATES.entries().next().value as
      | [string, PathMutationState]
      | undefined;
    if (!oldest) {
      break;
    }
    const [oldestPath, oldestState] = oldest;
    PATH_MUTATION_STATES.delete(oldestPath);
    publishInvalidation(oldestPath, oldestState, "evicted");
  }
  state = { generation: 0, lineage: nextPathLineage };
  nextPathLineage += 1;
  PATH_MUTATION_STATES.set(transcriptPath, state);
  return state;
}

function publish(mutation: SessionTranscriptMutation): void {
  for (const listener of MUTATION_LISTENERS) {
    try {
      listener(mutation);
    } catch {
      // Mutation observers are best-effort accelerators. They must never break transcript writes.
    }
  }
}

function publishInvalidation(
  transcriptPath: string,
  state: PathMutationState,
  reason: SessionTranscriptInvalidationReason,
): SessionTranscriptInvalidation {
  state.generation += 1;
  state.head = undefined;
  const invalidation: SessionTranscriptInvalidation = {
    kind: "invalidate",
    path: transcriptPath,
    epoch: MUTATION_EPOCH,
    generation: state.generation,
    reason,
  };
  publish(invalidation);
  return invalidation;
}

export function onSessionTranscriptMutation(
  listener: SessionTranscriptMutationListener,
): () => void {
  MUTATION_LISTENERS.add(listener);
  return () => {
    MUTATION_LISTENERS.delete(listener);
  };
}

export function invalidateSessionTranscriptMutation(params: {
  path: string;
  reason: SessionTranscriptInvalidationReason;
}): SessionTranscriptInvalidation {
  const transcriptPath = normalizeTranscriptPath(params.path);
  return publishInvalidation(transcriptPath, stateFor(transcriptPath), params.reason);
}

/** Read the current mutation generation without changing the certificate chain. */
export function getSessionTranscriptMutationGeneration(transcriptPath: string): number {
  return stateFor(normalizeTranscriptPath(transcriptPath)).generation;
}

/** Read an eviction-safe cursor for the current in-process path state. */
export function getSessionTranscriptMutationCursor(
  transcriptPath: string,
): SessionTranscriptMutationCursor {
  const state = stateFor(normalizeTranscriptPath(transcriptPath));
  return { generation: state.generation, lineage: state.lineage };
}

export function publishSessionTranscriptAppend(
  candidate: Omit<SessionTranscriptAppendCertificate, "kind" | "path" | "epoch" | "generation"> & {
    path: string;
  },
): SessionTranscriptAppendCertificate | null {
  const transcriptPath = normalizeTranscriptPath(candidate.path);
  const state = stateFor(transcriptPath);

  if (state.head && !snapshotsEqual(state.head, candidate.from)) {
    publishInvalidation(transcriptPath, state, "writer_gap");
  }

  if (
    candidate.byteStart !== candidate.from.size ||
    candidate.byteEnd !== candidate.to.size ||
    candidate.byteEnd <= candidate.byteStart ||
    !/^[a-f0-9]{64}$/.test(candidate.appendSha256)
  ) {
    publishInvalidation(transcriptPath, state, "non_append");
    return null;
  }

  state.generation += 1;
  const certificate: SessionTranscriptAppendCertificate = {
    kind: "append",
    path: transcriptPath,
    epoch: MUTATION_EPOCH,
    generation: state.generation,
    from: candidate.from,
    to: candidate.to,
    byteStart: candidate.byteStart,
    byteEnd: candidate.byteEnd,
    appendSha256: candidate.appendSha256,
    entryId: candidate.entryId,
    entryType: candidate.entryType,
  };
  state.head = candidate.to;
  publish(certificate);
  return certificate;
}

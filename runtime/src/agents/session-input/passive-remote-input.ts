import path from "node:path";
import { resolveSessionFilePath } from "../../config/sessions/paths.js";
import { appendInjectedUserMessageToTranscript } from "../../gateway/server-methods/chat-transcript-inject.js";
import { assertAttributedPeerInput } from "../../gateway/session-input-runtime.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { transcriptHasIdempotencyKey } from "../../gateway/system-entry.js";
import { prepareTranscriptForSystemEntryAppend } from "../../gateway/transcript-warm.js";
import { enqueueCommandInLane } from "../../process/command-queue.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { resolveSessionLane } from "../pi-embedded-runner/lanes.js";
import { isEmbeddedPiRunActive } from "../pi-embedded-runner/runs.js";
import { acquireSessionWriteLock } from "../session-write-lock.js";
import { steerIntoActiveRun } from "../steering.js";

/**
 * A remote member's words, written without starting a turn (private-repo/1p/shared-
 * documents D10): steered into the running turn when one is running and the
 * budget reserves an injection, otherwise appended in the session lane as a
 * passive `remote_peer` user row that waits for the next boundary.
 *
 * Through the share door's own check first (`assertAttributedPeerInput`), so
 * only a delivery attributed to a share member on the share channel is
 * written; the provenance carries the member as a remote agent, and the model
 * reads the words under `[remote agent "<agent> (<person>, <installation>)"]`
 * on a steer (`agents/steering.ts`) and on an appended row
 * (`team-chat-model-context.ts`): the foreign-agent label the operator ruled.
 *
 * The same idempotency key twice writes one row: a key steered or appended in
 * this process is remembered, and an appended row's key is checked in the
 * transcript, which covers a restart. Not on the plugin runtime.
 */

export type PassiveRemoteInputOutcome = "steered" | "appended" | "skipped";

export type PassiveRemoteInputParams = {
  sessionKey: string;
  text: string;
  provenance: InputProvenance;
  idempotencyKey: string;
  principal: "share";
  /** Reserve one remote injection into the running turn (finding 9); false appends instead. */
  mayInject: () => Promise<boolean>;
};

export type PassiveRemoteInputDeps = {
  resolveSessionId?: (sessionKey: string) => { sessionId: string | null; canonicalKey: string };
  isRunActive?: (sessionId: string) => boolean;
  steer?: typeof steerIntoActiveRun;
  append?: (params: {
    sessionKey: string;
    text: string;
    provenance: InputProvenance;
    idempotencyKey: string;
  }) => Promise<boolean>;
};

const REMEMBERED_KEYS_MAX = 4096;
const rememberedKeys = new Set<string>();

function remember(key: string): void {
  rememberedKeys.add(key);
  if (rememberedKeys.size > REMEMBERED_KEYS_MAX) {
    const oldest = rememberedKeys.values().next().value;
    if (oldest !== undefined) {
      rememberedKeys.delete(oldest);
    }
  }
}

function defaultResolveSessionId(sessionKey: string): { sessionId: string | null; canonicalKey: string } {
  try {
    const { entry, canonicalKey } = loadSessionEntry(sessionKey);
    return { sessionId: entry?.sessionId ?? null, canonicalKey: canonicalKey ?? sessionKey };
  } catch {
    return { sessionId: null, canonicalKey: sessionKey };
  }
}

/**
 * Write one passive `remote_peer` row to a transcript, once per idempotency
 * key. The caller holds the session's write lock.
 *
 * The row is stamped appended-without-run: no run took the words as input, so
 * none can have died owing them a reply. Without the stamp the interrupted-turn
 * closer read the row as a dangling turn and wrote "Response interrupted ...
 * finish anything still outstanding" before the next turn, telling the agent
 * to finish a foreign agent's request (private-repo/1p/plans/shared-documents/details/build-log.md, F2).
 */
export function appendRemoteRowToTranscript(params: {
  transcriptPath: string;
  text: string;
  provenance: InputProvenance;
  idempotencyKey: string;
  broadcastSessionKey?: string;
}): boolean {
  if (transcriptHasIdempotencyKey(params.transcriptPath, params.idempotencyKey)) {
    return true;
  }
  return appendInjectedUserMessageToTranscript({
    transcriptPath: params.transcriptPath,
    message: params.text,
    provenance: params.provenance as Record<string, unknown>,
    idempotencyKey: params.idempotencyKey,
    appendedWithoutRun: true,
    ...(params.broadcastSessionKey ? { broadcastSessionKey: params.broadcastSessionKey } : {}),
    tailAppend: true,
  }).ok;
}

/** Append one passive `remote_peer` row in the session's lane, once per idempotency key. */
async function appendRemoteRowInLane(params: {
  sessionKey: string;
  text: string;
  provenance: InputProvenance;
  idempotencyKey: string;
}): Promise<boolean> {
  return await enqueueCommandInLane(resolveSessionLane(params.sessionKey), async () => {
    const { storePath, entry, canonicalKey } = loadSessionEntry(params.sessionKey);
    if (!entry?.sessionId) {
      return false;
    }
    const transcriptPath = resolveSessionFilePath(
      entry.sessionId,
      entry.sessionFile ? { sessionFile: entry.sessionFile } : undefined,
      storePath ? { sessionsDir: path.dirname(storePath) } : undefined,
    );
    const lock = await acquireSessionWriteLock({ sessionFile: transcriptPath });
    try {
      await prepareTranscriptForSystemEntryAppend(transcriptPath);
      return appendRemoteRowToTranscript({
        transcriptPath,
        text: params.text,
        provenance: params.provenance,
        idempotencyKey: params.idempotencyKey,
        ...(canonicalKey ? { broadcastSessionKey: canonicalKey } : {}),
      });
    } finally {
      await lock.release();
    }
  });
}

export async function deliverPassiveRemoteInput(
  params: PassiveRemoteInputParams,
  deps: PassiveRemoteInputDeps = {},
): Promise<PassiveRemoteInputOutcome> {
  assertAttributedPeerInput({ kind: "user", text: params.text, inputProvenance: params.provenance }, params.principal);
  if (rememberedKeys.has(params.idempotencyKey)) {
    return "skipped";
  }
  const { sessionId, canonicalKey } = (deps.resolveSessionId ?? defaultResolveSessionId)(params.sessionKey);
  if (!sessionId) {
    return "skipped";
  }
  const append = deps.append ?? appendRemoteRowInLane;
  const appendOnce = async (): Promise<PassiveRemoteInputOutcome> => {
    remember(params.idempotencyKey);
    const written = await append({
      sessionKey: params.sessionKey,
      text: params.text,
      provenance: params.provenance,
      idempotencyKey: params.idempotencyKey,
    });
    return written ? "appended" : "skipped";
  };
  if (!(deps.isRunActive ?? isEmbeddedPiRunActive)(sessionId) || !(await params.mayInject())) {
    return await appendOnce();
  }
  let fellBack = false;
  const fallBack = () => {
    if (!fellBack) {
      fellBack = true;
      void appendOnce().catch(() => undefined);
    }
  };
  const steered = (deps.steer ?? steerIntoActiveRun)(sessionId, params.text, {
    source: "remote_peer",
    sessionKey: canonicalKey,
    inputProvenance: params.provenance,
    clientMessageId: params.idempotencyKey,
    onRejected: fallBack,
    onLost: fallBack,
  });
  if (steered) {
    remember(params.idempotencyKey);
    return "steered";
  }
  if (fellBack) {
    return "appended";
  }
  fellBack = true;
  return await appendOnce();
}

/** Test-only: forget the remembered keys. */
export function resetPassiveRemoteInputForTests(): void {
  rememberedKeys.clear();
}

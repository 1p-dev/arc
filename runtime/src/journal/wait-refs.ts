import { getOperatorRequest } from "../channels/operator/registry.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { getEndpointById } from "../infra/webhook-endpoints.js";
import { listActiveLockRows } from "../locks/store.js";
import { SESSION_NOTICE_KIND, sessionNoticeTarget } from "../run-notice/mint.js";
import { isChatGenerationTrashed } from "../trash/store.js";
import { getJournalDb } from "./database.js";
import type { JournalStatus, JournalWait } from "./fields.js";
import { createTaskLatestReader } from "./task-status.js";

/**
 * What a named wait's ref resolves to, read where the thing lives and never
 * held: confirm, don't lock (review of #722). The write checks it once
 * (`checkWaitRef`, through `service.ts`): a wait naming what is not there, is
 * not the writer's, or has already ended is refused with what to send instead,
 * so a typo never sits as a wait nothing answers. The run-end check reads it
 * again (S2), since what is open now may end a minute later.
 *
 * Only what is the writer's own counts for a run, a question or a lock: a ref
 * naming another session's endpoint, question or lock reads as missing, and
 * nothing about it is described. A task resolves in the writer's own project.
 */

export type WaitRefStatus =
  /** There, the writer's to name, and not over. */
  | "open"
  /** It ended: the task ended, the run reported back, the question was settled, the session was closed. */
  | "ended"
  /** Its time ran out: the run's notice URL expired. */
  | "passed"
  /** Not there, or not the writer's own. */
  | "missing";

export type WaitRefDeps = {
  /** The session's row and its key as the store names it; undefined when there is none. */
  sessionRow: (sessionKey: string) => { sessionId?: string; canonicalKey: string } | undefined;
  trashed: (sessionKey: string, sessionId: string) => boolean;
  taskStatus: (taskId: string, project: string | null) => JournalStatus | null;
  /** Sessions other than `writer` that wrote this task in `project`. */
  otherTaskWriters: (taskId: string, project: string | null, writer: string) => number;
  endpoint: (id: string) => ReturnType<typeof getEndpointById>;
  request: (id: string) => ReturnType<typeof getOperatorRequest>;
  lockHolders: (resource: string) => string[];
};

const ENDS: ReadonlySet<string> = new Set(["completed", "stopped", "failed"]);

export function defaultWaitRefDeps(): WaitRefDeps {
  return {
    sessionRow: (sessionKey) => {
      const loaded = loadSessionEntry(sessionKey);
      return loaded.entry
        ? {
            ...(loaded.entry.sessionId ? { sessionId: loaded.entry.sessionId } : {}),
            canonicalKey: loaded.canonicalKey,
          }
        : undefined;
    },
    trashed: isChatGenerationTrashed,
    taskStatus: (taskId, project) =>
      createTaskLatestReader(getJournalDb(), { kind: null, minScale: null, minUrgency: null, untilMs: null })(
        taskId,
        project,
      )?.status ?? null,
    otherTaskWriters: (taskId, project, writer) =>
      (
        getJournalDb()
          .prepare(
            `SELECT COUNT(DISTINCT session_key) AS n FROM journal_entries INDEXED BY idx_journal_entries_task
              WHERE task_id = ? AND project IS ? AND session_key != ? AND runtime = 0`,
          )
          .get(taskId, project, writer) as { n: number }
      ).n,
    endpoint: getEndpointById,
    request: getOperatorRequest,
    lockHolders: (resource) => listActiveLockRows(resource).map((row) => row.sessionKey),
  };
}

/** Where `wait` stands for `writer` at `nowMs`. A `time` or `report` needs no read and is always open here. */
export function resolveWaitRef(
  writer: string,
  wait: JournalWait,
  context: { project: string | null; nowMs: number },
  deps: WaitRefDeps = defaultWaitRefDeps(),
): WaitRefStatus {
  switch (wait.kind) {
    case "session":
    case "review": {
      const row = deps.sessionRow(wait.ref);
      if (!row) {
        return "missing";
      }
      return row.sessionId && deps.trashed(row.canonicalKey, row.sessionId) ? "ended" : "open";
    }
    case "task": {
      const status = deps.taskStatus(wait.ref, context.project);
      if (status === null) {
        return "missing";
      }
      return ENDS.has(status) ? "ended" : "open";
    }
    case "run": {
      const endpoint = deps.endpoint(wait.ref);
      if (!endpoint || endpoint.kind !== SESSION_NOTICE_KIND || sessionNoticeTarget(endpoint) !== writer) {
        return "missing";
      }
      if (endpoint.revokedAt !== null || endpoint.fireCount > 0) {
        return "ended";
      }
      return endpoint.expiresAt !== null && endpoint.expiresAt <= context.nowMs ? "passed" : "open";
    }
    case "question": {
      const request = deps.request(wait.ref);
      if (!request || request.source.kind !== "agent" || request.source.sessionKey !== writer) {
        return "missing";
      }
      return request.status === "pending" ? "open" : "ended";
    }
    case "lock":
      return deps.lockHolders(wait.ref).includes(writer) ? "open" : "missing";
    default:
      return "open";
  }
}

/** `ref`: the ref as it is to be stored, when the store names it otherwise (a session's canonical key). */
export type WaitRefCheck = { ok: true; warning?: string; ref?: string } | { ok: false; message: string };

const REFUSALS: Record<Exclude<JournalWait["kind"], "time" | "report">, Partial<Record<WaitRefStatus, string>>> = {
  session: {
    missing: "no session here has that key: send the session key exactly as a journal read or teammate shows it.",
    ended: "that session has been closed (moved to the Trash), so it will not answer.",
  },
  review: {
    missing: "no session here has that key: send the session key exactly as a journal read or teammate shows it.",
    ended: "that session has been closed (moved to the Trash), so it will not answer.",
  },
  task: {
    // A task nobody has journaled yet is a warning (a hand-off before the worker's first entry), not a refusal.
    ended: "that task has already ended; read its last entry rather than wait on it.",
  },
  run: {
    missing: "no run_notice of yours has that id: send the id run_notice gave you (never its URL).",
    ended: "that run has already reported back; its result is in your chat.",
    passed: "that run_notice URL has expired; check the run itself, and mint a new one for a new run.",
  },
  question: {
    missing: "no operator question of yours has that id: send the id your question was given.",
    ended: "that question has already been answered or closed.",
  },
  lock: {
    missing: "you neither hold nor wait for that lock: claim it first, or name what you wait on instead.",
  },
};

/** The write's check of a named wait: a refusal saying what to send instead, or a warning for what is allowed but odd. */
export function checkWaitRef(
  writer: string,
  wait: JournalWait,
  context: { project: string | null; nowMs: number },
  deps: WaitRefDeps = defaultWaitRefDeps(),
): WaitRefCheck {
  if (wait.kind === "time" || wait.kind === "report") {
    return { ok: true };
  }
  const status = resolveWaitRef(writer, wait, context, deps);
  const refusal = REFUSALS[wait.kind][status];
  if (refusal) {
    return { ok: false, message: `waitsOn.ref: ${refusal}` };
  }
  if (wait.kind === "session" || wait.kind === "review") {
    const canonical = deps.sessionRow(wait.ref)?.canonicalKey ?? wait.ref;
    const ref = canonical !== wait.ref ? { ref: canonical } : {};
    return canonical === writer
      ? { ok: true, warning: "waitsOn names your own session: nothing but you will move it.", ...ref }
      : { ok: true, ...ref };
  }
  if (wait.kind === "task" && status === "missing") {
    return {
      ok: true,
      warning:
        "no entry in your project has that taskId yet; it is stored, and read again when your run ends: if it never appears, you will be asked to name what you wait on.",
    };
  }
  if (wait.kind === "task" && deps.otherTaskWriters(wait.ref, context.project, writer) === 0) {
    return {
      ok: true,
      warning: "waitsOn names a task only you have written: nothing another session writes will move it.",
    };
  }
  return { ok: true };
}

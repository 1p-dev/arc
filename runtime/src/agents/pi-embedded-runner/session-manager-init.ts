import { closeSync, openSync } from "node:fs";
import fs from "node:fs/promises";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { hasErrnoCode } from "../../infra/errors.js";
import { diagnosticLogger as diag } from "../../logging/diagnostic.js";
import { isTailLoadedSessionManager } from "../../sessions/session-manager-tail.js";
import { markSessionTranscriptSeqFullRewrite } from "../../sessions/transcript-seq.js";
type SessionHeaderEntry = {
  type: "session";
  id?: string;
  cwd?: string;
  playerOneSessionVersion?: number;
};
type SessionMessageEntry = { type: "message"; message?: { role?: string } };
type SessionManagerInternals = {
  flushed: boolean;
  fileEntries: Array<SessionHeaderEntry | SessionMessageEntry | { type: string }>;
  _persist?: (entry: unknown) => void;
  _rewriteFile?: () => void;
};

function preserveExistingUnansweredBranch(sessionManager: SessionManagerInternals): void {
  const originalPersist = Reflect.get(sessionManager, "_persist");
  const rewriteFile = Reflect.get(sessionManager, "_rewriteFile");
  if (typeof originalPersist !== "function" || typeof rewriteFile !== "function") {
    throw new Error("SessionManager unanswered-branch writer is unavailable");
  }

  // Pi appends every in-memory entry when `flushed=false`. That is correct for
  // a new empty file, but duplicates an already-persisted user-only branch.
  // Rewrite once when its first assistant arrives, then restore Pi's method.
  const persistWithoutDuplication = (entry: unknown) => {
    const hasAssistant = sessionManager.fileEntries.some(
      (candidate) => candidate.type === "message" && (candidate as SessionMessageEntry).message?.role === "assistant",
    );
    if (!hasAssistant) {
      Reflect.apply(originalPersist, sessionManager, [entry]);
      return;
    }

    Reflect.set(sessionManager, "_persist", originalPersist);
    if (!sessionManager.flushed) {
      Reflect.apply(rewriteFile, sessionManager, []);
      sessionManager.flushed = true;
      markSessionTranscriptSeqFullRewrite(sessionManager as unknown as SessionManager);
      return;
    }
    Reflect.apply(originalPersist, sessionManager, [entry]);
  };
  Reflect.set(sessionManager, "_persist", persistWithoutDuplication);
}

/**
 * Write a brand-new session's corrected header to disk NOW, instead of leaving
 * the whole tree for pi to flush when the first assistant message arrives.
 *
 * Pi defers every entry of a new session until the first assistant reply. Until
 * then the transcript file does not exist, so for the whole first turn -- seconds
 * for a tool call, the entire reply for plain text -- every history read fails
 * with transcript_not_found, and the user's own row cannot be sequenced (the seq
 * tracker proves one-line disk appends), so its live push goes out unsequenced
 * and the browser cannot acknowledge it. Every stuck-"delivering" report of
 * 2026-08-19..21 was a downstream symptom of this window.
 *
 * Flushing the header here turns every later append -- the user row included --
 * into an ordinary one-line disk append: readable immediately, and sequenced, so
 * the push itself acknowledges the row. Same bytes in the same order, written
 * earlier; pi's later first-assistant path becomes a plain append rather than
 * its exclusive-create, so there is no second header.
 *
 * Uses pi's own full-file writer through the same guarded adapter as injected
 * user-only branches. If that private writer is unavailable (a non-pi double in
 * tests, or a pinned-pi change), fall back to pi's native deferral -- the
 * pre-2026-08-21 behaviour -- rather than break every run start; say so once.
 */
let warnedMissingWriter = false;
function flushNewSessionHeader(sessionManager: SessionManagerInternals): void {
  if (typeof Reflect.get(sessionManager, "_rewriteFile") !== "function") {
    if (!warnedMissingWriter) {
      warnedMissingWriter = true;
      diag.warn(
        "session-manager-init: SessionManager full-file writer unavailable; new sessions fall back to pi's deferred first flush",
      );
    }
    return;
  }
  flushSessionManagerWithoutAssistant(sessionManager as unknown as SessionManager);
}

/**
 * pi-coding-agent SessionManager persistence quirk:
 * - If the file exists but has no assistant message, SessionManager marks itself `flushed=true`
 *   and will never persist the initial user message.
 * - If the file doesn't exist yet, SessionManager builds a new session in memory and flushes
 *   header+user+assistant once the first assistant arrives (good).
 *
 * This normalizes the file/session state so the first user prompt is persisted before the first
 * assistant entry, even for pre-created session files.
 */
export async function prepareSessionManagerForRun(params: {
  sessionManager: unknown;
  sessionFile: string;
  hadSessionFile: boolean;
  sessionId: string;
  cwd: string;
  /** Authoritative SessionEntry version for this generation. Leave absent for
   * legacy rows whose transcript happens to be missing. */
  playerOneSessionVersion?: number;
}): Promise<void> {
  const sm = params.sessionManager as SessionManagerInternals & {
    sessionId: string;
    byId?: Map<string, unknown>;
    labelsById?: Map<string, unknown>;
    leafId?: string | null;
  };

  const header = sm.fileEntries.find((e): e is SessionHeaderEntry => e.type === "session");
  const hasAssistant =
    isTailLoadedSessionManager(sm) ||
    sm.fileEntries.some(
      (e) =>
        e.type === "compaction" || (e.type === "message" && (e as SessionMessageEntry).message?.role === "assistant"),
    );
  const hasTranscriptEntries = sm.fileEntries.some((entry) => entry.type !== "session");

  if (header && !hasAssistant) {
    header.id = params.sessionId;
    header.cwd = params.cwd;
    if (
      typeof params.playerOneSessionVersion === "number" &&
      Number.isSafeInteger(params.playerOneSessionVersion) &&
      params.playerOneSessionVersion > 0
    ) {
      header.playerOneSessionVersion = params.playerOneSessionVersion;
    }
    sm.sessionId = params.sessionId;
    // `flushed` is false only for a manager that read no file: one that was there a moment ago is not header-only.
    if (!params.hadSessionFile || !sm.flushed) {
      // New session: put the corrected header on disk now (see
      // flushNewSessionHeader) so the first turn is readable and sequenced
      // from its first append instead of from its first assistant reply.
      flushNewSessionHeader(sm);
      return;
    }
    // A user/system-only branch was deliberately persisted before this run.
    // Keep it as history; the incoming user append marks Pi unflushed, so the
    // first assistant rewrite will preserve the whole branch in order.
    if (hasTranscriptEntries) {
      preserveExistingUnansweredBranch(sm);
      return;
    }
    // A pre-created header-only file carries a stale header (the id and cwd
    // were corrected in memory above). Remove it and rewrite it with the
    // corrected header now; later appends land on it one line at a time, so
    // pi's exclusive-create first flush ("wx") is never needed here either.
    await fs.rm(params.sessionFile, { force: true });
    sm.fileEntries = [header];
    sm.byId?.clear?.();
    sm.labelsById?.clear?.();
    sm.leafId = null;
    sm.flushed = false;
    flushNewSessionHeader(sm);
  }
}

/**
 * Pi's full-file writer empties a file that exists. A manager that read none may only make a new one: a file that is
 * there after all could not be seen when the chat was opened, and holds its messages.
 */
function createMessageFile(sessionFile: string): void {
  try {
    closeSync(openSync(sessionFile, "wx"));
  } catch (cause) {
    throw hasErrnoCode(cause, "EEXIST")
      ? new Error(
          "Arc couldn't read this chat's messages just now, so it didn't answer. Please send your message again.",
          {
            cause,
          },
        )
      : cause;
  }
}

/**
 * Persist an explicitly injected user-only branch without fabricating an
 * assistant message. Pi normally defers every entry until the first assistant
 * arrives. Runtime recovery and typed system entries are already complete
 * records, so they need Pi's own full-file writer immediately.
 */
export function flushSessionManagerWithoutAssistant(sessionManager: SessionManager): boolean {
  const hasAssistant =
    isTailLoadedSessionManager(sessionManager) ||
    sessionManager
      .getEntries()
      .some((entry) => entry.type === "compaction" || (entry.type === "message" && entry.message.role === "assistant"));
  if (hasAssistant) {
    return false;
  }

  const writable = sessionManager as unknown as { flushed: boolean; persist?: boolean; sessionFile?: string };
  const rewriteFile = Reflect.get(writable, "_rewriteFile");
  if (typeof rewriteFile !== "function") {
    throw new Error("SessionManager full-file writer is unavailable");
  }
  if (!writable.flushed && writable.persist && writable.sessionFile) {
    createMessageFile(writable.sessionFile);
  }
  Reflect.apply(rewriteFile, writable, []);
  writable.flushed = true;
  markSessionTranscriptSeqFullRewrite(sessionManager);
  return true;
}

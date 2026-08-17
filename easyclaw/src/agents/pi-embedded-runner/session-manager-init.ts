import fs from "node:fs/promises";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { markSessionTranscriptSeqFullRewrite } from "../../sessions/transcript-seq.js";
type SessionHeaderEntry = {
  type: "session";
  id?: string;
  cwd?: string;
  easySessionVersion?: number;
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
      (candidate) =>
        candidate.type === "message" &&
        (candidate as SessionMessageEntry).message?.role === "assistant",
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
  easySessionVersion?: number;
}): Promise<void> {
  const sm = params.sessionManager as SessionManagerInternals & {
    sessionId: string;
    byId?: Map<string, unknown>;
    labelsById?: Map<string, unknown>;
    leafId?: string | null;
  };

  const header = sm.fileEntries.find((e): e is SessionHeaderEntry => e.type === "session");
  const hasAssistant = sm.fileEntries.some(
    (e) => e.type === "message" && (e as SessionMessageEntry).message?.role === "assistant",
  );
  const hasTranscriptEntries = sm.fileEntries.some((entry) => entry.type !== "session");

  if (header && !hasAssistant) {
    header.id = params.sessionId;
    header.cwd = params.cwd;
    if (
      typeof params.easySessionVersion === "number" &&
      Number.isSafeInteger(params.easySessionVersion) &&
      params.easySessionVersion > 0
    ) {
      header.easySessionVersion = params.easySessionVersion;
    }
    sm.sessionId = params.sessionId;
    if (!params.hadSessionFile) {
      return;
    }
    // A user/system-only branch was deliberately persisted before this run.
    // Keep it as history; the incoming user append marks Pi unflushed, so the
    // first assistant rewrite will preserve the whole branch in order.
    if (hasTranscriptEntries) {
      preserveExistingUnansweredBranch(sm);
      return;
    }
    // Remove the pre-created file so pi's exclusive-create first flush ("wx")
    // can recreate it with header+user+assistant in order.
    await fs.rm(params.sessionFile, { force: true });
    sm.fileEntries = [header];
    sm.byId?.clear?.();
    sm.labelsById?.clear?.();
    sm.leafId = null;
    sm.flushed = false;
  }
}

/**
 * Persist an explicitly injected user-only branch without fabricating an
 * assistant message. Pi normally defers every entry until the first assistant
 * arrives. Gateway recovery and typed system entries are already complete
 * records, so they need Pi's own full-file writer immediately.
 */
export function flushSessionManagerWithoutAssistant(sessionManager: SessionManager): boolean {
  const hasAssistant = sessionManager
    .getEntries()
    .some((entry) => entry.type === "message" && entry.message.role === "assistant");
  if (hasAssistant) {
    return false;
  }

  const writable = sessionManager as unknown as { flushed: boolean };
  const rewriteFile = Reflect.get(writable, "_rewriteFile");
  if (typeof rewriteFile !== "function") {
    throw new Error("SessionManager full-file writer is unavailable");
  }
  Reflect.apply(rewriteFile, writable, []);
  writable.flushed = true;
  markSessionTranscriptSeqFullRewrite(sessionManager);
  return true;
}

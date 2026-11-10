/**
 * Give a session just created by `teammate` start what its creator handed it
 * (`sessions/session-hand-over.ts`): check that every pinned file reads from
 * the new session's workspace, then write the pins and the kept skills onto
 * its row. Called once the row exists and its project is set, before its first
 * turn runs, inside the start's own rollback, so a refusal here leaves no
 * session behind. `teammate` pin calls it too (act `pin`), to replace a live
 * session's list after the same checks (`team-chat/teammate-pin.ts`).
 *
 * Written straight to the store, the way the spawn writes its initial model
 * (`subagent-spawn.ts`), rather than through `sessions.patch`: pins change
 * only through these two acts, each of which proves its own authority, so
 * they are no patch key any client could send.
 */
import type { PlayerOneConfig } from "../config/config.js";
import { mergeSessionEntry, updateSessionStoreKeys } from "../config/sessions.js";
import {
  loadSessionEntry,
  pruneLegacyStoreKeys,
  resolveGatewaySessionStoreTarget,
  resolveSessionModelRef,
} from "../gateway/session-utils.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isAcpSessionKey, resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import {
  checkPinnedFilesAtCreation,
  HAND_OVER_LEFT_UNDONE,
  type HandOverAct,
  isEmptyHandOver,
  type SessionHandOver,
} from "../sessions/session-hand-over.js";
import { pinStartSkills } from "../sessions/start-skills.js";
import { isCliProvider } from "./model-selection.js";

const log = createSubsystemLogger("agents/session-hand-over");

export type ApplySessionHandOver = typeof applySessionHandOver;

/** Built when it is said, not at module load, so a mock of the hand-over module without the table still loads this one. */
function handOverNotSaved(act: HandOverAct): string {
  const done = act === "start" ? "The new session's pinned files and skills" : "The pinned files";
  return `${done} could not be saved. ${HAND_OVER_LEFT_UNDONE[act]}`;
}

/**
 * The CLI backend the new session's turns would run on, as its model resolves
 * now, or undefined for an API-backed model. A CLI-backed turn takes one prompt
 * and never passes through the attempt that delivers pinned files
 * (`commands/agent.ts`), so its pins would never arrive (arc lane B review,
 * finding 4).
 */
function cliBackendOf(
  cfg: PlayerOneConfig,
  sessionKey: string,
  entry: ReturnType<typeof loadSessionEntry>["entry"],
): string | undefined {
  const { provider } = resolveSessionModelRef(cfg, entry, resolveAgentIdFromSessionKey(sessionKey));
  return provider && isCliProvider(provider, cfg) ? provider : undefined;
}

export async function applySessionHandOver(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  handOver: SessionHandOver;
  /** Which creation path is writing, for the store's write log. */
  caller: string;
  /** Start (the default) or pin: the checks are the same, the refusals say what was left undone. */
  act?: HandOverAct;
}): Promise<{ ok: true } | { ok: false; message: string }> {
  const { handOver } = params;
  const act = params.act ?? "start";
  if (isEmptyHandOver(handOver)) {
    return { ok: true };
  }
  if (handOver.pinnedFiles) {
    const { entry } = loadSessionEntry(params.sessionKey);
    // A coding harness runs its own turns, which never pass through what
    // delivers pinned files. A start never creates one; a pin could name one.
    if (isAcpSessionKey(params.sessionKey) || entry?.acp) {
      log.info("hand-over refused: pinned files on a coding-harness session", {
        evt: "session-hand-over-refused",
        session: params.sessionKey,
        caller: params.caller,
        reason: "harness",
      });
      return {
        ok: false,
        message: `pinnedFiles cannot be used for a coding-harness session: its turns never pass through what delivers them. ${HAND_OVER_LEFT_UNDONE[act]}`,
      };
    }
    const cliBackend = cliBackendOf(params.cfg, params.sessionKey, entry);
    if (cliBackend) {
      log.info("hand-over refused: pinned files on a CLI-backed model", {
        evt: "session-hand-over-refused",
        session: params.sessionKey,
        caller: params.caller,
        reason: "cli-backend",
      });
      const instead = act === "start" ? " Start it on an API-backed model, or without pinnedFiles." : "";
      return {
        ok: false,
        message: `pinnedFiles cannot be used for a session on a CLI-backed model (${cliBackend}): its turns never pass through what delivers them.${instead} ${HAND_OVER_LEFT_UNDONE[act]}`,
      };
    }
    // Read from where delivery reads: the entry's inherited workspace first.
    const checked = await checkPinnedFilesAtCreation({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      pins: handOver.pinnedFiles,
      spawnedWorkspaceDir: entry?.spawnedWorkspaceDir,
      act,
    });
    if (!checked.ok) {
      log.info("hand-over refused: a pinned file could not be read", {
        evt: "session-hand-over-refused",
        session: params.sessionKey,
        caller: params.caller,
        pinnedFiles: handOver.pinnedFiles.length,
      });
      return checked;
    }
  }
  try {
    const target = resolveGatewaySessionStoreTarget({ cfg: params.cfg, key: params.sessionKey });
    const written = await updateSessionStoreKeys({
      storePath: target.storePath,
      caller: params.caller,
      sessionKeys: [target.canonicalKey, ...target.storeKeys],
      mutate: (store) => {
        const existing = store[target.canonicalKey];
        // A row deleted since the checks is not made again as a stub.
        if (!existing) {
          return false;
        }
        pruneLegacyStoreKeys({ store, canonicalKey: target.canonicalKey, candidates: target.storeKeys });
        store[target.canonicalKey] = mergeSessionEntry(existing, {
          ...(handOver.pinnedFiles ? { pinnedFiles: [...handOver.pinnedFiles] } : {}),
          ...(handOver.skills ? { loadedSkills: pinStartSkills(existing.loadedSkills, handOver.skills) } : {}),
        });
        return true;
      },
    });
    if (!written) {
      return { ok: false, message: `The session has no stored record any more. ${HAND_OVER_LEFT_UNDONE[act]}` };
    }
  } catch (error) {
    // The cause goes to the log, where it is handled; the caller is told in
    // its act's own words, never the raw error, which can name a store path
    // (review of lane D, finding 8).
    log.warn("hand-over not saved", {
      evt: "session-hand-over-failed",
      session: params.sessionKey,
      caller: params.caller,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, message: handOverNotSaved(act) };
  }
  log.info("hand-over saved", {
    evt: "session-hand-over",
    session: params.sessionKey,
    caller: params.caller,
    pinnedFiles: handOver.pinnedFiles?.length ?? 0,
    skills: handOver.skills?.length ?? 0,
  });
  return { ok: true };
}

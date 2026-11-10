/**
 * Give a session just created by `teammate` start what its creator handed it
 * (`sessions/session-hand-over.ts`): check that every pinned file reads from
 * the new session's workspace, then write the pins and the kept skills onto
 * its row. Called once the row exists and its project is set, before its first
 * turn runs, inside the start's own rollback, so a refusal here leaves no
 * session behind.
 *
 * Written straight to the store, the way the spawn writes its initial model
 * (`subagent-spawn.ts`), rather than through `sessions.patch`: pins are set
 * once at creation and no client may change them on a live session in this
 * round, so they are no patch key.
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
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { checkPinnedFilesAtCreation, isEmptyHandOver, type SessionHandOver } from "../sessions/session-hand-over.js";
import { pinStartSkills } from "../sessions/start-skills.js";
import { isCliProvider } from "./model-selection.js";

const log = createSubsystemLogger("agents/session-hand-over");

export type ApplySessionHandOver = typeof applySessionHandOver;

/**
 * The CLI backend the new session's turns would run on, as its model resolves
 * now, or undefined for an API-backed model. A CLI-backed turn takes one prompt
 * and never passes through the attempt that delivers pinned files
 * (`commands/agent.ts`), so its pins would never arrive (arc lane B review,
 * finding 4).
 */
function cliBackendOf(cfg: PlayerOneConfig, sessionKey: string): string | undefined {
  const { entry } = loadSessionEntry(sessionKey);
  const { provider } = resolveSessionModelRef(cfg, entry, resolveAgentIdFromSessionKey(sessionKey));
  return provider && isCliProvider(provider, cfg) ? provider : undefined;
}

export async function applySessionHandOver(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  handOver: SessionHandOver;
  /** Which creation path is writing, for the store's write log. */
  caller: string;
}): Promise<{ ok: true } | { ok: false; message: string }> {
  const { handOver } = params;
  if (isEmptyHandOver(handOver)) {
    return { ok: true };
  }
  if (handOver.pinnedFiles) {
    const cliBackend = cliBackendOf(params.cfg, params.sessionKey);
    if (cliBackend) {
      log.info("hand-over refused: pinned files on a CLI-backed model", {
        evt: "session-hand-over-refused",
        session: params.sessionKey,
        caller: params.caller,
        reason: "cli-backend",
      });
      return {
        ok: false,
        message: `pinnedFiles cannot be used for a session on a CLI-backed model (${cliBackend}): its turns never pass through what delivers them. Start it on an API-backed model, or without pinnedFiles. No session was created.`,
      };
    }
    const checked = await checkPinnedFilesAtCreation({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      pins: handOver.pinnedFiles,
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
    await updateSessionStoreKeys({
      storePath: target.storePath,
      caller: params.caller,
      sessionKeys: [target.canonicalKey, ...target.storeKeys],
      mutate: (store) => {
        pruneLegacyStoreKeys({ store, canonicalKey: target.canonicalKey, candidates: target.storeKeys });
        const existing = store[target.canonicalKey];
        store[target.canonicalKey] = mergeSessionEntry(existing, {
          ...(handOver.pinnedFiles ? { pinnedFiles: [...handOver.pinnedFiles] } : {}),
          ...(handOver.skills ? { loadedSkills: pinStartSkills(existing?.loadedSkills, handOver.skills) } : {}),
        });
      },
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log.warn("hand-over not saved", {
      evt: "session-hand-over-failed",
      session: params.sessionKey,
      caller: params.caller,
    });
    return { ok: false, message: `The new session's pinned files and skills were not saved: ${reason}` };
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

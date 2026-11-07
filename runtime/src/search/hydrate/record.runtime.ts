/**
 * The store I/O of the hydration record (`record.ts` holds the pure half): read
 * what the session's window already holds, and extend the record after a
 * search inlined more.
 *
 * Both go through `SessionStore`: a point read, and the locked partial update
 * the other load state (`loadedTools`, `loadedSkills`) is written by, so a
 * lifecycle write that spreads a run-start snapshot over the row cannot revert
 * the record (`merge-load-state.ts` lists `hydrated` among the live row's).
 *
 * The compaction count is read from the entry itself, in the same read or the
 * same lock as the record: a record written before the current compaction
 * reads as empty and is replaced, not extended, by the next write
 * (`alreadyHaveFrom`, `mergeHydratedRecord`).
 *
 * A `*.runtime.ts` boundary: imported by `context-search-hydrated.runtime.ts`,
 * itself loaded only when a hydrated search runs.
 */

import { SessionStore } from "../../config/sessions.js";
import { resolveDefaultSessionStorePath } from "../../config/sessions/paths.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { EMPTY_ALREADY_HAVE, type AlreadyHave } from "./plan.js";
import { alreadyHaveFrom, dropChangedSkills, mergeHydratedRecord, type HydratedAdditions } from "./record.js";

const log = createSubsystemLogger("context-search");

/** The session whose window the record describes. */
export type HydrationRecordContext = {
  agentId: string;
  sessionKey?: string;
};

export type HydrationRecordOptions = {
  /** The agent's session store; the agent's own unless a test points elsewhere. */
  storePath?: string;
  /**
   * The digest a recorded skill has now, so a skill that changed since it was
   * inlined reads as not had. Undefined when it cannot be told, which keeps
   * the skill as had.
   */
  currentSkillDigest?: (name: string) => Promise<string | undefined>;
};

function storePathOf(ctx: HydrationRecordContext, options: HydrationRecordOptions): string {
  return options.storePath ?? resolveDefaultSessionStorePath(ctx.agentId);
}

/**
 * What the session already has: the skills and notes the record holds for the
 * current compaction (less the skills that changed), and the loaded tools. A
 * session with no key, no entry or an unreadable store has nothing, so the
 * search attaches what it finds again: the safe failure.
 */
export async function readAlreadyHave(
  ctx: HydrationRecordContext,
  options: HydrationRecordOptions = {},
): Promise<AlreadyHave> {
  if (!ctx.sessionKey) {
    return EMPTY_ALREADY_HAVE;
  }
  try {
    const entry = SessionStore.get(storePathOf(ctx, options), ctx.sessionKey);
    const have = alreadyHaveFrom(entry, entry?.compactionCount ?? 0);
    const digestOf = options.currentSkillDigest;
    if (!digestOf || have.skills.size === 0) {
      return have;
    }
    const current = new Map<string, string>();
    await Promise.all(
      [...have.skills].map(async (name) => {
        const digest = await digestOf(name).catch(() => undefined);
        if (digest !== undefined) {
          current.set(name, digest);
        }
      }),
    );
    return dropChangedSkills(have, entry?.hydrated, current);
  } catch (error) {
    log.warn("hydration record unreadable; treating the session as holding nothing", {
      agentId: ctx.agentId,
      sessionKey: ctx.sessionKey,
      error: error instanceof Error ? error.message : String(error),
    });
    return EMPTY_ALREADY_HAVE;
  }
}

/**
 * Extend the record with what a search just inlined, under the store's lock,
 * at the compaction count the entry has inside that lock. A failed write costs
 * only a repeat attachment next search, so it is logged and the result stands.
 */
export async function recordHydrated(
  ctx: HydrationRecordContext,
  additions: HydratedAdditions,
  options: HydrationRecordOptions = {},
): Promise<void> {
  if (!ctx.sessionKey) {
    return;
  }
  try {
    await SessionStore.update(storePathOf(ctx, options), ctx.sessionKey, async (existing) => ({
      hydrated: mergeHydratedRecord(existing.hydrated, existing.compactionCount ?? 0, additions),
    }));
  } catch (error) {
    log.warn("hydration record not written; the next search may attach the same items again", {
      agentId: ctx.agentId,
      sessionKey: ctx.sessionKey,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

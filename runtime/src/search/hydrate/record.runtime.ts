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
 * (`alreadyHaveFrom`, `mergeHydratedRecord`). The count moves only when a run
 * ends, so a compaction inside a run empties the record as it lands
 * (`forgetHydratedRecord`).
 *
 * A `*.runtime.ts` boundary: imported by `context-search-hydrated.runtime.ts`,
 * itself loaded only when a hydrated search runs, and by the compaction's
 * edge writer (`agents/compaction-service.ts`) and Pi's auto-compaction end
 * (`agents/pi-embedded-subscribe.handlers.compaction.ts`) for the clear. Never
 * imported dynamically, so the static imports do not defeat a lazy one.
 */

import { SessionStore } from "../../config/sessions.js";
import { resolveDefaultSessionStorePath } from "../../config/sessions/paths.js";
import type { SessionEntry, SkillWindowRow } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { EMPTY_ALREADY_HAVE, type AlreadyHave } from "./plan.js";
import {
  alreadyHaveFrom,
  clearedHydratedRecord,
  dropChangedSkills,
  mergeHydratedRecord,
  type HydratedAdditions,
} from "./record.js";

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
 * `alreadyHaveFrom` for a row already read, less the skills whose content has
 * changed since they were inlined. With `only`, the digests are read for those
 * names alone, which is all a caller asking about a few skills needs.
 */
async function haveFromRow(
  row: Pick<SessionEntry, "hydrated" | "loadedTools" | "compactionCount"> | undefined,
  options: HydrationRecordOptions,
  only?: ReadonlySet<string>,
): Promise<AlreadyHave> {
  const have = alreadyHaveFrom(row, row?.compactionCount ?? 0);
  const digestOf = options.currentSkillDigest;
  const names = [...have.skills].filter((name) => !only || only.has(name));
  if (!digestOf || names.length === 0) {
    return have;
  }
  const current = new Map<string, string>();
  await Promise.all(
    names.map(async (name) => {
      const digest = await digestOf(name).catch(() => undefined);
      if (digest !== undefined) {
        current.set(name, digest);
      }
    }),
  );
  return dropChangedSkills(have, row?.hydrated, current);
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
    return await haveFromRow(SessionStore.get(storePathOf(ctx, options), ctx.sessionKey), options);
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
 * Of `names`, the skills this row's window holds in full from a tool result
 * since its last compaction, unchanged: the record `readAlreadyHave` reads,
 * asked of a row the caller has in hand, so the prompt build can ask it of the
 * row now and `skills_load` of the row its run started with. A row nobody can
 * read holds nothing, which keeps the skill in the prompt: the safe failure.
 */
export async function skillsWindowHolds(
  row: SkillWindowRow | undefined,
  names: readonly string[],
  options: Pick<HydrationRecordOptions, "currentSkillDigest"> = {},
): Promise<ReadonlySet<string>> {
  if (!row || names.length === 0) {
    return new Set();
  }
  try {
    const only = new Set(names);
    const have = await haveFromRow(row, options, only);
    return new Set([...have.skills].filter((name) => only.has(name)));
  } catch (error) {
    log.warn("hydration record unreadable; keeping the loaded skills in the prompt", {
      error: error instanceof Error ? error.message : String(error),
    });
    return new Set();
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

/**
 * Empty the record as a compaction lands. The compactor has just dropped the
 * skill bodies and note spans from the window, and the compaction count the
 * record is read against moves only when the run ends, so without this a
 * search later in the same run read "already loaded" for what the window no
 * longer holds. The emptied record is stamped ahead of the row's count
 * (`clearedHydratedRecord`), one without a record included, so a skill loaded
 * later in the run still counts after it. Through the locked partial update,
 * which a lifecycle write cannot revert (`merge-load-state.ts`). A session with
 * no stored entry writes nothing. A failed write is logged and costs only until
 * the run ends, when the count ends the record anyway.
 */
export async function forgetHydratedRecord(
  sessionKey: string | undefined,
  options: { agentId?: string; storePath?: string } = {},
): Promise<void> {
  if (!sessionKey) {
    return;
  }
  try {
    const storePath =
      options.storePath ?? resolveDefaultSessionStorePath(options.agentId ?? resolveAgentIdFromSessionKey(sessionKey));
    await SessionStore.update(storePath, sessionKey, async (existing) => {
      const cleared = clearedHydratedRecord(existing.hydrated, existing.compactionCount ?? 0);
      return cleared === existing.hydrated ? null : { hydrated: cleared };
    });
  } catch (error) {
    log.warn("hydration record not cleared at a compaction; it ends when the run does", {
      sessionKey,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

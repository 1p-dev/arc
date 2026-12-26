import { DEFAULT_POOL_ID, DEFAULT_POOL_NAME, type AccountPool } from "@/gateway/accountPools";
import {
  isActivePoolUnreadable,
  type ActivePoolInfo,
  type ActivePoolSource,
  type PoolContext,
  type PoolFallback,
  type ProjectPoolPolicy,
} from "@/gateway/poolContext";
import { poolHarnessLabel } from "@/lib/accountPoolDisplay";

/**
 * The words and the small decisions behind the account pool chooser, kept out of the components so the rows, the chip
 * and the confirmation dialog say the same thing and a test can read them without rendering. The runtime owns the
 * rules (which tier chose the pool, which pools a project allows without asking); this file only names them.
 */

/** "In force": the one word for the pool a setting runs on now, on every surface (Frank, 8 Dec 2026). */
export const IN_FORCE_LABEL = "In force";

/** The long name of a tier, as the popover's and Chat settings' summary pill reads it. */
export function sourceLabel(source: ActivePoolSource): string {
  switch (source) {
    case "session_explicit":
      return "This chat";
    case "session_inherited":
      return "Inherited";
    case "agent":
      return "Agent";
    case "project":
      return "Project";
    case "default":
      return "Default";
  }
}

/** The short tag after the pool's name on the composer chip ("G1 · Chat"); the Default tier has none, so it stays quiet. */
export function chipSourceTag(source: ActivePoolSource): string | null {
  switch (source) {
    case "session_explicit":
      return "Chat";
    case "session_inherited":
      return "Inherited";
    case "agent":
      return "Agent";
    case "project":
      return "Project";
    case "default":
      return null;
  }
}

/**
 * The chip's words and its tone: quiet on the Default Pool unless the chat or its agent set it, full strength otherwise.
 * A project that allows only the Default Pool answers with source `project`, and that is no override.
 */
export function chipPresentation(active: ActivePoolInfo | null): { name: string; tag: string | null; quiet: boolean } {
  if (!active) return { name: "Default", tag: null, quiet: true };
  if (isActivePoolUnreadable(active)) return { name: "Account pools", tag: "Unavailable", quiet: false };
  if (!active.exists) return { name: active.name, tag: "Deleted", quiet: false };
  const projectOnDefault = active.source === "project" && active.id === "default";
  if (active.source === "default" || projectOnDefault) return { name: "Default", tag: null, quiet: true };
  return { name: active.name, tag: chipSourceTag(active.source), quiet: false };
}

/** Why a pool is in force, in the few words that follow its name. */
export function inForceReason(source: ActivePoolSource): string {
  switch (source) {
    case "session_explicit":
      return "set on this chat";
    case "session_inherited":
      return "inherited from the chat that started this one";
    case "agent":
      return "this agent's own pool";
    case "project":
      return "this project's pool";
    case "default":
      return "no chat, agent or project pool is set";
  }
}

/** Why a pool is in force, in a sentence for the chip's tooltip. */
export function inForceSentence(active: ActivePoolInfo): string {
  if (isActivePoolUnreadable(active)) {
    return active.exists
      ? "The account pool settings couldn't be read, so this chat can't use your connected accounts until that's fixed. Accounts that need no sign-in still work."
      : "The account pool settings couldn't be read, so this chat is paused until that's fixed.";
  }
  if (!active.exists) return `The account pool set here (${active.id}) was deleted, so nothing runs on it.`;
  return `${active.name} is in force: ${inForceReason(active.source)}.`;
}

/**
 * Whether `poolId` is outside the pools the project lets agents use without asking. With no project, or a runtime that
 * sent no list, nothing is outside: a pick is never gated on a guess.
 */
export function isOutsideProject(policy: ProjectPoolPolicy | null | undefined, poolId: string): boolean {
  if (!policy || policy.effectiveAllowedPools.length === 0) return false;
  return !policy.effectiveAllowedPools.includes(poolId.trim().toLowerCase());
}

/**
 * Said when a pick is refused because the runtime sent no project settings for the chat: they couldn't be read, or the
 * project is gone. The runtime sends the same for both, so the words hold for both.
 */
export const PROJECT_SETTINGS_UNREAD_MESSAGE =
  "This chat's project settings couldn't be read, so its account pool wasn't changed. Reload the page and try again. If that doesn't help, move the chat to another project.";

/** Said when a pick is refused because the account pool settings turned out unreadable as it was being saved. */
export const POOL_SETTINGS_UNREAD_MESSAGE =
  "The account pool settings couldn't be read, so this chat's account pool wasn't changed. Reload the page and try again.";

/** The pool a pick would run on: the pool itself, or what clearing the chat's own pool falls back to. */
export function pickTarget(
  pick: string | null,
  fallback: PoolFallback | null | undefined,
): { id: string } | null {
  if (pick !== null) return { id: pick };
  return fallback ? { id: fallback.id } : null;
}

export type PoolRow = {
  id: string;
  name: string;
  isDefault: boolean;
  accountCount: number;
  /** Accounts that can serve right now; undefined when the runtime did not count them. */
  readyCount: number | undefined;
  /** The pool this setting runs on now. */
  inForce: boolean;
  /** Outside the project's allowed pools: choosing it asks first. */
  outsideProject: boolean;
  /** Chat is switched off in this pool, so a chat on it could not run: shown, not offered. */
  chatOff: boolean;
  /** Why the chat's coding harness can't run on this pool: shown, not offered. */
  harnessRefusal: string | null;
  /** Nothing in it to serve. */
  empty: boolean;
  /** The line under the name. */
  detail: string;
};

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "19 ready", "3 accounts" when the runtime did not count the ready ones, "No accounts yet". */
export function poolCountWords(pool: Pick<AccountPool, "accountCount" | "readyCount">): string {
  if (pool.accountCount === 0) return "No accounts yet";
  if (typeof pool.readyCount === "number") {
    return pool.readyCount === 0 ? "None ready" : `${pool.readyCount} ready`;
  }
  return plural(pool.accountCount, "account", "accounts");
}

/** Why a chat on `harness` can't run on this pool, or null when it can. A chat on Arc itself names no harness. */
export function poolHarnessRefusal(
  pool: Pick<AccountPool, "allowedHarnessesPolicy"> | undefined,
  harness: string | null | undefined,
): string | null {
  const policy = pool?.allowedHarnessesPolicy;
  if (!harness || !policy || policy.mode === "all-compatible") return null;
  if (policy.mode === "invalid") return policy.reason;
  const id = harness.trim().toLowerCase();
  return policy.harnesses.includes(id) ? null : `Doesn't allow ${poolHarnessLabel(id)}`;
}

/**
 * The pool rows of a chooser, Default first as `useAccountPools` sorts them, each with what to say about it.
 *
 * A pool with Chat switched off is not offered: every place a pool is chosen here covers chat (a chat, an agent's
 * default, a project's default, a harness), so a pool that cannot run chat is left out of the list, not shown greyed
 * (Frank, 6 Dec 2026: off must mean not offered). The one exception is a pool the setting holds or runs on now
 * (`keepIds`), which stays listed with a plain warning so the person can see why the chat cannot run and move off it.
 * A pool that doesn't allow the chat's coding harness is treated the same way.
 */
export function buildPoolRows(params: {
  pools: readonly AccountPool[];
  /** The pool id this setting runs on now, if known. */
  inForceId?: string | null;
  policy?: ProjectPoolPolicy | null;
  /** Pool ids to list even with Chat off: the one the setting holds and the one in force. */
  keepIds?: ReadonlyArray<string | null | undefined>;
  /** Include pools with Chat switched off as selectable options (used when placing accounts into pools). */
  includeChatOff?: boolean;
  /** The coding harness the chat runs on; none on Arc itself. */
  harness?: string | null;
}): PoolRow[] {
  const keep = new Set((params.keepIds ?? []).filter((id): id is string => typeof id === "string"));
  const offered = params.pools.filter(
    (pool) =>
      keep.has(pool.id) ||
      ((params.includeChatOff || pool.disabledKinds?.chat !== true) && !poolHarnessRefusal(pool, params.harness)),
  );
  return offered.map((pool) => {
    const outsideProject = isOutsideProject(params.policy, pool.id);
    const chatOff = pool.disabledKinds?.chat === true;
    const harnessRefusal = poolHarnessRefusal(pool, params.harness);
    const empty = pool.accountCount === 0;
    const parts = [chatOff && !params.includeChatOff ? "Chat is off in this pool" : poolCountWords(pool)];
    if (chatOff && params.includeChatOff) parts.push("Chat is off");
    if (params.policy && !chatOff) parts.push(outsideProject ? "Outside project" : "Allowed by project");
    return {
      id: pool.id,
      name: pool.name,
      isDefault: pool.isDefault || pool.id === DEFAULT_POOL_ID,
      accountCount: pool.accountCount,
      readyCount: pool.readyCount,
      inForce: params.inForceId === pool.id,
      outsideProject,
      chatOff,
      harnessRefusal,
      empty,
      detail: harnessRefusal && !chatOff ? harnessRefusal : parts.join(" · "),
    };
  });
}

/**
 * What the chat's pool facts read as while a pool picked before its first message is still on its way: the draft in
 * force as the chat's own pool, with what the chat followed before as what clearing it would fall back to. When the pool
 * settings couldn't be read, they still can't be with a draft: the chat reads as unreadable, whatever the pool list says.
 */
export function withPoolDraft(
  context: PoolContext,
  draft: { poolId: string; coversChildren: boolean } | null,
  pools: readonly AccountPool[],
): PoolContext {
  if (!draft) return context;
  const pool = pools.find((entry) => entry.id === draft.poolId);
  const before = context.activePool;
  const fallback: PoolFallback | null = before
    ? before.source === "session_explicit"
      ? before.inheritedFallback
      : { id: before.id, name: before.name, source: before.source }
    : null;
  const unreadable = isActivePoolUnreadable(before);
  return {
    ...context,
    activePool: {
      id: draft.poolId,
      name: pool?.name ?? draft.poolId,
      source: "session_explicit",
      exists: !unreadable && pool !== undefined,
      ...(unreadable ? { storeUnavailableFenced: true } : {}),
      payerSummary: pool?.payerSummary ?? null,
      inheritedFallback: fallback,
    },
    sessionPool: { poolId: draft.poolId, assignedBy: "operator", coversChildren: draft.coversChildren },
  };
}

/** What the Inherit row names: where clearing the setting lands, so clearing is never blind. */
export function inheritTargetName(fallback: PoolFallback | null | undefined): string {
  return fallback?.name ?? DEFAULT_POOL_NAME;
}

/**
 * What a harness agent's chats land on where no chat, agent or project pool is set: the harness's own pool on a coding
 * harness, the Default Pool on Arc. `poolId` is the harness's pool, null while it isn't known.
 */
export function harnessInheritName(harnessName: string, poolId: string | null | undefined): string {
  return poolId === DEFAULT_POOL_ID ? DEFAULT_POOL_NAME : `${harnessName}'s pool, or ${DEFAULT_POOL_NAME} on Arc`;
}

/** Minimal project pool fields shared by project cards, agent rows, pool usage, and the Coders tab. */
export type ProjectPoolSettings = {
  defaultPoolId?: string | null;
  allowedPools?: readonly string[] | null;
};

/**
 * Whether a project has pool settings of its own: a default pool or a non-empty allowed-pools list
 * (even if that list contains only the Default Pool).
 */
export function projectHasPoolSettings(project: ProjectPoolSettings | null | undefined): boolean {
  if (!project) return false;
  if (typeof project.defaultPoolId === "string" && project.defaultPoolId.trim().length > 0) return true;
  return (
    Array.isArray(project.allowedPools) &&
    project.allowedPools.some((id) => typeof id === "string" && id.trim().length > 0)
  );
}

/**
 * A project's own pool: its default pool, else the first pool on its saved allowed-pools list, else null.
 * Always keeps the project's saved order; never takes the order from `pools.list`.
 */
export function projectEffectivePoolId(project: ProjectPoolSettings | null | undefined): string | null {
  if (!project) return null;
  const defaultId = typeof project.defaultPoolId === "string" ? project.defaultPoolId.trim() : "";
  if (defaultId) return defaultId;
  if (Array.isArray(project.allowedPools)) {
    for (const id of project.allowedPools) {
      const trimmed = typeof id === "string" ? id.trim() : "";
      if (trimmed) return trimmed;
    }
  }
  return null;
}

/** What an agent's pool covers, for the confirmation dialog's "Applies to" row. */
export const AGENT_APPLIES_TO =
  "This agent's chats without a pool of their own, in projects that allow this pool or have no pool settings. Helpers they start can use it too.";

/** One line of what the pick changes, for the confirmation dialog's "Applies to" row. */
export function appliesToWords(coversChildren: boolean): string {
  return coversChildren ? "This chat and helpers it starts" : "This chat only";
}

/**
 * Which accounts a harness's own list may not reach because they belong to another Account Pool (D-1214: one company's
 * coders never run on another's accounts). A project reaches accounts only through its pools, so an account kept in
 * another project's pool is one of these too.
 *
 * An account belongs elsewhere when it is in a named pool, and in neither Default Pool nor the pool the harness is bound
 * to. Before any pool fences (D-1207, `isPoolListFenced`, which a named binding always does) nothing does, as before
 * pools existed. When the pools cannot be read while they fence, every account reads as belonging elsewhere, so the
 * list fails closed.
 */

import {
  type AccountPool,
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  isPoolListFenced,
  listAccountPools,
  readAccountPool,
} from "../../agents/routing/pools-store.js";
import { UNRESOLVED_ACCOUNT_PROJECT } from "../../canon/permission-requests-harness-pool.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  DEFAULT_PROJECT_ID,
  listProjectPoolBindingsStrict,
  type ProjectPoolBinding,
  type ProjectPoolBindingsReadResult,
} from "../../projects/pool-read.js";
import type { HarnessListedAccount, HarnessPoolRecord } from "./list.js";

const log = createSubsystemLogger("gateway/harness-pool");

export const HARNESS_POOL_OTHER_PROJECT_CODE = "harness_pool_account_in_other_project" as const;

export type OtherProjectAccountInfo = {
  /** Display name of the account's project (or its Account Pool when no project names that pool, or "an unresolved project" when failed closed). */
  accountProject: string;
  /** Display name of this harness's project (or its bound Account Pool / Default Pool when no project names that pool). */
  harnessProject: string;
  /** True when ownership could not be resolved and we failed closed. */
  unresolved?: true;
  /** The Account Pools the account belongs to instead, by id and sorted (none when unresolved): names can repeat, ids cannot. */
  accountPoolIds?: string[];
  /** The pool the harness is bound to by id, Default Pool's when it is bound to none. */
  harnessPoolId?: string;
};

export type HarnessPoolOtherProjectResolver = (
  boundPoolId: string | undefined,
  profileId: string,
) => OtherProjectAccountInfo | undefined;

/** Whether an account belongs to an Account Pool other than Default and `boundPoolId`, and to neither of those. */
export type BelongsElsewhere = (profileId: string) => boolean;

function projectNamesForPools(
  targetPools: readonly AccountPool[],
  projects: readonly ProjectPoolBinding[],
  isDefaultTarget: boolean,
): string {
  const poolIds = new Set(targetPools.map((pool) => pool.id));
  const byDefault = projects.filter((project) => project.defaultPoolId && poolIds.has(project.defaultPoolId));
  const matched =
    byDefault.length > 0
      ? byDefault
      : projects.filter((project) => project.allowedPools?.some((id) => poolIds.has(id)));
  if (matched.length > 0) {
    return [...new Set(matched.map((project) => project.name))].join(", ");
  }
  if (isDefaultTarget) {
    const defaultProject = projects.find((project) => project.id === DEFAULT_PROJECT_ID);
    if (defaultProject) {
      return defaultProject.name;
    }
  }
  const poolNames = [...new Set(targetPools.map((pool) => pool.name.trim() || pool.id))];
  return poolNames.length > 0 ? poolNames.join(", ") : DEFAULT_ACCOUNT_POOL_NAME;
}

/**
 * Determine whether `profileId` belongs to another project/pool than the harness bound to `boundPoolId`, returning
 * both project display names when confirmation or approval is required, or `undefined` when same-project / unfenced.
 * Fails closed (`unresolved: true`) whenever pools fence and pool/project ownership cannot be resolved. A harness bound to
 * a named pool has that pool alone as home, so an account only in Default Pool is another project's to it.
 */
export function resolveHarnessPoolAccountOtherProject(
  boundPoolId: string | undefined,
  profileId: string,
  deps?: {
    isFenced?: typeof isPoolListFenced;
    listPools?: typeof listAccountPools;
    listProjects?: () => ProjectPoolBindingsReadResult;
  },
): OtherProjectAccountInfo | undefined {
  const isFenced = deps?.isFenced ?? isPoolListFenced;
  if (!isFenced(boundPoolId)) {
    return undefined;
  }
  const bound = boundPoolId?.trim().toLowerCase() || undefined;
  const harnessPoolId = bound ?? DEFAULT_ACCOUNT_POOL_ID;
  const fallbackHarnessLabel = bound && bound !== DEFAULT_ACCOUNT_POOL_ID ? bound : DEFAULT_ACCOUNT_POOL_NAME;
  let pools: AccountPool[];
  try {
    pools = (deps?.listPools ?? listAccountPools)();
  } catch (error) {
    log.warn(`evt=harness-pool-other-project-unread error=${String(error)}`);
    return {
      accountProject: UNRESOLVED_ACCOUNT_PROJECT,
      harnessProject: fallbackHarnessLabel,
      unresolved: true,
      accountPoolIds: [],
      harnessPoolId,
    };
  }
  if (pools.length === 0) {
    return {
      accountProject: UNRESOLVED_ACCOUNT_PROJECT,
      harnessProject: fallbackHarnessLabel,
      unresolved: true,
      accountPoolIds: [],
      harnessPoolId,
    };
  }
  const boundPool = bound && bound !== DEFAULT_ACCOUNT_POOL_ID ? pools.find((pool) => pool.id === bound) : undefined;
  if (bound && bound !== DEFAULT_ACCOUNT_POOL_ID && !boundPool) {
    return {
      accountProject: UNRESOLVED_ACCOUNT_PROJECT,
      harnessProject: bound,
      unresolved: true,
      accountPoolIds: [],
      harnessPoolId,
    };
  }
  // A harness bound to a named pool has that pool alone as home: Default Pool is an ordinary pool (D-1207), another
  // project's as much as any. Unbound (or bound to Default), Default Pool is its home.
  const isDefaultPool = (pool: AccountPool) => pool.isDefault || pool.id === DEFAULT_ACCOUNT_POOL_ID;
  const isHome = (pool: AccountPool) => (boundPool ? pool.id === boundPool.id : isDefaultPool(pool));
  const homePools = pools.filter(isHome);
  if (homePools.some((pool) => pool.accountOrder.includes(profileId))) {
    return undefined;
  }
  const otherPools = pools.filter((pool) => !isHome(pool));
  const ownerOtherPools = otherPools.filter((pool) => pool.accountOrder.includes(profileId));
  const projectsRead = (deps?.listProjects ?? listProjectPoolBindingsStrict)();
  const projects = projectsRead.status === "present" ? projectsRead.projects : [];
  const harnessTargetPools = boundPool ? [boundPool] : homePools;
  const harnessProject = projectNamesForPools(harnessTargetPools, projects, !boundPool);
  if (ownerOtherPools.length === 0) {
    // Pools fence, yet the account is in no pool at all: its owning project cannot be resolved, so fail closed.
    return {
      accountProject: UNRESOLVED_ACCOUNT_PROJECT,
      harnessProject,
      unresolved: true,
      accountPoolIds: [],
      harnessPoolId,
    };
  }
  const accountProject = projectNamesForPools(ownerOtherPools, projects, ownerOtherPools.some(isDefaultPool));
  const accountPoolIds = [...new Set(ownerOtherPools.map((pool) => pool.id))].toSorted();
  return { accountProject, harnessProject, accountPoolIds, harnessPoolId };
}

export function formatOtherProjectRefusalReason(params: {
  profileId: string;
  harnessLabel: string;
  info: OtherProjectAccountInfo;
}): string {
  const { profileId, harnessLabel, info } = params;
  if (info.unresolved) {
    return `${profileId}'s project could not be resolved for ${harnessLabel} (${info.harnessProject}). Confirm adding it explicitly, or ask the operator on a card.`;
  }
  return `${profileId} belongs to ${info.accountProject}, not ${info.harnessProject} (${harnessLabel}). Confirm adding it explicitly, or ask the operator on a card.`;
}

export function readAccountsOfOtherPools(boundPoolId?: string): BelongsElsewhere {
  try {
    // A harness bound to a named pool is fenced by that binding alone, whether or not Default's row exists yet.
    if (!isPoolListFenced(boundPoolId)) {
      return () => false;
    }
    const pools = listAccountPools();
    if (pools.length === 0) {
      // Fenced, yet no pool reads: the store is down, so nothing can be shown to be ours.
      return () => true;
    }
    const bound = boundPoolId?.trim().toLowerCase();
    const home = new Set<string>();
    const named = new Set<string>();
    for (const pool of pools) {
      const into = pool.isDefault || pool.id === DEFAULT_ACCOUNT_POOL_ID || pool.id === bound ? home : named;
      for (const profileId of pool.accountOrder) {
        into.add(profileId);
      }
    }
    return (profileId) => named.has(profileId) && !home.has(profileId);
  } catch (error) {
    log.warn(`evt=harness-pool-other-pools-unread error=${String(error)}`);
    return () => true;
  }
}

/**
 * An unbound harness's own list as it may be walked (`source: "legacy"`): once pools fence, Default's side only. A stored
 * entry that belongs to another pool is left out, and an account not stored in the list only when Default holds it.
 * Before pools fence the list is walked as it reads. The pool's walk (`pool.ts`) and the readiness read
 * (`effective-pool.ts`) both read it here, so a start is never called routable and then refused.
 */
export function legacyListOnDefaultSide<T extends Pick<HarnessListedAccount, "profileId">>(
  list: readonly T[],
  record: HarnessPoolRecord | undefined,
): T[] {
  if (!isPoolListFenced(undefined)) {
    return [...list];
  }
  let defaultMembers: Set<string>;
  try {
    defaultMembers = new Set(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder ?? []);
  } catch {
    defaultMembers = new Set<string>();
  }
  const stored = new Set((record?.accounts ?? []).map((entry) => entry.profileId));
  const belongsElsewhere = readAccountsOfOtherPools(undefined);
  return list.filter((account) =>
    stored.has(account.profileId) ? !belongsElsewhere(account.profileId) : defaultMembers.has(account.profileId),
  );
}

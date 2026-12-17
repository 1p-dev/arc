/**
 * Clean up retired Gemini CLI harness state in `routing.db` once on upgrade (D-1215).
 *
 * WHY. Gemini CLI (`gemini`) is removed as a coding harness (Frank, 15 Dec 2026). Existing
 * installs may still carry:
 * - `routing_settings` key `harnessPool:gemini` (which would leave a phantom reference on
 *   `google:default` disconnect checks);
 * - `routing_rules` clauses targeting `scope = harness:gemini` (which would keep a stale
 *   `gemini` chip visible on Admin > Harnesses);
 * - the auto-created `gemini-cli-pool` ("Gemini CLI Pool") in `account_pools`.
 *
 * SAFETY & NO ORPHANS.
 * - `gemini-cli-pool` is deleted only if nothing else references it (no `agent_pools` row,
 *   no project `allowedPools`/`defaultPoolId`, and no other `harnessPool:*` binding).
 * - Before deleting `gemini-cli-pool`, any account in it that belongs to no other pool is
 *   moved into `Default Pool` so deleting the pool never leaves an account orphaned.
 * - Stored `gemini` agents in `agent_harness` stay untouched here; `getAgentHarnessOrUnavailable`
 *   refuses them cleanly with `unavailableHarnessNotice` and never crashes or falls back to
 *   an ordinary agent.
 */

import { clearAccountAddTargetForPool } from "../agents/routing/pool-membership.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  deleteAccountPool,
  listAccountPools,
  listAgentPools,
  readAccountPool,
  readDefaultAccountPool,
  writeAccountPool,
} from "../agents/routing/pools-store.js";
import {
  listHarnessPoolValues,
  readHarnessPoolValueStrict,
  readRoutingTable,
  writeHarnessPoolValue,
  writeRoutingTable,
} from "../agents/routing/store.js";
import type { RoutingRule } from "../config/types.model-routing.js";
import { listProjects } from "../projects/store.js";
import type { PlayerOneMigration } from "./types.js";

export const REMOVE_GEMINI_CLI_HARNESS_ID = "2026-12-15-remove-gemini-cli-harness";
export const GEMINI_CLI_POOL_ID = "gemini-cli-pool";
const GEMINI_HARNESS_ID = "gemini";
const GEMINI_HARNESS_SCOPE = "harness:gemini";

function isGeminiScopeClause(when: RoutingRule["when"][number]): boolean {
  if (when.provider !== "scope" || when.op === "matches") {
    return false;
  }
  if (Array.isArray(when.value)) {
    return when.value.some((entry) => entry === GEMINI_HARNESS_SCOPE);
  }
  return when.value === GEMINI_HARNESS_SCOPE;
}

function rulesHaveGeminiScope(rules: readonly RoutingRule[] | undefined): boolean {
  return (rules ?? []).some((rule) => rule.when.some(isGeminiScopeClause));
}

function stripGeminiScopeFromRules(rules: readonly RoutingRule[]): { rules: RoutingRule[]; changed: boolean } {
  let changed = false;
  const nextRules: RoutingRule[] = [];
  for (const rule of rules) {
    if (!rule.when.some(isGeminiScopeClause)) {
      nextRules.push(rule);
      continue;
    }
    changed = true;
    const nextWhen: RoutingRule["when"] = [];
    for (const clause of rule.when) {
      if (!isGeminiScopeClause(clause)) {
        nextWhen.push(clause);
        continue;
      }
      if (Array.isArray(clause.value)) {
        const remaining = clause.value.filter((entry) => entry !== GEMINI_HARNESS_SCOPE);
        if (remaining.length > 0) {
          nextWhen.push({ ...clause, value: remaining });
        }
      }
    }
    if (nextWhen.length > 0) {
      nextRules.push({ ...rule, when: nextWhen });
    }
  }
  return { rules: nextRules, changed };
}

function isGeminiCliPoolReferencedElsewhere(): boolean {
  for (const poolId of Object.values(listAgentPools())) {
    if (poolId === GEMINI_CLI_POOL_ID) {
      return true;
    }
  }
  for (const [harness, value] of Object.entries(listHarnessPoolValues())) {
    if (harness === GEMINI_HARNESS_ID) {
      continue;
    }
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      (value as { poolId?: unknown }).poolId === GEMINI_CLI_POOL_ID
    ) {
      return true;
    }
  }
  try {
    for (const project of listProjects()) {
      if (project.defaultPoolId === GEMINI_CLI_POOL_ID || project.allowedPools?.includes(GEMINI_CLI_POOL_ID)) {
        return true;
      }
    }
  } catch {
    // Fail-safe: if project rows cannot be read, keep the pool rather than breaking a reference.
    return true;
  }
  return false;
}

export const migration: PlayerOneMigration = {
  id: REMOVE_GEMINI_CLI_HARNESS_ID,
  introducedIn: "4.0.55",
  kind: "boot-once",
  run: ({ log }) => {
    let removedHarnessSetting = false;
    const setting = readHarnessPoolValueStrict(GEMINI_HARNESS_ID);
    if (setting.status === "present" || setting.status === "malformed") {
      writeHarnessPoolValue(GEMINI_HARNESS_ID, undefined);
      removedHarnessSetting = true;
    }

    let strippedRules = false;
    const table = readRoutingTable();
    if (table.rules && table.rules.length > 0) {
      const stripped = stripGeminiScopeFromRules(table.rules);
      if (stripped.changed) {
        writeRoutingTable({ ...table, rules: stripped.rules });
        strippedRules = true;
      }
    }

    let poolOutcome: "absent" | "kept-referenced" | "deleted" = "absent";
    let movedOrphans = 0;
    const geminiPool = readAccountPool(GEMINI_CLI_POOL_ID);
    if (geminiPool) {
      if (isGeminiCliPoolReferencedElsewhere()) {
        poolOutcome = "kept-referenced";
      } else {
        const coveredByOtherPools = new Set<string>();
        for (const other of listAccountPools()) {
          if (other.id === GEMINI_CLI_POOL_ID) {
            continue;
          }
          for (const profileId of other.accountOrder) {
            coveredByOtherPools.add(profileId);
          }
        }
        const orphans = geminiPool.accountOrder.filter((profileId) => !coveredByOtherPools.has(profileId));
        if (orphans.length > 0) {
          const defaultPool = readDefaultAccountPool() ?? {
            id: DEFAULT_ACCOUNT_POOL_ID,
            name: DEFAULT_ACCOUNT_POOL_NAME,
            isDefault: true,
            accountOrder: [],
            strategy: { kind: "inherit" as const },
          };
          const existing = new Set(defaultPool.accountOrder);
          const toAdd = orphans.filter((profileId) => !existing.has(profileId));
          if (toAdd.length > 0) {
            writeAccountPool({
              ...defaultPool,
              isDefault: true,
              accountOrder: [...defaultPool.accountOrder, ...toAdd],
            });
            movedOrphans = toAdd.length;
          }
        }
        clearAccountAddTargetForPool(GEMINI_CLI_POOL_ID);
        deleteAccountPool(GEMINI_CLI_POOL_ID);
        poolOutcome = "deleted";
      }
    }

    log.info(
      `evt=gemini_cli_harness_cleanup removedSetting=${String(removedHarnessSetting)} strippedRules=${String(strippedRules)} pool=${poolOutcome} movedOrphans=${movedOrphans}`,
    );
  },
  verify: () => {
    const setting = readHarnessPoolValueStrict(GEMINI_HARNESS_ID);
    if (setting.status !== "absent") {
      return false;
    }
    if (rulesHaveGeminiScope(readRoutingTable().rules)) {
      return false;
    }
    const geminiPool = readAccountPool(GEMINI_CLI_POOL_ID);
    if (geminiPool && !isGeminiCliPoolReferencedElsewhere()) {
      return false;
    }
    return true;
  },
};

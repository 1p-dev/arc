/**
 * Single start-time decision for which harness a new session runs on.
 *
 * Pool is settled FIRST from the agent's own harness (including Rule 5 fallback)
 * before target evaluation so target choice never changes which pool pays.
 * Auto (no harness named) returns the agent's own settings unchanged, subject
 * only to the settled pool's `allowedHarnesses` policy when stored.
 */

import { type ChainEntryHarness, splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import {
  HARNESSES,
  harnessDefinition,
  type HarnessId,
  isEndpointRoutedHarness,
  isMachineSignedInHarness,
} from "../../canon/harnesses/index.js";
import { curatedRowsForProvider, type EffortLevel } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import {
  checkPoolAllowsHarness,
  type PoolHarnessAllowance,
  resolvePoolMachineSignInForComputer,
} from "../../gateway/harness-pool/allowed-harnesses.js";
import {
  accountConsentedForHarnessPool,
  type EffectiveHarnessPoolDeps,
  type EffectiveHarnessPoolResult,
  type EffectiveHarnessPoolSource,
  type HarnessPoolScope,
  listedAccountsFromPool,
  resolveEffectiveHarnessPool,
} from "../../gateway/harness-pool/effective-pool.js";
import { pluginFamilyReader, readHarnessPoolList } from "../../gateway/harness-pool/list-store.js";
import type { HarnessFamilyReader, HarnessListedAccount } from "../../gateway/harness-pool/list.js";
import { legacyListOnDefaultSide } from "../../gateway/harness-pool/other-pools.js";
import { harnessListServes } from "../../gateway/harness-pool/plan-account.js";
import { surfaceForModel } from "../../gateway/protocol-proxy-endpoints.js";
import type { MachineRecord } from "../../machines/types.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { ensureAuthProfileStore } from "../auth-profiles.js";
import { agentsMayUseAccount } from "../auth-profiles/agent-use.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { isAcpAgentAllowedByPolicy, isAcpEnabledByPolicy } from "../harness-permissions/policy.js";
import { harnessRoutingScope } from "../harness-scope.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { normalizeProviderId } from "../provider-id.js";
import { ruleNamesScope } from "../routing/harness-rule.js";
import { listRefModels } from "../routing/list-ref.js";
import { compilePredicate, matchesPredicate, type RoutingContext } from "../routing/providers.js";
import { readRoutingTable } from "../routing/store.js";
import { harnessHasReadOnly } from "./creation.js";
import { type HarnessAgentTarget, resolveHarnessAgentTarget } from "./start-target.js";
import type { AgentHarnessRow, UnavailableAgentHarness } from "./store.js";

export { checkPoolAllowsHarness, type PoolHarnessAllowance };

export type HarnessCandidateDiagnostic = {
  entry?: string;
  harness: ChainEntryHarness;
  code: string;
  reason: string;
};

export type ResolvedSessionStartTarget = HarnessAgentTarget & {
  switched: boolean;
  settledPool?: { poolId: string; source: Exclude<EffectiveHarnessPoolSource, "legacy"> };
  entryModel?: string;
  entryThinking?: EffortLevel;
  entryProfileId?: string;
  signInHome?: string;
};

export type SessionStartTargetDecision =
  | { kind: "none" }
  | { kind: "target"; target: ResolvedSessionStartTarget; diagnostics: HarnessCandidateDiagnostic[] }
  | { kind: "refused"; code: string; error: string; unavailable?: true; diagnostics?: HarnessCandidateDiagnostic[] };

export type SessionStartTargetParams = {
  agentId: string;
  cfg: PlayerOneConfig;
  folder?: string;
  poolScope?: HarnessPoolScope;
  requestedHarness?: ChainEntryHarness;
  routingEntries?: readonly string[];
  forAgent?: boolean;
  store?: AuthProfileStore;
  now?: number;
};

export type SessionStartTargetDeps = {
  getHarness?: (agentId: string) => AgentHarnessRow | UnavailableAgentHarness | undefined;
  readMachine?: (name: string) => MachineRecord | undefined;
  readTable?: () => ModelRoutingConfig;
  poolDeps?: EffectiveHarnessPoolDeps;
  readOnlySupported?: (harness: HarnessId) => boolean;
  familyHarnessesOf?: HarnessFamilyReader;
  lookupModelMeta?: (provider: string, modelId: string) => { api?: string } | undefined;
};

type ParsedEntryRef = { bare: string; provider: string; modelId: string; profileId?: string };
type Refusal = { ok: false; code: string; error: string };
const no = (code: string, error: string): Refusal => ({ ok: false, code, error });

export type StartCandidateEntry = {
  raw: string;
  harness?: ChainEntryHarness;
};

/**
 * Resolve the ordered routing entries considered at session start, before the
 * target harness is chosen (reusable for both harness agents and ordinary agents).
 *
 * Precedence:
 * 1. An explicit `routingProfile` on the agent stays ahead of every rule.
 * 2. Table order (first match wins, no reordering or merging):
 *    - For a harness agent (`harness` provided), a matching rule is taken ONLY if
 *      it names the agent's own `harness:<name>` scope OR carries at least one
 *      valid explicit `[harness=...]` entry. An agent-only or project-only rule
 *      with no harness entry is skipped so Auto starts stay unchanged.
 *    - For an ordinary agent (`harness` omitted), the first matching rule wins.
 */
export function readStartCandidateEntries(params: {
  agentId: string;
  harness?: HarnessId;
  routingProfile?: string | null;
  projectId?: string;
  table: ModelRoutingConfig;
}): StartCandidateEntry[] {
  const toEntries = (models: readonly string[]): StartCandidateEntry[] =>
    models.map((raw) => {
      const parsed = splitTrailingThinkingLevel(raw);
      const validHarness =
        parsed.invalidThinking === undefined && parsed.invalidHarness === undefined ? parsed.harness : undefined;
      return validHarness ? { raw, harness: validHarness } : { raw };
    });

  if (params.routingProfile) {
    return toEntries(params.table.lists?.[params.routingProfile]?.models ?? []);
  }
  const scope = params.harness ? harnessRoutingScope(params.harness) : undefined;
  const ctx: RoutingContext = {
    agentId: params.agentId,
    ...(params.projectId ? { projectId: params.projectId } : {}),
    ...(scope ? { scope } : {}),
  };
  for (const rule of params.table.rules ?? []) {
    if (
      rule.enabled === false ||
      !rule.when.every((p) => {
        const { compiled, problem } = compilePredicate(p);
        return !problem && matchesPredicate(compiled, ctx);
      })
    ) {
      continue;
    }
    const entries = toEntries(listRefModels(params.table, rule.use));
    if (!scope || ruleNamesScope(rule, scope) || entries.some((entry) => entry.harness !== undefined)) {
      return entries;
    }
  }
  return [];
}

function parseEntryModelRef(ref: string): ParsedEntryRef | undefined {
  const { model: rawModel, profile } = splitTrailingAuthProfile(ref);
  const bare = rawModel.trim();
  const slash = bare.indexOf("/");
  if (slash <= 0 || slash >= bare.length - 1) {
    return undefined;
  }
  return {
    bare,
    provider: normalizeProviderId(bare.slice(0, slash)),
    modelId: bare.slice(slash + 1),
    ...(profile?.trim() ? { profileId: profile.trim() } : {}),
  };
}

function settledPoolAccountsForTarget(
  effectivePool: Extract<EffectiveHarnessPoolResult, { unreadable: false }>,
  rowHarness: HarnessId,
  targetHarness: HarnessId,
  store: AuthProfileStore,
  cfg: PlayerOneConfig,
  familyHarnessesOf: HarnessFamilyReader,
  forAgent?: boolean,
  entryProfileId?: string,
): HarnessListedAccount[] {
  // Never carry a legacy per-harness `yes` recorded on a different harness.
  const sameRecord = targetHarness === rowHarness ? effectivePool.record : undefined;
  let list: HarnessListedAccount[];
  if (effectivePool.source !== "legacy") {
    list = listedAccountsFromPool({
      pool: effectivePool.pool,
      harness: targetHarness,
      store,
      cfg,
      record: sameRecord,
      familyHarnessesOf,
    });
  } else {
    const bounded = legacyListOnDefaultSide(
      readHarnessPoolList({ harness: rowHarness, store, cfg, familyHarnessesOf, record: effectivePool.record ?? null }),
      effectivePool.record,
    );
    list =
      targetHarness === rowHarness
        ? bounded
        : bounded.map((e) =>
            e.canBill && !accountConsentedForHarnessPool({ store, profileId: e.profileId, record: undefined })
              ? { ...e, yes: undefined, needsOk: true as const }
              : e,
          );
  }
  if (forAgent) {
    list = list.filter((e) => agentsMayUseAccount(store, e.profileId));
  }
  return entryProfileId ? list.filter((e) => e.profileId === entryProfileId) : list;
}

export async function resolveSessionStartTarget(
  params: SessionStartTargetParams,
  deps: SessionStartTargetDeps = {},
): Promise<SessionStartTargetDecision> {
  const base = resolveHarnessAgentTarget({
    agentId: params.agentId,
    folder: params.folder,
    ...(deps.getHarness ? { getHarness: deps.getHarness } : {}),
    ...(deps.readMachine ? { readMachine: deps.readMachine } : {}),
  });
  if (base.kind === "none") {
    if (params.requestedHarness && params.requestedHarness !== "arc") {
      return {
        kind: "refused",
        code: "ordinary_agent_harness_refused",
        error: `${params.agentId} is an ordinary agent with no harness settings, so it cannot run on ${harnessDefinition(params.requestedHarness).displayName} yet. Nothing was started.`,
      };
    }
    return { kind: "none" };
  }
  if (base.kind === "refused") {
    return {
      kind: "refused",
      code: base.unavailable ? "harness_unavailable" : "harness_target_refused",
      error: base.error,
      ...(base.unavailable ? { unavailable: true as const } : {}),
    };
  }

  const baseTarget = base.target;
  const { row } = baseTarget;
  const poolScope: HarnessPoolScope = { ...params.poolScope, agentId: params.poolScope?.agentId ?? row.agentId };
  const effectivePool = resolveEffectiveHarnessPool(
    { harness: row.harness, scope: poolScope, ...(params.store ? { store: params.store } : {}), cfg: params.cfg },
    deps.poolDeps,
  );
  const poolHealth = checkPoolAllowsHarness(effectivePool, row.harness);
  if (!poolHealth.ok && poolHealth.code !== "pool_harness_not_allowed") {
    return { kind: "refused", code: poolHealth.code, error: poolHealth.error };
  }
  const settledPool =
    !effectivePool.unreadable && effectivePool.source !== "legacy"
      ? { poolId: effectivePool.poolId, source: effectivePool.source }
      : undefined;
  const now = params.now ?? Date.now();
  const readOnlySupported = deps.readOnlySupported ?? harnessHasReadOnly;
  let cachedFamilyReader = deps.familyHarnessesOf;
  const getFamilyReader = () => (cachedFamilyReader ??= pluginFamilyReader(params.cfg));
  const lookupMeta =
    deps.lookupModelMeta ??
    ((p: string, id: string) => {
      const r = curatedRowsForProvider(p).find((c) => c.id === id);
      return r ? (r.api ? { api: r.api } : {}) : undefined;
    });

  const evaluate = (
    harness: ChainEntryHarness,
    modelRef?: ParsedEntryRef,
    thinking?: EffortLevel,
  ): { ok: true; target: ResolvedSessionStartTarget } | Refusal => {
    if (harness === "arc") {
      return no(
        "native_arc_unsupported_for_harness_agent",
        `${row.agentId} is a harness agent; running it natively on Arc (harness=arc) is not supported yet. Nothing was started.`,
      );
    }
    const switched = harness !== row.harness;
    if (!isAcpEnabledByPolicy(params.cfg)) {
      return no("acp_disabled", "ACP is disabled by policy (`acp.enabled=false`). Nothing was started.");
    }
    if (!isAcpAgentAllowedByPolicy(params.cfg, harness)) {
      return no("acp_harness_not_allowed", `ACP agent "${harness}" is not allowed by policy. Nothing was started.`);
    }
    const poolCheck = checkPoolAllowsHarness(effectivePool, harness);
    if (!poolCheck.ok) {
      return poolCheck;
    }
    const def = HARNESSES[harness];
    if (switched) {
      if (row.reach === "folder" && !def.reach.folder) {
        return no(
          "harness_folder_reach_unsupported",
          `${def.displayName} cannot enforce folder-only reach, so ${row.agentId} cannot run on it. Nothing was started.`,
        );
      }
      if (row.readOnly && !readOnlySupported(harness)) {
        return no(
          "harness_read_only_unsupported",
          `${def.displayName} does not support read-only mode, so ${row.agentId} cannot run on it. Nothing was started.`,
        );
      }
      if (
        baseTarget.machine !== null &&
        def.mcp.arcMcp === "stdio-bridge" &&
        def.mcp.serversInSession !== true &&
        def.mcp.attachesAtOpen !== true
      ) {
        return no(
          "harness_sidekick_session_isolation_unsupported",
          `${def.displayName} does not keep its MCP bridge inside its process session on a paired computer, so ${row.agentId} cannot run on it on ${baseTarget.machine.name}. Nothing was started.`,
        );
      }
    }
    if (modelRef && row.models.length > 0 && !row.models.includes(modelRef.bare)) {
      return no(
        "agent_model_not_allowed",
        `${modelRef.bare} is not in ${row.agentId}'s allowed models list. Nothing was started.`,
      );
    }
    let signInHome: string | undefined;
    if (isMachineSignedInHarness(harness)) {
      if (!switched) {
        signInHome = row.signInHome || undefined;
      } else {
        if (baseTarget.machine === null) {
          return no(
            "machine_signed_in_computer_missing",
            `${def.displayName} runs only on a paired computer, and ${row.agentId} has no paired computer configured. Nothing was started.`,
          );
        }
        const resolvedSignIn = resolvePoolMachineSignInForComputer({
          effectivePool,
          harness,
          machine: baseTarget.machine,
          explicitHome: row.signInHome,
        });
        if (!resolvedSignIn.ok) {
          return resolvedSignIn;
        }
        if (params.forAgent) {
          const store = params.store ?? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
          if (!agentsMayUseAccount(store, resolvedSignIn.profileId)) {
            const where = resolvedSignIn.home
              ? `${baseTarget.machine.name} (~/${resolvedSignIn.home})`
              : baseTarget.machine.name;
            return no(
              "pool_sign_in_agent_use_off",
              `${def.displayName}'s sign-in on ${where} does not allow agents to use it. Nothing was started.`,
            );
          }
        }
        signInHome = resolvedSignIn.home;
      }
    } else if (modelRef && isEndpointRoutedHarness(harness) && !effectivePool.unreadable) {
      const meta = lookupMeta(modelRef.provider, modelRef.modelId);
      if (def.endpoint?.surface && meta && surfaceForModel(def.endpoint.surface, meta) === undefined) {
        return no(
          "harness_model_wire_unsupported",
          `${def.displayName} cannot reach ${modelRef.bare} through Arc's endpoint.`,
        );
      }
      const store = params.store ?? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
      const familyHarnessesOf = getFamilyReader();
      const list = settledPoolAccountsForTarget(
        effectivePool,
        row.harness,
        harness,
        store,
        params.cfg,
        familyHarnessesOf,
        params.forAgent,
        modelRef.profileId,
      );
      if (
        harnessListServes({
          harness,
          provider: modelRef.provider,
          list,
          store,
          cfg: params.cfg,
          now,
          familyHarnessesOf,
        }) === "none"
      ) {
        return no(
          "pool_no_usable_account",
          `No usable account in ${settledPool ? `account pool "${effectivePool.source !== "legacy" ? effectivePool.pool.name : settledPool.poolId}"` : `${def.displayName}'s account list`} can serve ${modelRef.bare} on ${def.displayName}. Nothing was started.`,
        );
      }
    }
    return {
      ok: true,
      target: {
        ...baseTarget,
        harness,
        switched,
        ...(settledPool ? { settledPool } : {}),
        ...(modelRef ? { entryModel: modelRef.bare } : {}),
        ...(thinking ? { entryThinking: thinking } : {}),
        ...(modelRef?.profileId ? { entryProfileId: modelRef.profileId } : {}),
        ...(signInHome ? { signInHome } : {}),
      },
    };
  };

  if (params.requestedHarness) {
    const verdict = evaluate(params.requestedHarness);
    return verdict.ok
      ? { kind: "target", target: verdict.target, diagnostics: [] }
      : { kind: "refused", code: verdict.code, error: verdict.error };
  }

  let entries: readonly string[] = [];
  if (params.routingEntries !== undefined) {
    entries = params.routingEntries;
  } else {
    try {
      entries = readStartCandidateEntries({
        agentId: row.agentId,
        harness: row.harness,
        routingProfile: row.routingProfile,
        ...(poolScope.projectId ? { projectId: poolScope.projectId } : {}),
        table: (deps.readTable ?? readRoutingTable)(),
      }).map((entry) => entry.raw);
    } catch {
      entries = [];
    }
  }
  const hasExplicitHarness = entries.some((raw) => {
    const p = splitTrailingThinkingLevel(raw);
    return p.invalidThinking === undefined && p.invalidHarness === undefined && p.harness !== undefined;
  });
  if (!hasExplicitHarness) {
    const auto = evaluate(row.harness);
    return auto.ok
      ? { kind: "target", target: auto.target, diagnostics: [] }
      : { kind: "refused", code: auto.code, error: auto.error };
  }

  const diagnostics: HarnessCandidateDiagnostic[] = [];
  let lastRefusal: Refusal | undefined;
  for (const raw of entries) {
    const p = splitTrailingThinkingLevel(raw);
    if (p.invalidThinking !== undefined || p.invalidHarness !== undefined) {
      continue;
    }
    const targetHarness: ChainEntryHarness = p.harness ?? row.harness;
    const verdict = evaluate(targetHarness, parseEntryModelRef(p.ref), p.thinking);
    if (verdict.ok) {
      return { kind: "target", target: verdict.target, diagnostics };
    }
    diagnostics.push({ entry: raw, harness: targetHarness, code: verdict.code, reason: verdict.error });
    lastRefusal = verdict;
  }
  return {
    kind: "refused",
    code: lastRefusal?.code ?? "no_eligible_harness_target",
    error:
      lastRefusal?.error ?? `No routing entry for ${row.agentId} could run on an allowed harness. Nothing was started.`,
    diagnostics,
  };
}

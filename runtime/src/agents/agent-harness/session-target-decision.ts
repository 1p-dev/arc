/**
 * Single start-time decision for which harness a new session runs on.
 *
 * Pool is settled FIRST from the agent's own harness (including Rule 5 fallback)
 * before target evaluation so target choice never changes which pool pays.
 * Auto (no harness named) returns the agent's own settings unchanged, subject
 * only to the settled pool's `allowedHarnesses` policy when stored.
 */

import path from "node:path";
import {
  CHAIN_ENTRY_HARNESSES,
  type ChainEntryHarness,
  formatChainEntry,
  isChainEntryHarness,
  splitTrailingThinkingLevel,
} from "../../canon/chain-entry.js";
import {
  HARNESSES,
  type HarnessId,
  isEndpointRoutedHarness,
  isMachineSignedInHarness,
  ownSignInProviderOf,
} from "../../canon/harnesses/index.js";
import { relativeWithin } from "../../canon/paths.js";
import { curatedRowsForProvider, type EffortLevel } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import {
  checkPoolAllowsHarness,
  type PoolHarnessAllowance,
  resolvePoolMachineSignInForComputer,
  resolvePoolMachineSignInForPool,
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
import { listMachines } from "../../machines/store.js";
import type { MachineRecord } from "../../machines/types.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { resolveAgentWorkspaceDir } from "../agent-scope.js";
import { ensureAuthProfileStore } from "../auth-profiles.js";
import { accountUseRefusal } from "../auth-profiles/account-use-refusal.js";
import { agentsMayUseAccount, machineSignInAllowedForAgent } from "../auth-profiles/agent-use.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { isAcpAgentAllowedByPolicy, isAcpEnabledByPolicy } from "../harness-permissions/index.js";
import { harnessRoutingScope } from "../harness-scope.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { normalizeProviderId } from "../provider-id.js";
import { ruleNamesScope } from "../routing/harness-rule.js";
import { listRefModels } from "../routing/list-ref.js";
import { compilePredicate, matchesPredicate, type RoutingContext } from "../routing/providers.js";
import { readRoutingTable } from "../routing/store.js";
import { harnessHasReadOnly } from "./creation.js";
import { checkOrdinaryAgentGatewayEligibility } from "./ordinary-eligibility.js";
import { type HarnessAgentTarget, resolveHarnessAgentTarget } from "./start-target.js";
import type { AgentHarnessRow, UnavailableAgentHarness } from "./store.js";

export { checkPoolAllowsHarness, type PoolHarnessAllowance };

/**
 * Parse and validate an explicit per-chat `runOn` harness pick (`arc`, a known
 * harness id, or `"auto"` / empty for no override). Never guesses or falls back.
 */
export function parseRequestedRunOn(
  raw: unknown,
): { ok: true; value: ChainEntryHarness | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: `runOn must be one of ${CHAIN_ENTRY_HARNESSES.join(", ")}, or "auto".` };
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized === "auto") {
    return { ok: true, value: undefined };
  }
  if (isChainEntryHarness(normalized)) {
    return { ok: true, value: normalized };
  }
  return {
    ok: false,
    error: `"${raw.trim()}" is not a known runOn harness. Use one of ${CHAIN_ENTRY_HARNESSES.join(", ")}, or "auto".`,
  };
}

export type HarnessCandidateDiagnostic = {
  entry?: string;
  harness: ChainEntryHarness;
  code: string;
  reason: string;
};

export type ResolvedSessionStartTarget = Omit<HarnessAgentTarget, "row"> & {
  row?: AgentHarnessRow;
  ordinaryAgent?: true;
  gatewayUnfenced?: true;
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
  | {
      kind: "native";
      agentId: string;
      harness: "arc";
      settledPool?: { poolId: string; source: Exclude<EffectiveHarnessPoolSource, "legacy"> };
      entryModel?: string;
      entryThinking?: EffortLevel;
      entryProfileId?: string;
      diagnostics: HarnessCandidateDiagnostic[];
    }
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
  listMachines?: () => readonly MachineRecord[];
  readTable?: () => ModelRoutingConfig;
  poolDeps?: EffectiveHarnessPoolDeps;
  readOnlySupported?: (harness: HarnessId) => boolean;
  familyHarnessesOf?: HarnessFamilyReader;
  lookupModelMeta?: (provider: string, modelId: string) => { api?: string } | undefined;
};

type ParsedEntryRef = { bare: string; provider: string; modelId: string; profileId?: string };
type Refusal = { ok: false; code: string; error: string };
const no = (code: string, error: string): Refusal => ({ ok: false, code, error });

/**
 * The refusal of a start whose chosen routing entry names an account and moves the agent to another harness: the
 * harness's accounts come from its pool or its own sign-in, so the start could run on another account than the entry
 * says. Undefined for any other target. The start ends here; a later entry is not tried in its place. The account is
 * read from the entry as written, since one that names its model without a provider gives the target no account. The
 * message names the entry without the account's id.
 */
function entryAccountRefusal(raw: string, target: ResolvedSessionStartTarget): Refusal | undefined {
  const parsed = splitTrailingThinkingLevel(raw);
  const { model, profile } = splitTrailingAuthProfile(parsed.ref);
  if (!target.switched || !profile) {
    return undefined;
  }
  const entry = formatChainEntry(model, parsed.thinking, parsed.harness);
  const name = HARNESSES[target.harness].displayName;
  const own = target.row?.harness;
  const ownPlace = own ? ` or on ${HARNESSES[own].displayName} (harness=${own})` : "";
  return no(
    "entry_account_not_held",
    `The routing entry ${entry} moves ${target.agentId} to ${name} and names an account, but a start on ${name} can't be held to one account. Take the account out of the entry, or keep ${target.agentId} on Arc (harness=arc)${ownPlace}. Nothing was started.`,
  );
}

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

export type EligibleHarnessesParams = {
  cfg: PlayerOneConfig;
  entry?: string;
  agentId?: string;
  projectId?: string;
  poolId?: string;
  forAgent?: boolean;
  store?: AuthProfileStore;
  now?: number;
};

export type EligibleHarnessOption = {
  harness: ChainEntryHarness;
  eligible: boolean;
  code?: string;
  reason?: string;
};

export type EligibleHarnessesResult = {
  entry?: string;
  model?: string;
  pool?: { id: string; name: string };
  harnesses: EligibleHarnessOption[];
};

const ALL_CHAIN_HARNESSES: readonly ChainEntryHarness[] = ["arc", ...(Object.keys(HARNESSES) as HarnessId[])];

function resolveOrdinaryGatewayCwd(home: string, folder: string | undefined): { ok: true; cwd: string } | Refusal {
  const raw = folder?.trim();
  if (!raw) {
    return { ok: true, cwd: home };
  }
  const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(home, raw);
  if (!relativeWithin(home, candidate, { realpath: false })) {
    return no(
      "ordinary_agent_folder_outside_workspace",
      `Folder "${raw}" is outside this agent's workspace (${home}). Nothing was started.`,
    );
  }
  return { ok: true, cwd: candidate };
}

type OrdinaryEvalResult =
  | { ok: true; kind: "native" }
  | { ok: true; kind: "target"; target: ResolvedSessionStartTarget }
  | Refusal;

function makeOrdinaryTargetEvaluator(ctx: {
  agentId: string;
  folder?: string;
  effectivePool: EffectiveHarnessPoolResult;
  cfg: PlayerOneConfig;
  store?: AuthProfileStore;
  forAgent?: boolean;
  now: number;
  deps: SessionStartTargetDeps;
}) {
  const { agentId, folder, effectivePool, cfg, forAgent, now, deps } = ctx;
  const settledPool =
    !effectivePool.unreadable && effectivePool.source !== "legacy"
      ? { poolId: effectivePool.poolId, source: effectivePool.source }
      : undefined;
  let cachedFamilyReader = deps.familyHarnessesOf;
  const getFamilyReader = () => (cachedFamilyReader ??= pluginFamilyReader(cfg));
  const lookupMeta =
    deps.lookupModelMeta ??
    ((p: string, id: string) => {
      const r = curatedRowsForProvider(p).find((c) => c.id === id);
      return r ? (r.api ? { api: r.api } : {}) : undefined;
    });

  return (harness: ChainEntryHarness, modelRef?: ParsedEntryRef, thinking?: EffortLevel): OrdinaryEvalResult => {
    if (harness === "arc") {
      const poolCheck = checkPoolAllowsHarness(effectivePool, "arc");
      if (!poolCheck.ok) {
        return poolCheck;
      }
      return { ok: true, kind: "native" };
    }
    const def = HARNESSES[harness];
    const eligibility = checkOrdinaryAgentGatewayEligibility(agentId, cfg);
    if (!eligibility.ok) {
      return no(eligibility.code, eligibility.messageFor(def.displayName));
    }
    const machineSignedIn = isMachineSignedInHarness(harness);
    if (!machineSignedIn && harness !== "claude" && harness !== "codex") {
      return no(
        "ordinary_agent_harness_unsupported",
        `${agentId} is an ordinary agent and can run only on Claude Code, Codex, or Antigravity, not ${def.displayName}. Nothing was started.`,
      );
    }
    if (!isAcpEnabledByPolicy(cfg)) {
      return no("acp_disabled", "ACP is disabled by policy (`acp.enabled=false`). Nothing was started.");
    }
    if (!isAcpAgentAllowedByPolicy(cfg, harness)) {
      return no("acp_harness_not_allowed", `ACP agent "${harness}" is not allowed by policy. Nothing was started.`);
    }
    const poolCheck = checkPoolAllowsHarness(effectivePool, harness);
    if (!poolCheck.ok) {
      return poolCheck;
    }
    const home = resolveAgentWorkspaceDir(cfg, agentId);
    if (machineSignedIn) {
      const machines = (deps.listMachines ?? listMachines)();
      const store = ctx.store ?? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
      const resolvedSignIn = resolvePoolMachineSignInForPool({
        effectivePool,
        harness,
        machines,
        store,
        forAgent,
        isAllowedForAgent: (profileId) => machineSignInAllowedForAgent(store, profileId),
        ...(ctx.now !== undefined ? { now: ctx.now } : {}),
      });
      if (!resolvedSignIn.ok) {
        return resolvedSignIn;
      }
      return {
        ok: true,
        kind: "target",
        target: {
          agentId,
          harness,
          home,
          cwd: home,
          machine: resolvedSignIn.machine,
          ordinaryAgent: true,
          switched: true,
          ...(settledPool ? { settledPool } : {}),
          ...(modelRef ? { entryModel: modelRef.bare } : {}),
          ...(thinking ? { entryThinking: thinking } : {}),
          ...(modelRef?.profileId ? { entryProfileId: modelRef.profileId } : {}),
          ...(resolvedSignIn.home ? { signInHome: resolvedSignIn.home } : {}),
        },
      };
    }
    const cwdCheck = resolveOrdinaryGatewayCwd(home, folder);
    if (!cwdCheck.ok) {
      return cwdCheck;
    }
    if (
      modelRef &&
      isEndpointRoutedHarness(harness) &&
      !effectivePool.unreadable &&
      effectivePool.source !== "legacy"
    ) {
      const meta = lookupMeta(modelRef.provider, modelRef.modelId);
      if (def.endpoint?.surface && meta && surfaceForModel(def.endpoint.surface, meta) === undefined) {
        return no(
          "harness_model_wire_unsupported",
          `${def.displayName} cannot reach ${modelRef.bare} through Arc's endpoint.`,
        );
      }
      const store = ctx.store ?? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
      const familyHarnessesOf = getFamilyReader();
      let list = listedAccountsFromPool({
        pool: effectivePool.pool,
        harness,
        store,
        cfg,
        record: undefined,
        familyHarnessesOf,
      });
      if (forAgent) {
        list = list.filter((e) => agentsMayUseAccount(store, e.profileId));
      }
      if (modelRef.profileId) {
        list = list.filter((e) => e.profileId === modelRef.profileId);
      }
      if (
        harnessListServes({
          harness,
          provider: modelRef.provider,
          list,
          store,
          cfg,
          now,
          familyHarnessesOf,
        }) === "none"
      ) {
        return no(
          "pool_no_usable_account",
          `No usable account in account pool "${effectivePool.pool.name}" can serve ${modelRef.bare} on ${def.displayName}. Nothing was started.`,
        );
      }
    }
    return {
      ok: true,
      kind: "target",
      target: {
        agentId,
        harness,
        home,
        cwd: cwdCheck.cwd,
        machine: null,
        ordinaryAgent: true,
        gatewayUnfenced: true,
        switched: true,
        ...(settledPool ? { settledPool } : {}),
        ...(modelRef ? { entryModel: modelRef.bare } : {}),
        ...(thinking ? { entryThinking: thinking } : {}),
        ...(modelRef?.profileId ? { entryProfileId: modelRef.profileId } : {}),
      },
    };
  };
}

type HarnessTargetEvalResult =
  | { ok: true; kind: "target"; target: ResolvedSessionStartTarget }
  | {
      ok: true;
      kind: "native";
      native: {
        agentId: string;
        harness: "arc";
        settledPool?: { poolId: string; source: Exclude<EffectiveHarnessPoolSource, "legacy"> };
        entryModel?: string;
        entryThinking?: EffortLevel;
        entryProfileId?: string;
      };
    }
  | Refusal;

export function readOnlyOnArcRefusal(
  agentId: string,
  ownHarness?: HarnessId,
  options?: { tail?: "Nothing was started." | "Open a new chat."; readOnlySupported?: (harness: HarnessId) => boolean },
): string {
  const supportsReadOnly = options?.readOnlySupported ?? harnessHasReadOnly;
  const codingApp =
    ownHarness && supportsReadOnly(ownHarness)
      ? HARNESSES[ownHarness].displayName
      : (Object.keys(HARNESSES) as HarnessId[])
          .filter((id) => supportsReadOnly(id))
          .map((id) => HARNESSES[id].displayName)
          .join(", ") || HARNESSES.claude.displayName;
  const tail = options?.tail ?? "Nothing was started.";
  return `${agentId} is set to change nothing (read-only), so it cannot run on Arc. Choose ${codingApp} instead, or change "What it may change" on ${agentId}'s page to "Its folder". ${tail}`;
}

function makeTargetEvaluator(ctx: {
  baseTarget: HarnessAgentTarget;
  effectivePool: EffectiveHarnessPoolResult;
  cfg: PlayerOneConfig;
  store?: AuthProfileStore;
  forAgent?: boolean;
  now: number;
  deps: SessionStartTargetDeps;
}) {
  const { baseTarget, effectivePool, cfg, forAgent, now, deps } = ctx;
  const { row } = baseTarget;
  const settledPool =
    !effectivePool.unreadable && effectivePool.source !== "legacy"
      ? { poolId: effectivePool.poolId, source: effectivePool.source }
      : undefined;
  const readOnlySupported = deps.readOnlySupported ?? harnessHasReadOnly;
  let cachedFamilyReader = deps.familyHarnessesOf;
  const getFamilyReader = () => (cachedFamilyReader ??= pluginFamilyReader(cfg));
  const lookupMeta =
    deps.lookupModelMeta ??
    ((p: string, id: string) => {
      const r = curatedRowsForProvider(p).find((c) => c.id === id);
      return r ? (r.api ? { api: r.api } : {}) : undefined;
    });

  return (harness: ChainEntryHarness, modelRef?: ParsedEntryRef, thinking?: EffortLevel): HarnessTargetEvalResult => {
    if (harness === "arc") {
      if (row.readOnly) {
        return no(
          "harness_read_only_unsupported",
          readOnlyOnArcRefusal(row.agentId, row.harness, { readOnlySupported }),
        );
      }
      const poolCheck = checkPoolAllowsHarness(effectivePool, "arc");
      if (!poolCheck.ok) {
        return poolCheck;
      }
      if (modelRef && row.models.length > 0 && !row.models.includes(modelRef.bare)) {
        return no(
          "agent_model_not_allowed",
          `${modelRef.bare} is not in ${row.agentId}'s allowed models list. Nothing was started.`,
        );
      }
      if (modelRef && !effectivePool.unreadable && effectivePool.source !== "legacy") {
        const store = ctx.store ?? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
        const targetProvider = normalizeProviderId(modelRef.provider);
        const candidates = effectivePool.pool.accountOrder.filter((profileId) => {
          if (modelRef.profileId && profileId !== modelRef.profileId) {
            return false;
          }
          const cred = store.profiles[profileId];
          if (!cred || normalizeProviderId(cred.provider) !== targetProvider) {
            return false;
          }
          if (accountUseRefusal(store, profileId) !== undefined) {
            return false;
          }
          if (forAgent && !agentsMayUseAccount(store, profileId)) {
            return false;
          }
          return accountConsentedForHarnessPool({ store, profileId, record: undefined });
        });
        if (candidates.length === 0) {
          return no(
            "pool_no_usable_account",
            `No usable account in account pool "${effectivePool.pool.name}" can serve ${modelRef.bare} on Arc. Nothing was started.`,
          );
        }
      }
      return {
        ok: true,
        kind: "native",
        native: {
          agentId: row.agentId,
          harness: "arc",
          ...(settledPool ? { settledPool } : {}),
          ...(modelRef ? { entryModel: modelRef.bare } : {}),
          ...(thinking ? { entryThinking: thinking } : {}),
          ...(modelRef?.profileId ? { entryProfileId: modelRef.profileId } : {}),
        },
      };
    }
    const switched = harness !== row.harness;
    if (!isAcpEnabledByPolicy(cfg)) {
      return no("acp_disabled", "ACP is disabled by policy (`acp.enabled=false`). Nothing was started.");
    }
    if (!isAcpAgentAllowedByPolicy(cfg, harness)) {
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
        const store = ctx.store ?? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
        const resolvedSignIn = resolvePoolMachineSignInForComputer({
          effectivePool,
          harness,
          machine: baseTarget.machine,
          explicitHome: row.signInHome,
          store,
          forAgent,
          isAllowedForAgent: (profileId) => machineSignInAllowedForAgent(store, profileId),
          ...(ctx.now !== undefined ? { now: ctx.now } : {}),
        });
        if (!resolvedSignIn.ok) {
          return resolvedSignIn;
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
      const store = ctx.store ?? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
      const familyHarnessesOf = getFamilyReader();
      const list = settledPoolAccountsForTarget(
        effectivePool,
        row.harness,
        harness,
        store,
        cfg,
        familyHarnessesOf,
        forAgent,
        modelRef.profileId,
      );
      if (
        harnessListServes({
          harness,
          provider: modelRef.provider,
          list,
          store,
          cfg,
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
      kind: "target",
      target: {
        ...baseTarget,
        harness,
        switched,
        ...(baseTarget.machine === null && row.reach === "folder" ? { gatewayUnfenced: true as const } : {}),
        ...(settledPool ? { settledPool } : {}),
        ...(modelRef ? { entryModel: modelRef.bare } : {}),
        ...(thinking ? { entryThinking: thinking } : {}),
        ...(modelRef?.profileId ? { entryProfileId: modelRef.profileId } : {}),
        ...(signInHome ? { signInHome } : {}),
      },
    };
  };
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
    const poolScope: HarnessPoolScope = {
      ...params.poolScope,
      agentId: params.poolScope?.agentId ?? params.agentId,
    };
    let entries: readonly string[] = [];
    if (!params.requestedHarness) {
      if (params.routingEntries !== undefined) {
        entries = params.routingEntries;
      } else {
        try {
          entries = readStartCandidateEntries({
            agentId: params.agentId,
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
        const effectivePool = resolveEffectiveHarnessPool(
          {
            harness: "claude",
            poolHarness: "arc",
            scope: poolScope,
            ...(params.store ? { store: params.store } : {}),
            cfg: params.cfg,
          },
          deps.poolDeps,
        );
        const poolCheck = checkPoolAllowsHarness(effectivePool, "arc");
        if (!poolCheck.ok) {
          return { kind: "refused", code: poolCheck.code, error: poolCheck.error };
        }
        return { kind: "none" };
      }
    }
    const effectivePool = resolveEffectiveHarnessPool(
      {
        harness: "claude",
        poolHarness: "arc",
        scope: poolScope,
        ...(params.store ? { store: params.store } : {}),
        cfg: params.cfg,
      },
      deps.poolDeps,
    );
    const evaluateOrdinary = makeOrdinaryTargetEvaluator({
      agentId: params.agentId,
      ...(params.folder ? { folder: params.folder } : {}),
      effectivePool,
      cfg: params.cfg,
      ...(params.store ? { store: params.store } : {}),
      ...(params.forAgent !== undefined ? { forAgent: params.forAgent } : {}),
      now: params.now ?? Date.now(),
      deps,
    });
    if (params.requestedHarness) {
      const verdict = evaluateOrdinary(params.requestedHarness);
      if (!verdict.ok) {
        return { kind: "refused", code: verdict.code, error: verdict.error };
      }
      return verdict.kind === "native" ? { kind: "none" } : { kind: "target", target: verdict.target, diagnostics: [] };
    }
    const diagnostics: HarnessCandidateDiagnostic[] = [];
    let lastRefusal: Refusal | undefined;
    for (const raw of entries) {
      const p = splitTrailingThinkingLevel(raw);
      if (p.invalidThinking !== undefined || p.invalidHarness !== undefined) {
        continue;
      }
      const targetHarness: ChainEntryHarness = p.harness ?? "arc";
      const verdict = evaluateOrdinary(targetHarness, parseEntryModelRef(p.ref), p.thinking);
      if (verdict.ok) {
        if (verdict.kind === "native") {
          return { kind: "none" };
        }
        const held = entryAccountRefusal(raw, verdict.target);
        return held
          ? { kind: "refused", code: held.code, error: held.error, diagnostics }
          : { kind: "target", target: verdict.target, diagnostics };
      }
      diagnostics.push({ entry: raw, harness: targetHarness, code: verdict.code, reason: verdict.error });
      lastRefusal = verdict;
    }
    return {
      kind: "refused",
      code: lastRefusal?.code ?? "no_eligible_harness_target",
      error:
        lastRefusal?.error ??
        `No routing entry for ${params.agentId} could run on an allowed harness. Nothing was started.`,
      diagnostics,
    };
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
  const evaluate = makeTargetEvaluator({
    baseTarget,
    effectivePool,
    cfg: params.cfg,
    ...(params.store ? { store: params.store } : {}),
    ...(params.forAgent !== undefined ? { forAgent: params.forAgent } : {}),
    now: params.now ?? Date.now(),
    deps,
  });

  if (params.requestedHarness) {
    const verdict = evaluate(params.requestedHarness);
    if (!verdict.ok) {
      return { kind: "refused", code: verdict.code, error: verdict.error };
    }
    return verdict.kind === "native"
      ? { kind: "native", ...verdict.native, diagnostics: [] }
      : { kind: "target", target: verdict.target, diagnostics: [] };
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
    if (!auto.ok) {
      return { kind: "refused", code: auto.code, error: auto.error };
    }
    return auto.kind === "native"
      ? { kind: "native", ...auto.native, diagnostics: [] }
      : { kind: "target", target: auto.target, diagnostics: [] };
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
      if (verdict.kind === "native") {
        return { kind: "native", ...verdict.native, diagnostics };
      }
      const held = entryAccountRefusal(raw, verdict.target);
      return held
        ? { kind: "refused", code: held.code, error: held.error, diagnostics }
        : { kind: "target", target: verdict.target, diagnostics };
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

/**
 * Routing screen read: for an optional routing entry, agent, project, and/or
 * pool, answer which harnesses are eligible using the exact same rules and
 * refusal sentences as `resolveSessionStartTarget`.
 */
export function eligibleHarnessesForEntry(
  params: EligibleHarnessesParams,
  deps: SessionStartTargetDeps = {},
): EligibleHarnessesResult {
  const rawEntry = params.entry?.trim() || undefined;
  let modelRef: ParsedEntryRef | undefined;
  let invalidEntry = false;
  if (rawEntry) {
    const parsed = splitTrailingThinkingLevel(rawEntry);
    if (parsed.invalidThinking !== undefined || parsed.invalidHarness !== undefined) {
      invalidEntry = true;
    } else {
      modelRef = parseEntryModelRef(parsed.ref);
      if (!modelRef) {
        invalidEntry = true;
      }
    }
  }
  const baseOut = {
    ...(rawEntry ? { entry: rawEntry } : {}),
    ...(modelRef ? { model: modelRef.bare } : {}),
  };
  if (invalidEntry) {
    return {
      ...baseOut,
      harnesses: ALL_CHAIN_HARNESSES.map((harness) => ({
        harness,
        eligible: false,
        code: "invalid_entry",
        reason: "Routing entry is not a valid provider/model reference.",
      })),
    };
  }
  const agentId = params.agentId?.trim() || undefined;
  const projectId = params.projectId?.trim() || undefined;
  const poolId = params.poolId?.trim() || undefined;
  const scope: HarnessPoolScope = {
    ...(poolId ? { sessionPoolId: poolId, sessionPoolAssignedBy: "operator" as const } : {}),
    ...(projectId ? { projectId } : {}),
    ...(agentId ? { agentId } : {}),
  };
  const hasScope = Boolean(poolId || projectId || agentId);

  if (agentId) {
    const base = resolveHarnessAgentTarget({
      agentId,
      ...(deps.getHarness ? { getHarness: deps.getHarness } : {}),
      ...(deps.readMachine ? { readMachine: deps.readMachine } : {}),
    });
    if (base.kind === "refused") {
      const code = base.unavailable ? "harness_unavailable" : "harness_target_refused";
      return {
        ...baseOut,
        harnesses: ALL_CHAIN_HARNESSES.map((harness) => ({ harness, eligible: false, code, reason: base.error })),
      };
    }
    if (base.kind === "target") {
      const effectivePool = resolveEffectiveHarnessPool(
        {
          harness: base.target.row.harness,
          scope,
          ...(params.store ? { store: params.store } : {}),
          cfg: params.cfg,
        },
        deps.poolDeps,
      );
      const pool =
        !effectivePool.unreadable && effectivePool.source !== "legacy"
          ? { id: effectivePool.pool.id, name: effectivePool.pool.name }
          : undefined;
      const evaluate = makeTargetEvaluator({
        baseTarget: base.target,
        effectivePool,
        cfg: params.cfg,
        ...(params.store ? { store: params.store } : {}),
        ...(params.forAgent !== undefined ? { forAgent: params.forAgent } : {}),
        now: params.now ?? Date.now(),
        deps,
      });
      return {
        ...baseOut,
        ...(pool ? { pool } : {}),
        harnesses: ALL_CHAIN_HARNESSES.map((harness) => {
          const verdict = evaluate(harness, modelRef);
          return verdict.ok
            ? { harness, eligible: true }
            : { harness, eligible: false, code: verdict.code, reason: verdict.error };
        }),
      };
    }
    // Ordinary agent: settle pool through the Arc pool rule (Rules 1-4 else Default Pool, never Rule 5).
    const effectivePool = resolveEffectiveHarnessPool(
      {
        harness: "claude",
        poolHarness: "arc",
        scope,
        ...(params.store ? { store: params.store } : {}),
        cfg: params.cfg,
      },
      deps.poolDeps,
    );
    const pool =
      !effectivePool.unreadable && effectivePool.source !== "legacy"
        ? { id: effectivePool.pool.id, name: effectivePool.pool.name }
        : undefined;
    const evaluateOrdinary = makeOrdinaryTargetEvaluator({
      agentId,
      effectivePool,
      cfg: params.cfg,
      ...(params.store ? { store: params.store } : {}),
      ...(params.forAgent !== undefined ? { forAgent: params.forAgent } : {}),
      now: params.now ?? Date.now(),
      deps,
    });
    return {
      ...baseOut,
      ...(pool ? { pool } : {}),
      harnesses: ALL_CHAIN_HARNESSES.map((harness) => {
        const verdict = evaluateOrdinary(harness, modelRef);
        return verdict.ok
          ? { harness, eligible: true }
          : { harness, eligible: false, code: verdict.code, reason: verdict.error };
      }),
    };
  }

  // No agentId: evaluate pool/project/model compatibility for the Routing rule editor.
  const settled = hasScope
    ? resolveEffectiveHarnessPool(
        { harness: "claude", scope, ...(params.store ? { store: params.store } : {}), cfg: params.cfg },
        deps.poolDeps,
      )
    : undefined;
  const activePool =
    settled &&
    (settled.unreadable || settled.source === "session" || settled.source === "project" || settled.source === "agent")
      ? settled
      : undefined;
  const pool =
    activePool && !activePool.unreadable ? { id: activePool.pool.id, name: activePool.pool.name } : undefined;
  const now = params.now ?? Date.now();
  const store =
    modelRef && activePool && !activePool.unreadable
      ? (params.store ?? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir()))
      : undefined;
  let cachedFamilyReader = deps.familyHarnessesOf;
  const getFamilyReader = () => (cachedFamilyReader ??= pluginFamilyReader(params.cfg));
  const lookupMeta =
    deps.lookupModelMeta ??
    ((p: string, id: string) => {
      const r = curatedRowsForProvider(p).find((c) => c.id === id);
      return r ? (r.api ? { api: r.api } : {}) : undefined;
    });

  return {
    ...baseOut,
    ...(pool ? { pool } : {}),
    harnesses: ALL_CHAIN_HARNESSES.map((harness): EligibleHarnessOption => {
      if (activePool) {
        const poolCheck = checkPoolAllowsHarness(activePool, harness);
        if (!poolCheck.ok) {
          return { harness, eligible: false, code: poolCheck.code, reason: poolCheck.error };
        }
      }
      if (harness === "arc") {
        return { harness, eligible: true };
      }
      if (!isAcpEnabledByPolicy(params.cfg)) {
        return {
          harness,
          eligible: false,
          code: "acp_disabled",
          reason: "ACP is disabled by policy (`acp.enabled=false`). Nothing was started.",
        };
      }
      if (!isAcpAgentAllowedByPolicy(params.cfg, harness)) {
        return {
          harness,
          eligible: false,
          code: "acp_harness_not_allowed",
          reason: `ACP agent "${harness}" is not allowed by policy. Nothing was started.`,
        };
      }
      const def = HARNESSES[harness];
      if (isMachineSignedInHarness(harness)) {
        if (activePool && !activePool.unreadable) {
          if (activePool.pool.harnessSignInRefsError) {
            return {
              harness,
              eligible: false,
              code: "pool_sign_in_refs_unreadable",
              reason: `Account pool "${activePool.pool.name}" has an unreadable harness sign-in list. Nothing was started.`,
            };
          }
          const provider = ownSignInProviderOf(harness);
          const hasAny =
            provider !== undefined &&
            (activePool.pool.harnessSignInRefs ?? []).some((ref) => ref.startsWith(`${provider}:`));
          if (!hasAny) {
            return {
              harness,
              eligible: false,
              code: "pool_sign_in_not_listed",
              reason: `Account pool "${activePool.pool.name}" does not include a ${def.displayName} sign-in. Add one to the pool first. Nothing was started.`,
            };
          }
        }
        return { harness, eligible: true };
      }
      if (modelRef && isEndpointRoutedHarness(harness)) {
        const meta = lookupMeta(modelRef.provider, modelRef.modelId);
        if (def.endpoint?.surface && meta && surfaceForModel(def.endpoint.surface, meta) === undefined) {
          return {
            harness,
            eligible: false,
            code: "harness_model_wire_unsupported",
            reason: `${def.displayName} cannot reach ${modelRef.bare} through Arc's endpoint.`,
          };
        }
        if (activePool && !activePool.unreadable && store) {
          const familyHarnessesOf = getFamilyReader();
          const list = listedAccountsFromPool({
            pool: activePool.pool,
            harness,
            store,
            cfg: params.cfg,
            familyHarnessesOf,
          });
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
            return {
              harness,
              eligible: false,
              code: "pool_no_usable_account",
              reason: `No usable account in account pool "${activePool.pool.name}" can serve ${modelRef.bare} on ${def.displayName}. Nothing was started.`,
            };
          }
        }
      }
      return { harness, eligible: true };
    }),
  };
}

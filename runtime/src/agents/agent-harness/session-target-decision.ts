/**
 * Single start-time decision for which harness a new session runs on.
 *
 * Pool is settled FIRST from the agent's own harness (including Rule 5 fallback)
 * before target evaluation so target choice never changes which pool pays.
 * Arc is the exception: its turns are paid by the pool Arc's routing settles
 * (Rules 1-4, else Default Pool), so a target of Arc is judged on that pool.
 * Auto (no harness named) returns the agent's own settings unchanged, subject
 * only to the settled pool's `allowedHarnesses` policy when stored.
 */

import fs from "node:fs";
import path from "node:path";
import { isOperatorDisableActive, isUsageCooldownActive } from "../../canon/availability.js";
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
  harnessOwnModelValue,
  isEndpointRoutedHarness,
  isHarnessId,
  isMachineSignedInHarness,
  ownSignInProviderOf,
} from "../../canon/harnesses/index.js";
import { machineSignInProfileId, machineSignInTargetOfProfile } from "../../canon/machine-sign-in.js";
import { withoutNothingWasStarted } from "../../canon/nothing-started.js";
import { relativeWithin } from "../../canon/paths.js";
import { curatedRowsForProvider, type EffortLevel } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { HarnessChosenBy, IgnoredRuleModel, ModelRule } from "../../config/sessions/types.js";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import {
  checkPoolAllowsHarness,
  harnessSettingsRefusal,
  isScopedLegacyMachineSignInAllowed,
  type PoolHarnessAllowance,
  type PoolMachineSignInCandidateCheck,
  type PoolMachineSignInCandidateVerdict,
  poolForOwnFixedSignIn,
  resolvePoolMachineSignInForComputer,
  resolvePoolMachineSignInForPool,
  type ScopedLegacyMachineSignInDeps,
} from "../../gateway/harness-pool/allowed-harnesses.js";
import {
  accountConsentedForHarnessPool,
  type EffectiveHarnessPoolDeps,
  type EffectiveHarnessPoolResult,
  type EffectiveHarnessPoolSource,
  type HarnessPoolScope,
  listedAccountsFromPool,
  listedAccountsWithNoPool,
  noPoolOnHarness,
  resolveEffectiveHarnessPool,
} from "../../gateway/harness-pool/effective-pool.js";
import {
  pluginFamilyReader,
  readHarnessQuotaHoldPercent,
  readHarnessTakenOut,
} from "../../gateway/harness-pool/list-store.js";
import type { HarnessFamilyReader, HarnessListedAccount } from "../../gateway/harness-pool/list.js";
import { evaluateMachineQuotaStartHold } from "../../gateway/harness-pool/machine-quota-store.js";
import { keptForPick } from "../../gateway/harness-pool/only-when-picked.js";
import { harnessListServes } from "../../gateway/harness-pool/plan-account.js";
import { harnessSettingsFaultWords } from "../../gateway/harness-pool/settings-fault.js";
import { surfaceForModel } from "../../gateway/protocol-proxy-endpoints.js";
import { isSidekickNodeConnected } from "../../infra/sidekick-node-prompt.js";
import { listMachines } from "../../machines/store.js";
import type { MachineRecord } from "../../machines/types.js";
import { harnessChosenByStart } from "../../sessions/harness-chosen-by.js";
import { resolveOwnAgentName } from "../agent-name.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { resolveAgentWorkspaceDir } from "../agent-scope.js";
import { ensureAuthProfileStore } from "../auth-profiles.js";
import { accountUseRefusal } from "../auth-profiles/account-use-refusal.js";
import { accountNeedsPersonsPick } from "../auth-profiles/agent-named-account.js";
import { agentsMayUseAccount, machineSignInAllowedForAgent } from "../auth-profiles/agent-use.js";
import { isMachineSignInCredential, sameAccountSignIns } from "../auth-profiles/machine-sign-in-credential.js";
import { servedKindsOfStoredProfile } from "../auth-profiles/routability.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { harnessStartModelRef } from "../harness-chat-model/own-chat-models.js";
import {
  isAcpAgentAllowedByPolicy,
  isAcpEnabledByPolicy,
  pooledAccountsAgentUseRefusal,
} from "../harness-permissions/index.js";
import { harnessRoutingScope } from "../harness-scope.js";
import { machineSignInIdentityOf } from "../harnesses/machine-sign-in-identity.js";
import { harnessSignIn } from "../harnesses/sign-in.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { buildModelAliasIndex, resolveModelRefFromString } from "../model-selection.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../provider-id.js";
import { accountNamingRef } from "../routing/agent-named-entries.js";
import { ruleNamesScope } from "../routing/harness-rule.js";
import { listRefModels } from "../routing/list-ref.js";
import { compilePredicate, matchesPredicate, type RoutingContext } from "../routing/providers.js";
import {
  formatRemovedHarnessFirstEntryRefusal,
  formatRemovedHarnessListRefusal,
  formatRemovedHarnessModelRefusal,
  removedAccountRecordIfSingleStore,
} from "../routing/removed-account-refusal.js";
import { wasRemovedInArc } from "../routing/removed-accounts.js";
import { keylessProviderServesChat, resolveProviderConnectivity, resolveRoute } from "../routing/router.js";
import { readRoutingTable } from "../routing/store.js";
import { harnessHasReadOnly } from "./creation.js";
import { ownHarnessEntryAccountRefusal } from "./entry-account-held.js";
import { noUsableAccountError } from "./no-usable-account.js";
import { hasOrdinaryHarnessComputerConsent, ordinaryHarnessNeedsComputerReach } from "./ordinary-computer-consent.js";
import { checkOrdinaryAgentGatewayEligibility } from "./ordinary-eligibility.js";
import { chosenPlaceRefusal, passedOverHarnessNote } from "./passed-over-harness.js";
import {
  CLAUDE_SIGN_IN_REFUSAL_CODE,
  claudeRunOnVerdict,
  ownModelWarning,
  type RunOnModelVerdict,
} from "./run-on-model-verdict.js";
import { shownModelName } from "./shown-model-name.js";
import { readRoutingTableForStart, START_ROUTING_UNREADABLE } from "./start-routing-table.js";
import { type HarnessAgentTarget, resolveHarnessAgentTarget } from "./start-target.js";
import type { AgentHarnessRow, HarnessModelSetter, UnavailableAgentHarness } from "./store.js";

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

/** Whether a start named Auto itself, which `parseRequestedRunOn` reads as no pick. */
export function asksForAutoRunOn(raw: unknown): boolean {
  return typeof raw === "string" && raw.trim().toLowerCase() === "auto";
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
  /** The rule whose entry was taken; absent for a routing profile's. */
  entryRule?: ModelRule;
  entryThinking?: EffortLevel;
  entryProfileId?: string;
  signInHome?: string;
  /** Set when a sign-in listed earlier in the pool was passed over: which one was taken and why. */
  passedOverNote?: string;
  /** Set when an entry for another harness was passed over: where the chat runs, why, and how to change it. */
  passedOverHarnessNote?: string;
  /** The model a routing rule named for the harness the agent already runs on: not used, the agent's own model stands. */
  ignoredRuleModel?: IgnoredRuleModel;
  /** What chose the harness, for the chat's row; absent where none of its answers is true. */
  harnessChosenBy?: HarnessChosenBy;
};

export type SessionStartTargetDecision =
  /** The chat runs on Arc as an ordinary one. `passedOverHarnessNote` as on a target. */
  | {
      kind: "none";
      passedOverHarnessNote?: string;
      /** The model Auto picked was at its limit and a later one runs: the pick is not kept (`withoutAutoPick`). */
      autoPickPassedOver?: true;
    }
  | {
      kind: "target";
      target: ResolvedSessionStartTarget;
      diagnostics: HarnessCandidateDiagnostic[];
      /** As for a chat on Arc. */
      autoPickPassedOver?: true;
    }
  | {
      kind: "native";
      agentId: string;
      harness: "arc";
      settledPool?: { poolId: string; source: Exclude<EffectiveHarnessPoolSource, "legacy"> };
      entryModel?: string;
      entryThinking?: EffortLevel;
      entryProfileId?: string;
      harnessChosenBy?: HarnessChosenBy;
      passedOverHarnessNote?: string;
      diagnostics: HarnessCandidateDiagnostic[];
    }
  | { kind: "refused"; code: string; error: string; unavailable?: true; diagnostics?: HarnessCandidateDiagnostic[] };

export type SessionStartTargetParams = {
  agentId: string;
  cfg: PlayerOneConfig;
  folder?: string;
  poolScope?: HarnessPoolScope;
  /** The scope of the chat if it runs on Arc, where that differs from `poolScope`. */
  arcPoolScope?: HarnessPoolScope;
  /** For a start by an agent: the pool its spawn settles. An ordinary agent's own route and Auto's pick go by it. */
  spawnPoolScope?: HarnessPoolScope;
  requestedHarness?: ChainEntryHarness;
  /** Optional explicit model chosen alongside `requestedHarness` so wire/own-model/account checks run at start decision time. */
  requestedModel?: string;
  /** Auto chose `requestedModel` before the place was settled (`auto-before-start.ts`): its entry decides on any rule. */
  modelByAuto?: boolean;
  /** The start named Auto (`asksForAutoRunOn`). */
  askedAuto?: boolean;
  routingEntries?: readonly string[];
  forAgent?: boolean;
  /** When true (outside/sandboxed callers), omit computer and home names from refusal wording. */
  redactSignInLocations?: boolean;
  store?: AuthProfileStore;
  now?: number;
  /**
   * Given by a door that knows the pool that pays: the model the session will run is judged too
   * (`run-on-model-verdict.ts`), the one picked for the start ahead of a routing entry's and the agent's own.
   */
  judgeModel?: { picked?: string };
};

export type SessionStartTargetDeps = {
  getHarness?: (agentId: string) => AgentHarnessRow | UnavailableAgentHarness | undefined;
  readMachine?: (name: string) => MachineRecord | undefined;
  listMachines?: () => readonly MachineRecord[];
  readTable?: () => ModelRoutingConfig;
  poolDeps?: EffectiveHarnessPoolDeps;
  legacySignInDeps?: ScopedLegacyMachineSignInDeps;
  readOnlySupported?: (harness: HarnessId) => boolean;
  familyHarnessesOf?: HarnessFamilyReader;
  lookupModelMeta?: (provider: string, modelId: string) => { api?: string } | undefined;
  /** Read-only paired-computer online check (never triggers a probe). */
  isNodeOnline?: (nodeId: string) => boolean;
};

type ParsedEntryRef = {
  bare: string;
  /** What a refusal calls the model: its ref, or its name where a person reads the answer (`nameModels`). */
  shown: string;
  provider: string;
  modelId: string;
  profileId?: string;
  /** An agent wrote the entry, so its account is no person's pick (`routing/agent-named-entries.ts`). */
  notByPerson?: true;
};
/** `fix`: how to lift it, where `error` doesn't say (`PoolHarnessAllowance`). */
type Refusal = { ok: false; code: string; error: string; fix?: string };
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
  /** An agent wrote it, and it names an account. */
  notByPerson?: true;
  harness?: ChainEntryHarness;
  /** From a rule on the agent or its project, not from a routing profile or the harness's own `harness:<name>` rule. */
  fromPlainRule?: true;
  /** The rule it is from; absent for a routing profile's. */
  rule?: ModelRule;
  /** From an ordinary agent's own route, the one its Models settings write (`isAgentsOwnRoute`). */
  ownRoute?: true;
};

/** Whether a rule is the agent's own route: its one condition is this agent alone. */
export function isAgentsOwnRoute(rule: Pick<ModelRule, "when">, agentId: string): boolean {
  const [only, ...others] = rule.when;
  if (!only || others.length > 0 || only.provider !== "agent" || only.op === "matches") {
    return false;
  }
  const named = (Array.isArray(only.value) ? only.value : [only.value]).map((value) => value?.trim().toLowerCase());
  return named.length === 1 && named[0] === agentId.trim().toLowerCase();
}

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
  routingProfileSetBy?: HarnessModelSetter | null;
  projectId?: string;
  table: ModelRoutingConfig;
}): StartCandidateEntry[] {
  const toEntries = (
    models: readonly string[],
    places: readonly string[],
    allNotByPerson = false,
  ): StartCandidateEntry[] => {
    const agents = new Set(places.flatMap((place) => params.table.agentNamed?.[place] ?? []));
    return models.map((raw) => {
      const parsed = splitTrailingThinkingLevel(raw);
      const validHarness =
        parsed.invalidThinking === undefined && parsed.invalidHarness === undefined ? parsed.harness : undefined;
      const ref = accountNamingRef(raw)?.ref;
      return {
        raw,
        ...(validHarness ? { harness: validHarness } : {}),
        ...(ref && (allNotByPerson || agents.has(ref)) ? { notByPerson: true as const } : {}),
      };
    });
  };

  if (params.routingProfile) {
    return toEntries(
      params.table.lists?.[params.routingProfile]?.models ?? [],
      [`list:${params.routingProfile}`],
      params.routingProfileSetBy === "agent",
    );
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
    const entries = toEntries(
      listRefModels(params.table, rule.use),
      "list" in rule.use ? [`rule:${rule.id}`, `list:${rule.use.list}`] : [`rule:${rule.id}`],
    ).map((entry) => ({
      ...entry,
      rule: { ruleId: rule.id, when: rule.when },
    }));
    if (!scope) {
      return isAgentsOwnRoute(rule, params.agentId)
        ? entries.map((entry) => ({ ...entry, ownRoute: true as const }))
        : entries;
    }
    if (ruleNamesScope(rule, scope)) {
      return entries;
    }
    if (entries.some((entry) => entry.harness !== undefined)) {
      return entries.map((entry) => ({ ...entry, fromPlainRule: true as const }));
    }
  }
  return [];
}

/**
 * The rule that settles where an ordinary agent's new chat runs, when one of its models is set to a coding harness.
 * Undefined otherwise: the chat runs on Arc, whichever of its models serves it.
 */
export function startRuleNamingHarness(params: {
  agentId: string;
  projectId?: string;
  table: ModelRoutingConfig;
}): string | undefined {
  const entries = readStartCandidateEntries(params);
  return entries.find((entry) => entry.harness !== undefined && entry.harness !== "arc")?.rule?.ruleId;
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
    shown: bare,
    provider: normalizeProviderId(bare.slice(0, slash)),
    modelId: bare.slice(slash + 1),
    ...(profile?.trim() ? { profileId: profile.trim() } : {}),
  };
}

function entryModelRef(entry: Pick<StartCandidateEntry, "notByPerson">, ref: string): ParsedEntryRef | undefined {
  const parsed = parseEntryModelRef(ref);
  return parsed && entry.notByPerson ? { ...parsed, notByPerson: true } : parsed;
}

/**
 * The entries that name the picked model, by provider and id. A name without a provider (`opus`) is read as the router
 * reads it, and by id alone where it resolves to no one model.
 */
function entriesOfModel(
  entries: readonly StartCandidateEntry[],
  picked: string,
  cfg: PlayerOneConfig,
): StartCandidateEntry[] {
  const aliasIndex = buildModelAliasIndex({ cfg });
  const read = (raw: string) => {
    const { ref } = splitTrailingThinkingLevel(raw);
    const parsed = parseEntryModelRef(ref);
    if (parsed) {
      return { provider: parsed.provider, id: parsed.modelId };
    }
    const named = resolveModelRefFromString({ raw: ref, aliasIndex })?.ref;
    return named
      ? { provider: normalizeProviderId(named.provider), id: named.model }
      : { provider: undefined, id: splitTrailingAuthProfile(ref).model.trim() };
  };
  const want = read(picked);
  const ofModel = entries.filter(({ raw }) => {
    const entry = read(raw);
    return entry.id === want.id && (!entry.provider || !want.provider || entry.provider === want.provider);
  });
  // The same model can be listed on two accounts, each with its own place: the picked account's entries are the ones
  // meant, else those that name none.
  const accountOf = (raw: string) => splitTrailingAuthProfile(splitTrailingThinkingLevel(raw).ref).profile?.trim();
  const account = accountOf(picked);
  const onAccount = account ? ofModel.filter(({ raw }) => accountOf(raw) === account) : [];
  const onNone = account ? ofModel.filter(({ raw }) => !accountOf(raw)) : [];
  return onAccount.length > 0 ? onAccount : onNone.length > 0 ? onNone : ofModel;
}

/** Refuses a model named with an account the harness can't run on: one on its own sign-in takes no other account. */
function checkAccountCompatibleWithHarness(
  harness: ChainEntryHarness,
  modelRef: ParsedEntryRef | undefined,
): Refusal | undefined {
  const provider = harness === "arc" ? undefined : ownSignInProviderOf(harness);
  if (harness === "arc" || !provider || !modelRef?.profileId) {
    return undefined;
  }
  if (machineSignInTargetOfProfile(modelRef.profileId, provider)) {
    return undefined;
  }
  return no(
    "harness_account_incompatible",
    `${HARNESSES[harness].displayName} runs only on its own sign-in, and ${modelRef.shown} is named with another account. Leave the account out to run on that sign-in, or choose a harness that can use the account. Nothing was started.`,
  );
}

function checkModelCompatibleWithHarness(
  harness: ChainEntryHarness,
  modelRef: ParsedEntryRef | undefined,
): Refusal | undefined {
  if (!modelRef) {
    return undefined;
  }
  if (harness === "arc" || isEndpointRoutedHarness(harness)) {
    const providerAsHarness = isHarnessId(modelRef.provider) ? HARNESSES[modelRef.provider] : undefined;
    if (providerAsHarness?.models.own) {
      return no(
        "harness_model_incompatible",
        `${modelRef.shown} runs only in ${providerAsHarness.displayName}. Nothing was started.`,
      );
    }
    return undefined;
  }
  const def = HARNESSES[harness];
  if (!def.models.own) {
    return undefined;
  }
  // Its own ref always passes (the session checks the account's live list); any other name passes when it is one of
  // the harness's own models.
  if (harnessOwnModelValue(def, harnessStartModelRef(harness, modelRef.bare)) === undefined) {
    return no(
      "harness_model_incompatible",
      `${def.displayName} runs only the models on its own list, and ${modelRef.shown} is not on it. Nothing was started.`,
    );
  }
  return undefined;
}

/** A model's name for a person: its catalogue row's, else its id. */
function displayModelName({ provider, modelId }: Pick<ParsedEntryRef, "provider" | "modelId">): string {
  return curatedRowsForProvider(provider).find((row) => row.id === modelId)?.name ?? modelId;
}

/**
 * The model Arc runs first for a chat on this rule, whose models set to a harness it leaves out. Undefined when it has
 * none, or when a rule before this one asks about more than the agent, its project or pool: it may serve the chat instead.
 */
function arcModelPastLimit(
  cfg: PlayerOneConfig,
  agentId: string,
  scope: HarnessPoolScope,
  ruleId: string,
): string | undefined {
  const rules = readRoutingTableForStart()?.rules ?? [];
  const at = rules.findIndex(({ id }) => id === ruleId);
  const before = rules.slice(0, Math.max(0, at));
  const known = new Set(["agent", "project", "pool"]);
  if (before.some((rule) => rule.enabled !== false && rule.when.some(({ provider }) => !known.has(provider)))) {
    return undefined;
  }
  const { primary, matchedRuleId } = resolveRoute({
    cfg,
    context: {
      agentId,
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      ...(scope.sessionPoolId
        ? {
            poolId: scope.sessionPoolId,
            sessionPoolAssignedBy: scope.sessionPoolAssignedBy,
            sessionPoolInheritedFromOperator: scope.sessionPoolInheritedFromOperator,
          }
        : {}),
    },
  });
  return primary && matchedRuleId === ruleId
    ? displayModelName({ provider: primary.provider, modelId: primary.model })
    : undefined;
}

function passedOverHarnessOf(
  runsOn: ChainEntryHarness,
  diagnostics: readonly HarnessCandidateDiagnostic[],
  forAgent?: boolean,
  model?: string,
  redactSignInLocations?: boolean,
): { passedOverHarnessNote?: string } {
  const note = passedOverHarnessNote(
    runsOn,
    diagnostics,
    forAgent,
    model,
    redactSignInLocations ? { redactSignInLocations: true } : undefined,
  );
  return note ? { passedOverHarnessNote: note } : {};
}

function sanitizeDiagnosticEntry(raw: string, redactLocations?: boolean): string {
  if (!redactLocations) {
    return raw;
  }
  const stripped = splitTrailingThinkingLevel(raw);
  const { model } = splitTrailingAuthProfile(stripped.ref);
  const cleaned = model.trim();
  if (cleaned.includes("@")) {
    const firstSlash = cleaned.indexOf("/");
    const at = cleaned.indexOf("@", firstSlash >= 0 ? firstSlash + 1 : 0);
    if (at === 0) {
      return "a routing target";
    }
    if (at > 0 && !/^\d{8}$/.test(cleaned.slice(at + 1))) {
      return cleaned.slice(0, at).trim() || "a routing target";
    }
  }
  return cleaned || stripped.ref.trim();
}

function formatRefusedTargetDiagnostics(
  agentId: string,
  diagnostics: readonly HarnessCandidateDiagnostic[],
  fallback?: string,
): string {
  if (diagnostics.length === 0) {
    return fallback ?? `No routing entry for ${agentId} could run on an allowed harness. Nothing was started.`;
  }
  if (diagnostics.length === 1) {
    return diagnostics[0].reason;
  }
  const parts = diagnostics.map((diag, idx) => {
    const target = diag.entry ? `${diag.entry} (${diag.harness})` : diag.harness;
    return `${idx + 1}) ${target}: ${withoutNothingWasStarted(diag.reason)}`;
  });
  return `Could not start ${agentId} on any eligible routing target: ${parts.join("; ")}. Nothing was started.`;
}

type EntryEvalOptions = {
  /** The model and account come from a routing entry, not from a pick. */
  fromRoutingEntry?: boolean;
};

/** The removal record of the account a routing entry names, while that account is missing. */
function removedEntryAccountRecord(profileId: string, givenStore: AuthProfileStore | undefined) {
  const store = givenStore ?? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
  return removedAccountRecordIfSingleStore(profileId, (id) => Boolean(store.profiles[id]));
}

/**
 * The refusal that ends a start at a refused routing entry that names an account, whichever check refused it: a later
 * entry could run on another account than the one named. Undefined when the entry names no account, or when a later entry
 * names a removed one, and the next entry is tried. The first entry ends the start on a removed account too: here that is
 * an ordinary agent's on Arc, which `removedFirstEntryRefusal` leaves to the router. The account is read from the entry
 * as written, as in `entryAccountRefusal`, and the message leaves its id out.
 */
function refusedAccountEntryRefusal(
  raw: string,
  refusal: Refusal,
  { isFirst, store }: { isFirst: boolean; store: AuthProfileStore | undefined },
): Refusal | undefined {
  const parsed = splitTrailingThinkingLevel(raw);
  const { model, profile } = splitTrailingAuthProfile(parsed.ref);
  const profileId = profile?.trim();
  if (!profileId || (!isFirst && removedEntryAccountRecord(profileId, store))) {
    return undefined;
  }
  const entry = formatChainEntry(model, parsed.thinking, parsed.harness);
  return no(
    refusal.code,
    `${withoutNothingWasStarted(refusal.error)} The routing entry ${entry} names an account, so no later entry was tried in its place. Take the account out of the entry to let a start go on to the next one when this one can't run. Nothing was started.`,
  );
}

/** The refusal of an agent's own sign-in that no pool lists: taken out of the harness's list, or that can't be told. */
function takenOutRefusal(
  harness: HarnessId,
  profileId: string | undefined,
  where: string | undefined,
): Refusal | undefined {
  if (!profileId) {
    return undefined;
  }
  const takenOut = readHarnessTakenOut(harness);
  if (takenOut.fault) {
    return harnessSettingsRefusal(harnessSettingsFaultWords(harness, takenOut.fault));
  }
  const name = HARNESSES[harness].displayName;
  return takenOut.ids.has(profileId)
    ? no(
        "own_sign_in_taken_out",
        `${name}'s sign-in on ${where ?? "its computer"} was taken out of ${name}'s account list. The operator can ask their assistant to put it back. Nothing was started.`,
      )
    : undefined;
}

/** Judge one listed sign-in for a new chat, reading stored state only (no probe, no seat claimed). */
function makeMachineSignInCandidateChecker(params: {
  harness: HarnessId;
  /** The model the chat will start on: it decides which quota group counts. */
  startModel?: string;
  forAgent?: boolean;
  store: AuthProfileStore;
  now: number;
  deps: SessionStartTargetDeps;
}): PoolMachineSignInCandidateCheck {
  const { harness, startModel, forAgent, store, now, deps } = params;
  const signInHook = harnessSignIn(harness);
  const thresholdPercent = (() => {
    try {
      return readHarnessQuotaHoldPercent(harness);
    } catch {
      return 0;
    }
  })();
  const takenOut = readHarnessTakenOut(harness);

  return ({ profileId, machine, home }): PoolMachineSignInCandidateVerdict => {
    // Can't be used at all: these come first, so a sign-in nobody may use is never waited for.
    const online = deps.isNodeOnline ? deps.isNodeOnline(machine.nodeId) : isSidekickNodeConnected(machine.nodeId);
    if (online === false) {
      return { kind: "skip", reason: "offline" };
    }
    if (isOperatorDisableActive(store.operatorDisabled?.[profileId], now)) {
      return { kind: "skip", reason: "parked" };
    }
    if (takenOut.fault) {
      return { kind: "stop", words: harnessSettingsFaultWords(harness, takenOut.fault) };
    }
    if (takenOut.ids.has(profileId)) {
      return { kind: "skip", reason: "removed" };
    }
    // A sign-in not recorded yet stays usable for a person's own chat, as the start check has it.
    const account = store.profiles[profileId];
    if (account !== undefined) {
      if (!isMachineSignInCredential(account) || account.status === "expired") {
        return { kind: "skip", reason: "signed_out" };
      }
      if (machineSignInIdentityOf(account).drifted) {
        return { kind: "skip", reason: "identity_changed" };
      }
    }
    if (forAgent && !machineSignInAllowedForAgent(store, profileId)) {
      return { kind: "skip", reason: "agent_use_off" };
    }

    // One account signed in at several places has one limit, as `readOwnSignInAccountFacts` counts it at the start.
    const sameAccount = sameAccountSignIns(store, profileId);
    let restingUntil = 0;
    for (const id of [profileId, ...sameAccount.map((other) => other.profileId)]) {
      const stats = store.usageStats?.[id];
      if (isUsageCooldownActive(stats, now) && typeof stats?.usageCooldownUntil === "number") {
        restingUntil = Math.max(restingUntil, stats.usageCooldownUntil);
      }
    }
    if (restingUntil > 0) {
      return { kind: "wait", detail: `at its limit until ${new Date(restingUntil).toISOString()}` };
    }
    const hold = evaluateMachineQuotaStartHold({
      harness,
      displayName: HARNESSES[harness].displayName,
      nodeId: machine.nodeId,
      ...(home ? { home } : {}),
      computerName: machine.name,
      ...(startModel ? { pinnedModel: startModel } : {}),
      thresholdPercent,
      now,
      ...(signInHook?.quotaGroupForModel ? { selectGroup: signInHook.quotaGroupForModel } : {}),
      sharedWith: sameAccount.map(({ account: other }) => ({
        nodeId: other.nodeId,
        ...(other.home ? { home: other.home } : {}),
      })),
    });
    if (hold.held) {
      const resetPart = hold.resetAt !== undefined ? ` until ${new Date(hold.resetAt).toISOString()}` : "";
      return { kind: "wait", detail: `quota held at ${hold.remainingPercent}%${resetPart}` };
    }
    // Seats are not judged here: a start on a full computer queues or refuses as its agent's seat setting says.
    return { kind: "usable" };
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
  let list =
    effectivePool.source !== "legacy"
      ? listedAccountsFromPool({
          pool: effectivePool.pool,
          harness: targetHarness,
          store,
          cfg,
          record: sameRecord,
          familyHarnessesOf,
        })
      : listedAccountsWithNoPool({
          harness: targetHarness,
          listHarness: rowHarness,
          record: effectivePool.record,
          store,
          cfg,
          familyHarnessesOf,
        });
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
  /** True for every caller but a person on their own dashboard: no computer or home names in the reasons. */
  redactSignInLocations?: boolean;
  /** True where a person reads the reasons: they call the model by its name. An agent gets the ref it can use. */
  nameModels?: boolean;
  store?: AuthProfileStore;
  now?: number;
};

export type EligibleHarnessOption = {
  harness: ChainEntryHarness;
  eligible: boolean;
  code?: string;
  reason?: string;
  /** On an eligible row: what the person should know before picking it, shown as sent. */
  warning?: string;
};

export type EligibleHarnessesResult = {
  entry?: string;
  model?: string;
  pool?: { id: string; name: string };
  /** For an ordinary agent: where its new chat starts with no place and no model picked. Absent when that isn't known. */
  usualPlace?: ChainEntryHarness;
  /** The same with the asked model picked for the chat. */
  pickedPlace?: ChainEntryHarness;
  harnesses: EligibleHarnessOption[];
};

const ALL_CHAIN_HARNESSES: readonly ChainEntryHarness[] = ["arc", ...(Object.keys(HARNESSES) as HarnessId[])];

/** A start on a computer the operator has not approved for this agent is refused as it opens (`open-chat.ts`). */
function unapprovedComputer(
  agentId: string,
  harness: ChainEntryHarness,
  verdict: OrdinaryEvalResult,
  redact?: boolean,
): Refusal | undefined {
  const computer = verdict.ok && verdict.kind === "target" ? verdict.target.machine : null;
  if (!computer || harness === "arc" || !ordinaryHarnessNeedsComputerReach(harness)) {
    return undefined;
  }
  if (hasOrdinaryHarnessComputerConsent({ agentId, nodeId: computer.nodeId })) {
    return undefined;
  }
  const where = redact ? "its computer" : computer.name;
  return no(
    "ordinary_agent_computer_not_approved",
    `This agent isn't approved to run on ${where} yet. In one of your chats, ask another agent to start it on ${HARNESSES[harness].displayName}, then approve the access card.`,
  );
}

const ENTRY_ACCOUNT_ONLY_ON_ARC = "This model is set to one account, so it can run only on Arc.";

/** The reason a refused harness shows where nothing is being started, with how to lift it. */
const reasonShown = (refusal: Pick<Refusal, "error" | "fix">): string =>
  refusal.fix ? `${withoutNothingWasStarted(refusal.error)} ${refusal.fix}` : refusal.error;

function harnessOption(harness: ChainEntryHarness, verdict: RunOnModelVerdict | Refusal): EligibleHarnessOption {
  return verdict.ok
    ? { harness, eligible: true, ...(verdict.warning ? { warning: verdict.warning } : {}) }
    : { harness, eligible: false, code: verdict.code, reason: reasonShown(verdict) };
}

const MAX_ORDINARY_FOLDER_LENGTH = 512;

function realPathOrNull(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function resolveOrdinaryGatewayCwd(home: string, folder: string | undefined): { ok: true; cwd: string } | Refusal {
  const raw = folder?.trim();
  if (!raw) {
    return { ok: true, cwd: home };
  }
  const outside = () =>
    no(
      "ordinary_agent_folder_outside_workspace",
      `Folder "${raw}" is outside this agent's workspace (${home}). Nothing was started.`,
    );
  if (raw.length > MAX_ORDINARY_FOLDER_LENGTH || raw.includes("\0")) {
    return outside();
  }
  const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(home, raw);
  if (!relativeWithin(home, candidate, { realpath: false })) {
    return outside();
  }
  if (fs.existsSync(home)) {
    const homeReal = realPathOrNull(home);
    if (homeReal === null) {
      return outside();
    }
    let probe = candidate;
    while (!fs.existsSync(probe) && probe !== path.dirname(probe) && relativeWithin(home, probe, { realpath: false })) {
      probe = path.dirname(probe);
    }
    const probeReal = realPathOrNull(probe);
    if (probeReal === null || !relativeWithin(homeReal, probeReal, { realpath: false })) {
      return outside();
    }
  }
  return { ok: true, cwd: candidate };
}

type OrdinaryEvalResult =
  | { ok: true; kind: "native"; warning?: undefined }
  | { ok: true; kind: "target"; target: ResolvedSessionStartTarget; warning?: string }
  | Refusal;

function makeOrdinaryTargetEvaluator(ctx: {
  agentId: string;
  folder?: string;
  effectivePool: EffectiveHarnessPoolResult;
  /** The pool that pays if the chat runs on Arc, where that is another one than `effectivePool`. */
  arcPool?: EffectiveHarnessPoolResult;
  cfg: PlayerOneConfig;
  store?: AuthProfileStore;
  forAgent?: boolean;
  redactSignInLocations?: boolean;
  /** The model named for this chat, which wins over an entry's and the agent's default. */
  namedModel?: string;
  now: number;
  deps: SessionStartTargetDeps;
}) {
  const { agentId, folder, effectivePool, arcPool, cfg, forAgent, redactSignInLocations, namedModel, now, deps } = ctx;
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
      const poolCheck = checkPoolAllowsHarness(arcPool ?? effectivePool, "arc");
      if (!poolCheck.ok) {
        return poolCheck;
      }
      const compat = checkModelCompatibleWithHarness("arc", modelRef);
      if (compat) {
        return compat;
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
        `${resolveOwnAgentName(cfg, agentId) ?? "This agent"} can run only on Claude Code, Codex or Antigravity. Nothing was started.`,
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
    const compat =
      checkAccountCompatibleWithHarness(harness, modelRef) ?? checkModelCompatibleWithHarness(harness, modelRef);
    if (compat) {
      return compat;
    }
    const home = resolveAgentWorkspaceDir(cfg, agentId);
    if (machineSignedIn) {
      const machines = (deps.listMachines ?? listMachines)();
      const checkCandidate = makeMachineSignInCandidateChecker({
        harness,
        startModel: namedModel ?? modelRef?.bare,
        forAgent,
        store: ctx.store ?? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir()),
        now,
        deps,
      });
      const resolvedSignIn = resolvePoolMachineSignInForPool({
        effectivePool,
        harness,
        machines,
        checkCandidate,
        forAgent,
        redactLocations: redactSignInLocations,
      });
      if (!resolvedSignIn.ok) {
        return resolvedSignIn;
      }
      return {
        ok: true,
        kind: "target",
        warning: ownModelWarning(harness, modelRef?.bare),
        target: {
          agentId,
          harness,
          home,
          cwd: home,
          machine: resolvedSignIn.machine,
          ordinaryAgent: true,
          switched: true,
          ...(settledPool ? { settledPool } : {}),
          ...(modelRef ? { entryModel: harnessStartModelRef(harness, modelRef.bare) } : {}),
          ...(thinking ? { entryThinking: thinking } : {}),
          ...(modelRef?.profileId ? { entryProfileId: modelRef.profileId } : {}),
          ...(resolvedSignIn.home ? { signInHome: resolvedSignIn.home } : {}),
          ...(resolvedSignIn.passedOverNote ? { passedOverNote: resolvedSignIn.passedOverNote } : {}),
        },
      };
    }
    const cwdCheck = resolveOrdinaryGatewayCwd(home, folder);
    if (!cwdCheck.ok) {
      return cwdCheck;
    }
    let warning: string | undefined;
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
          `${def.displayName} cannot reach ${modelRef.shown} through Arc's endpoint.`,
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
      const question = {
        harness,
        provider: modelRef.provider,
        list: modelRef.profileId ? list.filter((e) => e.profileId === modelRef.profileId) : list,
        store,
        cfg,
        now,
        familyHarnessesOf,
        ...(modelRef.profileId && !modelRef.notByPerson ? { named: [modelRef.profileId] } : {}),
      };
      if (harnessListServes(question) === "none") {
        return no(
          "pool_no_usable_account",
          noUsableAccountError({
            ...question,
            model: modelRef.shown,
            from: { pool: effectivePool.pool, missing: effectivePool.poolMissing },
            account: modelRef.profileId,
            forAgent,
            redactSignInLocations,
          }),
        );
      }
      const accounts = () => ({ store, list });
      const claude = claudeRunOnVerdict({ harness, cfg, now, named: modelRef.bare, accounts });
      if (!claude.ok) {
        return claude;
      }
      warning = claude.warning;
    }
    return {
      ok: true,
      kind: "target",
      warning,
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

/**
 * The refusal of a start whose first routing entry names a removed account: no later entry is tried in its place, as
 * with a routing rule (`formatRemovedRoutingPrimaryRefusal`). An entry that cannot be read is passed over, so the first
 * one that can is asked. The message names no account id, since it is given before who may start is checked.
 */
function removedFirstEntryRefusal(params: {
  entries: readonly string[];
  agentId: string;
  store?: AuthProfileStore;
  /** Set for an ordinary agent: an entry that runs on Arc is left to the router, which refuses it itself. */
  leaveArcToRouter?: boolean;
  redactSignInLocations?: boolean;
}): Extract<SessionStartTargetDecision, { kind: "refused" }> | undefined {
  const first = params.entries
    .map((raw) => splitTrailingThinkingLevel(raw))
    .find((entry) => entry.invalidThinking === undefined && entry.invalidHarness === undefined);
  if (!first || (params.leaveArcToRouter && (first.harness ?? "arc") === "arc")) {
    return undefined;
  }
  // Split here and not by `parseEntryModelRef`, which reads no entry that names its model without a provider.
  const { model, profile } = splitTrailingAuthProfile(first.ref);
  const profileId = profile?.trim();
  if (!profileId) {
    return undefined;
  }
  const record = removedEntryAccountRecord(profileId, params.store);
  return record
    ? {
        kind: "refused",
        code: "removed_account",
        error: formatRemovedHarnessFirstEntryRefusal({
          agentId: params.agentId,
          model: model.trim(),
          record,
          ...(params.redactSignInLocations ? { redactSignInLocations: true } : {}),
        }),
        diagnostics: [],
      }
    : undefined;
}

type HarnessTargetEvalResult =
  | { ok: true; kind: "target"; target: ResolvedSessionStartTarget; warning?: string }
  | {
      ok: true;
      kind: "native";
      warning?: undefined;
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

/**
 * Whether the pool has accounts that serve chat on Arc by themselves, and "Let my agents use it" is off on every one of
 * them. An account kept for a person's pick is left out: a turn with no account named doesn't take it.
 */
function everyChatAccountOffForAgents(accountOrder: readonly string[], store: AuthProfileStore): boolean {
  const serving = accountOrder.filter(
    (profileId) =>
      servedKindsOfStoredProfile(store, profileId).includes("chat") &&
      accountUseRefusal(store, profileId) === undefined &&
      !keptForPick(store, profileId) &&
      accountConsentedForHarnessPool({ store, profileId, record: undefined }),
  );
  return serving.length > 0 && !serving.some((profileId) => agentsMayUseAccount(store, profileId));
}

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
  poolScope?: HarnessPoolScope;
  cfg: PlayerOneConfig;
  store?: AuthProfileStore;
  /** What the Claude rule judges: the menus' entry, or the model a start will run. Absent, it is not applied. */
  judge?: "entry" | SessionStartTargetParams["judgeModel"];
  /** The scope Arc is checked on; `poolScope` when left out. */
  arcPoolScope?: HarnessPoolScope;
  forAgent?: boolean;
  redactSignInLocations?: boolean;
  /** The model named for this chat, which wins over an entry's and the agent's default. */
  namedModel?: string;
  now: number;
  deps: SessionStartTargetDeps;
}) {
  const { baseTarget, effectivePool, poolScope, cfg, forAgent, redactSignInLocations, namedModel, now, deps } = ctx;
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

  return (
    harness: ChainEntryHarness,
    modelRef?: ParsedEntryRef,
    thinking?: EffortLevel,
    { fromRoutingEntry }: EntryEvalOptions = {},
  ): HarnessTargetEvalResult => {
    const checkRemovedAccount = (): Refusal | undefined => {
      const targetProfileId = modelRef?.profileId;
      const chosenParsed =
        !modelRef && row.model ? parseEntryModelRef(splitTrailingThinkingLevel(row.model).ref) : undefined;
      const listProfiles = row.models.map(
        (entry) => parseEntryModelRef(splitTrailingThinkingLevel(entry).ref)?.profileId,
      );
      const anyProfileToCheck =
        Boolean(targetProfileId) ||
        Boolean(chosenParsed?.profileId) ||
        (row.models.length > 0 && listProfiles.every((profileId) => Boolean(profileId)));
      if (!anyProfileToCheck) {
        return undefined;
      }
      const store = ctx.store ?? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
      const hasProfile = (id: string) => Boolean(store.profiles[id]);
      if (targetProfileId) {
        const record = removedAccountRecordIfSingleStore(targetProfileId, hasProfile);
        if (wasRemovedInArc(record)) {
          return no(
            "removed_account",
            formatRemovedHarnessModelRefusal({ agentId: row.agentId, model: modelRef.shown, record }),
          );
        }
      }
      if (chosenParsed?.profileId) {
        const record = removedAccountRecordIfSingleStore(chosenParsed.profileId, hasProfile);
        if (wasRemovedInArc(record)) {
          return no(
            "removed_account",
            formatRemovedHarnessModelRefusal({ agentId: row.agentId, model: chosenParsed.bare, record }),
          );
        }
      }
      if (row.models.length > 0 && listProfiles.every((profileId) => Boolean(profileId))) {
        const removedRecords = listProfiles.map((profileId) =>
          removedAccountRecordIfSingleStore(profileId!, hasProfile),
        );
        const firstRemoved = removedRecords[0];
        if (firstRemoved && removedRecords.every(wasRemovedInArc)) {
          return no("removed_account", formatRemovedHarnessListRefusal({ agentId: row.agentId, record: firstRemoved }));
        }
      }
      return undefined;
    };
    const removedRefusal = checkRemovedAccount();
    if (removedRefusal) {
      return removedRefusal;
    }
    if (harness === "arc") {
      if (row.readOnly) {
        return no(
          "harness_read_only_unsupported",
          readOnlyOnArcRefusal(row.agentId, row.harness, { readOnlySupported }),
        );
      }
      // Read first: an unseeded Default Pool lists its accounts from the store.
      const store =
        ctx.store ?? (modelRef || forAgent ? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir()) : undefined);
      const arcPool = resolveEffectiveHarnessPool(
        {
          harness: row.harness,
          poolHarness: "arc",
          scope: ctx.arcPoolScope ?? ctx.poolScope,
          ...(store ? { store } : {}),
          cfg,
        },
        deps.poolDeps,
      );
      const poolCheck = checkPoolAllowsHarness(arcPool, "arc");
      if (!poolCheck.ok) {
        return poolCheck;
      }
      // With a model named, its own accounts are asked below.
      if (
        forAgent &&
        !modelRef &&
        store &&
        !arcPool.unreadable &&
        arcPool.source !== "legacy" &&
        everyChatAccountOffForAgents(arcPool.pool.accountOrder, store)
      ) {
        return no(
          "pool_accounts_off_for_agents",
          `${pooledAccountsAgentUseRefusal({ agent: row.agentId, harness: "Arc" })} Nothing was started.`,
        );
      }
      const compat = checkModelCompatibleWithHarness("arc", modelRef);
      if (compat) {
        return compat;
      }
      if (modelRef && row.models.length > 0 && !row.models.includes(modelRef.bare)) {
        return no(
          "agent_model_not_allowed",
          `${modelRef.shown} is not in ${row.agentId}'s allowed models list. Nothing was started.`,
        );
      }
      if (modelRef && store && !arcPool.unreadable && arcPool.source !== "legacy") {
        const targetProvider = normalizeProviderIdForAuth(modelRef.provider);
        const candidates = arcPool.pool.accountOrder.filter((profileId) => {
          if (modelRef.profileId && profileId !== modelRef.profileId) {
            return false;
          }
          const cred = store.profiles[profileId];
          if (!cred || normalizeProviderIdForAuth(cred.provider) !== targetProvider) {
            return false;
          }
          // A coding plan shares its base provider's accounts, and is routed to only when connected itself.
          if (
            normalizeProviderId(cred.provider) !== modelRef.provider &&
            !resolveProviderConnectivity(cfg).ids.some((id) => normalizeProviderId(id) === modelRef.provider)
          ) {
            return false;
          }
          if (accountUseRefusal(store, profileId) !== undefined) {
            return false;
          }
          if (forAgent && !agentsMayUseAccount(store, profileId)) {
            return false;
          }
          if (
            (!modelRef.profileId && keptForPick(store, profileId)) ||
            (modelRef.notByPerson && accountNeedsPersonsPick(store, profileId))
          ) {
            return false;
          }
          return accountConsentedForHarnessPool({ store, profileId, record: undefined });
        });
        if (candidates.length === 0 && !keylessProviderServesChat({ cfg, ...modelRef, pool: arcPool.pool, store })) {
          return no(
            "pool_no_usable_account",
            `No usable account in account pool "${arcPool.pool.name}" can serve ${modelRef.shown} on Arc. Nothing was started.`,
          );
        }
      }
      return {
        ok: true,
        kind: "native",
        native: {
          agentId: row.agentId,
          harness: "arc",
          ...(!arcPool.unreadable && arcPool.source !== "legacy"
            ? { settledPool: { poolId: arcPool.poolId, source: arcPool.source } }
            : {}),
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
    // Settled for the agent's own harness: with no pool, the list of the one asked for counts too.
    const harnessPool =
      !effectivePool.unreadable && effectivePool.source === "legacy"
        ? noPoolOnHarness(effectivePool, row.harness, harness)
        : effectivePool;
    const poolCheck = checkPoolAllowsHarness(harnessPool, harness);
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
        const where = redactSignInLocations ? "that computer" : baseTarget.machine.name;
        return no(
          "harness_sidekick_session_isolation_unsupported",
          `${def.displayName} does not keep its MCP bridge inside its process session on a paired computer, so ${row.agentId} cannot run on it on ${where}. Nothing was started.`,
        );
      }
    }
    const allowedRef = (model: string) => harnessStartModelRef(harness, model);
    if (
      modelRef &&
      row.models.length > 0 &&
      !row.models.some((model) => allowedRef(model) === allowedRef(modelRef.bare))
    ) {
      return no(
        "agent_model_not_allowed",
        `${modelRef.shown} is not in ${row.agentId}'s allowed models list. Nothing was started.`,
      );
    }
    // On the agent's own harness the start doesn't take its model from the entry, so only the entry's account is checked.
    // With no default on the agent, the session may read a `harness:<name>` rule itself (`resolveHarnessRoute`).
    const compat =
      checkAccountCompatibleWithHarness(harness, modelRef) ??
      (fromRoutingEntry && !switched ? undefined : checkModelCompatibleWithHarness(harness, modelRef));
    if (compat) {
      return compat;
    }
    let signInHome: string | undefined;
    let passedOverNote: string | undefined;
    if (isMachineSignedInHarness(harness)) {
      const signInPool = switched ? effectivePool : poolForOwnFixedSignIn(effectivePool, deps.legacySignInDeps);
      const signInPoolCheck = checkPoolAllowsHarness(signInPool, harness);
      if (!signInPoolCheck.ok) {
        return signInPoolCheck;
      }
      const legacyProvider = ownSignInProviderOf(harness);
      const legacySignInProfileId =
        baseTarget.machine && legacyProvider
          ? machineSignInProfileId(baseTarget.machine.nodeId, legacyProvider, row.signInHome || undefined)
          : undefined;
      if (
        !switched &&
        isScopedLegacyMachineSignInAllowed(
          {
            effectivePool: signInPool,
            agentId: row.agentId,
            sessionProjectId: poolScope?.projectId,
            ...(legacySignInProfileId ? { signInProfileId: legacySignInProfileId } : {}),
          },
          deps.legacySignInDeps,
        )
      ) {
        const where = redactSignInLocations || forAgent ? "this computer" : baseTarget.machine?.name;
        const takenOut = takenOutRefusal(harness, legacySignInProfileId, where);
        if (takenOut) {
          return takenOut;
        }
        signInHome = row.signInHome || undefined;
      } else {
        if (baseTarget.machine === null) {
          return no(
            "machine_signed_in_computer_missing",
            `${def.displayName} runs only on a paired computer, and ${row.agentId} has no paired computer configured. Nothing was started.`,
          );
        }
        const checkCandidate = makeMachineSignInCandidateChecker({
          harness,
          // A routing entry's model counts only on a switched harness; without one the agent's default is passed on.
          startModel: namedModel ?? (switched ? modelRef?.bare : undefined) ?? row.model ?? undefined,
          forAgent,
          store: ctx.store ?? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir()),
          now,
          deps,
        });
        const resolvedSignIn = resolvePoolMachineSignInForComputer({
          effectivePool: signInPool,
          harness,
          machine: baseTarget.machine,
          explicitHome: row.signInHome,
          ...(!switched ? { matchExactHome: true as const } : {}),
          checkCandidate,
          forAgent,
          redactLocations: redactSignInLocations,
        });
        if (!resolvedSignIn.ok) {
          return resolvedSignIn;
        }
        signInHome = resolvedSignIn.home;
        passedOverNote = resolvedSignIn.passedOverNote;
      }
    } else if (modelRef && isEndpointRoutedHarness(harness) && !effectivePool.unreadable) {
      const meta = lookupMeta(modelRef.provider, modelRef.modelId);
      if (def.endpoint?.surface && meta && surfaceForModel(def.endpoint.surface, meta) === undefined) {
        return no(
          "harness_model_wire_unsupported",
          `${def.displayName} cannot reach ${modelRef.shown} through Arc's endpoint.`,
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
      const question = {
        harness,
        provider: modelRef.provider,
        list,
        store,
        cfg,
        now,
        familyHarnessesOf,
        ...(modelRef.profileId && !modelRef.notByPerson ? { named: [modelRef.profileId] } : {}),
      };
      if (harnessListServes(question) === "none") {
        return no(
          "pool_no_usable_account",
          noUsableAccountError({
            ...question,
            model: modelRef.shown,
            from:
              effectivePool.source === "legacy"
                ? {
                    listOf: row.harness,
                    accounts: settledPoolAccountsForTarget(
                      effectivePool,
                      row.harness,
                      harness,
                      store,
                      cfg,
                      familyHarnessesOf,
                    ),
                  }
                : {
                    pool: effectivePool.pool,
                    missing: effectivePool.poolMissing,
                    ...(switched ? {} : { record: effectivePool.record }),
                  },
            account: modelRef.profileId,
            forAgent,
            redactSignInLocations,
          }),
        );
      }
    }
    let warning = ownModelWarning(harness, modelRef?.bare);
    const { judge } = ctx;
    if (judge && isEndpointRoutedHarness(harness) && !effectivePool.unreadable) {
      // A start on the agent's own harness never runs a routing entry's model, and no session is given an entry's
      // account (`open-chat.ts`, `acp-spawn.ts`).
      const entryModel = judge === "entry" || switched ? modelRef?.bare : undefined;
      const picked = judge === "entry" ? undefined : judge.picked?.trim();
      const claude = claudeRunOnVerdict({
        harness,
        cfg,
        now,
        named: picked || entryModel || row.model || undefined,
        profile: row.routingProfile,
        accounts: () => {
          const store = ctx.store ?? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
          const reader = getFamilyReader();
          const list = settledPoolAccountsForTarget(effectivePool, row.harness, harness, store, cfg, reader, forAgent);
          return { store, list };
        },
      });
      if (!claude.ok) {
        return claude;
      }
      warning = claude.warning;
    }
    return {
      ok: true,
      kind: "target",
      warning,
      target: {
        ...baseTarget,
        harness,
        switched,
        ...(baseTarget.machine === null && row.reach === "folder" ? { gatewayUnfenced: true as const } : {}),
        ...(settledPool ? { settledPool } : {}),
        ...(modelRef ? { entryModel: harnessStartModelRef(harness, modelRef.bare) } : {}),
        ...(thinking ? { entryThinking: thinking } : {}),
        ...(modelRef?.profileId ? { entryProfileId: modelRef.profileId } : {}),
        ...(signInHome ? { signInHome } : {}),
        ...(passedOverNote ? { passedOverNote } : {}),
      },
    };
  };
}

export async function resolveSessionStartTarget(
  params: SessionStartTargetParams,
  deps: SessionStartTargetDeps = {},
): Promise<SessionStartTargetDecision> {
  /** Who named the harness, where the start names one: an agent for a chat it starts, else the person. */
  const chosenByRequest: { harnessChosenBy: HarnessChosenBy } = {
    harnessChosenBy: { by: params.forAgent ? "agent" : "you" },
  };
  const base = resolveHarnessAgentTarget({
    agentId: params.agentId,
    folder: params.folder,
    ...(deps.getHarness ? { getHarness: deps.getHarness } : {}),
    ...(deps.readMachine ? { readMachine: deps.readMachine } : {}),
    ...(params.redactSignInLocations ? { redactLocations: true } : {}),
  });
  if (base.kind === "none") {
    const poolScope: HarnessPoolScope = {
      ...params.poolScope,
      agentId: params.poolScope?.agentId ?? params.agentId,
    };
    const settlePool = (scope: HarnessPoolScope) =>
      resolveEffectiveHarnessPool(
        {
          harness: "claude",
          poolHarness: "arc",
          scope,
          ...(params.store ? { store: params.store } : {}),
          cfg: params.cfg,
        },
        deps.poolDeps,
      );
    let entries: readonly StartCandidateEntry[] = [];
    /** The picked model the entries were narrowed to: it stands for one that names it without a provider. */
    let pickedRef: ParsedEntryRef | undefined;
    /** The rest of the rule's list, tried in order when the model Auto picked is only at its limit. */
    let pastAutoPick: readonly StartCandidateEntry[] = [];
    /** That list as it is written, from its first entry. */
    let wholeList: readonly StartCandidateEntry[] = [];
    if (!params.requestedHarness) {
      if (params.routingEntries !== undefined) {
        entries = params.routingEntries.map((raw) => ({ raw }));
      } else {
        const table = readRoutingTableForStart(deps.readTable);
        // A person's new chat is not opened on Arc unsaid. A start by an agent is background work, and goes on there.
        if (!table && !params.forAgent) {
          return { kind: "refused", ...START_ROUTING_UNREADABLE };
        }
        entries = table
          ? readStartCandidateEntries({
              agentId: params.agentId,
              ...(poolScope.projectId ? { projectId: poolScope.projectId } : {}),
              table,
            })
          : [];
      }
      // On the agent's own route each model says where it runs: a model picked for the chat runs where its own entry
      // says, and on Arc when the route doesn't list it, never where the first model runs. On any other rule that holds
      // for the model Auto picked among its entries, and one picked by hand goes where the first entry says.
      const pickedModel = params.requestedModel?.trim();
      if (pickedModel && (params.modelByAuto || entries.some((entry) => entry.ownRoute))) {
        pickedRef = parseEntryModelRef(splitTrailingThinkingLevel(pickedModel).ref);
        const listed = entries;
        wholeList = listed;
        const ofPicked = entriesOfModel(listed, pickedModel, params.cfg);
        entries = ofPicked;
        pastAutoPick = params.modelByAuto ? listed.filter((entry) => !ofPicked.includes(entry)) : [];
      }
      const hasExplicitHarness = entries.some(({ raw }) => {
        const p = splitTrailingThinkingLevel(raw);
        return p.invalidThinking === undefined && p.invalidHarness === undefined && p.harness !== undefined;
      });
      if (!hasExplicitHarness) {
        const poolCheck = checkPoolAllowsHarness(settlePool(params.arcPoolScope ?? poolScope), "arc");
        if (!poolCheck.ok) {
          return { kind: "refused", code: poolCheck.code, error: poolCheck.error };
        }
        return { kind: "none" };
      }
    }
    // The own route, and on any rule the model Auto picked, ends the start at an app that can't start, so it is asked of
    // the pool that would pay for it.
    const endsAtApp = params.modelByAuto || entries.some((entry) => entry.ownRoute);
    const onSpawnPool = endsAtApp ? params.spawnPoolScope : undefined;
    const effectivePool = settlePool(onSpawnPool ?? poolScope);
    const evaluateOrdinary = makeOrdinaryTargetEvaluator({
      agentId: params.agentId,
      ...(params.folder ? { folder: params.folder } : {}),
      effectivePool,
      ...(params.arcPoolScope ? { arcPool: settlePool(params.arcPoolScope) } : {}),
      cfg: params.cfg,
      ...(params.store ? { store: params.store } : {}),
      ...(params.forAgent !== undefined ? { forAgent: params.forAgent } : {}),
      ...(params.redactSignInLocations !== undefined ? { redactSignInLocations: params.redactSignInLocations } : {}),
      // Auto's pick is judged as its own entry's model, and so is each later one.
      ...(params.requestedModel?.trim() && !params.modelByAuto ? { namedModel: params.requestedModel.trim() } : {}),
      now: params.now ?? Date.now(),
      deps,
    });
    if (params.requestedHarness) {
      const requestedModelRef = params.requestedModel?.trim()
        ? parseEntryModelRef(splitTrailingThinkingLevel(params.requestedModel.trim()).ref)
        : undefined;
      const verdict = evaluateOrdinary(params.requestedHarness, requestedModelRef);
      if (!verdict.ok) {
        return { kind: "refused", code: verdict.code, error: verdict.error };
      }
      return verdict.kind === "native"
        ? { kind: "none" }
        : { kind: "target", target: { ...verdict.target, ...chosenByRequest }, diagnostics: [] };
    }
    const firstEntryRemoved = removedFirstEntryRefusal({
      entries: entries.map((entry) => entry.raw),
      agentId: params.agentId,
      ...(params.store ? { store: params.store } : {}),
      ...(params.redactSignInLocations ? { redactSignInLocations: true } : {}),
      leaveArcToRouter: true,
    });
    if (firstEntryRemoved) {
      return firstEntryRemoved;
    }
    const diagnostics: HarnessCandidateDiagnostic[] = [];
    let lastRefusal: Refusal | undefined;
    for (const [index, entry] of [...entries, ...pastAutoPick].entries()) {
      const pastPick = index >= entries.length;
      // An app that can't start ends the start at Auto's pick. One only at its limit leaves it to the person's order.
      if (index === entries.length) {
        if (lastRefusal?.code !== "pool_sign_in_resting") {
          break;
        }
        // That order starts at the list's first entry: one that names a removed account ends the start, as without Auto.
        const orderStopped = removedFirstEntryRefusal({
          entries: wholeList.map(({ raw }) => raw),
          agentId: params.agentId,
          ...(params.store ? { store: params.store } : {}),
          ...(params.redactSignInLocations ? { redactSignInLocations: true } : {}),
        });
        if (orderStopped) {
          return { ...orderStopped, diagnostics };
        }
      }
      const autoPickPassedOver = pastPick ? { autoPickPassedOver: true as const } : {};
      const { raw } = entry;
      const p = splitTrailingThinkingLevel(raw);
      if (p.invalidThinking !== undefined || p.invalidHarness !== undefined) {
        continue;
      }
      const targetHarness: ChainEntryHarness = p.harness ?? "arc";
      const modelRef = entryModelRef(entry, p.ref) ?? (pastPick ? undefined : pickedRef);
      const verdict = evaluateOrdinary(targetHarness, modelRef, p.thinking);
      if (verdict.ok) {
        // On the agent's own route, and past Auto's pick on any rule, a harness at its limit was passed over: the line
        // names the model that runs now.
        const wentPastLimit =
          (entry.ownRoute || pastPick) && diagnostics.some((passed) => passed.code === "pool_sign_in_resting");
        const pastLimit = wentPastLimit && !params.redactSignInLocations ? entry.rule?.ruleId : undefined;
        const runsNow = !pastLimit
          ? undefined
          : verdict.kind === "target"
            ? modelRef && displayModelName(modelRef)
            : params.requestedModel?.trim() && !pastPick
              ? undefined
              : arcModelPastLimit(params.cfg, params.agentId, params.arcPoolScope ?? poolScope, pastLimit);
        const passedOverHarness = passedOverHarnessOf(
          targetHarness,
          diagnostics,
          params.forAgent,
          runsNow,
          params.redactSignInLocations,
        );
        if (verdict.kind === "native") {
          return {
            kind: "none",
            ...passedOverHarness,
            ...autoPickPassedOver,
          };
        }
        const held = entryAccountRefusal(raw, verdict.target);
        if (held) {
          return { kind: "refused", code: held.code, error: held.error, diagnostics };
        }
        const harnessChosenBy = harnessChosenByStart({ named: true, ruleId: entry.rule?.ruleId, switched: true });
        return {
          kind: "target",
          target: {
            ...verdict.target,
            ...(entry.rule ? { entryRule: entry.rule } : {}),
            ...(harnessChosenBy ? { harnessChosenBy } : {}),
            ...passedOverHarness,
          },
          diagnostics,
          ...autoPickPassedOver,
        };
      }
      diagnostics.push({
        entry: sanitizeDiagnosticEntry(raw, params.redactSignInLocations || params.forAgent),
        harness: targetHarness,
        code: verdict.code,
        reason: verdict.error,
      });
      const ended = refusedAccountEntryRefusal(raw, verdict, {
        isFirst: diagnostics.length === 1,
        store: params.store,
      });
      if (ended) {
        return { kind: "refused", code: ended.code, error: ended.error, diagnostics };
      }
      // The place the person chose for this model on the agent's own route: the start ends with the reason. A later
      // entry tried in its place would open the chat somewhere the person didn't choose for it.
      // A sign-in only at its limit is no failed start, and goes on as before.
      if (entry.ownRoute && p.harness !== undefined && verdict.code !== "pool_sign_in_resting") {
        const error = chosenPlaceRefusal(
          { harness: targetHarness, code: verdict.code, reason: verdict.error },
          params.redactSignInLocations ? { redactSignInLocations: true } : undefined,
        );
        return { kind: "refused", code: verdict.code, error, diagnostics };
      }
      lastRefusal = verdict;
    }
    return {
      kind: "refused",
      code: lastRefusal?.code ?? "no_eligible_harness_target",
      error: formatRefusedTargetDiagnostics(params.agentId, diagnostics, lastRefusal?.error),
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
  // This pool unread, or with invalid allowed harnesses, ends the start at the first target checked on it. Arc is
  // checked on its own.
  const unreadPool =
    !poolHealth.ok && poolHealth.code !== "pool_harness_not_allowed"
      ? { kind: "refused" as const, code: poolHealth.code, error: poolHealth.error }
      : undefined;
  if (unreadPool && params.requestedHarness && params.requestedHarness !== "arc") {
    return unreadPool;
  }
  const evaluate = makeTargetEvaluator({
    baseTarget,
    effectivePool,
    poolScope,
    cfg: params.cfg,
    judge: params.judgeModel,
    ...(params.store ? { store: params.store } : {}),
    ...(params.arcPoolScope ? { arcPoolScope: params.arcPoolScope } : {}),
    ...(params.forAgent !== undefined ? { forAgent: params.forAgent } : {}),
    ...(params.redactSignInLocations !== undefined ? { redactSignInLocations: params.redactSignInLocations } : {}),
    ...(params.requestedModel?.trim() ? { namedModel: params.requestedModel.trim() } : {}),
    now: params.now ?? Date.now(),
    deps,
  });

  if (params.requestedHarness) {
    const requestedModelRef = params.requestedModel?.trim()
      ? parseEntryModelRef(splitTrailingThinkingLevel(params.requestedModel.trim()).ref)
      : undefined;
    const verdict = evaluate(params.requestedHarness, requestedModelRef);
    if (!verdict.ok) {
      return { kind: "refused", code: verdict.code, error: verdict.error };
    }
    return verdict.kind === "native"
      ? { kind: "native", ...verdict.native, ...chosenByRequest, diagnostics: [] }
      : { kind: "target", target: { ...verdict.target, ...chosenByRequest }, diagnostics: [] };
  }

  let entries: readonly StartCandidateEntry[] = [];
  let fromPlainRule = false;
  if (params.routingEntries !== undefined) {
    entries = params.routingEntries.map((raw) => ({ raw }));
  } else {
    try {
      entries = readStartCandidateEntries({
        agentId: row.agentId,
        harness: row.harness,
        routingProfile: row.routingProfile,
        ...(row.routingProfileSetBy ? { routingProfileSetBy: row.routingProfileSetBy } : {}),
        ...(poolScope.projectId ? { projectId: poolScope.projectId } : {}),
        table: (deps.readTable ?? readRoutingTable)(),
      });
      fromPlainRule = entries.some((entry) => entry.fromPlainRule);
    } catch {
      entries = [];
    }
  }
  const hasExplicitHarness = entries.some(({ raw }) => {
    const p = splitTrailingThinkingLevel(raw);
    return p.invalidThinking === undefined && p.invalidHarness === undefined && p.harness !== undefined;
  });
  // An agent with a model of its own runs that one, and its entries only choose a harness: with none named, they are
  // not used.
  if (hasExplicitHarness || !row.model) {
    const firstEntryRemoved = removedFirstEntryRefusal({
      entries: entries.map((entry) => entry.raw),
      agentId: row.agentId,
      ...(params.store ? { store: params.store } : {}),
      ...(params.redactSignInLocations ? { redactSignInLocations: true } : {}),
    });
    if (firstEntryRemoved) {
      return firstEntryRemoved;
    }
  }
  if (!hasExplicitHarness) {
    if (unreadPool) {
      return unreadPool;
    }
    const auto = evaluate(row.harness);
    if (!auto.ok) {
      return { kind: "refused", code: auto.code, error: auto.error };
    }
    // The session reads its entries itself: one that names an account must be among those it reads, in this order.
    for (const [index, { raw }] of row.model || params.requestedModel?.trim() ? [] : entries.entries()) {
      const written = splitTrailingThinkingLevel(raw);
      if (written.invalidThinking !== undefined || written.invalidHarness !== undefined) {
        continue;
      }
      const dropped = ownHarnessEntryAccountRefusal({
        raw,
        target: baseTarget,
        cfg: params.cfg,
        passedOver: [],
        earlier: entries.slice(0, index).map((before) => before.raw),
      });
      if (dropped) {
        return { kind: "refused", code: dropped.code, error: dropped.error, diagnostics: [] };
      }
    }
    const harnessChosenBy = harnessChosenByStart({ named: false, askedAuto: params.askedAuto });
    return auto.kind === "native"
      ? { kind: "native", ...auto.native, harnessChosenBy, diagnostics: [] }
      : { kind: "target", target: { ...auto.target, harnessChosenBy }, diagnostics: [] };
  }

  const diagnostics: HarnessCandidateDiagnostic[] = [];
  let lastRefusal: Refusal | undefined;
  for (const entry of entries) {
    const { raw } = entry;
    const p = splitTrailingThinkingLevel(raw);
    if (p.invalidThinking !== undefined || p.invalidHarness !== undefined) {
      continue;
    }
    if (unreadPool && p.harness !== "arc") {
      return unreadPool;
    }
    const targetHarness: ChainEntryHarness = p.harness ?? row.harness;
    const modelRef = entryModelRef(entry, p.ref);
    const verdict = evaluate(targetHarness, modelRef, p.thinking, { fromRoutingEntry: true });
    if (verdict.ok) {
      const harnessChosenBy = harnessChosenByStart({
        named: p.harness !== undefined,
        ruleId: entry.rule?.ruleId,
        switched: targetHarness !== row.harness,
        askedAuto: params.askedAuto,
      });
      if (verdict.kind === "native") {
        return {
          kind: "native",
          ...verdict.native,
          ...(harnessChosenBy ? { harnessChosenBy } : {}),
          ...passedOverHarnessOf("arc", diagnostics, params.forAgent, undefined, params.redactSignInLocations),
          diagnostics,
        };
      }
      const held = verdict.target.switched
        ? entryAccountRefusal(raw, verdict.target)
        : ownHarnessEntryAccountRefusal({
            raw,
            target: baseTarget,
            cfg: params.cfg,
            pickedModel: params.requestedModel,
            passedOver: diagnostics,
            earlier: entries.slice(0, entries.indexOf(entry)).map((before) => before.raw),
          });
      if (held) {
        return { kind: "refused", code: held.code, error: held.error, diagnostics };
      }
      const target = {
        ...verdict.target,
        ...(entry.rule ? { entryRule: entry.rule } : {}),
        ...(harnessChosenBy ? { harnessChosenBy } : {}),
        ...passedOverHarnessOf(targetHarness, diagnostics, params.forAgent, undefined, params.redactSignInLocations),
      };
      // An entry that names no harness of its own says nothing about this one.
      const ignoredRuleModel: IgnoredRuleModel | undefined =
        fromPlainRule && p.harness !== undefined && !target.switched && target.entryModel
          ? { harness: row.harness, model: target.entryModel, ...(row.model ? { agentModel: row.model } : {}) }
          : undefined;
      return { kind: "target", target: ignoredRuleModel ? { ...target, ignoredRuleModel } : target, diagnostics };
    }
    diagnostics.push({
      entry: sanitizeDiagnosticEntry(raw, params.redactSignInLocations || params.forAgent),
      harness: targetHarness,
      code: verdict.code,
      reason: verdict.error,
    });
    // The Claude rule is asked last, so but for it this entry was the chosen one: on another harness it gets the refusal
    // an accepted entry gets.
    const held =
      verdict.code === CLAUDE_SIGN_IN_REFUSAL_CODE && targetHarness !== "arc"
        ? entryAccountRefusal(raw, { ...baseTarget, harness: targetHarness, switched: targetHarness !== row.harness })
        : undefined;
    const ended =
      held ??
      refusedAccountEntryRefusal(raw, verdict, {
        isFirst: diagnostics.length === 1,
        store: params.store,
      });
    if (ended) {
      return { kind: "refused", code: ended.code, error: ended.error, diagnostics };
    }
    lastRefusal = verdict;
  }
  return {
    kind: "refused",
    code: lastRefusal?.code ?? "no_eligible_harness_target",
    error: formatRefusedTargetDiagnostics(row.agentId, diagnostics, lastRefusal?.error),
    diagnostics,
  };
}

/**
 * Routing screen read: for an optional routing entry, agent, project, and/or
 * pool, answer which harnesses are eligible using the exact same rules and
 * refusal sentences as `resolveSessionStartTarget`. Nothing is being started
 * here, so the sentences leave out the ending that says nothing was.
 */
export function eligibleHarnessesForEntry(
  params: EligibleHarnessesParams,
  deps: SessionStartTargetDeps = {},
): EligibleHarnessesResult {
  const answer = judgeHarnessesForEntry(params, deps);
  return {
    ...answer,
    harnesses: answer.harnesses.map((row) =>
      row.reason === undefined ? row : { ...row, reason: withoutNothingWasStarted(row.reason) },
    ),
  };
}

/**
 * Where an ordinary agent's new chat starts while no place is picked for it, read from its rule as
 * `resolveSessionStartTarget` reads it. A place is left out where the start could end elsewhere: Auto still has to pick
 * the model, or the first entry can't start and the next one is tried.
 */
function ordinaryStartPlaces(params: {
  agentId: string;
  cfg: PlayerOneConfig;
  projectId?: string;
  picked?: string;
  evaluate: ReturnType<typeof makeOrdinaryTargetEvaluator>;
  readTable?: () => ModelRoutingConfig;
}): Pick<EligibleHarnessesResult, "usualPlace" | "pickedPlace"> {
  const table = readRoutingTableForStart(params.readTable);
  if (!table) {
    return {};
  }
  const entries = readStartCandidateEntries({
    agentId: params.agentId,
    ...(params.projectId ? { projectId: params.projectId } : {}),
    table,
  }).filter(({ raw }) => {
    const parsed = splitTrailingThinkingLevel(raw);
    return parsed.invalidThinking === undefined && parsed.invalidHarness === undefined;
  });
  const placeOf = (tried: readonly StartCandidateEntry[]): ChainEntryHarness | undefined => {
    const first = tried[0];
    const place = first?.harness ?? "arc";
    if (!tried.some((entry) => entry.harness !== undefined)) {
      return "arc";
    }
    const verdict = params.evaluate(place, entryModelRef(first, splitTrailingThinkingLevel(first.raw).ref));
    if (verdict.ok) {
      return place;
    }
    const endsThere = first.ownRoute && first.harness !== undefined && verdict.code !== "pool_sign_in_resting";
    return endsThere ? place : undefined;
  };
  const rule = table.rules?.find(({ id }) => id === entries[0]?.rule?.ruleId);
  const autoDecides =
    rule !== undefined &&
    "auto" in rule.use &&
    entries.some(({ harness }) => harness !== undefined && harness !== "arc");
  const usualPlace = autoDecides ? undefined : placeOf(entries);
  const pickedPlace =
    params.picked &&
    placeOf(entries.some((entry) => entry.ownRoute) ? entriesOfModel(entries, params.picked, params.cfg) : entries);
  return { ...(usualPlace ? { usualPlace } : {}), ...(pickedPlace ? { pickedPlace } : {}) };
}

function judgeHarnessesForEntry(
  params: EligibleHarnessesParams,
  deps: SessionStartTargetDeps,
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
      } else if (params.nameModels) {
        modelRef = { ...modelRef, shown: shownModelName(modelRef) };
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
      ...(params.redactSignInLocations ? { redactLocations: true } : {}),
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
        poolScope: scope,
        cfg: params.cfg,
        judge: "entry",
        ...(params.store ? { store: params.store } : {}),
        ...(params.forAgent !== undefined ? { forAgent: params.forAgent } : {}),
        ...(params.redactSignInLocations ? { redactSignInLocations: true } : {}),
        ...(modelRef ? { namedModel: modelRef.bare } : {}),
        now: params.now ?? Date.now(),
        deps,
      });
      return {
        ...baseOut,
        ...(pool ? { pool } : {}),
        harnesses: ALL_CHAIN_HARNESSES.map((harness) => harnessOption(harness, evaluate(harness, modelRef))),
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
      ...(params.redactSignInLocations ? { redactSignInLocations: true } : {}),
      now: params.now ?? Date.now(),
      deps,
    });
    return {
      ...baseOut,
      ...(pool ? { pool } : {}),
      ...ordinaryStartPlaces({
        agentId,
        cfg: params.cfg,
        ...(projectId ? { projectId } : {}),
        ...(modelRef ? { picked: modelRef.bare } : {}),
        evaluate: evaluateOrdinary,
        ...(deps.readTable ? { readTable: deps.readTable } : {}),
      }),
      harnesses: ALL_CHAIN_HARNESSES.map((harness) => {
        const verdict = evaluateOrdinary(harness, modelRef);
        // An entry that names an account starts on no harness (`entryAccountRefusal`), so none is offered for it.
        if (verdict.ok && harness !== "arc" && modelRef?.profileId) {
          return harnessOption(harness, no("entry_account_not_held", ENTRY_ACCOUNT_ONLY_ON_ARC));
        }
        const unapproved = unapprovedComputer(agentId, harness, verdict, params.redactSignInLocations);
        return harnessOption(harness, unapproved ?? verdict);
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
  // Loaded when the first harness needs it, and at most once for all of them.
  let loadedStore = params.store;
  const readStore = () => (loadedStore ??= ensureAuthProfileStore(resolvePlayerOneCodingAgentDir()));
  const store = modelRef && activePool && !activePool.unreadable ? readStore() : undefined;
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
          return { harness, eligible: false, code: poolCheck.code, reason: reasonShown(poolCheck) };
        }
      }
      const compat =
        checkAccountCompatibleWithHarness(harness, modelRef) ?? checkModelCompatibleWithHarness(harness, modelRef);
      if (compat) {
        return { harness, eligible: false, code: compat.code, reason: compat.error };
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
          // With no entry the question is what can start now, so the sign-ins are judged as a start judges them. A
          // routing rule's entry outlives a computer being off, so its menu keeps the harness on offer.
          if (!rawEntry) {
            const checkCandidate = makeMachineSignInCandidateChecker({
              harness,
              forAgent: params.forAgent,
              store: readStore(),
              now,
              deps,
            });
            const signIn = resolvePoolMachineSignInForPool({
              effectivePool: activePool,
              harness,
              machines: (deps.listMachines ?? listMachines)(),
              // A limit or a quota hold refuses nothing here: an agent set to another listed sign-in can still start,
              // and which quota counts depends on the model, which nobody has named.
              checkCandidate: (candidate) => {
                const verdict = checkCandidate(candidate);
                return verdict.kind === "wait" ? { kind: "usable" } : verdict;
              },
              forAgent: params.forAgent,
              redactLocations: params.redactSignInLocations,
            });
            if (!signIn.ok) {
              return { harness, eligible: false, code: signIn.code, reason: signIn.error };
            }
          }
        }
        return harnessOption(harness, { ok: true, warning: ownModelWarning(harness, modelRef?.bare) });
      }
      if (modelRef && isEndpointRoutedHarness(harness)) {
        const meta = lookupMeta(modelRef.provider, modelRef.modelId);
        if (def.endpoint?.surface && meta && surfaceForModel(def.endpoint.surface, meta) === undefined) {
          return {
            harness,
            eligible: false,
            code: "harness_model_wire_unsupported",
            reason: `${def.displayName} cannot reach ${modelRef.shown} through Arc's endpoint.`,
          };
        }
        let list: HarnessListedAccount[] | undefined;
        if (activePool && !activePool.unreadable && store) {
          const familyHarnessesOf = getFamilyReader();
          list = listedAccountsFromPool({
            pool: activePool.pool,
            harness,
            store,
            cfg: params.cfg,
            familyHarnessesOf,
          });
          const question = {
            harness,
            provider: modelRef.provider,
            list,
            store,
            cfg: params.cfg,
            now,
            familyHarnessesOf,
            ...(modelRef.profileId && !modelRef.notByPerson ? { named: [modelRef.profileId] } : {}),
          };
          if (harnessListServes(question) === "none") {
            return {
              harness,
              eligible: false,
              code: "pool_no_usable_account",
              reason: noUsableAccountError({
                ...question,
                model: modelRef.shown,
                from: { pool: activePool.pool, missing: activePool.poolMissing },
                account: modelRef.profileId,
                redactSignInLocations: params.redactSignInLocations,
              }),
            };
          }
        }
        const accounts = () => ({ store: readStore(), list });
        const named = modelRef.bare;
        return harnessOption(harness, claudeRunOnVerdict({ harness, cfg: params.cfg, now, named, accounts }));
      }
      return { harness, eligible: true };
    }),
  };
}

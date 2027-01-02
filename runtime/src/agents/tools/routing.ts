/**
 * routing -- inspect and control the Model Router (which models serve which
 * work) on this instance.
 *
 * Deliberately thin over the same runtime RPCs the Admin → Agent Models UI
 * uses; no local routing logic:
 *   - `routing.get`: the full routing table (rules, lists, default chain).
 *   - `routing.set`: replace the table (every write helper here does a
 *     read-modify-write of the live table so other rules are preserved --
 *     the LLM never composes a table from memory).
 *   - `routing.test`: pure simulation -- which rule matches a context and
 *     which models would run.
 *   - `routing.session.set`: THIS session's per-chat route.
 *
 * A route names models, or a need (`{ need: "fast" | "cheap" }`): the
 * catalogue's pick for that need among the connected providers, resolved by
 * the router on every call, so it names no model and follows the catalogue.
 *
 * set_default / set_agent / set_rule / remove_rule change INSTANCE-WIDE
 * routing; set_chat affects only the calling session. All changes apply from
 * the next message -- no restart. This tool is the LLM's managed surface for
 * routing (the config-routing skill documents it); rule validation stays at
 * the runtime's routing.set write boundary.
 */

import { reconcileThinkLevel } from "../../auto-reply/thinking.js";
import { isBillingPhrase, phraseCanBill } from "../../canon/billing-phrase.js";
import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { POOL_HARNESS_IDS } from "../../canon/harnesses/pool-harnesses.js";
import type { DecidingLevel } from "../../canon/model-routability.js";
import {
  CHAT_ROUTE_SETTING,
  describeChatRouteTarget,
  PROVIDER_ORDER_SETTING,
} from "../../canon/permission-requests.js";
import { compareServingProviders, normaliseProviderForOrder } from "../../canon/provider-preference.js";
import { isModelNeed, type RankedModelNeed } from "../../catalog/curated-models.js";
import { loadConfig } from "../../config/config.js";
import {
  AUTO_NOTE_MAX_CHARS,
  isRoutingOnLimit,
  type ModelRoutingConfig,
  ROUTING_ON_LIMIT,
} from "../../config/types.model-routing.js";
import { withLoopbackGateway } from "../../gateway/loopback/client.js";
import { resolveAgentModelChoice } from "../agent-model-choice.js";
import { resolveSessionAgentIds } from "../agent-scope.js";
import { agentNamedAccountRefusal } from "../auth-profiles/agent-named-account.js";
import { autoHasRoutableChoice } from "../auto-model/available.js";
import { evaluateAvailability } from "../availability/evaluate.js";
import { knownCanBill } from "../availability/known-can-bill.js";
import { HARNESS_PIN_GATE } from "../harness-chat-model/pin-gate.js";
import { accountKindServed, billingPhraseServingKind, isSubscriptionServed } from "../model-billing.js";
import { modelKey } from "../model-key.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { buildModelAliasIndex, parseModelRef, resolveModelRefFromString } from "../model-selection.js";
import { normalizeProviderId } from "../provider-id.js";
import { providerDisplayName } from "../providers/provider-issue.js";
import { accountNamingRef, entriesRunNow, newAccountNameRefusal } from "../routing/agent-named-entries.js";
import { readChatRowJudge } from "../routing/chat-row-routability.js";
import { listRefModels } from "../routing/list-ref.js";
import type { DefaultRule } from "../routing/needs.js";
import { orderConnectedProviders, resolveProviderConnectivity } from "../routing/router.js";
import { hasModelPinGrant, redeemModelPinGrant, setModelSwitch, setSessionRoute } from "../routing/store.js";
import { askForAccess } from "./permission-request-tool.js";
import { describeOperatorDeviceDenial, type OperatorDeviceTurn } from "./policy/operator-devices.js";
import { type BillingRow, billingPutAhead } from "./routing-billing-ahead.js";
import { normalizeChainEntries } from "./routing-chain-entries.js";
import {
  agentRuleIndex,
  billingRowsPutAhead,
  type ChatRouteTarget,
  type ListRef,
  type RoutingRule,
  type RoutingTable,
  withRouteAt,
} from "./routing-chain-order.js";
import {
  isRoutingPoolAction,
  lookupProjectByIdOrName,
  previewPoolNeedsOperator,
  resolveRoutingWriteDenial,
  ROUTING_POOL_ACTIONS,
  runRoutingPoolAction,
} from "./routing-pools.js";
import { isRoutingProfileAction, ROUTING_PROFILE_ACTIONS, runRoutingProfileAction } from "./routing-profiles.js";
import {
  AGENTS_MAY_ASK_SWITCH_NAME,
  billingWords,
  DECIDING_LEVEL_WORDS,
  DROP_REASON_LEVEL,
  instructionNotCountedNote,
  OUTSIDE_ROUTING_INSTRUCTION_PARAM,
  outsideRoutingSwitchOffRefusal,
  outsideRoutingWarning,
} from "./routing-row-words.js";
import { unknownSandboxedAccount, withSandboxedProfileIds } from "./sandboxed-profile-ids.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

/** What `routing.test` answers, as far as Simulate reads it. */
type SimulatedRoute = {
  primary?: { provider: string; model: string };
  primaryProfileId?: string;
  fallbacks?: string[];
};
type SimulateAnswer = {
  route?: SimulatedRoute;
  effort?: unknown;
  passedOver?: Array<{ ref: string; reason?: string; why?: string }>;
  activePool?: { id?: string; name?: string; source?: string; exists?: boolean; payerSummary?: string };
  sessionPool?: unknown;
  projectPoolPolicy?: unknown;
  chosenBy?: unknown;
  routeDecision?: unknown;
  needSource?: unknown;
  fellBack?: unknown;
  reason?: unknown;
};

type EligibleHarnessRow = { harness: string; eligible: boolean; code?: string; reason?: string };
type EligibleHarnessesAnswer = {
  entry?: string;
  model?: string;
  pool?: { id: string; name: string };
  harnesses?: EligibleHarnessRow[];
};

function chainHasHarnessPreference(models: readonly string[] | null | undefined): boolean {
  if (!Array.isArray(models)) {
    return false;
  }
  return models.some((raw) => {
    const parsed = splitTrailingThinkingLevel(raw);
    return parsed.harness !== undefined || parsed.invalidHarness !== undefined;
  });
}

function whenTargetsHarnessScope(when: unknown): boolean {
  if (!Array.isArray(when)) {
    return false;
  }
  return when.some((cond) => {
    if (!cond || typeof cond !== "object") {
      return false;
    }
    const rec = cond as { provider?: unknown; op?: unknown; value?: unknown };
    if (typeof rec.provider !== "string" || rec.provider.trim().toLowerCase() !== "scope") {
      return false;
    }
    const op = typeof rec.op === "string" ? rec.op.trim().toLowerCase() : "eq";
    if (op === "matches") {
      return true;
    }
    const values = Array.isArray(rec.value) ? rec.value : [rec.value];
    return values.some((v) => typeof v === "string" && v.trim().toLowerCase().startsWith("harness:"));
  });
}

function listRefTargetsHarness(table: RoutingTable, use: ListRef | undefined): boolean {
  if (!use) {
    return false;
  }
  if ("models" in use) {
    return chainHasHarnessPreference(use.models);
  }
  if ("list" in use) {
    return chainHasHarnessPreference(table.lists?.[use.list]?.models);
  }
  return false;
}

function ruleTargetsHarness(rule: RoutingRule | undefined, table?: RoutingTable): boolean {
  if (!rule) {
    return false;
  }
  if (whenTargetsHarnessScope(rule.when)) {
    return true;
  }
  return listRefTargetsHarness(table ?? {}, rule.use);
}

function tableHasHarnessRule(table: RoutingTable): boolean {
  if (listRefTargetsHarness(table, table.default)) {
    return true;
  }
  if ((table.rules ?? []).some((rule) => ruleTargetsHarness(rule, table))) {
    return true;
  }
  return Object.values(table.lists ?? {}).some((entry) => chainHasHarnessPreference(entry?.models));
}

/**
 * A sandboxed caller receives each harness's `code` without its descriptive sentence.
 */
function summarizeHarnessEligibility(answer: EligibleHarnessesAnswer, sandboxed: boolean) {
  const rows = Array.isArray(answer.harnesses) ? answer.harnesses : [];
  const harnesses = sandboxed ? rows.map(({ reason: _reason, ...row }) => row as EligibleHarnessRow) : rows;
  return {
    ...(answer.entry ? { entry: answer.entry } : {}),
    ...(answer.model ? { model: answer.model } : {}),
    ...(answer.pool ? { pool: answer.pool } : {}),
    harnesses,
    eligible: harnesses.filter((h) => h.eligible).map((h) => h.harness),
    ineligible: harnesses
      .filter((h) => !h.eligible)
      .map((h) => ({
        harness: h.harness,
        ...(h.code ? { code: h.code } : {}),
        ...(h.reason ? { reason: h.reason } : {}),
      })),
  };
}

/** A `models.list` row, as far as Simulate reads it: the runtime's own level and phrase for the row. */
type ListedChatRow = { provider: string; id: string; billing?: string; decidedBy?: DecidingLevel };
type RowDecision = { decidedBy?: DecidingLevel; decided?: string; billing?: string };

function decisionKey(ref: string): string {
  const bare = splitTrailingAuthProfile(splitTrailingThinkingLevel(ref).ref).model;
  return bare.trim().toLowerCase();
}

/** The runtime's answer for every chat row, by its `provider/model` key. */
function indexRowDecisions(rows: ListedChatRow[] | undefined): Map<string, RowDecision> {
  const index = new Map<string, RowDecision>();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (typeof row?.provider !== "string" || typeof row.id !== "string") {
      continue;
    }
    const words = billingWords(row.billing);
    index.set(modelKey(row.provider, row.id).toLowerCase(), {
      ...(row.decidedBy ? { decidedBy: row.decidedBy, decided: DECIDING_LEVEL_WORDS[row.decidedBy] } : {}),
      ...(words ? { billing: words } : {}),
    });
  }
  return index;
}

function rowDecision(index: Map<string, RowDecision>, ref: string): RowDecision {
  return index.get(decisionKey(ref)) ?? {};
}

/** The chain's models in order, primary first. */
function chainRows(route: SimulatedRoute | undefined): string[] {
  const primary = route?.primary
    ? route.primaryProfileId
      ? `${modelKey(route.primary.provider, route.primary.model)}@${route.primaryProfileId}`
      : modelKey(route.primary.provider, route.primary.model)
    : undefined;
  return [...(primary ? [primary] : []), ...(Array.isArray(route?.fallbacks) ? route.fallbacks : [])];
}
function err(code: string, message: string, data: Record<string, unknown> = {}) {
  return { status: "error", error: code, message, ...data };
}

type RoutingDiagnostic = {
  severity: "error" | "warning";
  code: string;
  message: string;
  ruleId?: string;
  ruleIndex?: number;
  predicateIndex?: number;
  relatedRuleId?: string;
  relatedRuleIndex?: number;
};

type RoutingUnavailableModel = {
  modelKey: string;
  reason: "not_in_catalog" | "model_not_found" | "operator_ignored";
};

function routingDiagnostics(value: unknown): RoutingDiagnostic[] {
  if (!value || typeof value !== "object") {
    return [];
  }
  const record = value as Record<string, unknown>;
  const details =
    record.details && typeof record.details === "object" ? (record.details as Record<string, unknown>) : undefined;
  const candidates = record.diagnostics ?? details?.diagnostics;
  return Array.isArray(candidates) ? (candidates as RoutingDiagnostic[]) : [];
}

async function getRoutingState(): Promise<{
  table: RoutingTable;
  unavailable: RoutingUnavailableModel[];
  diagnostics: RoutingDiagnostic[];
  roles: string[];
  defaultRules: DefaultRule[];
}> {
  return withLoopbackGateway(async (client) => {
    const payload = await client.request<{
      table?: RoutingTable;
      unavailable?: RoutingUnavailableModel[];
      diagnostics?: RoutingDiagnostic[];
      roles?: string[];
      defaultRules?: DefaultRule[];
    }>("routing.get", {});
    return {
      table: payload?.table ?? {},
      unavailable: Array.isArray(payload?.unavailable) ? payload.unavailable : [],
      diagnostics: Array.isArray(payload?.diagnostics) ? payload.diagnostics : [],
      // Older runtimes omit `roles`; an empty list simply means "not advertised".
      roles: Array.isArray(payload?.roles) ? payload.roles : [],
      defaultRules: Array.isArray(payload?.defaultRules) ? payload.defaultRules : [],
    };
  });
}

async function getTable(): Promise<RoutingTable> {
  return (await getRoutingState()).table;
}

async function setTable(table: RoutingTable): Promise<RoutingDiagnostic[]> {
  return withLoopbackGateway(async (client) => {
    const payload = await client.request<{ diagnostics?: RoutingDiagnostic[] }>("routing.set", {
      table,
    });
    return Array.isArray(payload?.diagnostics) ? payload.diagnostics : [];
  });
}

// Serialise every read-modify-write through one promise chain. An LLM turn
// can fire several routing calls in PARALLEL; unserialised, each reads the
// same table, edits its own copy, and writes the whole thing back -- last
// write wins and silently undoes the siblings (live hit on mai 2026-06-12:
// six remove_rule calls in one turn landed within 174ms, five removals were
// clobbered, and it looked exactly like rules "auto-regenerating").
let tableWriteChain: Promise<unknown> = Promise.resolve();
function withTableLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = tableWriteChain.then(fn, fn);
  tableWriteChain = run.catch(() => {});
  return run;
}

/** What the route a set_default, set_agent or set_rule writes runs now, under the conditions it would have. */
function routeRunsNow(table: ModelRoutingConfig, action: string, params: Record<string, unknown>): string[] {
  if (action === "set_default") {
    return entriesRunNow(table, "default");
  }
  if (action === "set_agent") {
    const agentId = typeof params.agentId === "string" ? params.agentId.trim() : "";
    const own = agentRuleIndex((table.rules ?? []) as RoutingRule[], agentId);
    const when = [{ provider: "agent", value: agentId }];
    return entriesRunNow(table, { rule: (rule) => rule === table.rules?.[own], when });
  }
  const ruleId = typeof params.ruleId === "string" ? params.ruleId.trim() : "";
  const when = Array.isArray(params.when)
    ? (params.when as NonNullable<ModelRoutingConfig["rules"]>[number]["when"]).filter(
        (one) => one && typeof one.provider === "string" && one.value !== undefined,
      )
    : [];
  return entriesRunNow(table, { rule: (rule) => rule.id === ruleId, when });
}

function parseModels(params: Record<string, unknown>): string[] | null {
  if (!Array.isArray(params.models)) {
    return null;
  }
  return normalizeChainEntries(params.models);
}

/**
 * What a set_* action routes to: an ordered chain of models, a need the router
 * answers on every call, or an Auto pick, whose models (when given) narrow it.
 */
type RouteTarget = { models: string[] } | { need: RankedModelNeed } | { auto: true; models?: string[] };

/**
 * The target a set_* action was given: `need` ("fast" or "cheap") or `models`,
 * never both. An empty `models` list is kept, since it clears the route.
 */
function parseRouteTarget(params: Record<string, unknown>, action: string): RouteTarget | { error: string } {
  if (params.auto === true) {
    if (params.need !== undefined && params.need !== null && params.need !== "") {
      return { error: `${action} takes auto or need, not both.` };
    }
    const models = Array.isArray(params.models) ? parseModels(params) : [];
    if (!models) {
      return { error: `${action}: models must be "provider/model" strings.` };
    }
    return models.length > 0 ? { auto: true, models } : { auto: true };
  }
  const rawNeed = typeof params.need === "string" ? params.need.trim().toLowerCase() : "";
  if (params.need !== undefined && params.need !== null && params.need !== "") {
    if (!isModelNeed(rawNeed) || rawNeed === "default") {
      return { error: `need is "fast" or "cheap"; for the ordinary route, give no need.` };
    }
    if (Array.isArray(params.models) && params.models.length > 0) {
      return { error: `${action} takes models or need, not both.` };
    }
    return { need: rawNeed };
  }
  const models = parseModels(params);
  return models ? { models } : { error: `${action} needs models: string[], or need ("fast" or "cheap").` };
}

/** A `models.list` row, as far as the billing check reads it: the runtime's own phrase and level for the row. */
/** The rows a card names, in one short line: "GPT-5", "GPT-5 and Grok 4", "GPT-5, Grok 4 and 2 more". */
function aheadLabel(rows: readonly BillingRow[]): string {
  return namesLabel(rows.map((row) => row.name?.trim() || row.id));
}

/** Names in one short line for a card: "xAI", "xAI and Groq", "xAI, Groq and 2 more". */
function namesLabel(names: readonly string[]): string {
  const shown = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more`] : names;
  const label = shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : (shown[0] ?? "");
  return label.length > 120 ? `${label.slice(0, 117)}...` : label;
}

/**
 * A write of a chat route that puts a row that can bill ahead of the rows in the operator's plan changes what bills
 * first: a surprise bill. So it is never written by an agent, the main agent included: the operator is asked on the
 * `model-default` card, whose approval writes this chain (an order, not an allow). Undefined when the write puts no
 * such row ahead, which is the free case: a plan row first, or a route of keys on an instance with no plan.
 */
async function askBeforeBillingAhead(params: {
  target: ChatRouteTarget;
  models: string[];
  sessionKey: string;
  reason: string;
  operatorDeviceTurn?: OperatorDeviceTurn;
  /** Rows the operator already chose (canon/agent-model-choice.ts): not asked about again. */
  exempt?: ReadonlySet<string>;
}): Promise<ReturnType<typeof ok> | ReturnType<typeof err> | undefined> {
  if (params.models.length === 0) {
    return undefined;
  }
  const put = await billingPutAhead(params.target, params.models);
  const exists = put.exists;
  const ahead = put.ahead.filter((row) => !params.exempt?.has(modelKey(row.provider, row.id)));
  const first = ahead[0];
  if (!first) {
    return undefined;
  }
  const label = aheadLabel(ahead);
  const route = describeChatRouteTarget(params.target);
  const what = `This puts ${label}, which bills per use, ahead of the models in the operator's plan in ${route}. That changes what bills first, so the operator approves it on a card`;
  if (!exists && params.target.startsWith("rule:")) {
    return err(
      "operator_only",
      `${what}, and a card cannot carry a new rule's conditions. Write the rule first with a model in the operator's plan leading its chain, then set_rule again with ${label} ahead, which asks them. Nothing was written.`,
    );
  }
  if (!params.reason) {
    return err("reason_required", `${what}. Pass reason: one sentence they read on it. Nothing was written or asked.`);
  }
  const { defaultAgentId, sessionAgentId } = resolveSessionAgentIds({
    config: loadConfig(),
    sessionKey: params.sessionKey,
  });
  const requesterId = sessionAgentId || defaultAgentId;
  const accountKind = accountKindServed(first.provider);
  const asked = await askForAccess({
    requesterId,
    change: {
      kind: "model-default",
      setting: CHAT_ROUTE_SETTING,
      provider: first.provider,
      model: first.id,
      label,
      ...(accountKind ? { accountKind } : {}),
      route: { target: params.target, models: params.models },
    },
    reason: params.reason,
    sessionKey: params.sessionKey,
    operatorDeviceTurn: params.operatorDeviceTurn ?? { sessionKey: params.sessionKey, agentId: requesterId },
  });
  if (!asked.ok) {
    return err("operator_only", `${what}. ${asked.message}`);
  }
  return ok({
    applied: false,
    pending: true,
    route: params.target,
    chain: params.models,
    aheadOfPlan: ahead.map((row) => `${row.provider}/${row.id}`),
    requestId: asked.requestId,
    question: asked.question,
    ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
    note: `${asked.message} Approving writes this chain${params.target.startsWith("rule:") ? " as the rule's chain; its conditions, role and position stay as they are, so set them again afterwards if this call changed them" : ""}.`,
  });
}

/**
 * The providers that serve chat by themselves, ranked by a provider order as the canon ranks them
 * (`compareServingProviders`, which the subscription step reads): the order's providers first, then, among those it
 * does not separate, a provider in a plan before one that bills per use.
 */
function providersRanked(bills: ReadonlyMap<string, boolean>, order: readonly string[]): string[] {
  return [...bills.keys()].toSorted((a, b) =>
    compareServingProviders(
      { provider: a, subscription: bills.get(a) === false },
      { provider: b, subscription: bills.get(b) === false },
      order,
    ),
  );
}

/** A provider id as the order's readers match it: its alias resolved (`z.ai` is `zai`), in lower case. */
function providerOrderKey(id: string): string {
  return normaliseProviderForOrder(normalizeProviderId(id));
}

/**
 * The connected providers in the order the implicit default and Auto's rows read them (the router's own
 * `orderConnectedProviders`, which puts its preferred providers ahead of the rest, whatever they bill). Read from the
 * router's connectivity; the providers `models.list` names, in its order, when that cannot be read.
 */
function connectedProviderIds(fallback: readonly string[]): string[] {
  try {
    return resolveProviderConnectivity(loadConfig()).ids;
  } catch {
    return [...fallback];
  }
}

/**
 * A provider order that puts a provider billing per use ahead of the providers in the operator's plan changes what
 * bills first: the provider order leads the implicit default and the row each of Auto's choices pins (the router's
 * ranking), and decides which provider serves a model several offer (the canon's). So it is asked on the
 * `model-default` card, as a chat route is, and approving writes the order. It is judged on both rankings, so a move
 * either reader would bill first asks. Undefined when the order puts no such provider ahead: a plan provider first, a
 * clear that leaves a plan first, or an instance with no plan. Each provider is judged by the runtime's own answer
 * for its chat rows used automatically (`models.list`: its billing phrase through the canon's `phraseCanBill`).
 */
async function askBeforeProviderOrder(params: {
  order: string[];
  sessionKey: string;
  reason: string;
  operatorDeviceTurn?: OperatorDeviceTurn;
}): Promise<ReturnType<typeof ok> | ReturnType<typeof err> | undefined> {
  const { current, listed } = await withLoopbackGateway(async (client) => {
    const [state, list] = await Promise.all([
      client.request<{ table?: RoutingTable }>("routing.get", {}),
      client.request<{ models?: BillingRow[] }>("models.list", {}),
    ]);
    return {
      current: state?.table?.providerOrder ?? [],
      listed: Array.isArray(list?.models) ? list.models : [],
    };
  });
  const bills = new Map<string, boolean>();
  const nameOf = new Map<string, string>();
  for (const row of listed) {
    if (row?.connected !== true || !runsByItself(row.decidedBy) || !isBillingPhrase(row.billing)) {
      continue;
    }
    const id = providerOrderKey(row.provider);
    bills.set(id, (bills.get(id) ?? false) || phraseCanBill(row.billing));
    nameOf.set(id, row.provider);
  }
  const canBill = (id: string) => bills.get(providerOrderKey(id));
  const canonAhead = billingRowsPutAhead({
    before: providersRanked(bills, current.map(providerOrderKey)),
    after: providersRanked(bills, params.order.map(providerOrderKey)),
    canBill,
  });
  // The router matches the order to its connected ids as written, so it is handed the order as the tool writes it.
  const connected = connectedProviderIds([...nameOf.values()]);
  const routerAhead = billingRowsPutAhead({
    before: orderConnectedProviders(connected, current),
    after: orderConnectedProviders(connected, params.order),
    canBill,
  });
  const ahead = [...new Set([...canonAhead, ...routerAhead.map(providerOrderKey)])];
  const first = ahead[0];
  if (!first) {
    return undefined;
  }
  const label = namesLabel(ahead.map((id) => providerDisplayName(nameOf.get(id) ?? id)));
  const what = `This puts ${label}, which bills per use, ahead of the providers in the operator's plan in the provider order. That changes what bills first, so the operator approves it on a card`;
  if (!params.reason) {
    return err("reason_required", `${what}. Pass reason: one sentence they read on it. Nothing was written or asked.`);
  }
  const { defaultAgentId, sessionAgentId } = resolveSessionAgentIds({
    config: loadConfig(),
    sessionKey: params.sessionKey,
  });
  const requesterId = sessionAgentId || defaultAgentId;
  const provider = nameOf.get(first) ?? first;
  const accountKind = accountKindServed(provider);
  const asked = await askForAccess({
    requesterId,
    change: {
      kind: "model-default",
      setting: PROVIDER_ORDER_SETTING,
      provider,
      model: provider,
      label,
      ...(accountKind ? { accountKind } : {}),
      order: params.order,
    },
    reason: params.reason,
    sessionKey: params.sessionKey,
    operatorDeviceTurn: params.operatorDeviceTurn ?? { sessionKey: params.sessionKey, agentId: requesterId },
  });
  if (!asked.ok) {
    return err("operator_only", `${what}. ${asked.message}`);
  }
  return ok({
    applied: false,
    pending: true,
    providerOrder: params.order,
    aheadOfPlan: ahead.map((id) => nameOf.get(id) ?? id),
    requestId: asked.requestId,
    question: asked.question,
    ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
    note: `${asked.message} Approving writes this provider order.`,
  });
}

/**
 * The rows a route an agent writes would run outside routing, through the one gate (agents/agent-model-choice.ts):
 * the rows it chooses on purpose (`pinned`: every row of this chat's own route, the first of an agent's or a rule's)
 * that the rule does not let run by themselves. With the switch off, refused; with every such row named by the
 * operator's recorded instruction, `told`; else a pin's waiting yes lets it through, or the chat-route card asks,
 * whose approval writes the chain as the operator's confirmed choice. Every answer that lands on such a row carries
 * the billing warning.
 */
/**
 * The entries of a chain the operator keeps out of automatic use for chat, by position, each read as the router reads
 * a chain entry (an alias, a bare id, a level or an account on it), so no spelling of such a row passes unseen.
 */
function outsideRoutingEntries(models: readonly string[]): Array<{ index: number; key: string }> {
  const cfg = loadConfig();
  const judge = readChatRowJudge();
  const aliasIndex = buildModelAliasIndex({ cfg });
  return models.flatMap((entry, index) => {
    const bare = splitTrailingAuthProfile(splitTrailingThinkingLevel(entry).ref).model;
    const ref = resolveModelRefFromString({ raw: bare, cfg, aliasIndex })?.ref;
    return ref && !judge(ref).routable ? [{ index, key: modelKey(ref.provider, ref.model) }] : [];
  });
}

async function gateRouteOutsideRouting(params: {
  action: string;
  params: Record<string, unknown>;
  pinned: string[];
  sessionKey: string;
  reason: string;
  operatorDeviceTurn?: OperatorDeviceTurn;
}): Promise<
  | { answer: ReturnType<typeof ok> | ReturnType<typeof err> }
  | { chosen?: "told" | "confirmed"; outside?: string[]; warning?: string }
> {
  const cfg = loadConfig();
  const judge = readChatRowJudge();
  // Each entry read as the router reads a chain entry (an alias, a bare id, a level or an account on it), so no
  // spelling of a row outside routing passes as one the gate does not know.
  const aliasIndex = buildModelAliasIndex({ cfg });
  const outside: Array<{ key: string; provider: string; model: string }> = [];
  for (const entry of params.pinned) {
    const bare = splitTrailingAuthProfile(splitTrailingThinkingLevel(entry).ref).model;
    const ref = resolveModelRefFromString({ raw: bare, cfg, aliasIndex })?.ref;
    if (ref && !judge(ref).routable) {
      outside.push({ key: modelKey(ref.provider, ref.model), provider: ref.provider, model: ref.model });
    }
  }
  if (outside.length === 0) {
    return {};
  }
  const keys = outside.map((row) => row.key);
  const subject = keys.join(", ");
  // Check unified availability verdicts first so switched-off in-plan models return truthful
  // `disabled_model_for_kind` with `canBill: false`, NEVER "may bill per use" (D-1203; 02 §3).
  const availVerdicts = outside.map((row) =>
    evaluateAvailability({
      kind: "chat",
      modelRef: { provider: row.provider, model: row.model },
      caller: "agent",
    }),
  );
  const hardDisabled = availVerdicts.find(
    (verdict) =>
      !verdict.enabled &&
      (verdict.reason === "disabled_model_for_kind" ||
        verdict.reason === "disabled_provider" ||
        verdict.reason === "disabled_capability_for_pool"),
  );
  if (hardDisabled) {
    const disabledCode =
      hardDisabled.reason === "disabled_provider"
        ? "disabled_provider"
        : hardDisabled.reason === "disabled_capability_for_pool"
          ? "disabled_capability_for_pool"
          : "disabled_model_for_kind";
    return {
      answer: err(disabledCode, hardDisabled.explanation, {
        reason: hardDisabled.reason,
        canBill: hardDisabled.canBill,
      }),
    };
  }
  // As the card says it: no bill only when every row is known to add none.
  const rowsCanBill = new Set(outside.map((row) => knownCanBill("chat", row)));
  const anyCanBill = rowsCanBill.has(true) ? true : rowsCanBill.has(undefined) ? undefined : false;
  const primaryReason = availVerdicts[0]?.reason;
  const instruction = typeof params.params.instruction === "string" ? params.params.instruction : undefined;
  const choices = await Promise.all(
    outside.map((row) =>
      resolveAgentModelChoice({
        provider: row.provider,
        model: row.model,
        routable: false,
        caller: { runId: params.operatorDeviceTurn?.runId ?? undefined, sessionKey: params.sessionKey, cfg },
        instruction,
      }),
    ),
  );
  if (choices.some((choice) => choice.outcome === "refused")) {
    return {
      answer: err("outside_routing_off", outsideRoutingSwitchOffRefusal(subject, { canBill: anyCanBill }), {
        ...(primaryReason ? { reason: primaryReason } : {}),
        ...(anyCanBill !== undefined ? { canBill: anyCanBill } : {}),
      }),
    };
  }
  const toldBy = choices.every((choice) => choice.outcome === "told") ? choices[0]?.toldBy : undefined;
  const warning = outsideRoutingWarning({
    subject,
    agentsMayAsk: true,
    ...(toldBy ? { toldBy } : {}),
    ...(anyCanBill !== undefined ? { canBill: anyCanBill } : {}),
  });
  if (toldBy) {
    return { chosen: "told", outside: keys, warning };
  }
  // A pin's yes the operator already gave on a card (models action ask_pin) is their confirmed choice of that row.
  if (keys.every((key) => hasModelPinGrant(key))) {
    for (const key of keys) {
      redeemModelPinGrant(key);
    }
    return { chosen: "confirmed", outside: keys, warning };
  }
  const models = parseModels(params.params) ?? [];
  const target =
    params.action === "set_chat"
      ? `chat:${params.sessionKey}`
      : params.action === "set_agent"
        ? `agent:${typeof params.params.agentId === "string" ? params.params.agentId.trim() : ""}`
        : `rule:${typeof params.params.ruleId === "string" ? params.params.ruleId.trim() : ""}`;
  const { defaultAgentId, sessionAgentId } = resolveSessionAgentIds({ config: cfg, sessionKey: params.sessionKey });
  const requesterId = sessionAgentId || defaultAgentId;
  const first = outside[0];
  const accountKind = accountKindServed(first.provider);
  const asked = await askForAccess({
    requesterId,
    change: {
      kind: "model-default",
      setting: CHAT_ROUTE_SETTING,
      provider: first.provider,
      model: first.model,
      label: subject.length > 120 ? `${subject.slice(0, 117)}...` : subject,
      ...(accountKind ? { accountKind } : {}),
      route: { target, models },
      outsideRouting: keys,
      ...(anyCanBill === false ? { cannotBill: true as const } : {}),
    },
    reason: params.reason || `route ${describeChatRouteTarget(target)} through ${subject}`,
    sessionKey: params.sessionKey,
    operatorDeviceTurn: params.operatorDeviceTurn ?? { sessionKey: params.sessionKey, agentId: requesterId },
  });
  if (!asked.ok) {
    return { answer: err("operator_only", asked.message, { warning }) };
  }
  const notCounted = instructionNotCountedNote(
    instruction ? choices.find((choice) => choice.notTold)?.notTold : undefined,
  );
  return {
    answer: ok({
      applied: false,
      pending: true,
      route: target,
      chain: models,
      outsideRouting: keys,
      requestId: asked.requestId,
      question: asked.question,
      ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
      warning,
      note: [`${asked.message} Approving writes this chain as the operator's choice.`, notCounted]
        .filter(Boolean)
        .join(" "),
    }),
  };
}

/** What a set_* result says about an Auto pick. */
function autoRouteNote(models: readonly string[] | undefined): string {
  return `This route is an Auto pick: a chat it serves with no pinned model asks the decision model once, from its first message, for its model and effort, ${models && models.length > 0 ? "among the listed models, which serve it until then" : "among every model used automatically for chat, while the routing below it serves it until then"}, and pins the answer as Auto's choice. Auto chooses only among models used automatically for chat. It needs a decision model connected and such a model; without them it does not start, and the chat runs on routing's own answer.`;
}

/** A level at which the rule lets a row run by itself, as `models.list` names it. */
function runsByItself(level: DecidingLevel | undefined): boolean {
  return level === "nothing" || level === "allowed";
}

/**
 * An Auto pick as Auto may hold it: only what the rule lets run by itself (Frank, 2026-11-14: Auto "ONLY works with
 * routable stuff, and it should not even start or be an option if there are no routable accounts or models"). A
 * listed model that `models.list` does not say runs by itself (its account kept out of chat, blocked by the operator,
 * switched off, or not a row it knows) is skipped, never asked about on a card; an Auto pick of every model is
 * refused while there is none.
 */
async function routableAutoTarget(
  target: RouteTarget,
): Promise<{ target: RouteTarget; skipped: string[] } | { error: string }> {
  if (!("auto" in target)) {
    return { target, skipped: [] };
  }
  if (!target.models || target.models.length === 0) {
    return autoHasRoutableChoice(loadConfig())
      ? { target, skipped: [] }
      : {
          error:
            "Auto chooses only among chat models used automatically, and none is now: every account or model is kept out of automatic use, or nothing is connected. Nothing was written.",
        };
  }
  const listed = await withLoopbackGateway(async (client) => {
    const list = await client.request<{ models?: BillingRow[] }>("models.list", {});
    return Array.isArray(list?.models) ? list.models : [];
  });
  const levels = new Map<string, DecidingLevel | undefined>();
  for (const row of listed) {
    if (typeof row?.provider === "string" && typeof row.id === "string") {
      levels.set(modelKey(row.provider, row.id).toLowerCase(), row.decidedBy);
    }
  }
  const cfg = loadConfig();
  const keyOf = (entry: string): string => {
    const bare = splitTrailingAuthProfile(splitTrailingThinkingLevel(entry).ref).model;
    const ref = parseModelRef(bare, undefined, cfg);
    return (ref ? modelKey(ref.provider, ref.model) : bare).toLowerCase();
  };
  const kept: string[] = [];
  const skipped: string[] = [];
  for (const entry of target.models) {
    const key = keyOf(entry);
    if (runsByItself(levels.get(key))) {
      kept.push(entry);
    } else {
      skipped.push(entry);
    }
  }
  if (kept.length === 0) {
    return {
      error: `Auto chooses only among models used automatically for chat, and none of ${target.models.join(", ")} is (its account is kept out of chat, the operator blocked or switched it off, or it is not a model this instance offers). Nothing was written. List models used automatically, or give auto with no models to let Auto choose among every one that is.`,
    };
  }
  return { target: { auto: true, models: kept }, skipped };
}

/** What a set_* result adds about the listed models an Auto pick skipped. */
function autoSkippedNote(skipped: readonly string[]): Record<string, unknown> {
  return skipped.length > 0
    ? {
        skipped,
        skippedNote: `Left out of the Auto pick, since Auto chooses only among models used automatically for chat: ${skipped.join(", ")}.`,
      }
    : {};
}

/** What a set_* result says about a need route. */
function needRouteNote(need: RankedModelNeed): string {
  return `This route follows the catalogue's ${need} pick among the connected providers (the operator's modelPicks.${need} first), resolved on every call, so it names no model. Simulate with need:'${need}' to see today's answer.`;
}

/**
 * The entries whose level the model cannot express, and what each will run
 * at instead. Deterministic and catalogue-local (the curated effort surface),
 * so it is returned even when the loopback catalogue read below fails.
 */
export function chainEffortWarnings(models: string[]): string[] {
  const warnings: string[] = [];
  for (const raw of models) {
    const entry = splitTrailingThinkingLevel(raw);
    if (!entry.thinking) {
      continue;
    }
    const bareRef = splitTrailingAuthProfile(entry.ref).model;
    const ref = parseModelRef(bareRef);
    if (!ref) {
      continue;
    }
    // The same clamp the attempt applies (auto-reply/thinking.ts), so the
    // warning names exactly what will run.
    const reconciled = reconcileThinkLevel({ level: entry.thinking, provider: ref.provider, model: ref.model });
    if (!reconciled.changed) {
      continue;
    }
    warnings.push(
      `EFFORT WARNING: ${entry.ref} cannot express '${entry.thinking}' (its levels: ${reconciled.allowed.join(", ")}); ` +
        `it will run at '${reconciled.level}'. Write a level from its list, or omit the brackets for the default.`,
    );
  }
  return warnings;
}

/**
 * Warnings for a chain being written. Two checks, both best-effort (a
 * catalogue read failure never blocks the write):
 *  - NON-AGENTIC models (curated `capabilities.agentic === "limited"`)
 *    cannot reliably drive tool-using agent loops;
 *  - PER-TOKEN BILLED models (not subscription-served) cost real money per
 *    message -- routed work should stay on subscription models unless the
 *    operator explicitly confirmed otherwise.
 */
async function chainWarnings(models: string[]): Promise<string | undefined> {
  if (models.length === 0) {
    return undefined;
  }
  const warnings: string[] = [...chainEffortWarnings(models)];
  if (models.length === 1) {
    warnings.push(
      "FAILOVER WARNING: This route has one model, so it has no automatic model failover. " +
        "No other model chain is appended automatically. If this model reaches a quota or fails, " +
        "the turn ends; add another subscription model to this chain if that is not intentional.",
    );
  }
  try {
    const catalog = await withLoopbackGateway(async (client) => {
      const payload = await client.request<{
        models?: Array<{ id: string; provider: string; capabilities?: Record<string, string> }>;
      }>("models.list", {});
      return Array.isArray(payload?.models) ? payload.models : [];
    });
    const resolve = (ref: string) => {
      const bare = splitTrailingAuthProfile(splitTrailingThinkingLevel(ref).ref).model;
      return catalog.find((c) => `${c.provider}/${c.id}` === bare || c.id === bare);
    };
    const nonAgentic = models.filter((ref) => {
      const m = resolve(ref);
      return m?.capabilities?.agentic === "limited" || m?.capabilities?.agentic === "unsupported";
    });
    if (nonAgentic.length > 0) {
      warnings.push(
        `WARNING: ${nonAgentic.join(", ")} ${nonAgentic.length === 1 ? "is" : "are"} NOT agentic ` +
          "(specialised or weak with tools/reasoning). Runs routed here may fail to drive tools " +
          "or multi-step work. Keep non-agentic models for narrow, single-shot routes; confirm " +
          "with the operator before using this chain for agents, jobs, or flows.",
      );
    }

    // Billing: a chain that leaves subscription/free coverage costs real per-token
    // dollars on every message. Only warn when the instance actually HAS
    // subscription-served models to use instead.
    const paid = models.filter((ref) => {
      const m = resolve(ref);
      return m ? phraseCanBill(billingPhraseServingKind(m.provider.toLowerCase(), "chat", m.id)) : false;
    });
    const subscriptionAvailable = catalog.some((c) => isSubscriptionServed(c.provider.toLowerCase()));
    if (paid.length > 0 && subscriptionAvailable) {
      warnings.push(
        `BILLING WARNING: ${paid.join(", ")} ${paid.length === 1 ? "is" : "are"} per-token API ` +
          "billed (NOT covered by a subscription), so every message routed here costs real money " +
          "while subscription models are available on this instance. Do not use this route unless " +
          "no subscription model fits the need or the operator has explicitly confirmed the cost.",
      );
    }
  } catch {
    // Catalogue-dependent warnings are best-effort. The chain-shape warning
    // above is deterministic and must still be returned when catalogue lookup
    // is unavailable.
  }
  return warnings.length > 0 ? warnings.join("\n") : undefined;
}

/** The params of `routing` that carry account ids: pool account/sign-in lists, and a chain entry's pinned account. */
const ROUTING_PROFILE_ID_PARAMS = {
  list: ["harnessSignInRefs", "accountOrder"],
  modelRefs: ["entry"],
  modelRefLists: ["models"],
} as const;

export function createRoutingTool(registrationCtx?: {
  sessionKey?: string;
  runId?: string;
  senderIsOwner?: boolean;
  /** The run's own facts, so a card is raised only from the operator's own chats (as the models tool raises one). */
  operatorDeviceTurn?: OperatorDeviceTurn;
  /** The caller's exec runs in a sandbox: it reads account ids that may name the person as stand-ins. */
  sandboxed?: boolean;
}) {
  const registrationSessionKey = typeof registrationCtx?.sessionKey === "string" ? registrationCtx.sessionKey : "";
  const registrationRunId = typeof registrationCtx?.runId === "string" ? registrationCtx.runId : undefined;
  const tool = {
    name: "routing",
    label: "Model routing (rules / chains / simulate)",
    description:
      "The Model Router: manages ordered fallback chains and rules matching `agent`, `surface`, `voice`, `task`, `job`, `flow`, `channel`, and `scope` (first match wins; default chain is not inherited; changes apply from the next message). Load the `config-routing` skill for precedence, billing-order cards, outside-routing rules, and recipes. Actions: `get` (default) reads the full routing table and diagnostics. `simulate` previews the chain, pool, billing, passed-over rows, and harness eligibility for a context. `eligible_harnesses` explains which harnesses can or cannot run an optional `entry` for an agent, project, or pool without launching or spending. `set_default`, `set_agent`, `set_rule` (by `ruleId`, `when`, `models` or `need`, optional `role` and `position`; or `ruleId` + `position` alone to reorder), and `set_chat` write routes (empty `models` clears; pass `need: 'fast'` or `'cheap'` instead of `models` to route by need). `remove_rule` deletes by `ruleId` or `ruleIds` (prefer `ruleIds` for batches). `set_provider_order` sets operator provider priority. `agents_may_ask` (`on: false`) turns off the outside-routing switch (only the operator turns it on). `set_auto_note` sets operator guidance for Auto when asked. `profiles`, `set_profile`, `remove_profile`, and `assign_profile` manage harness and agent routing profiles (a profile never adds accounts outside `harness_pools`). `pools`, `project_resources` (what a project can use: effective pool, permitted harnesses, models, machines, sign-ins, quota, capacity), `create_pool`, `update_pool`, `delete_pool`, `assign_pool` (`scope: 'session' | 'agent' | 'project'`; pass `poolId: null` on `scope: 'agent'` to unassign), `check_pool_capability`, `set_pool_placement`, `set_pool_harness_sign_ins`, and `set_pool_allowed_harnesses` inspect and configure account pools (pool create/update/delete, agent/project assignments and unassign, placement, harness sign-in refs, allowed harnesses, and cross-payer session assignments raise an operator confirmation card). `set_placement_stop` (`stopPercentLeft`: 0-50, or null for the default 3) asks the operator on a card to change how much is left on an account when it takes no new session, for every pool. Chain format and safety stops: entries are `provider/model-id` with optional `[level]`, `[harness=<id>]`, or `[level,harness=<id>]` (check `models(action=levels)` first; omitting harness means Auto). Putting a pay-per-use model or provider ahead of plan rows asks the operator on an approval card (`reason` required, even for main). Never put an outside-routing model on a route without the operator's recorded instruction (`instruction`) or approval card.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "get",
            "simulate",
            "eligible_harnesses",
            "set_default",
            "set_agent",
            "set_rule",
            "remove_rule",
            "set_provider_order",
            "set_auto_note",
            "set_chat",
            "agents_may_ask",
            ...ROUTING_PROFILE_ACTIONS,
            ...ROUTING_POOL_ACTIONS,
          ],
          description: "What to do. Defaults to 'get'.",
        },
        entry: {
          type: "string",
          description:
            "eligible_harnesses / simulate (optional): chain entry to check harness compatibility for (e.g. 'anthropic/claude-sonnet-4-5[high,harness=claude]').",
        },
        profile: {
          type: ["string", "null"],
          description:
            "set_profile / remove_profile / assign_profile: a routing profile's id (lower case letters, digits and dashes; profiles lists them). assign_profile: null for none, which for a harness agent is its harness's own built-in profile.",
        },
        poolId: {
          type: ["string", "null"],
          description:
            "update_pool / delete_pool / assign_pool / check_pool_capability / set_pool_placement / set_pool_harness_sign_ins / set_pool_allowed_harnesses: target account pool id (e.g. 'default', 'studio'). For scope='project', sets the project's defaultPoolId (pass null to clear it: chats then use the first allowed pool, or the Default Pool when there is no list). For scope='agent', pass null to unassign the agent's pool. Crossing outside the project's allowedPools raises an operator confirmation card.",
        },
        name: {
          type: "string",
          description: "create_pool / update_pool: human display name for the account pool (up to 120 characters).",
        },
        accountOrder: {
          type: "array",
          items: { type: "string" },
          description:
            "create_pool / update_pool: ordered account profile IDs in the pool (cannot remove an account from its last pool).",
        },
        disabledKinds: {
          type: ["object", "null"],
          description:
            "create_pool / update_pool: optional map of routing kinds disabled in this pool (e.g. { 'image-generation': true }); null clears on update_pool.",
        },
        strategy: {
          type: "object",
          description:
            "create_pool / update_pool: model-selection strategy ({ kind: 'inherit' }, { kind: 'profile', profileId }, or { kind: 'auto', models? }).",
        },
        placement: {
          type: ["string", "null"],
          description:
            "create_pool / update_pool / set_pool_placement: per-pool account placement strategy ('spread', 'fill', 'reserve', or 'soonest-refill' — Soonest refill first, set per pool: new work goes to the account whose weekly or monthly window refills soonest, skipping accounts at or near their 5-hour limit.), or 'inherit'/null to follow the install-wide setting.",
        },
        harnessSignInRefs: {
          type: ["array", "null"],
          items: { type: "string" },
          description:
            "set_pool_harness_sign_ins only: ordered machine sign-in account ids (<provider>:<nodeId>[~<home>]), [] to leave the pool with no sign-ins, or null (same when the pool already has a list; changes nothing if it never had one; never disconnects any computer).",
        },
        allowedHarnesses: {
          type: ["array", "null"],
          items: { type: "string" },
          description: `set_pool_allowed_harnesses only: exact non-empty list of permitted harness ids (${POOL_HARNESS_IDS.map((id) => `'${id}'`).join(", ")}), or null for all compatible.`,
        },
        stopPercentLeft: {
          type: ["integer", "null"],
          description:
            "set_placement_stop only: percent left (0-50) at which an account takes no new session (0 uses each account to its limit), or null for the default (3). A Claude Pro keeps its own 75% stop.",
        },
        projectId: {
          type: "string",
          description:
            "pools / assign_pool (scope='project') / simulate: target project id or exact name. Defaults to the current chat's project for pools/assign_pool; for simulate, omit to derive from a single-project agentId.",
        },
        allowedPools: {
          type: ["array", "null"],
          items: { type: "string" },
          description:
            "assign_pool (scope='project'): pool ids the project's agents may use without confirmation (pass null or [] to clear the list: only the project's default pool is then allowed, or the Default Pool when it has none).",
        },
        kind: {
          type: "string",
          description: "check_pool_capability: routing kind (e.g. 'chat', 'image-generation', 'pdf-reading').",
        },
        modelRef: {
          type: "string",
          description: "check_pool_capability: model reference as 'provider/model-id'.",
        },
        coversChildren: {
          type: "boolean",
          description:
            "assign_pool: when crossing outside project allowedPools, whether operator approval covers this task and its delegated children (default true).",
        },
        label: {
          type: "string",
          description:
            "set_profile only: the profile's name, as the pages show it. A built-in profile keeps its harness's name.",
        },
        models: {
          type: "array",
          items: { type: "string" },
          description:
            "set_* only: complete ordered chain, primary first (for example ['<provider>/<model-id>[high,harness=claude]', '<provider>/<other-model-id>']). Omit brackets for default effort and Auto harness; empty list clears the route.",
        },
        on: {
          type: "boolean",
          description:
            "agents_may_ask only: false turns off the operator's switch letting agents ask to use models outside routing. Only the operator turns it on; on=true is refused.",
        },
        instruction: {
          type: "string",
          description: `set_chat, set_agent, set_rule, for a model outside routing: ${OUTSIDE_ROUTING_INSTRUCTION_PARAM}`,
        },
        auto: {
          type: "boolean",
          description:
            "set_default / set_agent / set_rule: make the route an Auto pick (only when the operator asks for it): a chat it serves with no pinned model asks the decision model once, from its first message, for its model and effort, and pins the answer. models, when given, narrow the choice and serve until then; Auto chooses only among models used automatically for chat, so a listed model whose account is kept out of chat, or that the operator blocked or switched off, is left out (the answer names it), and a list of none of those is refused. Needs a decision model connected and a chat model used automatically.",
        },
        need: {
          type: "string",
          enum: ["fast", "cheap"],
          description:
            "set_default / set_agent / set_rule / set_chat: route by need instead of models (pass one or the other): the catalogue's pick for it on the job's own account, resolved on every call. simulate: the need of the job being simulated.",
        },
        agentId: {
          type: "string",
          description: "set_agent: target agent. simulate: agent in the simulated context.",
        },
        ruleId: {
          type: "string",
          description:
            "set_rule / remove_rule: the rule's stable id. set_rule with an existing id replaces that rule; a new id appends.",
        },
        ruleIds: {
          type: "array",
          items: { type: "string" },
          description:
            "remove_rule only: remove several rules in ONE write. Always prefer this over parallel single-id calls.",
        },
        reason: {
          type: "string",
          description:
            "set_default / set_agent / set_rule / set_provider_order: why, in one sentence the operator reads on the approval card, when the chain puts a model that bills per use ahead of the models in their plan, or the order a provider that bills per use ahead of the providers in it.",
        },
        note: {
          type: "string",
          description: `set_auto_note only: the operator's guidance for Auto in their own words, up to ${AUTO_NOTE_MAX_CHARS} characters (e.g. 'Prefer Claude; keep code on Opus'). Empty clears it.`,
        },
        providers: {
          type: "array",
          items: { type: "string" },
          description:
            "set_provider_order only: provider ids in priority order (e.g. ['anthropic', 'xai', 'cloud-ollama']). Drives the implicit default ('first provider, first model') and the Accounts page order. Unlisted connected providers follow in their existing order; empty list clears the ordering.",
        },
        when: {
          type: "array",
          items: {
            type: "object",
            properties: {
              provider: {
                type: "string",
                description:
                  "Condition kind: agent, surface, voice, task, job, flow, channel, project, pool, or scope.",
              },
              op: { type: "string", description: "eq (default), in, or matches (regex)." },
              value: {
                description: "String for eq/matches; array of strings for in.",
              },
            },
            required: ["provider", "value"],
          },
          description: "set_rule only: the rule's conditions, AND-chained (every condition must match).",
        },
        role: {
          type: "string",
          description: "set_rule only: optional role the route serves (e.g. coding, passthrough).",
        },
        position: {
          type: "number",
          description:
            "set_rule only: 0-based position in the rules table (first match wins). Pass ruleId + position alone to reorder an existing rule without changing its conditions or chain; omit to keep an existing rule's position or append a new one.",
        },
        onLimit: {
          type: "string",
          enum: [...ROUTING_ON_LIMIT],
          description:
            "set_rule (on a rule for scope harness:<name>) and set_profile: what a coding harness does when the account it is on reaches its usage limit. 'fallover' (the default) moves to the next account of the provider; 'wait' stays on the account and waits for its reset. Omit to keep the current choice.",
        },
        surface: { type: "string", description: "simulate only." },
        taskKind: { type: "string", description: "simulate only (job/flow/run)." },
        jobId: { type: "string", description: "simulate only." },
        flowId: { type: "string", description: "simulate only." },
        channel: { type: "string", description: "simulate only (message channel id)." },
        scope: {
          type: "string",
          description:
            "simulate: run scope (e.g. reasoning, coding, auto-title, test, aa, subagent, or flow-runtime). assign_pool: 'session' (default), 'agent', or 'project'.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>, ctx?: { sessionKey?: unknown; runId?: unknown }) {
      const sessionKey = (typeof ctx?.sessionKey === "string" && ctx.sessionKey) || registrationSessionKey;
      const runId =
        (typeof ctx?.runId === "string" && ctx.runId.trim() ? ctx.runId.trim() : undefined) ?? registrationRunId;
      const action = typeof params.action === "string" ? params.action : "get";
      const operatorDeviceTurn =
        registrationCtx?.operatorDeviceTurn || runId
          ? {
              ...registrationCtx?.operatorDeviceTurn,
              ...(runId && !registrationCtx?.operatorDeviceTurn?.runId ? { runId } : {}),
            }
          : undefined;
      const routingHarnessWriteDenial = () =>
        resolveRoutingWriteDenial({
          sessionKey,
          runId,
          operatorDeviceTurn: registrationCtx?.operatorDeviceTurn,
        });
      if (isRoutingPoolAction(action)) {
        return await runRoutingPoolAction(action, params, {
          ...(sessionKey ? { sessionKey } : {}),
          ...(runId ? { runId } : {}),
          ...(registrationCtx?.senderIsOwner !== undefined ? { senderIsOwner: registrationCtx.senderIsOwner } : {}),
          ...(operatorDeviceTurn ? { operatorDeviceTurn } : {}),
          ...(registrationCtx?.sandboxed === true ? { sandboxed: true } : {}),
        });
      }
      if (isRoutingProfileAction(action)) {
        if (action !== "profiles") {
          const denial = routingHarnessWriteDenial();
          if (denial) {
            return err(
              "operator_only",
              `Refused: routing profiles can only be changed from an operator or inside agent turn, and ${describeOperatorDeviceDenial(denial)}. Nothing was changed.`,
            );
          }
        }
        return await runRoutingProfileAction(action, params, {
          billingAhead: async (models, against) =>
            (
              await billingPutAhead(
                "target" in against ? against.target : "default",
                normalizeChainEntries(models),
                "replaces" in against ? against.replaces : undefined,
              )
            ).ahead.map((row) => `${row.provider}/${row.id}`),
          outsideRouting: (models) => outsideRoutingEntries(models),
          pinGate: HARNESS_PIN_GATE,
          withLock: withTableLock,
          sessionKey,
          ...(runId ? { runId } : {}),
          ...(operatorDeviceTurn ? { operatorDeviceTurn } : {}),
        });
      }
      const askContext = {
        sessionKey,
        reason: typeof params.reason === "string" ? params.reason.trim() : "",
        operatorDeviceTurn: registrationCtx?.operatorDeviceTurn,
      };
      try {
        if (
          (action === "set_default" || action === "set_agent" || action === "set_rule" || action === "set_chat") &&
          (chainHasHarnessPreference(parseModels(params)) ||
            (action === "set_rule" && whenTargetsHarnessScope(params.when)))
        ) {
          const denial = routingHarnessWriteDenial();
          if (denial) {
            return err(
              "operator_only",
              `Refused: routing harness preferences can only be changed from an operator or inside agent turn, and ${describeOperatorDeviceDenial(denial)}. Nothing was changed.`,
            );
          }
        }
        if (action === "set_default" || action === "set_agent" || action === "set_rule" || action === "remove_rule") {
          const denial = routingHarnessWriteDenial();
          if (denial) {
            const currentTable = await getTable();
            if (tableHasHarnessRule(currentTable)) {
              return err(
                "operator_only",
                `Refused: changing routing rules while the table contains harness routing can only be done from an operator or inside agent turn, and ${describeOperatorDeviceDenial(denial)}. Nothing was changed.`,
              );
            }
            if (action === "set_default" && currentTable.default && "list" in currentTable.default) {
              return err(
                "operator_only",
                `Refused: changing a default route backed by a named routing profile can only be done from an operator or inside agent turn, and ${describeOperatorDeviceDenial(denial)}. Nothing was changed.`,
              );
            }
          }
        }
        // An account only a person may pick is not an agent's to name in a route, whatever yes its model has. Asked
        // before any card or yes, as the write asks it (`table-commit.ts`): only what the route runs now may stay.
        const written = action.startsWith("set_") ? (parseModels(params) ?? []) : [];
        if (written.some((entry) => accountNamingRef(entry))) {
          const known =
            action === "set_chat" ? [] : routeRunsNow((await getTable()) as ModelRoutingConfig, action, params);
          const refused = newAccountNameRefusal(written, known, agentNamedAccountRefusal);
          if (refused) {
            return err("operator_only", `${refused} Nothing was written.`);
          }
        }
        // An agent's route is a pin by another door: the first model of a rule,
        // of an agent's route and every model of this chat's own route are
        // choices on purpose, so one outside routing goes through the one gate
        // (agents/agent-model-choice.ts, canon/agent-model-choice.ts): refused
        // while the operator has not let agents ask; with their recorded
        // instruction naming it, written as their choice; otherwise asked on a
        // card, unless a pin's yes is waiting (models action ask_pin). The
        // fallbacks of a rule and the default chain are routing's own choices,
        // which never run a model outside routing.
        const pinned =
          action === "set_chat"
            ? (parseModels(params) ?? [])
            : action === "set_agent" || action === "set_rule"
              ? (parseModels(params) ?? []).slice(0, 1)
              : [];
        const gated = pinned.length > 0 ? await gateRouteOutsideRouting({ ...askContext, action, params, pinned }) : {};
        if ("answer" in gated) {
          return gated.answer;
        }
        const withOutsideWarning = <T extends Record<string, unknown>>(result: T): T =>
          gated.warning ? { ...result, warning: [gated.warning, result.warning].filter(Boolean).join(" ") } : result;
        const chosen = "chosen" in gated ? gated.chosen : undefined;
        if (chosen && action === "set_chat") {
          // Written as the operator's choice (their instruction names it, or their yes waited for it), so its first
          // row runs as a pin does.
          const models = parseModels(params) ?? [];
          await setSessionRoute(sessionKey, { models }, chosen);
          return withOutsideWarning(
            ok({ sessionKey, chain: models, note: "This chat now uses its own chain, as the operator chose." }),
          );
        }
        // The rows outside routing the operator chose for an agent's or a rule's chain: allowed, so routing runs them,
        // once the chain is written.
        const allowChosenRows = () => {
          for (const row of chosen && "outside" in gated ? (gated.outside ?? []) : []) {
            setModelSwitch("chat", row, "always");
          }
        };
        const chosenRows = new Set(chosen && "outside" in gated ? (gated.outside ?? []) : []);
        switch (action) {
          case "get": {
            const { table, unavailable, diagnostics, roles, defaultRules } = await getRoutingState();
            return ok({
              table,
              diagnostics,
              defaultChain: listRefModels(table, table.default),
              providerOrder: table.providerOrder ?? [],
              unavailableModels: unavailable,
              roles,
              defaultRules,
              note: "Rules are checked top to bottom; the first match decides the chain. No match = default chain; no default = the implicit pick (first provider in providerOrder, first model). `unavailableModels` are skipped by automatic routing; a model_not_found entry can still be picked, while an operator_ignored or not_in_catalog one can't be picked for one of Arc's own chats. Use the models tool to ignore or unignore one. `roles` is the complete set a rule's `role` may take -- a role names a model CAPABILITY, never a condition value. `defaultRules` are the built-in background jobs (Fold, chat titles, file summaries: cheap; search ranking: fast), read-only; a rule whose conditions name a job's surface or scope overrides it, and `overriddenBy` names the one that does. Saving refuses only errors your write INTRODUCES, so pre-existing errors never block repairing them. Thinking: an entry written as `provider/model[level]` runs at that level when it answers; the chat's own level beats it, it beats the per-agent, per-model and global defaults, and the model clamps last.",
            });
          }
          case "eligible_harnesses": {
            const rpcParams: Record<string, unknown> = {};
            let previewProject: Parameters<typeof previewPoolNeedsOperator>[0]["project"];
            if (typeof params.entry === "string" && params.entry.trim()) {
              rpcParams.entry = params.entry.trim();
            }
            if (typeof params.agentId === "string" && params.agentId.trim()) {
              rpcParams.agentId = params.agentId.trim();
            }
            if (typeof params.projectId === "string" && params.projectId.trim()) {
              const lookup = lookupProjectByIdOrName(params.projectId);
              if (lookup.status === "ambiguous") {
                return err(
                  "ambiguous_project",
                  `Project name "${params.projectId.trim()}" is ambiguous; pass the project id instead.`,
                );
              }
              if (lookup.status === "not_found") {
                return err("not_found", `Project "${params.projectId.trim()}" does not exist.`);
              }
              previewProject = lookup.project;
              rpcParams.projectId = lookup.project.id;
            }
            if (typeof params.poolId === "string" && params.poolId.trim()) {
              rpcParams.poolId = params.poolId.trim().toLowerCase();
            }
            if (sessionKey) {
              rpcParams.requestedFrom = sessionKey;
            }
            if (runId) {
              rpcParams.requestedRunId = runId;
            }
            try {
              const answer = await withLoopbackGateway(async (client) =>
                client.request<EligibleHarnessesAnswer>("routing.eligibleHarnesses", rpcParams),
              );
              const needsOperator =
                typeof rpcParams.poolId === "string" &&
                previewPoolNeedsOperator({ poolId: rpcParams.poolId, sessionKey, project: previewProject });
              return ok({
                ...summarizeHarnessEligibility(answer ?? {}, registrationCtx?.sandboxed === true),
                ...(needsOperator
                  ? {
                      requiresConfirmation: true,
                      poolNote:
                        "This pool isn't among the project's allowed pools: using it asks the operator first (assign_pool).",
                    }
                  : {}),
                note: "Pure read-only eligibility check (no session launched and nothing spent). Each ineligible harness gives the exact reason it cannot run here.",
              });
            } catch (e) {
              const details =
                e && typeof e === "object" && "details" in e && e.details && typeof e.details === "object"
                  ? (e.details as Record<string, unknown>)
                  : undefined;
              const code = details?.reason === "operator_only" ? "operator_only" : "eligible_harnesses_failed";
              return err(code, e instanceof Error ? e.message : String(e));
            }
          }
          case "simulate": {
            const context: Record<string, unknown> = {};
            for (const key of ["agentId", "surface", "taskKind", "jobId", "flowId", "scope"]) {
              if (typeof params[key] === "string" && params[key]) {
                context[key] = params[key];
              }
            }
            if (typeof params.channel === "string" && params.channel) {
              context.messageChannel = params.channel;
            }
            if (typeof params.projectId === "string" && params.projectId.trim()) {
              const lookup = lookupProjectByIdOrName(params.projectId);
              if (lookup.status === "ambiguous") {
                return err(
                  "ambiguous_project",
                  `Project name "${params.projectId.trim()}" is ambiguous; pass the project id instead.`,
                );
              }
              if (lookup.status === "not_found") {
                return err("not_found", `Project "${params.projectId.trim()}" does not exist.`);
              }
              context.projectId = lookup.project.id;
            }
            if (context.surface === "voice") {
              context.voiceMode = true;
            }
            if (params.need !== undefined && params.need !== null && params.need !== "") {
              const need = typeof params.need === "string" ? params.need.trim().toLowerCase() : "";
              if (need !== "fast" && need !== "cheap") {
                return err("invalid_params", 'need is "fast" or "cheap".');
              }
              context.need = need;
            }
            const explicitEntry =
              typeof params.entry === "string" && params.entry.trim() ? params.entry.trim() : undefined;
            const { result, decisions, harnessEligibility } = await withLoopbackGateway(async (client) => {
              const simulated = await client.request<SimulateAnswer>("routing.test", { context });
              // Each chat row's level and phrase, as models.list answers them for the pages: asked, never derived.
              const listed = await client
                .request<{ models?: ListedChatRow[] }>("models.list", {})
                .catch(() => undefined);
              const simRoute = (simulated?.route ?? simulated) as SimulatedRoute | undefined;
              const rows = chainRows(simRoute);
              const candidateEntries: string[] = [];
              const addCandidate = (entry: string) => {
                if (entry && !candidateEntries.includes(entry) && candidateEntries.length < 5) {
                  candidateEntries.push(entry);
                }
              };
              if (explicitEntry) {
                addCandidate(explicitEntry);
              } else {
                if (rows[0]) {
                  addCandidate(rows[0]);
                }
                for (const fallback of rows.slice(1)) {
                  if (splitTrailingThinkingLevel(fallback).harness !== undefined) {
                    addCandidate(fallback);
                  }
                }
              }
              const poolIdForCheck =
                typeof simulated?.activePool?.id === "string" && simulated.activePool.id.trim()
                  ? simulated.activePool.id.trim()
                  : undefined;
              const eligibilityRows: Array<ReturnType<typeof summarizeHarnessEligibility>> = [];
              for (const entry of candidateEntries) {
                const answer = await client
                  .request<EligibleHarnessesAnswer>("routing.eligibleHarnesses", {
                    entry,
                    ...(typeof context.agentId === "string" ? { agentId: context.agentId } : {}),
                    ...(typeof context.projectId === "string" ? { projectId: context.projectId } : {}),
                    ...(poolIdForCheck ? { poolId: poolIdForCheck } : {}),
                    ...(sessionKey ? { requestedFrom: sessionKey } : {}),
                    ...(runId ? { requestedRunId: runId } : {}),
                  })
                  .catch(() => undefined);
                if (answer && Array.isArray(answer.harnesses)) {
                  eligibilityRows.push(
                    summarizeHarnessEligibility({ entry, ...answer }, registrationCtx?.sandboxed === true),
                  );
                }
              }
              return {
                result: simulated,
                decisions: indexRowDecisions(listed?.models),
                harnessEligibility: eligibilityRows.length > 0 ? eligibilityRows : undefined,
              };
            });
            const route = (result?.route ?? result) as SimulatedRoute | undefined;
            return ok({
              route,
              // Each entry's effective thinking level, primary first, from the
              // same ladder every attempt runs with no chat-level input.
              effort: result?.effort,
              // Each entry of the chain with how it bills and the level that decided its place.
              rows: chainRows(route).map((model) => ({ model, ...rowDecision(decisions, model) })),
              // Rows the router left out of the chain, each with its reason in
              // words: ignored by you, switched off, not connected, or kept out
              // of automatic use, with the level that kept it out.
              passedOver: (Array.isArray(result?.passedOver) ? result.passedOver : []).map((row) => {
                // The level is the router's own, named by its drop reason; how the row bills is models.list's.
                const level = row.reason ? DROP_REASON_LEVEL.get(row.reason) : undefined;
                if (!level) {
                  return row;
                }
                const billing = rowDecision(decisions, row.ref).billing;
                return {
                  ...row,
                  decidedBy: level,
                  decided: DECIDING_LEVEL_WORDS[level],
                  ...(billing ? { billing } : {}),
                };
              }),
              ...(result?.activePool !== undefined ? { activePool: result.activePool } : {}),
              ...(result?.sessionPool !== undefined ? { sessionPool: result.sessionPool } : {}),
              ...(result?.projectPoolPolicy !== undefined ? { projectPoolPolicy: result.projectPoolPolicy } : {}),
              ...(result?.chosenBy !== undefined ? { chosenBy: result.chosenBy } : {}),
              ...(result?.routeDecision !== undefined ? { routeDecision: result.routeDecision } : {}),
              ...(result?.needSource !== undefined ? { needSource: result.needSource } : {}),
              ...(result?.fellBack !== undefined ? { fellBack: result.fellBack } : {}),
              ...(result?.reason !== undefined ? { reason: result.reason } : {}),
              ...(harnessEligibility ? { harnessEligibility } : {}),
              note: "`rows` are the chain's models in order, each with how it bills (`billing`) and the level that decided its place (`decidedBy`, with `decided` in words). `passedOver` names what the router left out of this chain and why; one left out by the rule names the level that kept it out in `decidedBy`: off (switched off or ignored), account (its account is kept out of chat) or blocked (the operator blocked the model). A row kept out still serves when chosen on purpose. `effort` is the level each entry would run at: its own `[level]` where it carries one, else the defaults. A chat that sets its own level wins over every row. `activePool` and `harnessEligibility` (when present) preview which pool pays and which harnesses can or cannot run each entry without launching or spending.",
            });
          }
          case "set_default": {
            const parsed = parseRouteTarget(params, "set_default");
            if ("error" in parsed) {
              return err("invalid_params", parsed.error);
            }
            const auto = await routableAutoTarget(parsed);
            if ("error" in auto) {
              return err("model_not_routable", auto.error);
            }
            const target = auto.target;
            const use: ListRef =
              "need" in target
                ? { need: target.need }
                : "auto" in target
                  ? target.models
                    ? { auto: true, models: target.models }
                    : { auto: true }
                  : { models: target.models };
            if ("models" in use && !("auto" in use)) {
              const asked = await askBeforeBillingAhead({ ...askContext, target: "default", models: use.models });
              if (asked) {
                return asked;
              }
            }
            const outcome = await withTableLock(async () => {
              const table = await getTable();
              if (tableHasHarnessRule(table)) {
                const denial = routingHarnessWriteDenial();
                if (denial) {
                  return { kind: "denied" as const, reason: "harness" as const, denial };
                }
              }
              if (table.default && "list" in table.default) {
                const denial = routingHarnessWriteDenial();
                if (denial) {
                  return { kind: "denied" as const, reason: "profile" as const, denial };
                }
              }
              const diagnostics = await setTable(withRouteAt(table, "default", use));
              return { kind: "ok" as const, diagnostics };
            });
            if (outcome.kind === "denied") {
              return err(
                "operator_only",
                outcome.reason === "profile"
                  ? `Refused: changing a default route backed by a named routing profile can only be done from an operator or inside agent turn, and ${describeOperatorDeviceDenial(outcome.denial)}. Nothing was changed.`
                  : `Refused: changing routing rules while the table contains harness routing can only be done from an operator or inside agent turn, and ${describeOperatorDeviceDenial(outcome.denial)}. Nothing was changed.`,
              );
            }
            const { diagnostics } = outcome;
            if ("need" in target) {
              return ok({ defaultNeed: target.need, diagnostics, note: needRouteNote(target.need) });
            }
            if ("auto" in target) {
              return ok({
                defaultAuto: true,
                models: target.models ?? [],
                diagnostics,
                note: autoRouteNote(target.models),
                ...autoSkippedNote(auto.skipped),
              });
            }
            return ok({
              defaultChain: target.models,
              diagnostics,
              warning: await chainWarnings(target.models),
            });
          }
          case "set_agent": {
            const agentId = typeof params.agentId === "string" ? params.agentId.trim() : "";
            const parsed = parseRouteTarget(params, "set_agent");
            if (!agentId || "error" in parsed) {
              return err("invalid_params", "error" in parsed ? parsed.error : "set_agent needs agentId.");
            }
            const auto = await routableAutoTarget(parsed);
            if ("error" in auto) {
              return err("model_not_routable", auto.error);
            }
            const target = auto.target;
            const models = "models" in target ? (target.models ?? []) : [];
            const use: ListRef = "auto" in target ? target : "need" in target ? { need: target.need } : { models };
            if ("models" in use && !("auto" in use)) {
              // A row the operator chose (named, or said yes to) is theirs: the billing card asks only about the rest.
              const asked = await askBeforeBillingAhead({
                ...askContext,
                target: `agent:${agentId}`,
                models,
                exempt: chosenRows,
              });
              if (asked) {
                return asked;
              }
            }
            const outcome = await withTableLock(async () => {
              const table = await getTable();
              if (tableHasHarnessRule(table)) {
                const denial = routingHarnessWriteDenial();
                if (denial) {
                  return { kind: "denied" as const, denial };
                }
              }
              const diagnostics = await setTable(withRouteAt(table, `agent:${agentId}`, use));
              return { kind: "ok" as const, diagnostics };
            });
            if (outcome.kind === "denied") {
              return err(
                "operator_only",
                `Refused: changing routing rules while the table contains harness routing can only be done from an operator or inside agent turn, and ${describeOperatorDeviceDenial(outcome.denial)}. Nothing was changed.`,
              );
            }
            const { diagnostics } = outcome;
            allowChosenRows();
            if ("need" in target) {
              return ok({ agentId, need: target.need, diagnostics, note: needRouteNote(target.need) });
            }
            if ("auto" in target) {
              return ok({
                agentId,
                auto: true,
                models,
                diagnostics,
                note: autoRouteNote(target.models),
                ...autoSkippedNote(auto.skipped),
              });
            }
            return withOutsideWarning(
              ok({
                agentId,
                chain: models,
                diagnostics,
                warning: await chainWarnings(models),
              }),
            );
          }
          case "set_rule": {
            const ruleId = typeof params.ruleId === "string" ? params.ruleId.trim() : "";
            const isPureReorder =
              Boolean(ruleId) &&
              typeof params.position === "number" &&
              Number.isInteger(params.position) &&
              params.when === undefined &&
              params.models === undefined &&
              params.need === undefined &&
              params.auto === undefined &&
              params.role === undefined &&
              params.onLimit === undefined;
            if (isPureReorder) {
              const targetPos = params.position as number;
              const outcome = await withTableLock(async () => {
                const table = await getTable();
                if (tableHasHarnessRule(table)) {
                  const denial = routingHarnessWriteDenial();
                  if (denial) {
                    return { kind: "denied" as const, denial };
                  }
                }
                const rules = [...(table.rules ?? [])];
                const idx = rules.findIndex((rule) => rule.id === ruleId);
                if (idx < 0) {
                  return { kind: "not_found" as const };
                }
                const to = Math.max(0, Math.min(rules.length - 1, targetPos));
                if (to !== idx) {
                  rules.splice(to, 0, ...rules.splice(idx, 1));
                }
                const diagnostics = await setTable({ ...table, rules });
                return { kind: "ok" as const, diagnostics, finalPosition: rules.findIndex((r) => r.id === ruleId) };
              });
              if (outcome.kind === "not_found") {
                return err("not_found", `No rule with id "${ruleId}".`);
              }
              if (outcome.kind === "denied") {
                return err(
                  "operator_only",
                  `Refused: changing routing rules while the table contains harness routing can only be done from an operator or inside agent turn, and ${describeOperatorDeviceDenial(outcome.denial)}. Nothing was changed.`,
                );
              }
              return ok({
                ruleId,
                position: outcome.finalPosition,
                reordered: true,
                diagnostics: outcome.diagnostics,
                note: "Rule reordered; its conditions, chain, role and limit option were preserved.",
              });
            }
            const parsed = parseRouteTarget(params, "set_rule");
            if ("error" in parsed) {
              return err("invalid_params", parsed.error);
            }
            const auto = await routableAutoTarget(parsed);
            if ("error" in auto) {
              return err("model_not_routable", auto.error);
            }
            const target = auto.target;
            const models = "models" in target ? (target.models ?? []) : [];
            const when = Array.isArray(params.when)
              ? (params.when as RoutingRule["when"]).filter(
                  (c) => c && typeof c.provider === "string" && c.value !== undefined,
                )
              : [];
            if (!ruleId || ("models" in target && models.length === 0) || when.length === 0) {
              return err(
                "invalid_params",
                "set_rule needs ruleId, when: [{provider, value, op?}] (at least one condition), and a non-empty models chain, a need or auto.",
              );
            }
            if ("models" in target && !("auto" in target)) {
              // A row the operator chose (named, or said yes to) is theirs: the billing card asks only about the rest.
              const asked = await askBeforeBillingAhead({
                ...askContext,
                target: `rule:${ruleId}`,
                models,
                exempt: chosenRows,
              });
              if (asked) {
                return asked;
              }
            }
            const outcome = await withTableLock(async () => {
              const table = await getTable();
              if (tableHasHarnessRule(table)) {
                const denial = routingHarnessWriteDenial();
                if (denial) {
                  return { kind: "denied" as const, denial };
                }
              }
              const rules = [...(table.rules ?? [])];
              const idx = rules.findIndex((rule) => rule.id === ruleId);
              const hasPosition = typeof params.position === "number" && Number.isInteger(params.position);
              const onLimit = isRoutingOnLimit(params.onLimit) ? params.onLimit : rules[idx]?.onLimit;
              const rule: RoutingRule = {
                id: ruleId,
                when,
                role: typeof params.role === "string" && params.role ? params.role : undefined,
                use: "auto" in target ? target : "need" in target ? { need: target.need } : { models },
                ...(onLimit ? { onLimit } : {}),
              };
              if (idx >= 0) {
                rules[idx] = rule;
              } else {
                rules.push(rule);
              }
              if (hasPosition) {
                const from = idx >= 0 ? idx : rules.length - 1;
                const to = Math.max(0, Math.min(rules.length - 1, params.position as number));
                rules.splice(to, 0, ...rules.splice(from, 1));
              }
              const diagnostics = await setTable({ ...table, rules });
              return { kind: "ok" as const, diagnostics, finalPosition: rules.findIndex((r) => r.id === ruleId) };
            });
            if (outcome.kind === "denied") {
              return err(
                "operator_only",
                `Refused: changing routing rules while the table contains harness routing can only be done from an operator or inside agent turn, and ${describeOperatorDeviceDenial(outcome.denial)}. Nothing was changed.`,
              );
            }
            const { diagnostics, finalPosition } = outcome;
            allowChosenRows();
            return withOutsideWarning(
              ok({
                ruleId,
                position: finalPosition,
                diagnostics,
                ...("need" in target
                  ? { need: target.need }
                  : "auto" in target
                    ? { auto: true, ...autoSkippedNote(auto.skipped) }
                    : { warning: await chainWarnings(models) }),
                note:
                  ("need" in target
                    ? `${needRouteNote(target.need)} `
                    : "auto" in target
                      ? `${autoRouteNote(target.models)} `
                      : "") + "Rules are first-match-wins; simulate the contexts you care about to confirm.",
              }),
            );
          }
          case "remove_rule": {
            // Accepts one ruleId or a ruleIds batch -- a batch is ONE
            // read-modify-write, so removing several rules can never race
            // itself.
            const ids = (
              Array.isArray(params.ruleIds)
                ? params.ruleIds.map((v) => String(v ?? "").trim())
                : [typeof params.ruleId === "string" ? params.ruleId.trim() : ""]
            ).filter(Boolean);
            if (ids.length === 0) {
              return err("invalid_params", "remove_rule needs ruleId or ruleIds.");
            }
            const outcome = await withTableLock(async () => {
              const table = await getTable();
              if (tableHasHarnessRule(table)) {
                const denial = routingHarnessWriteDenial();
                if (denial) {
                  return { kind: "denied" as const, denial };
                }
              }
              const rules = [...(table.rules ?? [])];
              const removed: RoutingRule[] = [];
              const missing: string[] = [];
              for (const id of ids) {
                const idx = rules.findIndex((rule) => rule.id === id);
                if (idx < 0) {
                  missing.push(id);
                } else {
                  removed.push(...rules.splice(idx, 1));
                }
              }
              const diagnostics = removed.length > 0 ? await setTable({ ...table, rules }) : [];
              return { kind: "ok" as const, removed, missing, diagnostics };
            });
            if (outcome.kind === "denied") {
              return err(
                "operator_only",
                `Refused: changing routing rules while the table contains harness routing can only be done from an operator or inside agent turn, and ${describeOperatorDeviceDenial(outcome.denial)}. Nothing was changed.`,
              );
            }
            const { removed, missing, diagnostics } = outcome;
            if (removed.length === 0) {
              return err("not_found", `No rule with id ${ids.map((i) => `"${i}"`).join(", ")}.`);
            }
            return ok({
              removed,
              diagnostics,
              ...(missing.length > 0 ? { missing } : {}),
            });
          }
          case "set_provider_order": {
            if (!Array.isArray(params.providers)) {
              return err(
                "invalid_params",
                "set_provider_order needs providers: string[] (priority order; empty clears).",
              );
            }
            const order = params.providers.map((p) => String(p ?? "").trim()).filter(Boolean);
            const asked = await askBeforeProviderOrder({ ...askContext, order });
            if (asked) {
              return asked;
            }
            const diagnostics = await withTableLock(async () => {
              const table = await getTable();
              if (order.length === 0) {
                delete table.providerOrder;
              } else {
                table.providerOrder = order;
              }
              return setTable(table);
            });
            return ok({
              providerOrder: order,
              diagnostics,
              note: "Provider priority saved. It leads the implicit default (first provider, first model) and the Accounts page order; unlisted connected providers follow after the listed ones.",
            });
          }
          case "set_auto_note": {
            if (typeof params.note !== "string") {
              return err(
                "invalid_params",
                "set_auto_note needs note: the operator's guidance for Auto (empty clears it).",
              );
            }
            const note = params.note.trim();
            if (note.length > AUTO_NOTE_MAX_CHARS) {
              return err(
                "invalid_params",
                `The note is ${note.length} characters; Auto keeps at most ${AUTO_NOTE_MAX_CHARS}. Say it more briefly.`,
              );
            }
            const diagnostics = await withTableLock(async () => {
              const table = await getTable();
              if (note) {
                table.autoNote = note;
              } else {
                delete table.autoNote;
              }
              return setTable(table);
            });
            return ok({
              autoNote: note || null,
              diagnostics,
              note: note
                ? "Saved. The decision model reads it above everything else whenever Auto chooses a chat's model, and for models(action=recommend). The operator sees and edits it beside Auto pick on the Routing page."
                : "Cleared. Auto chooses from the request, the models and the routing alone.",
            });
          }
          case "set_chat": {
            if (!sessionKey) {
              return err("no_session", "No calling session to scope the route to.");
            }
            const target = parseRouteTarget(params, "set_chat");
            if ("error" in target) {
              return err("invalid_params", target.error);
            }
            if ("auto" in target) {
              return err(
                "invalid_params",
                "Auto pick belongs to the routing table, not to one chat: use set_default, set_agent or set_rule, or start a new chat on Auto from the model picker.",
              );
            }
            if ("need" in target) {
              await withLoopbackGateway(async (client) => {
                await client.request("routing.session.set", { sessionKey, use: { need: target.need } });
              });
              return ok({ sessionKey, need: target.need, note: needRouteNote(target.need) });
            }
            const models = target.models;
            await withLoopbackGateway(async (client) => {
              await client.request("routing.session.set", {
                sessionKey,
                use: models.length === 0 ? null : { models },
              });
            });
            return withOutsideWarning(
              ok({
                sessionKey,
                chain: models,
                note: models.length === 0 ? "Per-chat route cleared." : "This chat now uses its own chain.",
                warning: await chainWarnings(models),
              }),
            );
          }
          case "agents_may_ask": {
            // Moving down is free; moving up is the operator's alone, and no card can do it (canon/agent-model-choice.ts).
            if (params.on !== false) {
              return err(
                "operator_only",
                `Only the operator turns on "${AGENTS_MAY_ASK_SWITCH_NAME}", on Routing & Models → Chat & Rules; no agent can, and no card asks. You may turn it off: on=false.`,
              );
            }
            await withLoopbackGateway(async (client) => {
              await client.request("routing.agentsMayAsk.set", { on: false });
            });
            return ok({
              agentsMayAskOutsideRouting: false,
              note: `"${AGENTS_MAY_ASK_SWITCH_NAME}" is off: no agent can choose a model outside routing until the operator turns it on again.`,
            });
          }
          default:
            return err("invalid_action", `Unknown action: ${action}`);
        }
      } catch (e) {
        const diagnostics = routingDiagnostics(e);
        return err(
          "routing_failed",
          e instanceof Error ? e.message : String(e),
          diagnostics.length > 0 ? { diagnostics } : {},
        );
      }
    },
  };
  // A sandboxed caller sees stand-ins for account ids that may name the person; its pool sign-in refs map back.
  return withSandboxedProfileIds(
    tool,
    registrationCtx?.sandboxed === true,
    ROUTING_PROFILE_ID_PARAMS,
    unknownSandboxedAccount,
  );
}

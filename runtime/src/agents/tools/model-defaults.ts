/**
 * The instance's model defaults, as `models action=set` and the operator's
 * approval of a `model-default` request change them.
 *
 * Each setting is written exactly as its admin page writes it: `config.get`,
 * then `config.patch` with the base hash, over the loopback, which is the
 * operator's own path (never a file write). What the pages list is what this
 * resolves against: `models.purposes` for every job it answers, and
 * `models.list` for image generation and the cheap and fast picks. The model
 * is resolved through the catalogue first (a replaced id becomes its
 * successor), so the card and the result name what will be stored, and a
 * provider this installation cannot use for the job is refused with the reason.
 */

import { billingPhraseOfRow, isBillingPhrase, phraseCanBill } from "../../canon/billing-phrase.js";
import {
  CHAIN_ENTRY_THINKING_LEVELS,
  formatChainEntry,
  isChainEntryThinkingLevel,
  splitTrailingThinkingLevel,
} from "../../canon/chain-entry.js";
import type { DecidingLevel } from "../../canon/model-routability.js";
import { HARNESS_ORDER_SETTING } from "../../canon/permission-requests-harness-order.js";
import {
  CHAT_ROUTE_SETTING,
  MODEL_DEFAULT_SETTINGS,
  MODEL_DEFAULT_SETTING_PHRASES,
  PROVIDER_ORDER_SETTING,
  isModelDefaultSetting,
  type ModelDefaultSetting,
  type PermissionRequestChange,
} from "../../canon/permission-requests.js";
import { isRoutingKind, ROUTING_KIND_LABELS } from "../../canon/routing-kinds.js";
import { kindOfPurpose } from "../../catalog/catalogue-format.js";
import {
  curatedDispatchModelId,
  curatedKindDispatchId,
  type EffortLevel,
  pickEffort,
} from "../../catalog/curated-models.js";
import { withLoopbackGateway } from "../../gateway/loopback/client.js";
import type {
  ModelPurposesPayload,
  PurposeAnswer,
  PurposeProvider,
  PurposeUnusableReason,
} from "../../gateway/server-methods/model-purposes.js";
import { accountKindServed } from "../model-billing.js";
import { resolveEffectiveEffortSpec } from "../providers/delegated-effort.js";
import { isListedKind, type ListedKind, turnedOffRefusal } from "../routing/kind-resolver.js";
import { setModelSwitch, setSessionRoute } from "../routing/store.js";
import { billingRowsPutAhead, chainAt, type RoutingTable, withRouteAt } from "./routing-chain-order.js";

/** What a `model-default` card carries: one of the instance's defaults, or a chat route (the routing tool's). */
export type ModelDefaultRequest = Extract<PermissionRequestChange, { kind: "model-default" }>;
/** One of the instance's model defaults, as `models set` asks it. */
export type ModelDefaultChange = Extract<ModelDefaultRequest, { setting: ModelDefaultSetting }>;
type ChatRouteChange = Extract<ModelDefaultRequest, { setting: typeof CHAT_ROUTE_SETTING }>;
type ProviderOrderChange = Extract<ModelDefaultRequest, { setting: typeof PROVIDER_ORDER_SETTING }>;

/** A change resolved against the live lists, with what writing it needs. */
export type ResolvedModelDefault = {
  change: ModelDefaultChange;
  /** The provider id as the setting spells it (memory calls Google `gemini`, web search calls xAI `grok`). */
  settingId: string;
  /** The id the caller asked for, when the catalogue has since moved it to `change.model`. */
  replaced?: string;
  /** Embedding: the vector lengths the new model can be asked for, so a length it cannot take is dropped. */
  dimensionOptions?: number[];
  /** Said after: a choice made for the caller (the effort a pick runs at). */
  note?: string;
  /**
   * The cheap and fast picks: the level that keeps the row out of automatic use, as `models.list` answers it, when
   * one does. A background pick is an automatic choice, so making such a row one is the operator's.
   */
  keptOutBy?: Extract<DecidingLevel, "account" | "blocked">;
  /**
   * A kind's first row that bills per use, put ahead of the kind's rows in the operator's plan: what this write
   * changes about what bills first. Making it so is the operator's, even for the main agent.
   */
  putsAhead?: string[];
};

export type ResolveResult = { ok: true; resolved: ResolvedModelDefault } | { ok: false; reason: string };

/** A `models.list` row, as far as resolving a model reads it. */
type ListedModel = {
  id: string;
  name?: string;
  provider: string;
  capabilities?: Record<string, string>;
  connected?: boolean;
  availability?: { state?: string };
  /** The level that decided the row's place (canon/model-routability.ts), as the runtime answers it. */
  decidedBy?: DecidingLevel;
};

/** The purposes `models.purposes` answers that are settings here, by their setting names. */
type PurposeSetting = Exclude<ModelDefaultSetting, "cheap" | "fast">;

/** `agents.defaults.voiceModels` keys, as the Voice page writes them. */
const VOICE_MODELS_KEY: Readonly<Partial<Record<ModelDefaultSetting, string>>> = {
  speech: "speech",
  narration: "narration",
  "realtime-transcription": "realtimeTranscription",
  "realtime-voice": "realtimeVoice",
};

const UNUSABLE: Readonly<Record<PurposeUnusableReason, string>> = {
  "not-connected": "has no account on this instance",
  "switched-off": "is switched off on the Accounts page",
  unavailable: "has no account that can serve right now (each is cooling down or unavailable)",
  "needs-api-key": "is connected only by a sign-in, and this job needs an API key added to the same provider",
  "not-for-others": "has its accounts not used for other people's work",
  "not-for-unattended": "has its accounts not used for unattended work",
  "only-when-picked": "can't use its account for this job, and its other accounts are used only when picked",
  "not-in-pool": "has no account in this chat's account pool for this job",
};

/**
 * The model as the card and the answer name it: the catalogue's name for the
 * row. The provider is not written in (a runtime display name is a brand, not
 * always the provider: "ChatGPT" for OpenAI's API); the card shows it beside,
 * with its logo.
 */
export function modelDefaultLabel(name: string): string {
  return name.trim();
}

function splitModelRef(value: string): { provider: string; id?: string } | undefined {
  const trimmed = value.trim();
  const slash = trimmed.indexOf("/");
  if (slash === 0 || slash === trimmed.length - 1) {
    return undefined;
  }
  return slash < 0 ? { provider: trimmed } : { provider: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) };
}

async function readPurposes(): Promise<ModelPurposesPayload | undefined> {
  return await withLoopbackGateway((client) => client.request<ModelPurposesPayload>("models.purposes", {}));
}

async function readModels(): Promise<ListedModel[]> {
  const payload = await withLoopbackGateway((client) => client.request<{ models?: ListedModel[] }>("models.list", {}));
  return Array.isArray(payload?.models) ? payload.models : [];
}

function listHint(setting: ModelDefaultSetting): string {
  return setting === "cheap" || setting === "fast"
    ? "models(action=list) shows the chat models"
    : `models(action=list, kind=${setting}) shows them`;
}

/**
 * The row's key in its kind's lists: `provider/model` for every kind that runs a model, the search provider's id for
 * web search, and the adapter's name for the provider (`gemini`, not `google`) for an embedding model.
 */
function listKey(
  setting: ModelDefaultSetting,
  resolved: { provider: string; model: string },
  settingId: string,
): string {
  if (setting === "web-search") {
    return settingId;
  }
  return setting === "embedding" ? `${settingId}/${resolved.model}` : `${resolved.provider}/${resolved.model}`;
}

/**
 * A row used only when picked is never made the first by an agent: ordering it
 * does not make it automatic (only the operator's allow does), and allowing it
 * can bill, which only the operator does, on the kind's page
 * (canon/model-routability.ts). The refusal names the level that keeps it out,
 * as the runtime decided it.
 */
function notRoutableRefusal(
  setting: ModelDefaultSetting,
  answer: PurposeAnswer | undefined,
  key: string,
  job: string,
): ResolveResult | undefined {
  // A row the operator turned off for the kind serves nothing there: no call makes it first, an agent's or theirs.
  if (isListedKind(setting) && (answer?.lists?.off ?? []).some((candidate) => candidate.key === key)) {
    return { ok: false, reason: turnedOffRefusal(setting, key) };
  }
  const row = isListedKind(setting) ? answer?.lists?.notRoutable.find((candidate) => candidate.key === key) : undefined;
  if (!row) {
    return undefined;
  }
  const kind = isRoutingKind(setting) ? ROUTING_KIND_LABELS[setting] : job;
  const why =
    row.decidedBy === "blocked"
      ? "the operator blocked it"
      : row.decidedBy === "account"
        ? `its account is kept out of ${kind}`
        : "it is kept out of automatic use";
  return {
    ok: false,
    reason: `${key} is used only when picked for ${kind}: ${why}. Making it ${job} would have it used automatically, which can bill, so it is the operator's alone, on the kind's page, where allowing it asks once. Tell them; a single call that names it asks them first (models(action=ask_pin, kind))`,
  };
}

/**
 * The rows that bill per use which making `key` the first row of the kind puts ahead of its rows in the operator's
 * plan, from the kind's own lists (each row's billing phrase, through the canon's `phraseCanBill`). The row itself,
 * when the lists do not carry it yet, bills as its provider's accounts do.
 */
function putsAheadOfPlan(
  answer: PurposeAnswer | undefined,
  key: string,
  accountKind: PurposeProvider["accountKind"],
): string[] | undefined {
  const routable = answer?.lists?.routable;
  if (!routable) {
    return undefined;
  }
  const bills = new Map<string, boolean>();
  for (const row of [...routable, ...(answer?.lists?.notRoutable ?? [])]) {
    if (isBillingPhrase(row.billing)) {
      bills.set(row.key.toLowerCase(), phraseCanBill(row.billing));
    }
  }
  if (!bills.has(key.toLowerCase())) {
    bills.set(
      key.toLowerCase(),
      phraseCanBill(billingPhraseOfRow({ accountKind, keyless: accountKind === undefined })),
    );
  }
  const before = routable.map((row) => row.key);
  const ahead = billingRowsPutAhead({
    before,
    after: [key, ...before.filter((other) => other !== key)],
    canBill: (rowKey) => bills.get(rowKey),
  });
  return ahead.length > 0 ? ahead : undefined;
}

/** A purpose setting: its provider on this installation, usable, and the row. */
async function resolvePurposeSetting(
  setting: PurposeSetting,
  ref: { provider: string; id?: string },
): Promise<ResolveResult> {
  const answer = (await readPurposes())?.purposes?.[setting];
  const wanted = ref.provider.toLowerCase();
  const entry: PurposeProvider | undefined = answer?.providers.find(
    (candidate) => candidate.provider.toLowerCase() === wanted || candidate.settingId?.toLowerCase() === wanted,
  );
  const job = MODEL_DEFAULT_SETTING_PHRASES[setting];
  if (!entry) {
    return { ok: false, reason: `${ref.provider} does not offer ${job} on this instance; ${listHint(setting)}` };
  }
  // The provider by its id, which is what the agent names in the next call.
  const providerName = entry.provider;
  if (!entry.usable) {
    return {
      ok: false,
      reason: `${providerName} ${UNUSABLE[entry.reason ?? "not-connected"]}, so it cannot be ${job}`,
    };
  }
  const settingId = entry.settingId ?? entry.provider;
  // Web search chooses a provider; one that runs no model has no row to name.
  if (setting === "web-search" && entry.rows.length === 0) {
    const refusal = notRoutableRefusal(setting, answer, settingId, job);
    if (refusal) {
      return refusal;
    }
    const putsAhead = putsAheadOfPlan(answer, settingId, entry.accountKind);
    return {
      ok: true,
      resolved: {
        change: {
          kind: "model-default",
          setting,
          provider: entry.provider,
          model: entry.provider,
          label: entry.label ?? entry.provider,
          ...(entry.accountKind ? { accountKind: entry.accountKind } : {}),
        },
        settingId,
        ...(putsAhead ? { putsAhead } : {}),
      },
    };
  }
  const asked = ref.id ?? (setting === "web-search" ? (entry.default ?? entry.rows[0]?.id) : undefined);
  if (!asked) {
    return { ok: false, reason: `name the model as provider/model; ${listHint(setting)}` };
  }
  // A spelling becomes its row's id, and a superseded id its successor's.
  const kind = kindOfPurpose(setting);
  const canonical = kind
    ? curatedKindDispatchId(kind, entry.provider, asked)
    : curatedDispatchModelId(entry.provider, asked);
  const row = entry.rows.find((candidate) => candidate.id === canonical);
  if (!row) {
    return { ok: false, reason: `${asked} is not one of ${providerName}'s models for ${job}; ${listHint(setting)}` };
  }
  const key = listKey(setting, { provider: entry.provider, model: row.id }, settingId);
  const refusal = notRoutableRefusal(setting, answer, key, job);
  if (refusal) {
    return refusal;
  }
  const putsAhead = putsAheadOfPlan(answer, key, entry.accountKind);
  return {
    ok: true,
    resolved: {
      change: {
        kind: "model-default",
        setting,
        provider: entry.provider,
        model: row.id,
        label: modelDefaultLabel(row.name),
        ...(entry.accountKind ? { accountKind: entry.accountKind } : {}),
      },
      settingId,
      ...(row.id !== asked ? { replaced: asked } : {}),
      ...(setting === "embedding" ? { dimensionOptions: row.dimensionOptions ?? [] } : {}),
      ...(putsAhead ? { putsAhead } : {}),
    },
  };
}

/** The cheap and fast picks: a `models.list` row on a connected provider. */
async function resolveListedSetting(
  setting: "cheap" | "fast",
  ref: { provider: string; id?: string },
  effortAsked: string | undefined,
): Promise<ResolveResult> {
  if (!ref.id) {
    return { ok: false, reason: `name the model as provider/model; ${listHint(setting)}` };
  }
  const job = MODEL_DEFAULT_SETTING_PHRASES[setting];
  // A spelling becomes its row's id, and a superseded id its successor's.
  const canonical = curatedDispatchModelId(ref.provider, ref.id);
  const row = (await readModels()).find(
    (candidate) => candidate.provider.toLowerCase() === ref.provider.toLowerCase() && candidate.id === canonical,
  );
  if (!row) {
    return {
      ok: false,
      reason: `${ref.provider}/${ref.id} is not a chat model in this instance's catalogue; ${listHint(setting)}`,
    };
  }
  const providerName = row.provider;
  if (row.connected !== true) {
    return { ok: false, reason: `${providerName} has no account on this instance, so it cannot be ${job}` };
  }
  if (row.availability?.state === "unavailable") {
    return {
      ok: false,
      reason: `${row.provider}/${row.id} cannot be used now (it is switched off), so it cannot be ${job}`,
    };
  }
  const label = modelDefaultLabel(row.name ?? row.id);
  const accountKind = accountKindServed(row.provider);
  const keptOutBy = row.decidedBy === "account" || row.decidedBy === "blocked" ? row.decidedBy : undefined;
  let effort: string | undefined;
  let note: string | undefined;
  if (setting === "cheap" || setting === "fast") {
    const spec = resolveEffectiveEffortSpec({ provider: row.provider, modelId: row.id });
    if (effortAsked) {
      if (spec && !(spec.levels as readonly string[]).includes(effortAsked)) {
        return {
          ok: false,
          reason: `${label} does not take '${effortAsked}'; its levels are ${spec.levels.join(", ")}`,
        };
      }
      effort = effortAsked;
    } else if (spec) {
      effort = pickEffort(spec);
      if (effort) {
        note = `It runs at ${effort}, its quickest setting, as the ${setting} picks do; pass effort to choose another level.`;
      }
    }
  }
  return {
    ok: true,
    resolved: {
      change: {
        kind: "model-default",
        setting,
        provider: row.provider,
        model: row.id,
        label,
        ...(effort ? { effort } : {}),
        ...(accountKind ? { accountKind } : {}),
      },
      settingId: row.provider,
      ...(row.id !== ref.id ? { replaced: ref.id } : {}),
      ...(note ? { note } : {}),
      ...(keptOutBy ? { keptOutBy } : {}),
    },
  };
}

/**
 * What `models set` would change, resolved against the lists the admin pages
 * read, or why it cannot be made. `model` is `provider/model` (a trailing
 * `[level]` is read as the effort for cheap and fast); web search also takes a
 * provider on its own.
 */
export async function resolveModelDefault(input: {
  setting: unknown;
  model: unknown;
  effort?: unknown;
}): Promise<ResolveResult> {
  if (!isModelDefaultSetting(input.setting)) {
    return { ok: false, reason: `setting is one of ${MODEL_DEFAULT_SETTINGS.join(", ")}` };
  }
  const setting = input.setting;
  const raw = typeof input.model === "string" ? input.model.trim() : "";
  const entry = splitTrailingThinkingLevel(raw);
  const effortAsked =
    (typeof input.effort === "string" && input.effort.trim() ? input.effort.trim().toLowerCase() : undefined) ??
    entry.thinking ??
    undefined;
  if (entry.invalidThinking !== undefined) {
    return { ok: false, reason: `'${entry.invalidThinking}' is not an effort level` };
  }
  if (effortAsked && setting !== "cheap" && setting !== "fast") {
    return { ok: false, reason: "only the cheap and fast picks carry an effort" };
  }
  if (effortAsked && !isChainEntryThinkingLevel(effortAsked)) {
    return {
      ok: false,
      reason: `'${effortAsked}' is not an effort level; choose one of ${CHAIN_ENTRY_THINKING_LEVELS.join(", ")}`,
    };
  }
  const ref = splitModelRef(entry.ref);
  if (!ref) {
    return { ok: false, reason: `name the model as provider/model; ${listHint(setting)}` };
  }
  if (setting === "cheap" || setting === "fast") {
    return await resolveListedSetting(setting, ref, effortAsked);
  }
  if (!ref.id && setting !== "web-search") {
    return { ok: false, reason: `name the model as provider/model; ${listHint(setting)}` };
  }
  return await resolvePurposeSetting(setting, ref);
}

/** The routing table as it stands. */
async function readRoutingTable(): Promise<RoutingTable> {
  return (
    (await withLoopbackGateway((client) => client.request<{ table?: RoutingTable }>("routing.get", {})))?.table ?? {}
  );
}

/** A chat route's card can still be written: the route it names is there to write (a rule must exist). */
async function checkChatRoute(change: ChatRouteChange): Promise<{ ok: true } | { ok: false; reason: string }> {
  const target = change.route.target;
  // An agent's route, or a chat's own, is made by the write; only a rule's must be there already, since the card
  // carries no conditions.
  if (!target.startsWith("rule:") || chainAt(await readRoutingTable(), target).exists) {
    return { ok: true };
  }
  return { ok: false, reason: `there is no routing rule ${target.slice("rule:".length)} to write the chain on now` };
}

/**
 * The approved chat route's card: the chain it carries written on its route, as the routing tool would have written
 * it (`withRouteAt`), through `routing.set`, which refuses what it refuses for anyone.
 */
async function applyChatRouteChange(change: ChatRouteChange): Promise<void> {
  const checked = await checkChatRoute(change);
  if (!checked.ok) {
    throw new Error(`This can't be made now: ${checked.reason}. Nothing was changed.`);
  }
  const target = change.route.target;
  if (target.startsWith("chat:")) {
    // One chat's own route, written as the operator's confirmed choice: its first row runs as a pin does
    // (agents/routing/router.ts, canon/agent-model-choice.ts).
    await setSessionRoute(target.slice("chat:".length), { models: change.route.models }, "confirmed");
    return;
  }
  await withLoopbackGateway(async (client) => {
    const table = (await client.request<{ table?: RoutingTable }>("routing.get", {}))?.table ?? {};
    await client.request("routing.set", {
      table: withRouteAt(table, target, { models: change.route.models }),
    });
  });
  // The rows outside routing the operator approved are their confirmed choice: allowed for chat, as Agent Models
  // allows a model added to a chain, so routing runs them (canon/model-routability.ts).
  for (const row of change.outsideRouting ?? []) {
    setModelSwitch("chat", row, "always");
  }
}

/**
 * The approved provider order's card: the order it carries written as the routing tool's set_provider_order would
 * have written it, through `routing.set`. It needs no check first: an order may name any provider.
 */
async function applyProviderOrderChange(change: ProviderOrderChange): Promise<void> {
  await withLoopbackGateway(async (client) => {
    const table = (await client.request<{ table?: RoutingTable }>("routing.get", {}))?.table ?? {};
    const { providerOrder: _previous, ...rest } = table;
    await client.request("routing.set", {
      table: change.order.length > 0 ? { ...rest, providerOrder: change.order } : rest,
    });
  });
}

/** The same change, resolved again now: a request can wait half an hour, and a provider can go meanwhile. */
export async function resolveModelDefaultChange(
  change: ModelDefaultRequest,
): Promise<ResolveResult | { ok: true } | { ok: false; reason: string }> {
  if (change.setting === CHAT_ROUTE_SETTING) {
    return await checkChatRoute(change);
  }
  if (change.setting === PROVIDER_ORDER_SETTING) {
    return { ok: true };
  }
  if (change.setting === HARNESS_ORDER_SETTING) {
    const { checkHarnessOrderRequest } = await import("../../gateway/harness-pool/request.js");
    const reason = checkHarnessOrderRequest(change);
    return reason ? { ok: false, reason } : { ok: true };
  }
  return await resolveDefaultAgain(change);
}

async function resolveDefaultAgain(change: ModelDefaultChange): Promise<ResolveResult> {
  const model =
    change.setting === "web-search" && change.model === change.provider
      ? change.provider
      : `${change.provider}/${change.model}`;
  return await resolveModelDefault({ setting: change.setting, model, effort: change.effort });
}

type ConfigSnapshot = { hash?: string };

/** The config patch that makes the change, written as the setting's admin page writes it. */
export function modelDefaultPatch(resolved: ResolvedModelDefault, _snapshot: ConfigSnapshot): Record<string, unknown> {
  const { change, settingId } = resolved;
  const ref = `${change.provider}/${change.model}`;
  switch (change.setting) {
    case "image-generation":
    case "image-description":
    case "video-description":
    case "transcription":
    case "web-search":
    case "judgement":
    case "embedding":
      // Written as the first row of the kind's lists, never into the config (`applyResolvedModelDefault`).
      throw new Error(`${change.setting} is set in the routing store, not by a config patch`);
    case "speech":
    case "narration":
    case "realtime-transcription":
    case "realtime-voice":
      return {
        agents: {
          defaults: { voiceModels: { [VOICE_MODELS_KEY[change.setting] as string]: { [settingId]: change.model } } },
        },
      };
    case "cheap":
    case "fast":
      return {
        agents: {
          defaults: {
            modelPicks: { [change.setting]: formatChainEntry(ref, change.effort as EffortLevel | undefined) },
          },
        },
      };
  }
}

/** Write a resolved change through the operator's own path: `config.get`, then `config.patch` with the base hash. */
export async function applyResolvedModelDefault(resolved: ResolvedModelDefault): Promise<void> {
  if (isListedKind(resolved.change.setting)) {
    await applyFirstRow(resolved as ResolvedModelDefault & { change: { setting: ListedKind } });
    return;
  }
  await withLoopbackGateway(async (client) => {
    const snapshot = await client.request<ConfigSnapshot>("config.get", {});
    await client.request("config.patch", {
      raw: JSON.stringify(modelDefaultPatch(resolved, snapshot ?? {})),
      acknowledged_skills_loaded: true,
      ...(snapshot?.hash ? { baseHash: snapshot.hash } : {}),
    });
  });
}

/**
 * Decision models and web search: the pick becomes the first row of the kind's
 * routable list, ahead of whatever the operator placed before. Rows nobody
 * placed stay in their default order behind it, so the write freezes nothing.
 */
async function applyFirstRow(resolved: ResolvedModelDefault & { change: { setting: ListedKind } }): Promise<void> {
  const { change, settingId } = resolved;
  const key = listKey(change.setting, change, settingId);
  await withLoopbackGateway(async (client) => {
    const lists = (await client.request<ModelPurposesPayload>("models.purposes", {}))?.purposes?.[change.setting]
      ?.lists;
    const placed = (rows: ReadonlyArray<{ key: string; placed: boolean }> | undefined) =>
      (rows ?? []).filter((row) => row.placed).map((row) => row.key);
    await client.request("routing.kind.set", {
      kind: change.setting,
      routable: [key, ...placed(lists?.routable).filter((other) => other !== key)],
      notRoutable: placed(lists?.notRoutable),
    });
  });
}

/**
 * The operator approved a `model-default` request: resolve it again and write
 * it, all or nothing. Throws, with words for the card, when it can no longer
 * be made, so the request stays open.
 */
export async function applyModelDefaultChange(change: ModelDefaultRequest): Promise<void> {
  if (change.setting === CHAT_ROUTE_SETTING) {
    await applyChatRouteChange(change);
    return;
  }
  if (change.setting === PROVIDER_ORDER_SETTING) {
    await applyProviderOrderChange(change);
    return;
  }
  if (change.setting === HARNESS_ORDER_SETTING) {
    const { applyHarnessOrderRequest } = await import("../../gateway/harness-pool/request.js");
    applyHarnessOrderRequest(change);
    return;
  }
  const again = await resolveDefaultAgain(change);
  if (!again.ok) {
    throw new Error(`This can't be made now: ${again.reason}. Nothing was changed.`);
  }
  await applyResolvedModelDefault(again.resolved);
}

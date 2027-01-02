/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useState, useCallback, useEffect, useRef, useMemo, type ReactNode } from "react";
import type { ModelInitiatedBy } from "@/lib/modelInitiatedBy";
import { readModelChosenBy, type ModelChosenBy } from "@/lib/modelChosenBy";
import {
  readModelRefusal,
  readRouteDecision,
  sameRepinNotice,
  sameRouteDecision,
  sameTemporaryFallback,
  type ModelRefusalNotice,
  type RepinNotice,
  type RouteDecisionInfo,
  type TemporaryFallbackNotice,
} from "@/lib/chatModelNotices";
import { toast } from "sonner";
import { useAgentList } from "@/monitors/hooks";
import { onAntigravitySignIn } from "@/lib/harness-agents";
import { useGateway } from "@/gateway/hooks";
import {
  chatPoolChanges,
  chatPoolWrites,
  noteChatPoolMayHaveChanged,
  noteChatPoolWritten,
  subscribeChatPoolChanges,
  useChatPoolWrites,
} from "@/gateway/chatPoolChanges";
import { markModelCatalogChanged, subscribeModelCatalogRevision } from "@/gateway/modelCatalogRevision";
import { NO_POOL_CONTEXT, parsePoolContext, type PoolContext } from "@/gateway/poolContext";
import { readRoutingTest } from "@/gateway/routingTestShared";
import { useProjectOptional } from "@/contexts/ProjectContext";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";
import { newerPicks, settledPicks, startOnlyPickMessage, type StartOnlyPick } from "@/lib/newer-picks";

/**
 * Provides model + effort selection for the chat composer.
 *
 * - `activeModel`: session-level override (server-confirmed via sessions.patch)
 * - `effectiveModel`: resolved model (session override > per-agent > global default)
 * - `activeEffort` / `activeFast`: the session's EFFECTIVE thinking level and
 *   fast-mode flag (server value from chat.activity, corrected by every patch
 *   response — the runtime clamps levels to the model's catalogue effort spec)
 *
 * Live sessions represent changes as one typed turn-boundary control, including
 * while idle. The control stays visible until the next message consumes it, so
 * later messages cannot overtake the selected model or settings. The runtime
 * announces applied changes to the agent and the transcript grows a divider
 * when the new setting takes effect. Not-yet-started chats defer picks into a
 * SessionOverridesDraft that the first `agent` call carries as sessionOverrides.
 */

type SendFn = (text: string, displayText?: string) => void;
/** False: not queued, the caller writes the change itself. A promise says whether the server took it. */
type QueueSessionSettingsFn = (patch: Record<string, unknown>, sessionKey?: string) => boolean | Promise<boolean>;
/** What a settings change made now has to wait behind: a queued change, or the chat's first message. */
type SettingsWaitFn = () => "settings" | "first-message" | null;

export interface AppliedSessionSettingsSnapshot {
  modelOverride?: string | null;
  thinkingLevel?: string | null;
  thinkingLevelIsOverride?: boolean | null;
  thinkingLevelSource?: string | null;
  fastMode?: boolean | null;
  /** Set when a model patch returned an entry that is no longer waiting for a cooldown reset. */
  cooldownWaitCleared?: boolean;
}
type NotifySessionSettingsAppliedFn = (applied: AppliedSessionSettingsSnapshot) => void;

/**
 * Session-mode overrides deferred until the first message of a brand-new chat.
 * The runtime layer drains these and sends them as the `agent` RPC's
 * `sessionOverrides` bag, so the session is born already in the chosen mode.
 * Keys mirror the runtime's validated override set (model, thinkingLevel,
 * fastMode, ...) and the bag is open for future options.
 */
export interface SessionOverridesDraft {
  /** `provider/model` ref to bake into the new session, if picked. */
  model?: string;
  /** Thinking/effort level (e.g. "high", "xhigh", "max", "adaptive"). */
  thinkingLevel?: string;
  /** Fast-mode toggle (model-specific; ignored by models that don't use it). */
  fastMode?: boolean;
  /** Sent with `fastMode: true` alone: this page shows what fast mode costs, and the server counts "on" only with it. */
  fastModeCostShown?: true;
  /** Start on Auto: the decision model picks the model and effort before the
   *  first turn. Never beside `model`; start-time only, so never patched. */
  autoModel?: true;
  /** Account pool to bake into the new session (the composer's pool chip); the
   *  runtime stores it as the operator's pick before the first turn routes. */
  poolId?: string;
  /** Whether helpers started from the chat run on `poolId` too. */
  poolCoversChildren?: boolean;
  /** Start-time-only harness selection for a new chat (`arc`, `claude`, `codex`, `antigravity`);
   *  omitted for Auto, never patched via `sessions.patch`. */
  runOn?: string;
  [key: string]: unknown;
}

/** A pool picked on a chat that has not started: it rides the first message and shows meanwhile. */
export interface PoolDraft {
  poolId: string;
  coversChildren: boolean;
  /** The first message carrying it has gone out: the chat's own route then says whether it was stored. */
  sent?: boolean;
}

interface SessionsPatchEntry {
  providerOverride?: string;
  modelOverride?: string;
  thinkingLevel?: string | null;
  fastMode?: boolean | null;
  status?: string | null;
  waiting?: unknown;
}

interface ApplyPatchOptions {
  /** Told when the change was not stored, or its model was refused, also once the chat on screen is another one. */
  onRefused?: () => void;
  keyOverride?: string;
  isSuperseded?: () => boolean;
  preserveErrorOnSuccess?: boolean;
  treatSupersededFailureAsApplied?: boolean;
}

function sameSessionOverrides(
  left: SessionOverridesDraft,
  right: SessionOverridesDraft,
): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key) => Object.is(left[key], right[key]))
  );
}

/**
 * Antigravity takes levels of its own and its start refuses any other, so a level picked for Arc is not sent there. An
 * agent whose usual place it is picks from its levels, which stay.
 */
function dropLevelForSignIn(draft: SessionOverridesDraft, agentId: string | undefined): void {
  if (onAntigravitySignIn(agentId, draft.runOn)) delete draft.thinkingLevel;
}

/** One chain entry's resolved level from `routing.test`, with the tier of
 *  the ladder that set it: `entry` when the route's own entry carries the
 *  level (`provider/model[high]`), else `agent-default`, `model-default`,
 *  `global-default` or `catalogue` (null from a runtime that sends no source). */
export interface RouteEntryEffort {
  level: string;
  source: string | null;
}

/** "Selected X, running on Y" — the runtime's transient-fallback notice
 *  (chat.activity `modelFallback` / lifecycle fallback frames). Both refs are
 *  "provider/model" strings. */
export interface ModelFallbackNotice {
  selected: string;
  active: string;
  reason: string | null;
}

/** How one of the chat's own accounts bills, for its provider: a wire billing phrase (chat.activity `accountBilling`). */
export interface AccountBillingRow {
  provider: string;
  /** Set where the phrase is one model's (a router's per-model billing). */
  model?: string;
  billing: string;
}

const NO_ACCOUNT_BILLING_ROWS: readonly AccountBillingRow[] = [];

export interface ChatModelContextValue {
  /** The model currently active for this session, or null (use default). */
  activeModel: string | null;
  /** The pin the gateway has confirmed for this session (a restore or a
   *  patch reply), or null for none. Differs from `activeModel` while a pick
   *  is optimistic or waiting for the turn boundary, which is how the picker
   *  knows the session's resolved effort still describes the previous model. */
  confirmedModel: string | null;
  /** Resolved model: session override > per-agent model > global default. */
  effectiveModel: string | null;
  /** What this chat runs when it follows routing (no pin): the agent's routed
   *  primary, else the legacy per-agent model, else the global default. The
   *  picker's "Follow routing" row names it and its default star marks it. */
  routingModel: string | null;
  /** The global default model (from config), regardless of session/agent override. */
  defaultModel: string | null;
  /** The agent's routed primary as `provider/model`, from `routing.test`, or
   *  null before it answers. Always provider-qualified, which is why it is the
   *  tie-breaker when a bare model id matches more than one catalogue row
   *  (#573): it is the session's own routing verdict, not a guess. */
  routedModel: string | null;
  /** The agent this chat is with, when known. */
  agentId?: string;
  /** Concrete project scope for a blank new chat (undefined for Default Project / All projects). */
  blankChatProjectId?: string;
  /** This chat's resolved active account pool id from `routing.test` (`route.poolId`), or null for default/unknown.
   *  A pool picked on a chat that has not started counts at once, so the model picker re-scopes to it. */
  poolId?: string | null;
  /** What `routing.test` says about this chat's pool: the one in force and why, its own pool, and its project's policy. */
  poolContext: PoolContext;
  /** The chat's pool was written, or may have been, and no route asked for since has answered: it may name the old one. */
  poolContextOutdated?: boolean;
  /** The newest read of the chat's route failed, so `poolContext` is an older answer or none. */
  poolRouteFailed?: boolean;
  /** A pool picked on a chat that has not started, until the chat's own route answers with it. */
  poolDraft: PoolDraft | null;
  /**
   * Set (or, with null, clear back to inherit) this chat's own account pool. A live chat writes it now with
   * `sessions.patch`; a chat that has not started keeps it for its first message. True when it took effect.
   */
  selectPool: (poolId: string | null, opts?: { coversChildren?: boolean }) => Promise<boolean>;
  /** This chat's route is an Auto pick: a new chat on it is chosen by the
   *  decision model from its first message, so its chip reads "Auto". */
  routeIsAutoPick: boolean;
  /** True once the authoritative route for this context has responded, so
   *  `effectiveModel` is the final value rather than a transient fallback. The
   *  picker keeps its trigger label hidden until this flips, so a fresh chat
   *  never flashes the global default (e.g. "haiku") before the agent's routed
   *  model lands. */
  modelReady: boolean;
  /** Every connected account is kept out of automatic use, so following routing
   *  names no model and the chat has no pin: the model control reads "Select a
   *  model" and the send waits until one is picked, which pins it for this chat
   *  (routable model lists plan, phase 1). */
  needsModelSelection?: boolean;
  /** EFFECTIVE session thinking level (server value; null until known). */
  activeEffort: string | null;
  /** Whether activeEffort is an explicit chat override. False means the
   *  selected model should follow its configured instance default. */
  activeEffortIsOverride: boolean | null;
  /** Which tier of the thinking ladder set activeEffort: "session" (the chat's
   *  own), "entry" (the routing chain entry for the current model), a default
   *  tier, or null until known. */
  activeEffortSource: string | null;
  /** The session's route: each chain entry's own level keyed by
   *  `provider/model`, so the picker can show what a model would land on. */
  routeThinking: Record<string, string> | null;
  /** The level the route resolves for its primary model before any chat
   *  exists (routing.test's ladder, no session input). A new chat's chip shows
   *  it until the gateway answers for the session: the route's "sonnet high"
   *  used to show as the model's catalogue default (operator, 2026-09-16). */
  routedEffort: string | null;
  /** The level routing.test resolves for every entry of this chat's route
   *  (agent route, else the default), keyed `provider/model`, with the tier
   *  that set it: what a model in the chain lands on before the chat has a
   *  session of its own. Only a `source: "entry"` level is the route's own;
   *  the rest are the effort defaults resolved for that model. */
  routedEntryEfforts: Record<string, RouteEntryEffort> | null;
  /** Session fast-mode flag (null = not set / unknown). */
  activeFast: boolean | null;
  /** True while a settings change awaits the next turn. Run params freeze at
   *  turn start, so the queue inserts a settings boundary and clears this when
   *  the first run with the new settings starts. */
  pendingApply: boolean;
  /** Undo the local effect of a queued settings change that has been
   *  retracted: the model, and an effort or fast pick that rode with it. */
  revertQueuedModel: () => void;
  /** Retract a waiting model change (row + display). False if none waited. */
  cancelQueuedModelChange: () => boolean;
  /** Last sessions.patch failure (e.g. the model context-fit refusal), or null. */
  applyError: string | null;
  /** Structured soft refusal returned by `sessions.patch` (`payload.modelRefused`), or null. */
  modelRefusal?: ModelRefusalNotice | null;
  /** Dismiss the active model refusal notice. */
  dismissModelRefusal?: () => void;
  /** Authoritative route decision explaining which model will run and why (new & active chats). */
  routeDecision?: RouteDecisionInfo | null;
  /** Per-turn temporary fallback while keeping the session pin intact. */
  temporaryFallback?: TemporaryFallbackNotice | null;
  /** One-time notice when a disabled/removed pin was repinned to an enabled default. */
  repinNotice?: RepinNotice | null;
  /** Dismiss the current one-time repin notice. */
  dismissRepinNotice?: () => void;
  /** Transient fallback in effect: the selected model could not answer and
   *  runs are landing on `active` — the chip shows "ran on Y" instead of
   *  silently displaying a model that is not answering. Null when selection
   *  and runtime agree. */
  modelFallback: ModelFallbackNotice | null;
  /** How the chat's own accounts bill, per provider (chat.activity `accountBilling`): the account its next turn runs
   *  on, then the one its last turn ran on. Empty when not known; the chip then reads the model's own phrase. */
  accountBilling: readonly AccountBillingRow[];
  /** Select a model. Applies via sessions.patch on a live chat; on a not-yet-
   *  started chat it only records the choice (the first message carries it).
   *  `effort` makes it one change with the level (B53): a level to send with
   *  the switch, or null for "the new model takes its own level", which drops
   *  a level this tab drafted or queued and has not sent, since the request
   *  must match what the picker shows. Left out, a waiting level is kept. `fast` turns Fast on or off in the same
   *  change, so a refused model leaves it out. */
  selectModel: (modelId: string | null, effort?: string | null, fast?: boolean) => void;
  /** A new chat set to Auto: its first message asks the decision model for
   *  the model and effort. False once the chat has started. */
  autoModel: boolean;
  /** Set a new chat to Auto. Does nothing on a started chat, which keeps its
   *  model; picking a model or following routing takes Auto off. */
  selectAuto: () => void;
  /** Explicitly picked harness for a new chat (`arc`, `claude`, `codex`, `antigravity`), or null for Auto. */
  runOn: string | null;
  /** Choose which harness runs a new chat (null or "auto" clears back to Auto). No-op once started. */
  selectRunOn: (harness: string | null) => void;
  /** The route's part of this value with another place under Run on: one highlighted in the picker, not applied yet. */
  routeAt?: (runOn: string) => ChatRouteFields;
  /** Whether the chat has a live session yet, read when the picker opens. */
  isChatStarted: () => boolean;
  /** Set the effort level. Patches live; defers on a new chat. */
  selectEffort: (level: string) => void;
  /** Toggle fast mode. Patches live; defers on a new chat. */
  selectFast: (on: boolean) => void;
  /** Wait until live settings patches settle before sending. */
  awaitPendingSessionSettings: () => Promise<boolean>;
  /** Keep this chat's messages back until `settled`; one that waits is not sent when it answers false. */
  holdSendUntil: (settled: Promise<boolean>) => void;
  /** The pick a message sent now has to wait for, started chat or not: whether it was saved. Null when there is none. */
  heldPick: () => Promise<boolean> | null;
  /** Apply a typed settings control once the chat queue reaches its turn boundary. */
  applyQueuedSessionSettings: (
    sessionKey: string,
    patch: SessionOverridesDraft,
  ) => Promise<boolean>;
  /** Restore a model override from the server (sets activeModel without applying). */
  restoreModel: (modelId: string | null) => void;
  /** Who pinned the server's pin (`pin`) when it was not the operator, read
   *  from chat.activity. Kept with the pin it describes, so a pick of this tab
   *  never inherits it. */
  restorePinActor: (pin: string | null, actor: ModelInitiatedBy | null) => void;
  /** The server's pin and who made it, as last restored. */
  pinActor: { pin: string; actor: ModelInitiatedBy } | null;
  /** The chat's own record of what chose its model (chat.activity's
   *  `modelChosenBy`), with the pin it describes and the chat's key, which
   *  the route is then asked with (routing.test's `chatSessionKey`). */
  restoreChatChoice: (choice: {
    sessionKey: string;
    pin: string | null;
    chosenBy: ModelChosenBy | null;
    settingsRead?: boolean;
  }) => void;
  /** True once the current started chat's settings have been read from the server. */
  sessionSettingsRead?: boolean;
  /** What chose the chat's pinned model, while the pin it describes is the one shown. */
  sessionChosenBy: { pin: string | null; chosenBy: ModelChosenBy } | null;
  /** What chose the model routing gives this chat, as routing.test says it. */
  routedChosenBy: ModelChosenBy | null;
  /** Whether a model pick of this tab is drafted or queued and the server has
   *  not answered for it, read when the server reports a pin
   *  (lib/sessionPinSync.ts). */
  isModelPickPending: () => boolean;
  /** Restore effort/fast from the server (chat.activity) without applying.
   *  An effort or fast pick of this tab still waiting for its reply stays on
   *  screen, as the pin's does; the server's value becomes the one a failed
   *  or retracted pick reverts to. */
  restoreSettings: (settings: {
    thinkingLevel?: string | null;
    thinkingLevelIsOverride?: boolean | null;
    thinkingLevelSource?: string | null;
    routeThinking?: Record<string, string> | null;
    fastMode?: boolean | null;
  }) => void;
  /** Restore the fallback notice from the server (chat.activity / lifecycle). */
  restoreFallback: (fallback: ModelFallbackNotice | null) => void;
  /** Restore additive routeDecision from chat.activity. */
  restoreRouteDecision?: (decision: RouteDecisionInfo | null) => void;
  /** Restore additive per-turn temporaryFallback from chat.activity. */
  restoreTemporaryFallback?: (fallback: TemporaryFallbackNotice | null) => void;
  /** Restore additive one-time repinNotice from chat.activity. */
  restoreRepinNotice?: (notice: RepinNotice | null) => void;
  /** Restore how the chat's own accounts bill, from the server (chat.activity). */
  restoreAccountBilling: (rows: readonly AccountBillingRow[]) => void;
  /** Runtime-only: report run activity so pendingApply clears when the next
   *  turn starts with the new settings. */
  notifyRunState: (running: boolean) => void;
  /** Runtime-only: read the overrides deferred for a new chat's first turn
   *  without draining them, so a refused start can retry with the same picks. */
  peekPendingSessionSettings: () => SessionOverridesDraft;
  /** Runtime-only: read and clear the overrides deferred for a new chat's first
   *  turn. Returns an empty object when nothing was deferred. With `sent`, the
   *  picks the accepted first message carried, whatever was picked after it left
   *  is queued behind it instead of being cleared (lib/newer-picks.ts). So is one
   *  the server left out of `applied`, the picks it says it stored. */
  consumePendingSessionSettings: (
    sent?: SessionOverridesDraft,
    startedKey?: string,
    applied?: readonly string[],
  ) => SessionOverridesDraft;
  /** Runtime-only: the queued settings change went into the chat, so its pool and its Fast mode are read from the chat again. */
  confirmQueuedSettings: () => void;
  /** Apply a new chat's deferred settings to a session created by voice before
   *  its first model turn, repeating if the picker changes mid-request. Returns
   *  the stable applied snapshot, or null when rejected. */
  applyPendingSessionSettings: (
    sessionKey: string,
    previouslyApplied?: SessionOverridesDraft,
  ) => Promise<SessionOverridesDraft | null>;
  /** Clear a successfully applied snapshot once voice has actually connected.
   *  Matching protects a newer picker change made while the call was starting. */
  confirmPendingSessionSettings: (applied: SessionOverridesDraft) => void;
}

const ChatModelCtx = createContext<ChatModelContextValue | null>(null);

/**
 * Internal context for wiring the send function from the runtime layer.
 * Kept separate so the provider tree doesn't re-render on every send ref change.
 */
const SendRefCtx = createContext<React.MutableRefObject<SendFn | null>>({ current: null });

/**
 * Internal bridge into the chat queue. Settings chosen during a live run are
 * inserted as typed FIFO controls, so later messages cannot steer past the
 * model/effort boundary into the old turn.
 */
const SessionSettingsCancelRefCtx = createContext<
  React.MutableRefObject<(() => boolean) | null>
>({ current: null });

const SessionSettingsQueueRefCtx = createContext<
  React.MutableRefObject<QueueSessionSettingsFn | null>
>({ current: null });

/**
 * Internal bridge from the chat queue: whether a settings change made now would be overwritten by, or reach, something
 * that still waits there (a queued settings change, or the chat's own first message). It then goes into the queue too.
 */
const SettingsWaitRefCtx = createContext<React.MutableRefObject<SettingsWaitFn | null>>({ current: null });

const SessionSettingsAppliedRefCtx = createContext<
  React.MutableRefObject<NotifySessionSettingsAppliedFn | null>
>({ current: null });

/**
 * Internal context flagging whether the chat has a live (committed) session.
 * The runtime layer sets this true for an existing session and once the first
 * message of a new chat is sent. Until then, picker selections defer instead of
 * applying. A ref so flipping it never re-renders the tree.
 */
const ChatStartedRefCtx = createContext<React.MutableRefObject<boolean>>({ current: false });

/**
 * Internal context carrying the live session key (for sessions.patch). Wired by
 * the runtime layer; null until the chat has a committed session.
 */
const SessionKeyRefCtx = createContext<React.MutableRefObject<string | null>>({ current: null });

interface RoutingTestPayload {
  route?: {
    autoPick?: { models?: string[] };
    primary?: { provider?: string; model?: string };
    dropped?: Array<{ reason?: string }>;
    poolId?: string;
  };
  routeDecision?: unknown;
  passedOver?: Array<{ reason?: string }>;
  /** Per chain entry, primary first: the level the ladder resolves for it
   *  and the tier that set it. */
  effort?: Array<{ model?: string; level?: string | null; source?: string | null }>;
  /** For a chat not started, where a model of its route is set to a coding app: the same with Arc picked for it. */
  onArc?: RoutingTestPayload;
}

function routePrimary(payload: unknown): string | null {
  const body = payload as RoutingTestPayload | undefined;
  const primary = body?.route?.primary;
  if (primary?.provider && primary?.model) return `${primary.provider}/${primary.model}`;
  const decision = readRouteDecision(body?.routeDecision);
  if (decision?.effectiveModel) {
    return `${decision.effectiveModel.provider}/${decision.effectiveModel.model}`;
  }
  return null;
}

/** The route names no model because every connected account was placed out of automatic use. */
function routeHasNoRoutableModel(payload: unknown): boolean {
  const body = payload as RoutingTestPayload | undefined;
  if (routePrimary(payload) !== null) return false;
  return [...(body?.route?.dropped ?? []), ...(body?.passedOver ?? [])].some(
    (row) =>
      row?.reason === "account_not_routable" ||
      row?.reason === "model_not_routable" ||
      row?.reason === "router_name" ||
      row?.reason === "not_used_in_arc",
  );
}

function routePoolId(payload: unknown): string | null {
  const raw = (payload as RoutingTestPayload | undefined)?.route?.poolId;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Whether the route is an Auto pick: a new chat on it is chosen by the decision model (runtime agents/auto-model). */
function routeIsAutoPick(payload: unknown): boolean {
  const body = payload as RoutingTestPayload | undefined;
  if (body?.route?.autoPick) return true;
  return readRouteDecision(body?.routeDecision)?.source === "auto";
}

/** The resolved level of the route's primary entry, when the payload has one. */
export function routePrimaryEffort(payload: unknown): string | null {
  const body = payload as RoutingTestPayload | undefined;
  const level = body?.effort?.[0]?.level;
  if (typeof level === "string" && level.length > 0) return level;
  const decisionEffort = readRouteDecision(body?.routeDecision)?.effectiveModel?.effort;
  return typeof decisionEffort === "string" && decisionEffort.length > 0 ? decisionEffort : null;
}

/** The chain-entry reference without its account (`@profile`) or level
 *  (`[high]`) suffix, so it keys like every other `provider/model` ref. */
function bareEntryRef(raw: string): string {
  return raw.replace(/\[[^\]]*\]$/, "").replace(/@[^/]*$/, "");
}

/** Every chain entry's resolved level and the tier that set it, keyed
 *  `provider/model`; null when the payload carries none. The source is kept
 *  because these rows are the whole ladder resolved, not only the route's own
 *  levels: a level from the Effort tab or an agent default must not read as
 *  "Set by your route". */
export function routeEntryEfforts(payload: unknown): Record<string, RouteEntryEffort> | null {
  const rows = (payload as RoutingTestPayload | undefined)?.effort;
  if (!Array.isArray(rows)) return null;
  const out: Record<string, RouteEntryEffort> = {};
  for (const row of rows) {
    if (typeof row?.model !== "string" || typeof row.level !== "string" || !row.level) continue;
    const ref = bareEntryRef(row.model);
    if (!(ref in out)) {
      out[ref] = { level: row.level, source: typeof row.source === "string" ? row.source : null };
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** What the chat's route says of the model that answers, for one place it can run. */
interface RouteAnswer {
  model: string | null;
  noRoutable: boolean;
  autoPick: boolean;
  chosenBy: ModelChosenBy | null;
  effort: string | null;
  entryEfforts: Record<string, RouteEntryEffort> | null;
  decision: RouteDecisionInfo | null;
}

function readRouteAnswer(payload: unknown): RouteAnswer {
  const body = payload as { chosenBy?: unknown; routeDecision?: unknown } | undefined;
  return {
    model: routePrimary(payload),
    noRoutable: routeHasNoRoutableModel(payload),
    autoPick: routeIsAutoPick(payload),
    chosenBy: readModelChosenBy(body?.chosenBy),
    effort: routePrimaryEffort(payload),
    entryEfforts: routeEntryEfforts(payload),
    decision: readRouteDecision(body?.routeDecision),
  };
}

/** What the chat shows of its route, by where it runs. */
export type ChatRouteFields = Pick<
  ChatModelContextValue,
  | "effectiveModel"
  | "routingModel"
  | "routedModel"
  | "routeIsAutoPick"
  | "needsModelSelection"
  | "routedEffort"
  | "routedEntryEfforts"
  | "routeDecision"
  | "routedChosenBy"
>;

/** Fast mode as a change names it. The server counts "on" only with word that its cost was shown. */
function fastFields(on: boolean): Pick<SessionOverridesDraft, "fastMode" | "fastModeCostShown"> {
  return on ? { fastMode: true, fastModeCostShown: true } : { fastMode: false };
}

function draftFast(draft: SessionOverridesDraft, on: boolean): void {
  delete draft.fastModeCostShown;
  Object.assign(draft, fastFields(on));
}

export function ChatModelProvider({ agentId, children }: { agentId?: string; children: ReactNode }) {
  const [activeModel, setActiveModel] = useState<string | null>(null);
  // Mirror of confirmedSettingsRef.current.model for render: see
  // `confirmedModel` on the context value.
  const [confirmedModel, setConfirmedModel] = useState<string | null>(null);
  const [activeEffort, setActiveEffort] = useState<string | null>(null);
  const [activeEffortIsOverride, setActiveEffortIsOverride] = useState<boolean | null>(null);
  const [activeEffortSource, setActiveEffortSource] = useState<string | null>(null);
  const [routeThinking, setRouteThinking] = useState<Record<string, string> | null>(null);
  // Guards patch responses from overwriting a newer optimistic pick.
  const modelRevisionRef = useRef(0);
  const effortRevisionRef = useRef(0);
  // The same guard for fast mode, so a reply settles only the newest pick.
  const fastRevisionRef = useRef(0);
  // Effort and fast picks of this tab the gateway has not answered for yet:
  // drafted for a new chat's first message, queued for the turn boundary, or
  // in flight. A settings read-back (chat.activity on open, on every
  // model-choice revision, after a patch elsewhere) leaves them on screen, the
  // rule the pin has (lib/sessionPinSync.ts); before, an Admin effort default
  // or a route change put the inherited level over a queued pick and cleared
  // its override flag, so a model switch then dropped it. Their reply, a
  // retraction, or the first message carrying the draft settles them.
  const unansweredPickRef = useRef({ effort: false, fast: false });
  // The model change of this tab the gateway has not answered for yet, and whether it was refused.
  const modelPickRef = useRef<{ refused: boolean } | null>(null);
  const [activeFast, setActiveFast] = useState<boolean | null>(null);
  const [autoModel, setAutoModel] = useState(false);
  const [runOn, setRunOn] = useState<string | null>(null);
  const [runOnAgentSeed, setRunOnAgentSeed] = useState(agentId ?? "");
  const [pinActor, setPinActor] = useState<{ pin: string; actor: ModelInitiatedBy } | null>(null);
  const [chatChoice, setChatChoice] = useState<{
    sessionKey: string;
    pin: string | null;
    chosenBy: ModelChosenBy | null;
    settingsRead?: boolean;
  } | null>(null);
  const restoreChatChoice = useCallback(
    (next: { sessionKey: string; pin: string | null; chosenBy: ModelChosenBy | null; settingsRead?: boolean }) => {
      setChatChoice((cur) =>
        // A read-back carries a fresh object each time: keep the state when it says the same.
        cur &&
        cur.sessionKey === next.sessionKey &&
        cur.pin === next.pin &&
        Boolean(cur.settingsRead) === Boolean(next.settingsRead) &&
        JSON.stringify(cur.chosenBy) === JSON.stringify(next.chosenBy)
          ? cur
          : next,
      );
    },
    [],
  );
  const chatSessionKey = chatChoice?.sessionKey ?? null;
  const restorePinActor = useCallback((pin: string | null, actor: ModelInitiatedBy | null) => {
    setPinActor(pin && actor ? { pin, actor } : null);
  }, []);
  const [pendingApply, setPendingApply] = useState(false);
  /** The displayed model before a change was queued; `undefined` when nothing
   *  is queued. Restored if the operator retracts the queued change. */
  const preQueuedModelRef = useRef<string | null | undefined>(undefined);
  const revertQueuedModelRef = useRef<() => void>(() => {});
  const [applyError, setApplyError] = useState<string | null>(null);
  const [modelRefusal, setModelRefusal] = useState<ModelRefusalNotice | null>(null);
  const dismissModelRefusal = useCallback(() => {
    setModelRefusal(null);
    setApplyError(null);
  }, []);
  const [modelFallback, setModelFallback] = useState<ModelFallbackNotice | null>(null);
  const [sessionRouteDecision, setSessionRouteDecision] = useState<RouteDecisionInfo | null>(null);
  const [defaultRouteDecision, setDefaultRouteDecision] = useState<RouteDecisionInfo | null>(null);
  const [temporaryFallback, setTemporaryFallback] = useState<TemporaryFallbackNotice | null>(null);
  const [rawRepinNotice, setRawRepinNotice] = useState<RepinNotice | null>(null);
  const [dismissedRepinAt, setDismissedRepinAt] = useState<number | null>(null);
  const repinNotice =
    rawRepinNotice && rawRepinNotice.at !== dismissedRepinAt ? rawRepinNotice : null;
  const dismissRepinNotice = useCallback(() => {
    setRawRepinNotice((current) => {
      if (current) setDismissedRepinAt(current.at);
      return current;
    });
  }, []);
  const [accountBilling, setAccountBilling] = useState<readonly AccountBillingRow[]>(NO_ACCOUNT_BILLING_ROWS);
  const sendRef = useRef<SendFn | null>(null);
  const sessionSettingsQueueRef = useRef<QueueSessionSettingsFn | null>(null);
  const settingsWaitRef = useRef<SettingsWaitFn | null>(null);
  const sessionSettingsAppliedRef = useRef<NotifySessionSettingsAppliedFn | null>(null);
  /** Set by the runtime layer, like the queue ref above: retracts a settings
   *  change that is still waiting for the turn boundary. */
  const sessionSettingsCancelRef = useRef<(() => boolean) | null>(null);
  // Whether the chat has a live session yet. Wired by AgentRuntimeProvider.
  const chatStartedRef = useRef(false);
  // The live session key for sessions.patch. Wired by AgentRuntimeProvider.
  const sessionKeyRef = useRef<string | null>(null);
  // Whether a run is currently streaming (settings changes made now apply next
  // turn). Wired via notifyRunState.
  const runActiveRef = useRef(false);
  // Picker settings chosen before the first message of a new chat. Drained by
  // the runtime when it sends that turn so the session is born in this mode.
  const pendingRef = useRef<SessionOverridesDraft>({});
  // Tracks which agent id the pending `runOn` pick belongs to so switching
  // agents before the chat starts drops it without mutating refs during render.
  const pendingRunOnAgentRef = useRef<string>(agentId ?? "");
  // Reset any drafted start-time Run on pick when switching agents before the chat starts.
  if (runOnAgentSeed !== (agentId ?? "")) {
    setRunOnAgentSeed(agentId ?? "");
    if (!chatStartedRef.current) {
      setRunOn(null);
    }
  }
  useEffect(() => {
    const nextAgent = agentId ?? "";
    if (!chatStartedRef.current && pendingRunOnAgentRef.current !== nextAgent) {
      delete pendingRef.current.runOn;
      pendingRunOnAgentRef.current = nextAgent;
    }
  }, [agentId]);
  // Last server-confirmed settings. Live changes are optimistic, so failed
  // queued patches must revert to this truth rather than another optimistic pick.
  const confirmedSettingsRef = useRef<{
    model: string | null;
    effort: string | null;
    effortIsOverride: boolean | null;
    effortSource: string | null;
    fast: boolean | null;
  }>({ model: null, effort: null, effortIsOverride: null, effortSource: null, fast: null });
  // Runtime WebSocket handlers run concurrently. Serialise live picker patches
  // and expose the tail as a send barrier so a turn cannot overtake its model.
  const liveSettingsPatchTailRef = useRef<Promise<boolean>>(Promise.resolve(true));
  // A pick still being checked and saved for one chat. Gone once it settles, so only a message that waited can stop.
  const sendHoldRef = useRef<{ key: string; settled: Promise<boolean> } | null>(null);
  const holdSendUntil = useCallback((settled: Promise<boolean>) => {
    const key = sessionKeyRef.current;
    // A chat with no key yet writes nothing: its pick rides the first message.
    if (!key) return;
    const hold = { key, settled: settled.catch(() => false) };
    hold.settled = hold.settled.finally(() => {
      if (sendHoldRef.current === hold) sendHoldRef.current = null;
    });
    sendHoldRef.current = hold;
  }, []);
  const heldPick = useCallback((): Promise<boolean> | null => {
    const current = () => (sendHoldRef.current?.key === sessionKeyRef.current ? sendHoldRef.current : null);
    if (!current()) return null;
    return (async () => {
      let saved = true;
      for (let hold = current(); hold; hold = current()) {
        if (!(await hold.settled)) saved = false;
      }
      return saved;
    })();
  }, []);
  const agents = useAgentList();
  const gw = useGateway();
  const [defaultModel, setDefaultModel] = useState<string | null>(null);
  // The agent's own route: as the chat will start with no place picked, and with Arc picked where that differs.
  const [routed, setRouted] = useState<{ asIs: RouteAnswer; onArc: RouteAnswer | null } | null>(null);
  // Where the chat runs was open at the last answer, or the first one isn't here yet. Only an answer closes it.
  const placeOpenRef = useRef(false);
  const [routeReads, setRouteReads] = useState(0);
  /**
   * Ask the chat's route again while its place is open: as its first run starts and ends, and once its first message is
   * accepted. The page reports a run before the message has reached the runtime, and a command's chat can get its row
   * after it was accepted, so no single one of them is sure to come after the place is settled.
   */
  const readRouteWhileOpen = useCallback(() => {
    if (placeOpenRef.current) setRouteReads((reads) => reads + 1);
  }, []);
  // The chat that was started on Arc from here, until its route answers for a started chat.
  const [startedOnArc, setStartedOnArc] = useState<string | null>(null);
  const [defaultPoolId, setDefaultPoolId] = useState<string | null>(null);
  const [routedPoolId, setRoutedPoolId] = useState<string | null>(null);
  // What the chat's own route says about its pool, with the chat it was asked for (null: no chat yet), so a read
  // that was asked before the chat existed is never taken for the chat's own answer.
  const [routedPoolContext, setRoutedPoolContext] = useState<{
    forKey: string | null;
    ctx: PoolContext;
    seq: number;
    /** The chat's pool writes when this was asked for (`gateway/chatPoolChanges.ts`). */
    writes: number;
    /** And the changes made elsewhere it was asked after. */
    changes: number;
  }>({ forKey: null, ctx: NO_POOL_CONTEXT, seq: 0, writes: 0, changes: 0 });
  // The newest change elsewhere after which the chat's route was asked for and the read failed.
  const [failedAfterChange, setFailedAfterChange] = useState<{ forKey: string | null; changes: number } | null>(null);
  // The newest route read, when it failed, with what it was asked for: it says nothing about another chat, nor about a
  // new chat's other project.
  const [failedRoute, setFailedRoute] = useState<{ agentId: string; forKey: string | null; projectId?: string } | null>(null);
  const poolWrites = useChatPoolWrites(chatSessionKey);
  // Counts the route answers, so "the route answered after the first send" is a comparison and not a guess.
  const poolRouteSeqRef = useRef(0);
  const [poolDraft, setPoolDraft] = useState<PoolDraft | null>(null);
  const poolDraftRef = useRef(poolDraft);
  poolDraftRef.current = poolDraft;
  // Set once the server has accepted the message a draft went out with, and again when the first run starts: the next
  // route answer for the chat's key, newer than this count, is the truth about the chat's pool.
  const [poolVerifyAfterSeq, setPoolVerifyAfterSeq] = useState<number | null>(null);
  // The draft's pool went out with the first message (a ref: notifyRunState reads it without re-rendering).
  const poolSentRef = useRef(false);
  // A pool change that waits in the chat's queue, with the draft to go back to if it never goes in.
  const queuedPoolRef = useRef<{ before: PoolDraft | null } | null>(null);
  // Run on or Auto changed after the first message had left: the next send says so and stops.
  const lateStartPickRef = useRef<StartOnlyPick | null>(null);
  // A chat that has not started is filed under the project the composer is scoped to, which the runtime cannot know
  // yet. The rule is the one that files it (`stampNewChatProject` in AgentRuntimeProvider): a concrete project other
  // than the Default Project, with Projects on and not in All projects; otherwise it has none, and the runtime reads
  // the Default Project, as it will for the chat.
  const projectScope = useProjectOptional();
  const blankChatProjectId =
    projectScope &&
    projectScope.enabled &&
    !projectScope.allProjects &&
    projectScope.scopeProjectId &&
    projectScope.scopeProjectId !== DEFAULT_PROJECT_ID
      ? projectScope.scopeProjectId
      : undefined;
  const [defaultAutoPick, setDefaultAutoPick] = useState(false);
  const [defaultNoRoutable, setDefaultNoRoutable] = useState(false);
  const [defaultEffort, setDefaultEffort] = useState<string | null>(null);
  const [defaultEntryEfforts, setDefaultEntryEfforts] = useState<Record<string, RouteEntryEffort> | null>(null);
  // Whether each routing.test has responded at least once. Used to gate the
  // picker's trigger label (see `modelReady`). One-way latches: once a route
  // has answered we never flip back to "loading", so a later refetch (config
  // change / reconnect) doesn't re-hide the label.
  const [defaultFetched, setDefaultFetched] = useState(false);
  const [routedFetched, setRoutedFetched] = useState(false);

  // Resolve the default + this agent's routed model via the Model Router
  // (routing.test is a pure simulation of the live resolution, so per-agent
  // rules and the implicit default are both covered). Re-resolve whenever the
  // model-choice revision moves (gateway/modelCatalogRevision.ts): a reconnect,
  // a config hot-apply (effort defaults included), a routing-table change or a
  // cooldown. That list is decided once in gateway/store.ts; this context used
  // to keep its own, which also refetched on every routing warning.
  useEffect(() => {
    // Overlapping reads (a bump while one is in flight) must not let the older
    // answer land last.
    let defaultSeq = 0;
    let agentSeq = 0;
    const fetchDefault = () => {
      if (gw.status !== "connected") return;
      const mySeq = ++defaultSeq;
      // The installation default is the same for every provider in the tab,
      // so it is read once per revision and shared (routingTestShared.ts).
      // The chat's own route below stays a read of its own.
      readRoutingTest(gw, {}).then((res) => {
        if (mySeq !== defaultSeq) return;
        if (res.ok) {
          setDefaultModel(routePrimary(res.payload));
          setDefaultPoolId(routePoolId(res.payload));
          setDefaultNoRoutable(routeHasNoRoutableModel(res.payload));
          setDefaultAutoPick(routeIsAutoPick(res.payload));
          setDefaultEffort(routePrimaryEffort(res.payload));
          setDefaultEntryEfforts(routeEntryEfforts(res.payload));
          setDefaultRouteDecision(
            readRouteDecision((res.payload as RoutingTestPayload | undefined)?.routeDecision),
          );
        }
        setDefaultFetched(true);
      });
      if (agentId) {
        const myAgentSeq = ++agentSeq;
        // Asked with the chat's own context, as its next turn builds it (the
        // runtime derives it from the chat's key): a rule on the web chat's
        // channel or scope, or a worker's kind of work, serves it as it will
        // serve the turn. Before the chat's key is known, the agent alone.
        // A blank chat already has its key but no row, so the runtime reads its project from the one named here; a chat
        // with a row keeps its own project, whatever is named.
        const context = {
          agentId,
          ...(chatSessionKey ? { chatSessionKey } : {}),
          ...(blankChatProjectId ? { projectId: blankChatProjectId } : {}),
        };
        const writes = chatPoolWrites(chatSessionKey);
        const changes = chatPoolChanges(chatSessionKey);
        const failed = () => {
          setFailedAfterChange({ forKey: chatSessionKey, changes });
          setFailedRoute({ agentId, forKey: chatSessionKey, projectId: blankChatProjectId });
        };
        if (!chatStartedRef.current) placeOpenRef.current = true;
        gw.request("routing.test", { context }).then((res) => {
          if (myAgentSeq !== agentSeq) return;
          if (res.ok) {
            setFailedRoute(null);
            const onArc = (res.payload as RoutingTestPayload | undefined)?.onArc;
            setRouted({ asIs: readRouteAnswer(res.payload), onArc: onArc ? readRouteAnswer(onArc) : null });
            placeOpenRef.current = onArc !== undefined;
            setRoutedPoolId(routePoolId(res.payload));
            poolRouteSeqRef.current += 1;
            setRoutedPoolContext({
              forKey: chatSessionKey,
              ctx: parsePoolContext(res.payload),
              seq: poolRouteSeqRef.current,
              writes,
              changes,
            });
          } else {
            failed();
          }
          setRoutedFetched(true);
        }, () => {
          if (myAgentSeq === agentSeq) failed();
        });
      } else {
        setRouted(null);
        placeOpenRef.current = false;
        setRoutedPoolId(null);
        setFailedRoute(null);
        poolRouteSeqRef.current += 1;
        setRoutedPoolContext({ forKey: null, ctx: NO_POOL_CONTEXT, seq: poolRouteSeqRef.current, writes: 0, changes: 0 });
      }
    };
    fetchDefault();
    const unsubRevision = subscribeModelCatalogRevision(fetchDefault);
    // The default's read is shared per revision, so this asks for the chat's own route alone.
    const unsubChanges = chatSessionKey ? subscribeChatPoolChanges(chatSessionKey, fetchDefault) : undefined;
    return () => {
      defaultSeq += 1;
      agentSeq += 1;
      unsubRevision();
      unsubChanges?.();
    };
  }, [gw, agentId, chatSessionKey, blankChatProjectId, routeReads]);

  // Fallback for older payloads: the agents monitor used to carry a per-agent
  // model from config; routing.test supersedes it.
  const agentModel = useMemo(() => {
    if (!agentId) return null;
    const agent = agents.find((a) => a.id === agentId);
    return agent?.model ?? null;
  }, [agentId, agents]);

  const routedChatPoolId = (agentId ? routedPoolId : null) ?? defaultPoolId;
  // A pool picked before the first message counts at once (the model picker re-scopes to it) and stays until the chat's
  // own route can say what was stored. A blank chat has its key from the start, and its route answers for that key
  // before any pick, so an answer for the key proves nothing by itself. Once the server has accepted the first message,
  // also one that still waits in the queue, the next answer for the key is the truth, whatever it says: with the pool,
  // the draft has landed; with another, that one was set since (in Chat settings, in another tab) and pays for the
  // waiting message; without any, the draft never took. The chip and the model picker then go by what the chat really
  // runs on. Settled at render time, so no frame shows the old pool.
  if (
    poolDraft?.sent &&
    poolVerifyAfterSeq !== null &&
    chatSessionKey &&
    routedPoolContext.forKey === chatSessionKey &&
    routedPoolContext.seq > poolVerifyAfterSeq
  ) {
    setPoolDraft(null);
    setPoolVerifyAfterSeq(null);
  }
  const chatPoolId = poolDraft?.poolId ?? routedChatPoolId;

  // The model is "ready" to show once nothing higher-priority can still arrive
  // and flip the label. An explicit session override is authoritative on its
  // own; otherwise wait for the global default route AND (on an agent chat) the
  // agent's own route, since the agent route outranks the default and lands a
  // beat later -- that lag is exactly the haiku-then-real flash.
  const modelReady = activeModel != null || (defaultFetched && (!agentId || routedFetched));

  // On Arc the route leaves out the models set to a coding app, so there it can name another model, payer and level.
  const routeFieldsAt = (onArc: boolean): ChatRouteFields => {
    const own = (onArc ? routed?.onArc : null) ?? routed?.asIs ?? null;
    const routedModel = own?.model ?? null;
    // Resolution chain: session override > routed (agent rules) > legacy agent
    // field (only before routing.test answers) > global default.
    const routingModel = routed ? (routedModel ?? defaultModel) : (agentModel ?? defaultModel);
    return {
      routedModel,
      routingModel,
      effectiveModel: activeModel ?? routingModel,
      // The same precedence: the agent's own route when it answered, else the default's.
      routeIsAutoPick: routedModel !== null ? own?.autoPick === true : defaultAutoPick,
      needsModelSelection:
        modelReady && activeModel == null && routingModel === null && (own?.noRoutable === true || defaultNoRoutable),
      // The same order for the level the route lands on, agent route first.
      routedEffort: (agentId ? own?.effort : null) ?? defaultEffort,
      routedEntryEfforts: (agentId ? own?.entryEfforts : null) ?? defaultEntryEfforts,
      routeDecision: sessionRouteDecision ?? (agentId ? own?.decision : null) ?? defaultRouteDecision,
      routedChosenBy: own?.chosenBy ?? null,
    };
  };
  const routeFields = routeFieldsAt(runOn === "arc" || (startedOnArc !== null && startedOnArc === chatSessionKey));
  const routeIsAutoPickNow = routeFields.routeIsAutoPick;

  // Apply a settings patch to the live session. The response entry carries the
  // runtime's truth (levels clamped to the model's catalogue effort spec, fit
  // guard applied to model switches), so state is corrected from it.
  const applyPatch = useCallback(
    async (
      patch: Record<string, unknown>,
      options: ApplyPatchOptions = {},
    ): Promise<boolean> => {
      const key = options.keyOverride ?? sessionKeyRef.current;
      if (!key) return false;
      // Snapshot the pre-patch values so a rejected patch can revert the
      // optimistic UI instead of leaving the chip/effort showing a change the
      // server never accepted.
      const snapshot = { ...confirmedSettingsRef.current };
      const modelRevision = modelRevisionRef.current;
      const effortRevision = effortRevisionRef.current;
      const fastRevision = fastRevisionRef.current;
      // The reply, success or failure, answers the picks this patch carried,
      // unless a newer pick of the same setting came since.
      const settlePicks = () => {
        if ("model" in patch && modelRevisionRef.current === modelRevision && !runActiveRef.current) {
          preQueuedModelRef.current = undefined;
        }
        if ("thinkingLevel" in patch && effortRevisionRef.current === effortRevision) {
          unansweredPickRef.current.effort = false;
        }
        if ("fastMode" in patch && fastRevisionRef.current === fastRevision) {
          unansweredPickRef.current.fast = false;
        }
      };
      const expectedModel = "model" in patch
        ? (patch.model as string | null | undefined) ?? null
        : snapshot.model;
      const expectedEffort = "thinkingLevel" in patch
        ? (patch.thinkingLevel as string | null | undefined) ?? null
        : snapshot.effort;
      const expectedFast = "fastMode" in patch
        ? (patch.fastMode as boolean | null | undefined) ?? null
        : snapshot.fast;
      const rejectPatch = (message: string): boolean => {
        options.onRefused?.();
        settlePicks();
        const stale = options.isSuperseded?.() ?? false;
        if (!stale) setApplyError(message);
        // Revert only the fields this patch touched, and only if they still
        // hold the optimistic value (a newer user change must win). They go
        // back to the server's latest truth: a read-back while the patch was
        // waiting may have moved it past the snapshot.
        const truth = confirmedSettingsRef.current;
        if (!stale && "model" in patch) {
          setActiveModel((cur) => (cur === expectedModel ? truth.model : cur));
        }
        if (
          !stale &&
          "thinkingLevel" in patch &&
          effortRevisionRef.current === effortRevision
        ) {
          setActiveEffort((cur) => (cur === expectedEffort ? truth.effort : cur));
          setActiveEffortIsOverride(truth.effortIsOverride);
          setActiveEffortSource(truth.effortSource);
        }
        if (!stale && "fastMode" in patch && fastRevisionRef.current === fastRevision) {
          setActiveFast((cur) => (cur === expectedFast ? truth.fast : cur));
        }
        if (!stale) toast.error(message);
        return stale && options.treatSupersededFailureAsApplied === true;
      };
      let res: Awaited<ReturnType<typeof gw.request>>;
      try {
        res = await gw.request("sessions.patch", { key, ...patch });
      } catch (error) {
        return rejectPatch(error instanceof Error ? error.message : "settings change failed");
      }
      const stale = options.isSuperseded?.() ?? false;
      if (!res.ok) {
        return rejectPatch(
          (res.error as { message?: string } | undefined)?.message ?? "settings change failed",
        );
      }
      settlePicks();
      if ((res.payload as { modelRefused?: unknown } | undefined)?.modelRefused) options.onRefused?.();
      if (stale) return true;
      const payload = res.payload as
        | {
            entry?: SessionsPatchEntry;
            resolved?: {
              thinkingLevel?: string;
              thinkingLevelIsOverride?: boolean;
              thinkingLevelSource?: string;
            };
            modelRefused?: {
              kind?: string;
              reason?: string;
              canBill?: boolean;
              message?: string;
            };
          }
        | undefined;
      const refusal = readModelRefusal(payload?.modelRefused, expectedModel);
      const entry = payload?.entry;
      const appliedSnapshot: AppliedSessionSettingsSnapshot = {};
      if (entry) {
        const resolvedModel = entry.providerOverride && entry.modelOverride
          ? `${entry.providerOverride}/${entry.modelOverride}`
          : null;
        confirmedSettingsRef.current.model = resolvedModel;
        setConfirmedModel(resolvedModel);
        setActiveModel((cur) => (cur === expectedModel ? resolvedModel : cur));
        appliedSnapshot.modelOverride = resolvedModel;
        if (!refusal && "model" in patch && !entry.waiting && entry.status !== "waiting") {
          appliedSnapshot.cooldownWaitCleared = true;
        }
        if (typeof payload?.resolved?.thinkingLevel === "string") {
          const resolvedEffort = payload.resolved.thinkingLevel;
          const resolvedIsOverride = payload.resolved.thinkingLevelIsOverride ??
            (entry.thinkingLevel !== undefined && entry.thinkingLevel !== null);
          const resolvedSource =
            payload.resolved.thinkingLevelSource ?? (resolvedIsOverride ? "session" : null);
          confirmedSettingsRef.current.effort = resolvedEffort;
          confirmedSettingsRef.current.effortIsOverride = resolvedIsOverride;
          confirmedSettingsRef.current.effortSource = resolvedSource;
          appliedSnapshot.thinkingLevel = resolvedEffort;
          appliedSnapshot.thinkingLevelIsOverride = resolvedIsOverride;
          appliedSnapshot.thinkingLevelSource = resolvedSource;
          if (effortRevisionRef.current === effortRevision) {
            setActiveEffort((cur) => (cur === expectedEffort ? resolvedEffort : cur));
            setActiveEffortIsOverride(resolvedIsOverride);
            setActiveEffortSource(resolvedSource);
          }
        } else if (entry.thinkingLevel !== undefined) {
          confirmedSettingsRef.current.effort = entry.thinkingLevel ?? null;
          confirmedSettingsRef.current.effortIsOverride = entry.thinkingLevel != null;
          confirmedSettingsRef.current.effortSource = entry.thinkingLevel != null ? "session" : null;
          appliedSnapshot.thinkingLevel = entry.thinkingLevel ?? null;
          appliedSnapshot.thinkingLevelIsOverride = entry.thinkingLevel != null;
          appliedSnapshot.thinkingLevelSource = entry.thinkingLevel != null ? "session" : null;
          if (effortRevisionRef.current === effortRevision) {
            setActiveEffort((cur) =>
              cur === expectedEffort ? (entry.thinkingLevel ?? null) : cur,
            );
            setActiveEffortIsOverride(entry.thinkingLevel != null);
            setActiveEffortSource(entry.thinkingLevel != null ? "session" : null);
          }
        }
        // A change that named Fast is answered by an entry without it too: the server left it out with a refused model.
        if (entry.fastMode !== undefined || "fastMode" in patch) {
          confirmedSettingsRef.current.fast = entry.fastMode ?? null;
          appliedSnapshot.fastMode = entry.fastMode ?? null;
          if (fastRevisionRef.current === fastRevision) {
            setActiveFast((cur) => (cur === expectedFast ? (entry.fastMode ?? null) : cur));
          }
        }
      } else if (refusal && "model" in patch) {
        const truth = confirmedSettingsRef.current;
        setActiveModel((cur) => (cur === expectedModel ? truth.model : cur));
      }
      if (Object.keys(appliedSnapshot).length > 0 && !options.keyOverride) {
        sessionSettingsAppliedRef.current?.(appliedSnapshot);
      } else if (Object.keys(appliedSnapshot).length > 0 && options.keyOverride === sessionKeyRef.current) {
        sessionSettingsAppliedRef.current?.(appliedSnapshot);
      }
      if (refusal) {
        // Soft refusal (`{ ok: true, modelRefused }`): keep state honest with
        // the server's kept model in `entry` and surface the truthful refusal
        // notice instead of silently reverting. Context-fit refusals (no
        // policy reason / `MODEL_TOO_SMALL`) already write a durable transcript
        // entry, so only policy/availability refusals fire an extra toast.
        setApplyError(refusal.message);
        setModelRefusal(refusal);
        const isPolicyRefusal =
          Boolean(refusal.reason) || (Boolean(refusal.kind) && refusal.kind !== "MODEL_TOO_SMALL");
        if (isPolicyRefusal) toast.error(refusal.message);
        if (!runActiveRef.current) setPendingApply(false);
        return false;
      }
      if (!options.preserveErrorOnSuccess) {
        setApplyError(null);
        setModelRefusal(null);
      }
      if ("model" in patch) {
        setModelFallback(null);
        setTemporaryFallback(null);
      }
      // Run params freeze at turn start: a direct change landing mid-run only
      // takes effect on the next turn; an idle direct patch is already live.
      if (runActiveRef.current) setPendingApply(true);
      else setPendingApply(false);
      return true;
    },
    [gw],
  );

  const queueLivePatch = useCallback(
    (patch: Record<string, unknown>) => {
      const sessionKey = sessionKeyRef.current;
      if (!sessionKey) return;
      const setsModel = "model" in patch;
      const modelPick = setsModel ? { refused: false } : modelPickRef.current;
      if (setsModel) modelPickRef.current = modelPick;
      const fastRevision = fastRevisionRef.current;
      const pending = liveSettingsPatchTailRef.current
        .catch(() => false)
        .then(async (previousApplied) => {
          let change = patch;
          // Fast turned on while a model change was unanswered was turned on for that model, at that model's cost.
          if (!setsModel && modelPick?.refused && patch.fastMode === true) {
            const { fastMode: _fastMode, fastModeCostShown: _costShown, ...rest } = patch;
            if (sessionKeyRef.current === sessionKey && fastRevisionRef.current === fastRevision) {
              unansweredPickRef.current.fast = false;
              setActiveFast(confirmedSettingsRef.current.fast);
            }
            if (Object.keys(rest).length === 0) return previousApplied;
            change = rest;
          }
          const applied = await applyPatch(
            change,
            {
              keyOverride: sessionKey,
              isSuperseded: () => sessionKeyRef.current !== sessionKey,
              preserveErrorOnSuccess: !previousApplied,
              treatSupersededFailureAsApplied: true,
              ...(setsModel && modelPick ? { onRefused: () => { modelPick.refused = true; } } : {}),
            },
          );
          if (setsModel && modelPickRef.current === modelPick) modelPickRef.current = null;
          return previousApplied && applied;
        });
      liveSettingsPatchTailRef.current = pending;
      void pending;
    },
    [applyPatch],
  );

  /**
   * Put a settings change into the chat's queue. The next send waits until the server has it, and stops if the server
   * refused it: the picker then goes back to what the chat has, so a change that still waits there is taken out too.
   * Null when there is no queue to put it in.
   */
  const queueSettings = useCallback((patch: Record<string, unknown>, sessionKey?: string): Promise<boolean> | null => {
    const queued = sessionSettingsQueueRef.current?.(patch, sessionKey);
    if (!queued) return null;
    const taken = Promise.resolve(queued).then((ok) => {
      if (!ok) {
        sessionSettingsCancelRef.current?.();
        revertQueuedModelRef.current();
      }
      return ok;
    });
    const before = liveSettingsPatchTailRef.current.catch(() => false);
    liveSettingsPatchTailRef.current = Promise.all([before, taken]).then(([earlier, ok]) => earlier && ok);
    return taken;
  }, []);

  const awaitPendingSessionSettings = useCallback(async (): Promise<boolean> => {
    if (lateStartPickRef.current) {
      toast.error(startOnlyPickMessage(lateStartPickRef.current));
      lateStartPickRef.current = null;
      return false;
    }
    let saved = true;
    for (;;) {
      const pending = liveSettingsPatchTailRef.current;
      const hold = sendHoldRef.current;
      if (hold?.key === sessionKeyRef.current) {
        // A pick refused in the chat's queue is in the tail too: read both, so it stops this message and not the next.
        if (!(await hold.settled)) saved = false;
        continue;
      }
      const applied = await pending.catch(() => false);
      if (pending !== liveSettingsPatchTailRef.current) continue;
      if (sendHoldRef.current?.key === sessionKeyRef.current) continue;
      liveSettingsPatchTailRef.current = Promise.resolve(true);
      return saved && applied;
    }
  }, []);

  const applyQueuedSessionSettings = useCallback(
    async (sessionKey: string, patch: SessionOverridesDraft): Promise<boolean> =>
      await applyPatch(patch, {
        keyOverride: sessionKey,
        isSuperseded: () => sessionKeyRef.current !== sessionKey,
        treatSupersededFailureAsApplied: true,
      }),
    [applyPatch],
  );

  const queueOrApplyLivePatch = useCallback(
    (patch: SessionOverridesDraft) => {
      // Queue into the turn-boundary control ONLY while a run is actively
      // streaming/running. On an idle started session, apply via sessions.patch
      // immediately so Use persists right away instead of sitting in pendingApply.
      // Also while something in the chat's queue would overwrite the change or run on it too early.
      if ((runActiveRef.current || settingsWaitRef.current?.()) && queueSettings(patch)) {
        setPendingApply(true);
        return;
      }
      const direct = Object.fromEntries(
        Object.entries(patch).filter(([, value]) => value !== undefined),
      );
      if (Object.keys(direct).length > 0) queueLivePatch(direct);
    },
    [queueLivePatch, queueSettings],
  );

  /** Put the effort the picker shows back to the server's, dropping a pick
   *  of this tab that will now never be sent. */
  const revertUnansweredEffort = useCallback(() => {
    if (!unansweredPickRef.current.effort) return;
    unansweredPickRef.current.effort = false;
    const truth = confirmedSettingsRef.current;
    setActiveEffort(truth.effort);
    setActiveEffortIsOverride(truth.effortIsOverride);
    setActiveEffortSource(truth.effortSource);
  }, []);

  const selectModel = useCallback(
    (modelId: string | null, effort?: string | null, fast?: boolean) => {
      modelRevisionRef.current += 1;
      setApplyError(null);
      setModelRefusal(null);
      // Remember what was showing BEFORE this choice queued, so retracting the
      // queued change can put the picker back. The optimistic setActiveModel
      // below is why the operator saw their discarded pick stay ticked: the
      // row went away and the local state did not.
      // Only the FIRST queued choice records it -- picking three models before
      // the turn boundary must revert to where you started, not to your
      // second thoughts.
      setActiveModel((previous) => {
        if (preQueuedModelRef.current === undefined) {
          preQueuedModelRef.current = previous;
        }
        return modelId;
      });
      // A manual switch resolves any fallback mismatch server-side once applied;
      // on a live idle chat wait for sessions.patch success so a refusal keeps
      // any active temporaryFallback honest.
      const live = chatStartedRef.current && sessionKeyRef.current;
      if (!live) {
        setModelFallback(null);
        setTemporaryFallback(null);
      }
      // B53: the level goes in the same change as the model. A kept level is
      // named in it; "takes its own level" takes off any level this tab chose
      // and has not sent yet, because the runtime would otherwise clamp that
      // level onto the new model while the picker shows the new model's own
      // (a model-only switch clears a chosen level, ruling O3).
      if (typeof effort === "string") {
        effortRevisionRef.current += 1;
        unansweredPickRef.current.effort = true;
        setActiveEffort(effort);
        setActiveEffortIsOverride(true);
        setActiveEffortSource("session");
      } else if (effort === null) {
        revertUnansweredEffort();
      }
      // Fast goes in the same change too: a refused model then leaves it out, and the chat's old model never runs fast
      // at a cost that was shown for another one.
      if (fast !== undefined) {
        fastRevisionRef.current += 1;
        unansweredPickRef.current.fast = true;
        setActiveFast(fast);
      }
      if (live) {
        // Every live-chat change gets the same visible turn-boundary control.
        // Repeated selections update that one row before the next message.
        queueOrApplyLivePatch({
          model: modelId ?? null,
          ...(effort === undefined ? {} : { thinkingLevel: effort ?? undefined }),
          ...(fast === undefined ? {} : fastFields(fast)),
        });
        return;
      }
      // New chat with no session yet: record it; the first message carries it
      // in the agent call's sessionOverrides so no command turn fires up front.
      // Any pick, following routing included, takes Auto off.
      delete pendingRef.current.autoModel;
      setAutoModel(false);
      if (modelId) pendingRef.current.model = modelId;
      else delete pendingRef.current.model;
      if (typeof effort === "string") pendingRef.current.thinkingLevel = effort;
      else if (effort === null) delete pendingRef.current.thinkingLevel;
      if (fast !== undefined) draftFast(pendingRef.current, fast);
    },
    [queueOrApplyLivePatch, revertUnansweredEffort],
  );

  const isChatStarted = useCallback(() => Boolean(chatStartedRef.current && sessionKeyRef.current), []);

  const selectAuto = useCallback(() => {
    if (chatStartedRef.current && sessionKeyRef.current) return;
    // Auto picks the model and its effort, so a drafted model or level goes.
    delete pendingRef.current.model;
    delete pendingRef.current.thinkingLevel;
    pendingRef.current.autoModel = true;
    setActiveModel(null);
    setModelFallback(null);
    setAutoModel(true);
  }, []);

  const selectRunOn = useCallback((harness: string | null) => {
    if (chatStartedRef.current && sessionKeyRef.current) return;
    const normalized = typeof harness === "string" ? harness.trim() : "";
    pendingRunOnAgentRef.current = agentId ?? "";
    if (!normalized || normalized === "auto") {
      delete pendingRef.current.runOn;
      setRunOn(null);
      return;
    }
    pendingRef.current.runOn = normalized;
    setRunOn(normalized);
  }, [agentId]);

  const selectEffort = useCallback(
    (level: string) => {
      effortRevisionRef.current += 1;
      unansweredPickRef.current.effort = true;
      setActiveEffort(level);
      setActiveEffortIsOverride(true);
      setActiveEffortSource("session");
      if (chatStartedRef.current && sessionKeyRef.current) {
        queueOrApplyLivePatch({ thinkingLevel: level });
      } else {
        pendingRef.current.thinkingLevel = level;
      }
    },
    [queueOrApplyLivePatch],
  );

  const selectFast = useCallback(
    (on: boolean) => {
      fastRevisionRef.current += 1;
      unansweredPickRef.current.fast = true;
      setActiveFast(on);
      if (chatStartedRef.current && sessionKeyRef.current) {
        queueOrApplyLivePatch(fastFields(on));
      } else {
        draftFast(pendingRef.current, on);
      }
    },
    [queueOrApplyLivePatch],
  );

  const selectPool = useCallback(
    async (poolId: string | null, opts?: { coversChildren?: boolean }): Promise<boolean> => {
      const key = sessionKeyRef.current;
      if (chatStartedRef.current && key && settingsWaitRef.current?.()) {
        const queued = queueSettings({
          poolId,
          ...(opts?.coversChildren !== undefined ? { poolCoversChildren: opts.coversChildren } : {}),
        });
        if (queued) {
          queuedPoolRef.current ??= { before: poolDraftRef.current };
          poolSentRef.current = false;
          setPoolVerifyAfterSeq(null);
          setPoolDraft(poolId === null ? null : { poolId, coversChildren: opts?.coversChildren ?? true, sent: false });
          return await queued;
        }
      }
      if (chatStartedRef.current && key) {
        // A live chat: written now, as the operator's pick, and every reader of the route asks again.
        try {
          const res = await gw.request("sessions.patch", {
            key,
            poolId,
            ...(opts?.coversChildren !== undefined ? { poolCoversChildren: opts.coversChildren } : {}),
          });
          if (!res.ok) {
            toast.error((res.error as { message?: string } | undefined)?.message ?? "Could not change this chat's account pool.");
            return false;
          }
        } catch (error) {
          toast.error(error instanceof Error ? error.message : "Could not change this chat's account pool.");
          // No answer came, so it may have been stored all the same.
          noteChatPoolWritten(key);
          markModelCatalogChanged();
          return false;
        }
        noteChatPoolWritten(key);
        // A live write is the truth now: any draft from before the chat started is superseded.
        poolSentRef.current = false;
        setPoolDraft(null);
        setPoolVerifyAfterSeq(null);
        markModelCatalogChanged();
        return true;
      }
      // A chat that has not started: nothing to write yet, the pick rides the first message.
      if (poolId === null) {
        delete pendingRef.current.poolId;
        delete pendingRef.current.poolCoversChildren;
        poolSentRef.current = false;
        setPoolDraft(null);
        return true;
      }
      const coversChildren = opts?.coversChildren ?? pendingRef.current.poolCoversChildren ?? true;
      pendingRef.current.poolId = poolId;
      pendingRef.current.poolCoversChildren = coversChildren;
      poolSentRef.current = false;
      setPoolDraft({ poolId, coversChildren, sent: false });
      return true;
    },
    [gw, queueSettings],
  );

  /** The draft as a new chat may send it. Auto, picked or picked for by the route, chooses a model whose cost was never
   *  shown, so Fast mode stays behind. Left out, not sent as off: a saved "off" would also overrule a model configured
   *  as fast. */
  const withoutFastForAuto = useCallback((draft: SessionOverridesDraft): SessionOverridesDraft => {
    if (!draft.autoModel && (draft.model || !routeIsAutoPickNow)) return draft;
    const { fastMode: _fastMode, fastModeCostShown: _costShown, ...rest } = draft;
    return rest;
  }, [routeIsAutoPickNow]);

  const peekPendingSessionSettings = useCallback((): SessionOverridesDraft => {
    const snapshot: SessionOverridesDraft = { ...pendingRef.current };
    if (pendingRunOnAgentRef.current !== (agentId ?? "")) {
      delete snapshot.runOn;
    }
    dropLevelForSignIn(snapshot, agentId);
    return withoutFastForAuto(snapshot);
  }, [agentId, withoutFastForAuto]);

  /**
   * Show the Fast the chat has stored, after a message or a queued change that carried it: its model may have been
   * refused, and Fast is then left out with it. A newer pick stays on screen.
   */
  const readFastAgain = useCallback(async (sessionKey: string) => {
    const revision = fastRevisionRef.current;
    let stored: boolean | null;
    try {
      const res = await gw.request("chat.activity", { sessionKey });
      const answer = res.ok ? (res.payload as { fastMode?: unknown } | undefined)?.fastMode : undefined;
      // null is an answer: the chat has no Fast setting, which is not the same as a saved "off".
      if (typeof answer === "boolean") stored = answer;
      else if (answer === null) stored = null;
      else return;
    } catch {
      return;
    }
    if (sessionKeyRef.current !== sessionKey || fastRevisionRef.current !== revision) return;
    confirmedSettingsRef.current.fast = stored;
    setActiveFast(stored);
    // The chat hook too: it tells a later reset of Fast from a chat that never had it.
    sessionSettingsAppliedRef.current?.({ fastMode: stored });
  }, [gw]);

  const consumePendingSessionSettings = useCallback((
    sent?: SessionOverridesDraft,
    startedKey?: string,
    applied?: readonly string[],
  ): SessionOverridesDraft => {
    const drafted: SessionOverridesDraft = { ...pendingRef.current };
    // The message left Fast out for Auto. Taken out here too, or it would count as picked since and be written to the chat.
    const drained = withoutFastForAuto(drafted);
    if (pendingRunOnAgentRef.current !== (agentId ?? "")) {
      delete drained.runOn;
    }
    // Where the chat really started decides, not a Run on picked too late to count.
    if (onAntigravitySignIn(agentId, (sent ?? drained).runOn)) delete drained.thinkingLevel;
    pendingRef.current = {};
    const { carried, wanted } = settledPicks(sent ?? drained, drained, applied) as {
      carried: SessionOverridesDraft;
      wanted: SessionOverridesDraft;
    };
    const { patch, startOnly } = newerPicks(carried, wanted);
    // The server refused the model: the chat runs on its usual one.
    if (drained.model !== undefined && wanted.model === undefined) setActiveModel(null);
    if ("poolId" in patch) {
      // The pool on screen is the newer one, which is not the one that went out.
      queuedPoolRef.current = {
        before:
          typeof carried.poolId === "string"
            ? { poolId: carried.poolId, coversChildren: carried.poolCoversChildren !== false, sent: true }
            : null,
      };
    } else if (typeof drained.poolId === "string") {
      // The server stored the pool as it accepted this message, so from here the chat's own route says which one pays,
      // also while the message waits: another pool can be set for the chat meanwhile. Asked now, and once more as the
      // first run starts.
      poolSentRef.current = true;
      setPoolDraft((current) => (current ? { ...current, sent: true } : current));
      const acceptedKey = startedKey ?? sessionKeyRef.current;
      if (acceptedKey) {
        setPoolVerifyAfterSeq(poolRouteSeqRef.current);
        noteChatPoolMayHaveChanged(acceptedKey);
      }
    }
    // The draft rides the first message, which has no patch reply: the
    // picks in it are sent, and the session's read-back is their answer. A
    // sticky fallback promotion during that first run must then land on the
    // picker (lib/sessionPinSync.ts), and the read-back's level must show.
    // A newer pick is not settled by that answer: it waits, and what the message carried is what it falls back to.
    preQueuedModelRef.current = "model" in patch ? (carried.model ?? null) : undefined;
    unansweredPickRef.current = { effort: "thinkingLevel" in patch, fast: "fastMode" in patch };
    if ("thinkingLevel" in patch) {
      const level = carried.thinkingLevel ?? null;
      Object.assign(confirmedSettingsRef.current, {
        effort: level,
        effortIsOverride: level !== null,
        effortSource: level !== null ? "session" : null,
      });
    }
    if ("fastMode" in patch) confirmedSettingsRef.current.fast = carried.fastMode ?? null;
    if ((sent ?? drained).runOn === "arc") setStartedOnArc(startedKey ?? sessionKeyRef.current);
    readRouteWhileOpen();
    // The first message carries Auto and Run on; clear their new-chat drafts on drain.
    setAutoModel(false);
    setRunOn(null);
    // Left out for Auto: the chat was started without it, or it is taken off again behind the message.
    if (
      drafted.fastMode !== undefined &&
      drained.fastMode === undefined &&
      (carried.fastMode === undefined || patch.fastMode === null)
    ) {
      setActiveFast(null);
    }
    // Left out with a refused model, as far as the page can tell; the chat's own row says it for certain.
    if (drained.fastMode === true && wanted.fastMode !== true) setActiveFast(wanted.fastMode ?? null);
    const left = sent ?? drained;
    const chatKey = startedKey ?? sessionKeyRef.current;
    if (left.model && left.fastMode === true && !("fastMode" in patch) && chatKey) void readFastAgain(chatKey);
    lateStartPickRef.current = startOnly;
    if (startOnly && drained.autoModel === true && carried.autoModel !== true) setActiveModel(carried.model ?? null);
    if (Object.keys(patch).length > 0) {
      if (queueSettings(patch, startedKey)) setPendingApply(true);
      else queueLivePatch(patch);
    }
    return drained;
  }, [agentId, queueLivePatch, queueSettings, readFastAgain, readRouteWhileOpen, withoutFastForAuto]);

  /** Read the chat's own pool again; the draft on screen stays until that answer. */
  const readPoolAgain = useCallback(() => {
    setPoolDraft((current) => (current ? { ...current, sent: true } : current));
    setPoolVerifyAfterSeq(poolRouteSeqRef.current);
    markModelCatalogChanged();
  }, []);

  const confirmQueuedSettings = useCallback(() => {
    const fastWaited = unansweredPickRef.current.fast;
    preQueuedModelRef.current = undefined;
    unansweredPickRef.current = { effort: false, fast: false };
    setPendingApply(false);
    if (fastWaited && sessionKeyRef.current) void readFastAgain(sessionKeyRef.current);
    if (!queuedPoolRef.current) return;
    queuedPoolRef.current = null;
    readPoolAgain();
  }, [readFastAgain, readPoolAgain]);

  const applyPendingSessionSettings = useCallback(
    async (
      sessionKey: string,
      previouslyApplied?: SessionOverridesDraft,
    ): Promise<SessionOverridesDraft | null> => {
      let previous: SessionOverridesDraft | null = previouslyApplied ?? null;
      for (;;) {
        const pending = { ...pendingRef.current };
        if (previous && sameSessionOverrides(previous, pending)) return pending;
        const patch: Record<string, unknown> = { ...withoutFastForAuto(pending) };
        // Auto and Run on are start-time only and never sessions.patch keys: a voice
        // call runs on its own route, so neither is patched here.
        delete patch.autoModel;
        delete patch.runOn;
        // The model can be taken back out of the draft. If the
        // user returns to the routed default while an earlier patch is in
        // flight, explicitly clear the model already written to the prepared
        // session instead of treating the now-empty draft as a no-op.
        if (previous?.model !== undefined && pending.model === undefined) {
          patch.model = null;
        }
        // The same for Fast mode an earlier patch turned on, when the chat now starts on Auto.
        if (previous && withoutFastForAuto(previous).fastMode !== undefined && patch.fastMode === undefined) {
          patch.fastMode = null;
        }
        if (Object.keys(patch).length > 0) {
          const applied = await applyPatch(
            patch,
            {
              keyOverride: sessionKey,
              isSuperseded: () => !sameSessionOverrides(pending, pendingRef.current),
            },
          );
          if (!applied) {
            // A superseded choice may fail after the user has already picked
            // something else. Keep moving towards the latest draft; only a
            // failure of the still-current snapshot should stop voice startup.
            if (sameSessionOverrides(pending, pendingRef.current)) {
              // The picker shows Fast off again, so the draft lets go of it: another model must not bring it back.
              if (patch.fastMode === true) {
                delete pendingRef.current.fastMode;
                delete pendingRef.current.fastModeCostShown;
              }
              return null;
            }
            continue;
          }
        }
        if (sameSessionOverrides(pending, pendingRef.current)) return pending;
        previous = pending;
      }
    },
    [applyPatch, withoutFastForAuto],
  );

  const confirmPendingSessionSettings = useCallback((applied: SessionOverridesDraft) => {
    for (const [key, value] of Object.entries(applied)) {
      if (pendingRef.current[key] === value) delete pendingRef.current[key];
    }
    // Left out for Auto: the chat was started without it, so the page shows it off.
    if (applied.fastMode !== undefined && withoutFastForAuto(applied).fastMode === undefined) setActiveFast(null);
  }, [withoutFastForAuto]);

  /**
   * Put the picker back after a queued change is retracted.
   *
   * Nothing was sent -- a queued settings change is local until the turn
   * boundary -- so the honest display is whatever was showing before it was
   * queued. Without this the row disappears and the discarded model stays
   * ticked, which is what the operator hit: "when i clicked remove the model
   * in the queue, my picker remained on the model i had chosen".
   */
  /**
   * Retract a queued model change entirely: drop the pending row and put the
   * picker back to what it was showing. Returns false when nothing was
   * waiting, so the caller can fall through to its normal behaviour rather
   * than swallowing the click.
   */
  const cancelQueuedModelChange = useCallback((): boolean => {
    if (!sessionSettingsCancelRef.current?.()) return false;
    revertQueuedModelRef.current();
    return true;
  }, []);

  const revertQueuedModel = useCallback(() => {
    const queuedPool = queuedPoolRef.current;
    if (queuedPool) {
      queuedPoolRef.current = null;
      setPoolDraft(queuedPool.before);
      // The chat's record holds the pool its first message carried, also while that one waits, or one set since.
      readPoolAgain();
    }
    // The chat keeps one settings control, so retracting it retracts every
    // pick that rode in it: the model, and an effort or fast pick (before,
    // an effort-only change left its level and the hourglass on screen).
    const previous = preQueuedModelRef.current;
    const effortWaiting = unansweredPickRef.current.effort;
    const fastWaiting = unansweredPickRef.current.fast;
    if (previous === undefined && !effortWaiting && !fastWaiting) return;
    if (previous !== undefined) {
      preQueuedModelRef.current = undefined;
      setActiveModel(previous);
    }
    revertUnansweredEffort();
    if (fastWaiting) {
      unansweredPickRef.current.fast = false;
      setActiveFast(confirmedSettingsRef.current.fast);
    }
    setPendingApply(false);
  }, [readPoolAgain, revertUnansweredEffort]);
  revertQueuedModelRef.current = revertQueuedModel;

  const restoreModel = useCallback((modelId: string | null) => {
    confirmedSettingsRef.current.model = modelId;
    setConfirmedModel(modelId);
    setActiveModel(modelId);
  }, []);

  const isModelPickPending = useCallback(() => preQueuedModelRef.current !== undefined, []);

  const restoreSettings = useCallback(
    (settings: {
      thinkingLevel?: string | null;
      thinkingLevelIsOverride?: boolean | null;
      thinkingLevelSource?: string | null;
      routeThinking?: Record<string, string> | null;
      fastMode?: boolean | null;
    }) => {
      // The server's values always become the truth a failed or retracted
      // pick reverts to; they reach the screen unless a pick of this tab is
      // still waiting for its reply (see unansweredPickRef).
      const showEffort = !unansweredPickRef.current.effort;
      const showFast = !unansweredPickRef.current.fast;
      if (
        showEffort &&
        (settings.thinkingLevel !== undefined || settings.thinkingLevelIsOverride !== undefined)
      ) {
        effortRevisionRef.current += 1;
      }
      if (settings.thinkingLevel !== undefined) {
        confirmedSettingsRef.current.effort = settings.thinkingLevel;
        if (showEffort) setActiveEffort(settings.thinkingLevel);
      }
      if (settings.thinkingLevelIsOverride !== undefined) {
        confirmedSettingsRef.current.effortIsOverride = settings.thinkingLevelIsOverride;
        if (showEffort) setActiveEffortIsOverride(settings.thinkingLevelIsOverride);
      }
      if (settings.thinkingLevelSource !== undefined) {
        confirmedSettingsRef.current.effortSource = settings.thinkingLevelSource;
        if (showEffort) setActiveEffortSource(settings.thinkingLevelSource);
      }
      if (settings.routeThinking !== undefined) {
        setRouteThinking(settings.routeThinking);
      }
      if (settings.fastMode !== undefined) {
        confirmedSettingsRef.current.fast = settings.fastMode;
        if (showFast) setActiveFast(settings.fastMode);
      }
    },
    [],
  );

  const restoreFallback = useCallback((fallback: ModelFallbackNotice | null) => {
    setModelFallback(fallback);
  }, []);

  const restoreRouteDecision = useCallback((decision: RouteDecisionInfo | null) => {
    setSessionRouteDecision((cur) => (sameRouteDecision(cur, decision) ? cur : decision));
  }, []);

  const restoreTemporaryFallback = useCallback((fallback: TemporaryFallbackNotice | null) => {
    setTemporaryFallback((cur) => (sameTemporaryFallback(cur, fallback) ? cur : fallback));
  }, []);

  const restoreRepinNotice = useCallback((notice: RepinNotice | null) => {
    setRawRepinNotice((cur) => (sameRepinNotice(cur, notice) ? cur : notice));
  }, []);

  const restoreAccountBilling = useCallback((rows: readonly AccountBillingRow[]) => {
    setAccountBilling(rows);
  }, []);

  const notifyRunState = useCallback((running: boolean) => {
    const wasRunning = runActiveRef.current;
    runActiveRef.current = running;
    if (running !== wasRunning) readRouteWhileOpen();
    // A new run picked up the patched session entry — the change is live.
    if (running && !wasRunning) {
      // The first run of a chat whose draft pool went out: the pool is stored (or refused) by now, so ask the chat's own
      // route again and let its next answer settle the draft.
      if (poolSentRef.current) {
        poolSentRef.current = false;
        setPoolVerifyAfterSeq(poolRouteSeqRef.current);
        markModelCatalogChanged();
      }
      // A change picked during the first send still waits behind this run.
      if (settingsWaitRef.current?.() === "settings") return;
      setPendingApply(false);
      // The queued change has gone into a turn; there is no longer a prior
      // state to revert to, and keeping one would let a later retraction undo
      // a change that already took effect.
      preQueuedModelRef.current = undefined;
    }
  }, [readRouteWhileOpen]);

  return (
    <ChatStartedRefCtx.Provider value={chatStartedRef}>
      <SessionKeyRefCtx.Provider value={sessionKeyRef}>
        <SessionSettingsCancelRefCtx.Provider value={sessionSettingsCancelRef}>
        <SessionSettingsQueueRefCtx.Provider value={sessionSettingsQueueRef}>
        <SettingsWaitRefCtx.Provider value={settingsWaitRef}>
        <SessionSettingsAppliedRefCtx.Provider value={sessionSettingsAppliedRef}>
          <SendRefCtx.Provider value={sendRef}>
            <ChatModelCtx.Provider
              value={{
                activeModel,
                confirmedModel,
                ...routeFields,
                routeAt: (place) => routeFieldsAt(place === "arc"),
                defaultModel,
                agentId,
                blankChatProjectId,
                poolId: chatPoolId,
                poolContext: routedPoolContext.ctx,
                poolContextOutdated:
                  routedPoolContext.forKey === chatSessionKey &&
                  (routedPoolContext.writes !== poolWrites ||
                    (failedAfterChange?.forKey === chatSessionKey &&
                      failedAfterChange.changes > routedPoolContext.changes)),
                poolRouteFailed:
                  failedRoute !== null &&
                  failedRoute.agentId === agentId &&
                  failedRoute.forKey === chatSessionKey &&
                  failedRoute.projectId === blankChatProjectId,
                poolDraft,
                selectPool,
                modelReady,
                sessionSettingsRead: Boolean(chatChoice?.settingsRead === true),
                activeEffort,
                activeEffortIsOverride,
                activeEffortSource,
                routeThinking,
                activeFast,
                pendingApply,
                revertQueuedModel,
                cancelQueuedModelChange,
                applyError,
                modelRefusal,
                dismissModelRefusal,
                temporaryFallback,
                repinNotice,
                dismissRepinNotice,
                modelFallback,
                accountBilling,
                selectModel,
                autoModel,
                selectAuto,
                runOn,
                selectRunOn,
                isChatStarted,
                selectEffort,
                selectFast,
                awaitPendingSessionSettings,
                holdSendUntil,
                heldPick,
                applyQueuedSessionSettings,
                restoreModel,
                restorePinActor,
                pinActor,
                restoreChatChoice,
                sessionChosenBy:
                  chatChoice?.chosenBy ? { pin: chatChoice.pin, chosenBy: chatChoice.chosenBy } : null,
                isModelPickPending,
                restoreSettings,
                restoreFallback,
                restoreRouteDecision,
                restoreTemporaryFallback,
                restoreRepinNotice,
                restoreAccountBilling,
                notifyRunState,
                peekPendingSessionSettings,
                consumePendingSessionSettings,
                confirmQueuedSettings,
                applyPendingSessionSettings,
                confirmPendingSessionSettings,
              }}
            >
              {children}
            </ChatModelCtx.Provider>
          </SendRefCtx.Provider>
        </SessionSettingsAppliedRefCtx.Provider>
        </SettingsWaitRefCtx.Provider>
        </SessionSettingsQueueRefCtx.Provider>
        </SessionSettingsCancelRefCtx.Provider>
      </SessionKeyRefCtx.Provider>
    </ChatStartedRefCtx.Provider>
  );
}

export function useChatModel(): ChatModelContextValue {
  const ctx = useContext(ChatModelCtx);
  if (!ctx) throw new Error("useChatModel must be used within ChatModelProvider");
  return ctx;
}

/**
 * Non-throwing variant: returns null when rendered outside a ChatModelProvider.
 * Used by surfaces that may render in non-chat trees -- e.g. the in-chat error
 * card, which lives inside the thread (with a provider) today but shouldn't
 * hard-crash if reused elsewhere. The caller hides the model-switch affordance
 * when this is null.
 */
export function useChatModelOptional(): ChatModelContextValue | null {
  return useContext(ChatModelCtx);
}

/** Used by the runtime layer to wire the send function. */
export function useChatModelSendRef(): React.MutableRefObject<SendFn | null> {
  return useContext(SendRefCtx);
}

/** Used by the runtime layer to wire typed turn-boundary settings controls. */
export function useChatModelSessionSettingsQueueRef(): React.MutableRefObject<
  QueueSessionSettingsFn | null
> {
  return useContext(SessionSettingsQueueRefCtx);
}

/** Used by the runtime layer to say whether a settings change must go into the chat's queue. */
export function useChatModelSettingsWaitRef(): React.MutableRefObject<SettingsWaitFn | null> {
  return useContext(SettingsWaitRefCtx);
}

/** Used by the runtime layer to advance newest-applied-wins generation when a
 *  direct `sessions.patch` succeeds, so an out-of-order `chat.activity` poll
 *  never reverts an applied pick. */
export function useChatModelSessionSettingsAppliedRef(): React.MutableRefObject<
  NotifySessionSettingsAppliedFn | null
> {
  return useContext(SessionSettingsAppliedRefCtx);
}

/** Used by the runtime layer to flag when the chat has a live session, so the
 *  picker switches from "defer until first message" to "apply immediately". */
export function useChatModelSessionSettingsCancelRef(): React.MutableRefObject<
  (() => boolean) | null
> {
  return useContext(SessionSettingsCancelRefCtx);
}

export function useChatModelChatStartedRef(): React.MutableRefObject<boolean> {
  return useContext(ChatStartedRefCtx);
}

/** Used by the runtime layer to wire the live session key for sessions.patch. */
export function useChatModelSessionKeyRef(): React.MutableRefObject<string | null> {
  return useContext(SessionKeyRefCtx);
}

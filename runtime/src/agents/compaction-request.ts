import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { getSessionEntry, resolveStorePath } from "../config/sessions.js";
import { appendSystemEntryWarm } from "../gateway/system-entry.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-events.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { SessionPin } from "../sessions/session-pins.js";
import { agentNamedAccountOfRow } from "./auth-profiles/agent-named-account.js";
import { chatGivesUpAccount } from "./auth-profiles/drop-agent-named-account.js";
import { operatorRouterPick } from "./auth-profiles/operator-router-pick.js";
import { pickedAccountToHold } from "./auth-profiles/picked-account-hold.js";
import { sessionPickedAccountId } from "./auth-profiles/session-picked-account.js";
import { ensureAuthProfileStore } from "./auth-profiles/store.js";
import { type CompactionActivityOutcome, compactionBroadcastKey } from "./compaction-activity.js";
import type { CompactionCallUsage } from "./compaction-cache-call.js";
import { COMPACT_ONLY_TIMEOUT_MS } from "./compaction-deadlines.js";
import { latchCompactionRequest, releaseCompactionRequest } from "./compaction-service.js";
import {
  type CompactionAutoCause,
  type CompactionRequestSource,
  isNeedlessCompactionSkip,
} from "./compaction-status.js";
import { offerRunCompaction, type AgentCompactionOffer } from "./pi-embedded-runner/run/agent-compaction-seam.js";
import type { CompactOnlyOutcome } from "./pi-embedded-runner/run/compact-only.js";
import { loadStoredSessionLastTurn } from "./pi-embedded-runner/run/session-last-turn-store.js";
import { readSessionLastTurn, type SessionLastTurn } from "./pi-embedded-runner/run/session-last-turn.js";
import {
  bindLastTurnToPlace,
  readSessionTurnPlace,
  type SessionTurnPlace,
} from "./pi-embedded-runner/run/session-turn-place.js";
import { hasPendingSessionTurn } from "./pi-embedded-runner/runs.js";
import { isEmbeddedPiRunActive, runEmbeddedPiAgent } from "./pi-embedded.js";
import {
  formatPreCompactionNoticeText,
  inspectPreCompactionCheckForSession,
  PRE_COMPACTION_CHECK_NOTICE_SOURCE,
  type PreCompactionCheckInspection,
  type PreCompactionCheckOutcome,
  type PreCompactionCheckSkipReason,
  runPreCompactionCheck,
} from "./pins/pre-compaction-check.js";
import { UNREADABLE_ACCOUNT_POOL_ID } from "./routing/pools-store.js";
import { resolveTurnPoolIdOfSession } from "./routing/session-pool-scope.js";

/**
 * The one entry for a compaction someone asks for: "Compact now" (the gateway
 * method `chat.compact`), `/compact`, and idle
 * (private-repo/1p/plans/session-compaction-strategies/sections/05-outside-a-live-turn.md).
 *
 * - **A turn is running:** the request joins it, and the turn compacts at its
 *   next safe seam and goes on, as the agent's own request does
 *   (run/agent-compaction-seam.ts).
 * - **None is running:** the request is recorded through the compaction
 *   service, which latches the session, and a run that only compacts starts
 *   on the session's lane (run/compact-only.ts). Its request is the session's
 *   last turn's, so the provider reads it from its cache.
 * - **One is already under way:** the request joins it, so the chat shows one.
 *
 * When the run that only compacts makes no compaction, the caller's fallback
 * makes one if it gave one (the separate compactor, for an operator who asked);
 * idle gives none and skips.
 */

const log = createSubsystemLogger("compaction/request");

/** The chat's account pools, or its project's, could not be read: no compaction call is made. */
export const ACCOUNT_POOLS_UNREADABLE_REASON = "account_pools_unreadable";

export type CompactionRoute = { provider: string; model: string; authProfileId?: string };

export type SessionCompactionRequest = {
  /** The session's canonical key. */
  sessionKey: string;
  /** Other keys the session is stored or run under, to find its running turn and its last turn by. */
  aliasKeys?: readonly string[];
  /** The session's current transcript id: a last turn recorded for an earlier transcript is not repeated. */
  sessionId: string;
  source: CompactionRequestSource;
  requestedBy?: string;
  /** With source `auto`: why the runtime asks, the trigger at a turn's end or idle, recorded on the episode's `requested` entry. */
  autoCause?: CompactionAutoCause;
  /**
   * What the run that only compacts repeats. Omitted, the last turn this
   * process ran for the session, else the one stored on its row
   * (run/session-last-turn-store.ts), which is how a restart keeps it.
   */
  turn?: SessionLastTurn;
  /** The model and account to compact on; omitted, the last turn's. */
  route?: CompactionRoute;
  /** Compact on that route or not at all: no other model, no other account. */
  onlyRoute?: boolean;
  /**
   * False when the compaction must not join a running turn: idle compacts only
   * a session nobody is using, and skips one whose turn is running or waiting.
   */
  joinRunningTurn?: boolean;
  /** Summary instructions (`/compact <instructions>`): only the separate compactor applies them. */
  instructions?: string;
  /** Pin ids confirmed at the `oc_subagents compact` gate for an agent-asked compaction. */
  confirmedPins?: readonly string[];
};

export type SessionCompactionOutcome =
  /** Joined the running turn, which compacts at its next seam. */
  | { status: "joined_turn" }
  /** Joined the compaction already under way. */
  | { status: "joined"; episodeId: string }
  | {
      status: "compacted";
      episodeId: string;
      by: "cache_call" | "compactor";
      tokensAfter?: number;
      /** With `cache_call`: the summary call's token figures, when the run reported them. */
      usage?: CompactionCallUsage;
    }
  /**
   * `declined`: the compactor ran and compacted nothing, history intact, and its own
   * status entry tells the chat why. `benign`: of those, the ones where nothing needed
   * compacting (isNeedlessCompactionSkip), which are no failure to report.
   */
  | {
      status: "not_compacted";
      episodeId?: string;
      reason: string;
      /** Redacted single-line error summary when `reason` is `"run_failed"`. */
      error?: string;
      declined?: true;
      benign?: true;
    };

/** What the separate compactor made, for a caller that falls back to it: `ok` when it ran without failing. */
export type CompactorFallbackResult = { ok: boolean; compacted: boolean; tokensAfter?: number; reason?: string };

export type SessionCompactionDeps = {
  offerToRunningTurn: (sessionKeys: readonly string[]) => AgentCompactionOffer;
  /** A turn of the session is running or dispatched and waiting. */
  turnUnderWay: (params: { sessionId: string; sessionKeys: readonly string[] }) => boolean;
  /** This process's record of the session's last turn, else its row's. */
  readLastTurn: (sessionKeys: readonly string[]) => SessionLastTurn | undefined;
  /**
   * Latches the session for a new episode, or joins the one in flight, and
   * writes nothing (compaction-service.ts, `latchCompactionRequest`): the
   * executor writes the episode's `requested` entry when it starts, after the
   * compaction call, so the call finds the transcript as the last turn left it.
   */
  latchRequest: (
    sessionKey: string,
    origin: { requestSource: CompactionRequestSource; autoCause?: CompactionAutoCause },
  ) => { episodeId: string; started: boolean };
  /** Releases the latch and announces the episode's end with its outcome (compaction-activity.ts). */
  releaseRequest: (sessionKey: string, episodeId: string, outcome?: CompactionActivityOutcome) => void;
  /** The chat's account pools cannot be read, so nothing may pay for its compaction. */
  accountPoolsUnreadable?: (sessionKey: string) => boolean;
  runCompactOnly: (params: {
    turn: SessionLastTurn;
    request: SessionCompactionRequest;
    episodeId: string;
  }) => Promise<CompactOnlyOutcome>;
  /** The separate compactor, under the same episode; omitted, a skip stays a skip. */
  fallback?: (episodeId: string, opts?: { confirmedPins?: readonly string[] }) => Promise<CompactorFallbackResult>;
  /** A compaction was made: the caller's bookkeeping (the session's compaction count). */
  onCompacted?: (tokensAfter: number | undefined) => Promise<void> | void;
  /** This request opened a new episode, which is now under way; for a caller that answers before it ends. */
  onStarted?: (episodeId: string) => void;
  /** Inspect whether an operator-requested compaction has `pre-compaction` pins to run first. */
  inspectPreCompactionCheck?: (params: {
    sessionKey: string;
    aliasKeys?: readonly string[];
  }) => PreCompactionCheckInspection;
  /** Emit one plain operator-visible notice strip (started or skipped) in the chat transcript. */
  emitPreCompactionNotice?: (params: {
    sessionKey: string;
    episodeId: string;
    event: "started" | "skipped";
    text: string;
    reason?: PreCompactionCheckSkipReason;
  }) => Promise<void> | void;
  /** Run one bounded hidden `pre-compaction-check` turn before compacting. */
  runPreCompactionCheck?: (params: {
    turn: SessionLastTurn;
    request: SessionCompactionRequest;
    episodeId: string;
    pins: readonly SessionPin[];
    loadedTools: readonly string[];
  }) => Promise<PreCompactionCheckOutcome | { status: "skipped"; reason: PreCompactionCheckSkipReason }>;
};

function sessionKeysOf(request: SessionCompactionRequest): string[] {
  return [request.sessionKey, ...(request.aliasKeys ?? [])].filter((key, index, keys) => {
    return key.trim().length > 0 && keys.indexOf(key) === index;
  });
}

/**
 * Pure. The last turn a run that only compacts may repeat, or why there is none:
 * the caller's record over this process's, and never one from an earlier
 * transcript of the session (a reset starts a new one).
 */
export function chooseCompactOnlyTurn(params: {
  given?: SessionLastTurn;
  recorded?: SessionLastTurn;
  sessionId: string;
}): { turn: SessionLastTurn } | { turn: undefined; reason: "no_last_turn" | "last_turn_stale" } {
  const turn = params.given ?? params.recorded;
  if (!turn) {
    return { turn: undefined, reason: "no_last_turn" };
  }
  return turn.sessionId === params.sessionId ? { turn } : { turn: undefined, reason: "last_turn_stale" };
}

function summarizeCompactionError(error: unknown): string {
  const sanitized = formatErrorMessage(error)
    .replace(/SecretRef\s+"[^"]*"/g, "SecretRef")
    .replace(/\s+/g, " ")
    .trim();
  const base = sanitized || (error instanceof Error ? error.name : typeof error);
  return base.length > 240 ? `${base.slice(0, 239)}…` : base;
}

async function compactWithFallback(params: {
  deps: SessionCompactionDeps;
  episodeId: string;
  skipReason: string;
  error?: string;
  confirmedPins?: readonly string[];
}): Promise<SessionCompactionOutcome> {
  const { deps, episodeId } = params;
  if (!deps.fallback) {
    return {
      status: "not_compacted",
      episodeId,
      reason: params.skipReason,
      ...(params.error ? { error: params.error } : {}),
    };
  }
  log.info(`evt=compaction_request_fallback reason=${params.skipReason} episode=${episodeId}`);
  const result = params.confirmedPins?.length
    ? await deps.fallback(episodeId, { confirmedPins: params.confirmedPins })
    : await deps.fallback(episodeId);
  if (!result.compacted) {
    return {
      status: "not_compacted",
      episodeId,
      reason: result.reason ?? (result.ok ? "nothing_to_compact" : params.skipReason),
      // Ran and compacted nothing: a refusal (a base prompt past the window,
      // nothing left once the recent part is kept) keeps its reason and is no
      // "nothing to compact"; only a needless skip is benign.
      ...(result.ok ? { declined: true as const } : {}),
      ...(result.ok && isNeedlessCompactionSkip(result.reason) ? { benign: true as const } : {}),
    };
  }
  await deps.onCompacted?.(result.tokensAfter);
  return { status: "compacted", episodeId, by: "compactor", tokensAfter: result.tokensAfter };
}

async function emitPreCompactionNoticeSafe(
  deps: SessionCompactionDeps,
  params: {
    sessionKey: string;
    episodeId: string;
    event: "started" | "skipped";
    text: string;
    reason?: PreCompactionCheckSkipReason;
  },
): Promise<void> {
  if (!deps.emitPreCompactionNotice) {
    return;
  }
  try {
    await deps.emitPreCompactionNotice(params);
  } catch (error) {
    log.warn(
      `evt=pre_compaction_notice_failed episode=${params.episodeId} event=${params.event} error=${JSON.stringify(summarizeCompactionError(error))}`,
    );
  }
}

function inspectPreCompactionCheckSafe(
  deps: SessionCompactionDeps,
  request: SessionCompactionRequest,
): PreCompactionCheckInspection {
  if (request.source !== "user" || !deps.inspectPreCompactionCheck) {
    return { state: "none" };
  }
  try {
    return deps.inspectPreCompactionCheck({ sessionKey: request.sessionKey, aliasKeys: request.aliasKeys });
  } catch (error) {
    log.warn(
      `evt=pre_compaction_inspect_failed session=${request.sessionKey} error=${JSON.stringify(summarizeCompactionError(error))}`,
    );
    return { state: "none" };
  }
}

/** Asks for a compaction of a session now. Never throws for an expected failure. */
export async function requestSessionCompaction(
  request: SessionCompactionRequest,
  deps: SessionCompactionDeps,
): Promise<SessionCompactionOutcome> {
  const sessionKeys = sessionKeysOf(request);
  const preCheck = inspectPreCompactionCheckSafe(deps, request);
  // Only look up `lastTurn` ahead of `offerToRunningTurn` / `instructions` when
  // an eligible pre-compaction check might run; otherwise keep the fast path
  // untouched and let non-check sessions join a running turn at its next seam.
  const preCheckChosen =
    preCheck.state === "eligible"
      ? chooseCompactOnlyTurn({
          given: request.turn,
          recorded: deps.readLastTurn(sessionKeys),
          sessionId: request.sessionId,
        })
      : undefined;
  const willRunPreCompactionCheck =
    preCheck.state === "eligible" && Boolean(preCheckChosen?.turn) && Boolean(deps.runPreCompactionCheck);
  const preCheckSkipReason: PreCompactionCheckSkipReason | undefined =
    preCheck.state === "skipped"
      ? preCheck.reason
      : preCheck.state === "eligible" && preCheckChosen && !preCheckChosen.turn
        ? preCheckChosen.reason
        : undefined;
  // The new call cannot take summary instructions, and a running turn's seam
  // makes the new call; only when an eligible pre-compaction check will
  // actually run do we bypass the running turn's seam so pinned saves run first.
  if (request.joinRunningTurn === false) {
    if (deps.turnUnderWay({ sessionId: request.sessionId, sessionKeys })) {
      return { status: "not_compacted", reason: "turn_under_way" };
    }
  } else if (!request.instructions?.trim() && !willRunPreCompactionCheck) {
    const offer = deps.offerToRunningTurn(sessionKeys);
    if (offer.accepted) {
      if (preCheckSkipReason && preCheck.state !== "none") {
        await emitPreCompactionNoticeSafe(deps, {
          sessionKey: request.sessionKey,
          episodeId: `joined-turn-${request.sessionId}`,
          event: "skipped",
          reason: preCheckSkipReason,
          text: formatPreCompactionNoticeText({
            event: "skipped",
            reason: preCheckSkipReason,
            pinCount: preCheck.pins.length,
          }),
        });
      }
      log.info(`evt=compaction_request outcome=joined_turn source=${request.source} session=${request.sessionKey}`);
      return { status: "joined_turn" };
    }
  }
  const waitingForRunningTurn =
    willRunPreCompactionCheck && deps.turnUnderWay({ sessionId: request.sessionId, sessionKeys });
  const recorded = deps.latchRequest(request.sessionKey, {
    requestSource: request.source,
    ...(request.autoCause ? { autoCause: request.autoCause } : {}),
  });
  if (!recorded.started) {
    log.info(`evt=compaction_request outcome=joined episode=${recorded.episodeId} session=${request.sessionKey}`);
    return { status: "joined", episodeId: recorded.episodeId };
  }
  const episodeId = recorded.episodeId;
  let settled: SessionCompactionOutcome | undefined;
  try {
    deps.onStarted?.(episodeId);
    settled = await compactLatched({
      request,
      deps,
      sessionKeys,
      episodeId,
      preCheck,
      preCheckChosen,
      waitingForRunningTurn,
    });
    return settled;
  } finally {
    // Every exit, once: the episode's end goes to the chat with its outcome,
    // or as a failure when the request threw. The compaction's own terminal
    // entry clears the same latch; a skip before it writes one is why this
    // one exists.
    deps.releaseRequest(request.sessionKey, episodeId, settled ? activityOutcomeOf(settled) : undefined);
  }
}

/** Pure. How a request's outcome reads as the end of its episode. */
export function activityOutcomeOf(outcome: SessionCompactionOutcome): CompactionActivityOutcome {
  if (outcome.status === "compacted") {
    return { completed: true };
  }
  if (outcome.status === "not_compacted") {
    return {
      completed: false,
      reason: outcome.reason,
      ...(outcome.declined ? { declined: true } : {}),
      ...(outcome.benign ? { benign: true } : {}),
    };
  }
  // Joining never latches an episode, so it never ends one; read as nothing done.
  return { completed: false, benign: true, reason: outcome.status };
}

async function compactLatched(params: {
  request: SessionCompactionRequest;
  deps: SessionCompactionDeps;
  sessionKeys: readonly string[];
  episodeId: string;
  preCheck: PreCompactionCheckInspection;
  preCheckChosen?: ReturnType<typeof chooseCompactOnlyTurn>;
  waitingForRunningTurn: boolean;
}): Promise<SessionCompactionOutcome> {
  const { request, deps, episodeId, preCheck } = params;
  // Before the pinned saves, the last turn's repeat and the separate compactor: each is a paid call, and the last turn's
  // record names the pool it paid from, not that the chat's pools can be read now.
  if (deps.accountPoolsUnreadable?.(request.sessionKey)) {
    log.warn(`evt=compaction_request_pools_unreadable episode=${episodeId} session=${request.sessionKey}`);
    return { status: "not_compacted", episodeId, reason: ACCOUNT_POOLS_UNREADABLE_REASON };
  }
  let confirmedPins = request.confirmedPins;
  if (preCheck.state === "skipped") {
    await emitPreCompactionNoticeSafe(deps, {
      sessionKey: request.sessionKey,
      episodeId,
      event: "skipped",
      reason: preCheck.reason,
      text: formatPreCompactionNoticeText({
        event: "skipped",
        reason: preCheck.reason,
        pinCount: preCheck.pins.length,
      }),
    });
  } else if (preCheck.state === "eligible") {
    const preChosen =
      params.preCheckChosen ??
      chooseCompactOnlyTurn({
        given: request.turn,
        recorded: deps.readLastTurn(params.sessionKeys),
        sessionId: request.sessionId,
      });
    if (!preChosen.turn) {
      await emitPreCompactionNoticeSafe(deps, {
        sessionKey: request.sessionKey,
        episodeId,
        event: "skipped",
        reason: preChosen.reason,
        text: formatPreCompactionNoticeText({
          event: "skipped",
          reason: preChosen.reason,
          pinCount: preCheck.pins.length,
        }),
      });
    } else if (deps.runPreCompactionCheck) {
      await emitPreCompactionNoticeSafe(deps, {
        sessionKey: request.sessionKey,
        episodeId,
        event: "started",
        text: formatPreCompactionNoticeText({
          event: "started",
          pinCount: preCheck.pins.length,
          waitingForRunningTurn: params.waitingForRunningTurn,
        }),
      });
      const checkOutcome = await deps.runPreCompactionCheck({
        turn: preChosen.turn,
        request,
        episodeId,
        pins: preCheck.pins,
        loadedTools: preCheck.loadedTools,
      });
      if (checkOutcome.status === "skipped") {
        await emitPreCompactionNoticeSafe(deps, {
          sessionKey: request.sessionKey,
          episodeId,
          event: "skipped",
          reason: checkOutcome.reason,
          text: formatPreCompactionNoticeText({
            event: "skipped",
            reason: checkOutcome.reason,
            pinCount: preCheck.pins.length,
          }),
        });
      } else if (checkOutcome.confirmedPins.length > 0) {
        confirmedPins = checkOutcome.confirmedPins;
      }
    }
  }
  const effectiveRequest: SessionCompactionRequest = confirmedPins?.length ? { ...request, confirmedPins } : request;
  if (effectiveRequest.instructions?.trim()) {
    return await compactWithFallback({ deps, episodeId, skipReason: "instructions", confirmedPins });
  }
  const chosen =
    params.preCheckChosen ??
    chooseCompactOnlyTurn({
      given: request.turn,
      recorded: deps.readLastTurn(params.sessionKeys),
      sessionId: request.sessionId,
    });
  if (!chosen.turn) {
    return await compactWithFallback({ deps, episodeId, skipReason: chosen.reason, confirmedPins });
  }
  let outcome: CompactOnlyOutcome;
  let runError: string | undefined;
  try {
    outcome = await deps.runCompactOnly({ turn: chosen.turn, request: effectiveRequest, episodeId });
  } catch (error) {
    // A run that throws before its outcome (no account for the route, a lane
    // withdrawn) made no compaction. Idle logs the failure once at warn with
    // session, step and error; other callers log here.
    runError = summarizeCompactionError(error);
    if (request.autoCause !== "idle") {
      log.warn(`evt=compaction_request_run_failed episode=${episodeId} error=${JSON.stringify(runError)}`);
    }
    outcome = { compacted: false, reason: "run_failed", detail: runError };
  }
  if (outcome.compacted) {
    await deps.onCompacted?.(outcome.tokensAfter);
    // The cache figures say whether the summary call read the conversation from the cache.
    const usage = outcome.usage;
    const figures = usage
      ? ` cacheRead=${usage.cacheRead} cacheWrite=${usage.cacheWrite} input=${usage.input} output=${usage.output}` +
        (usage.reasoning !== undefined ? ` reasoning=${usage.reasoning}` : "")
      : "";
    log.info(`evt=compaction_request outcome=compacted by=cache_call${figures} episode=${episodeId}`);
    return {
      status: "compacted",
      episodeId,
      by: "cache_call",
      tokensAfter: outcome.tokensAfter,
      ...(usage ? { usage } : {}),
    };
  }
  return await compactWithFallback({ deps, episodeId, skipReason: outcome.reason, error: runError, confirmedPins });
}

/**
 * Whether a compaction would run on an account the live row holds that no person named, and the chat gives it up now
 * (`auth-profiles/drop-agent-named-account.ts`). It makes no call: the chat's next turn is placed on another account.
 */
function asksKeptAccount(
  profileId: string | undefined,
  place: SessionTurnPlace,
  config: PlayerOneConfig,
  turn: { model?: string; poolId?: string },
): boolean {
  const storePath = resolveStorePath(config.session?.store, { agentId: place.agentId });
  const entry = getSessionEntry(storePath, place.sessionKeys[0] ?? "");
  const account = agentNamedAccountOfRow(entry);
  return (
    entry !== undefined &&
    account !== undefined &&
    account === profileId?.trim() &&
    chatGivesUpAccount(entry, ensureAuthProfileStore(place.agentDir, { allowKeychainPrompt: false }), account, {
      cfg: config,
      ...(turn.model ? { modelId: turn.model } : {}),
      ...(turn.poolId ? { poolId: turn.poolId } : {}),
    })
  );
}

/** The last turn, on the live row's picked account alone while no other may answer for it (`pickedAccountToHold`). */
function onHeldAccount(turn: SessionLastTurn, place: SessionTurnPlace, config: PlayerOneConfig): SessionLastTurn {
  const storePath = resolveStorePath(config.session?.store, { agentId: place.agentId });
  const entry = getSessionEntry(storePath, place.sessionKeys[0] ?? "");
  const store = entry ? ensureAuthProfileStore(place.agentDir, { allowKeychainPrompt: false }) : undefined;
  const held = store
    ? pickedAccountToHold(entry, store, turn.provider, turn.poolId, { cfg: config, modelId: turn.model })
    : undefined;
  return held ? { ...turn, authProfileId: held, authProfileIdSource: "user", allowedProfileIds: [held] } : turn;
}

/** The last turn on the account picked for the chat now, or a thread's parent; the turn's own where neither shows. */
function onPickOfNow(turn: SessionLastTurn, place: SessionTurnPlace, config: PlayerOneConfig): SessionLastTurn {
  const storePath = resolveStorePath(config.session?.store, { agentId: place.agentId });
  const sessionKey = place.sessionKeys[0] ?? "";
  const { pickedAccountId: lastTurnPick, ...rest } = turn;
  const picked = sessionPickedAccountId({
    entry: getSessionEntry(storePath, sessionKey),
    sessionKey,
    storePath,
    agentDir: place.agentDir,
    turn: { cfg: config, modelId: turn.model, poolId: turn.poolId },
    ...(lastTurnPick ? { lastTurnPick } : {}),
  });
  return picked ? { ...rest, pickedAccountId: picked } : rest;
}

/**
 * Whether the live row's model is the operator's own router pick that the router's connection answers. The last turn
 * doesn't record it (`PER_TURN_FIELDS`), so a run that repeats the turn reads it from the row as it is now.
 */
function asksRouterConnection(
  turn: SessionLastTurn,
  route: CompactionRoute | undefined,
  place: SessionTurnPlace,
  config: PlayerOneConfig,
): boolean {
  const storePath = resolveStorePath(config.session?.store, { agentId: place.agentId });
  const entry = getSessionEntry(storePath, place.sessionKeys[0] ?? "");
  return (
    entry !== undefined &&
    operatorRouterPick(entry, {
      cfg: config,
      store: ensureAuthProfileStore(place.agentDir, { allowKeychainPrompt: false }),
      provider: route?.provider ?? turn.provider,
      modelId: route?.model ?? turn.model,
      ...(turn.poolId ? { poolId: turn.poolId } : {}),
    })?.by === "connection"
  );
}

/**
 * The run that only compacts, as the runner starts it: the last turn, in the
 * session's own place, with this request's route and episode.
 *
 * The transcript, workspace and agent directory decide what the run reads and
 * where it writes the summary, so they are the session's live row's and the
 * configuration's (run/session-turn-place.ts), whatever record the turn came
 * from; a turn that names others is refused and makes no call.
 */
export async function runCompactOnlyTurn(params: {
  turn: SessionLastTurn;
  request: SessionCompactionRequest;
  episodeId: string;
}): Promise<CompactOnlyOutcome> {
  const { request, episodeId } = params;
  const config = loadConfig();
  const place = readSessionTurnPlace({ config, sessionKeys: sessionKeysOf(request) });
  const bound = place ? bindLastTurnToPlace(params.turn, place) : { ok: false as const, reason: "no_row" as const };
  if (!bound.ok) {
    log.warn(`evt=compact_only_turn_refused reason=${bound.reason} episode=${episodeId} session=${request.sessionKey}`);
    return { compacted: false, reason: "last_turn_refused", detail: bound.reason };
  }
  const route = request.route;
  const pickedTurn = place ? onPickOfNow(bound.turn, place, config) : bound.turn;
  const turn = place && !route ? onHeldAccount(pickedTurn, place, config) : pickedTurn;
  const operatorPickedModel = place !== undefined && asksRouterConnection(turn, route, place, config);
  if (place && asksKeptAccount(route?.authProfileId ?? turn.authProfileId, place, config, { ...turn, ...route })) {
    return { compacted: false, reason: "last_turn_refused", detail: "account_only_when_picked" };
  }
  const runId = `compact-${episodeId}`;
  // Its frames name the chat, as a turn's do. It emits no lifecycle end to
  // clear the context, so it is cleared here.
  registerAgentRunContext(runId, { sessionKey: compactionBroadcastKey(request.sessionKey) });
  try {
    return await runRegisteredCompactOnly({ turn, config, route, request, episodeId, runId, operatorPickedModel });
  } finally {
    clearAgentRunContext(runId);
  }
}

async function runRegisteredCompactOnly(params: {
  turn: SessionLastTurn;
  config: ReturnType<typeof loadConfig>;
  route: CompactionRoute | undefined;
  request: SessionCompactionRequest;
  episodeId: string;
  runId: string;
  operatorPickedModel: boolean;
}): Promise<CompactOnlyOutcome> {
  const { turn, config, route, request, episodeId } = params;
  const result = await runEmbeddedPiAgent({
    ...turn,
    config,
    ...(route
      ? {
          provider: route.provider,
          model: route.model,
          authProfileId: route.authProfileId,
          authProfileIdSource: route.authProfileId ? ("user" as const) : turn.authProfileIdSource,
        }
      : {}),
    ...(params.operatorPickedModel ? { operatorPickedModel: true } : {}),
    prompt: "",
    runId: params.runId,
    timeoutMs: COMPACT_ONLY_TIMEOUT_MS,
    compactOnly: {
      operationId: episodeId,
      requestSource: request.source,
      ...(request.requestedBy ? { requestedBy: request.requestedBy } : {}),
      ...(request.autoCause ? { autoCause: request.autoCause } : {}),
      ...(request.confirmedPins?.length ? { confirmedPins: request.confirmedPins } : {}),
      ...(request.onlyRoute ? { onlyRoute: true } : {}),
    },
  });
  return result.compactOnly ?? { compacted: false, reason: "call_not_made", detail: "no_outcome" };
}

/**
 * One hidden, timeout-bounded `pre-compaction-check` turn ahead of an
 * operator-requested compaction, using the session's last turn bound to its
 * live place.
 */
async function runLivePreCompactionCheckTurn(params: {
  config: PlayerOneConfig;
  turn: SessionLastTurn;
  request: SessionCompactionRequest;
  episodeId: string;
  pins: readonly SessionPin[];
  loadedTools: readonly string[];
}): Promise<PreCompactionCheckOutcome | { status: "skipped"; reason: PreCompactionCheckSkipReason }> {
  const { config, request, episodeId } = params;
  const place = readSessionTurnPlace({ config, sessionKeys: sessionKeysOf(request) });
  const bound = place ? bindLastTurnToPlace(params.turn, place) : { ok: false as const, reason: "no_row" as const };
  if (!bound.ok) {
    log.warn(
      `evt=pre_compaction_check_refused reason=${bound.reason} episode=${episodeId} session=${request.sessionKey}`,
    );
    return { status: "skipped", reason: "last_turn_refused" };
  }
  const route = request.route;
  const pickedTurn = place ? onPickOfNow(bound.turn, place, config) : bound.turn;
  const boundTurn = place && !route ? onHeldAccount(pickedTurn, place, config) : pickedTurn;
  const operatorPickedModel = place !== undefined && asksRouterConnection(boundTurn, route, place, config);
  if (
    place &&
    asksKeptAccount(route?.authProfileId ?? boundTurn.authProfileId, place, config, { ...boundTurn, ...route })
  ) {
    return { status: "skipped", reason: "last_turn_refused" };
  }
  const runId = `pre-compaction-check-${episodeId}`;
  return await runPreCompactionCheck({
    sessionKey: request.sessionKey,
    episodeId,
    pins: params.pins,
    loadedTools: params.loadedTools,
    deferTimeoutUntilStarted: true,
    runCheckTurn: async ({ inputSystemEntry, abortSignal, timeoutMs, onTurnStarted, onConfirmed }) => {
      registerAgentRunContext(runId, {
        sessionKey: compactionBroadcastKey(request.sessionKey),
        inputSystemEntry,
        isControlUiVisible: false,
      });
      try {
        const result = await runEmbeddedPiAgent({
          ...boundTurn,
          config,
          ...(route
            ? {
                provider: route.provider,
                model: route.model,
                authProfileId: route.authProfileId,
                authProfileIdSource: route.authProfileId ? ("user" as const) : boundTurn.authProfileIdSource,
              }
            : {}),
          ...(operatorPickedModel ? { operatorPickedModel: true } : {}),
          prompt: "",
          runId,
          inputSystemEntry,
          suppressAssistantDisplay: true,
          suppressLifecycleEvents: true,
          disableMessageTool: true,
          clientTools: undefined,
          hasRepliedRef: undefined,
          closedToSteering: "compaction",
          timeoutMs,
          abortSignal,
          withdrawSignal: abortSignal,
          onRunStarted: onTurnStarted,
          onPreCompactionConfirmed: onConfirmed,
        });
        if (result?.meta?.error) {
          throw new Error(result.meta.error.message || result.meta.error.kind);
        }
      } finally {
        clearAgentRunContext(runId);
      }
    },
  });
}

/** The live effects, for a caller that supplies only its own fallback and bookkeeping. */
export function liveSessionCompactionDeps(
  own: Pick<SessionCompactionDeps, "fallback" | "onCompacted"> & { cfg?: PlayerOneConfig },
): SessionCompactionDeps {
  const { cfg, ...rest } = own;
  const resolveCfg = () => cfg ?? loadConfig();
  return {
    offerToRunningTurn: (sessionKeys) => offerRunCompaction(sessionKeys, "user_requested"),
    turnUnderWay: ({ sessionId, sessionKeys }) =>
      isEmbeddedPiRunActive(sessionId) || sessionKeys.some((key) => hasPendingSessionTurn(key)),
    // The row's record after a restart, which a stale one cannot pass:
    // chooseCompactOnlyTurn refuses another transcript's.
    readLastTurn: (sessionKeys) =>
      readSessionLastTurn(sessionKeys) ?? loadStoredSessionLastTurn({ config: resolveCfg(), sessionKeys }),
    latchRequest: (sessionKey, origin) => latchCompactionRequest({ sessionKey, origin }),
    releaseRequest: releaseCompactionRequest,
    accountPoolsUnreadable: (sessionKey) =>
      resolveTurnPoolIdOfSession({ sessionKey, config: resolveCfg() }) === UNREADABLE_ACCOUNT_POOL_ID,
    runCompactOnly: runCompactOnlyTurn,
    inspectPreCompactionCheck: ({ sessionKey, aliasKeys }) =>
      inspectPreCompactionCheckForSession({ cfg: resolveCfg(), sessionKey, aliasKeys }),
    emitPreCompactionNotice: async ({ sessionKey, episodeId, event, text, reason }) => {
      await appendSystemEntryWarm({
        sessionKey,
        type: "system-notice",
        severity: "info",
        text,
        data: {
          source: PRE_COMPACTION_CHECK_NOTICE_SOURCE,
          event,
          episodeId,
          ...(reason ? { reason } : {}),
        },
        idempotencyKey: `pre-compaction-check-notice:${episodeId}:${event}`,
      });
    },
    runPreCompactionCheck: ({ turn, request, episodeId, pins, loadedTools }) =>
      runLivePreCompactionCheckTurn({ config: resolveCfg(), turn, request, episodeId, pins, loadedTools }),
    ...rest,
  };
}

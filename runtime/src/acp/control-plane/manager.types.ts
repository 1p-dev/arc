import type { PlayerOneConfig } from "../../config/config.js";
import type {
  HarnessChosenBy,
  SessionAcpIdentity,
  SessionAcpIdentityReconcile,
  AcpSessionRuntimeOptions,
  ModelInitiatedBy,
  ModelRule,
  SessionAcpMeta,
  SessionEntry,
} from "../../config/sessions/types.js";
import type { HarnessSeatWaitInfo } from "../harness-seat.js";
import type { AcpRuntimeError } from "../runtime/errors.js";
import { requireAcpRuntimeBackend } from "../runtime/registry.js";
import {
  listAcpSessionEntries,
  type PickedSessionPool,
  readAcpSessionEntry,
  type upsertAcpSessionMeta,
} from "../runtime/session-meta.js";
import type {
  AcpRuntime,
  AcpRuntimeCapabilities,
  AcpRuntimeEvent,
  AcpRuntimeHandle,
  AcpRuntimePromptMode,
  AcpRuntimeSessionMode,
  AcpRuntimeStatus,
} from "../runtime/types.js";
import { upsertAcpSessionMetaAndKind } from "./harness-chat-kind.js";
import { DEFAULT_HARNESS_ENDPOINT_DEPS, type HarnessEndpointDeps } from "./harness-endpoint.js";
import type { AcpIdentityReconcileSummary } from "./identity-reconcile-policy.js";
import type { HarnessSessionStart } from "./manager.hand-over-meta.js";

/** What a harness agent's row says about where its sessions' models come from. */
export type HarnessAgentRouting = {
  /** Its routing profile; absent for its harness's built-in one. */
  routingProfile?: string;
  /** True when an agent (rather than the operator) attached `routingProfile`. */
  routingProfileNotByPerson?: true;
  /** The paired computer its sessions run on; absent for this installation. */
  machine?: string;
  /** Its own sign-in's home on that computer (`signInHome`); absent for the account's own home. */
  signInHome?: string;
};

export type AcpSessionResolution =
  | {
      kind: "none";
      sessionKey: string;
    }
  | {
      kind: "stale";
      sessionKey: string;
      error: AcpRuntimeError;
    }
  | {
      /** The chat's stored place is Arc itself: Arc runs its turns, and a harness operation on it fails with `error`. */
      kind: "native";
      sessionKey: string;
      error: AcpRuntimeError;
    }
  | {
      kind: "ready";
      sessionKey: string;
      meta: SessionAcpMeta;
      entry?: SessionEntry;
    };

export type AcpInitializeSessionInput = {
  cfg: PlayerOneConfig;
  sessionKey: string;
  agent: string;
  mode: AcpRuntimeSessionMode;
  /** The caller decided this start for a chat with no session: it fails if the chat gained one before the row is written. */
  expectNoSession?: true;
  resumeSessionId?: string;
  cwd?: string;
  /** The model the session's harness runs on, as `/acp model` sets it; absent, its route decides. */
  model?: string;
  /**
   * When true and `model` is set, write the chat's pin (`providerOverride`/`modelOverride`) beside
   * `acp.runtimeOptions.model` in the same row update, as a later model change does (`harness-chat-model/write.ts`).
   * Left unset when a start falls back to an agent default or route default.
   */
  pinModel?: boolean;
  /** Who chose the explicit start model, when not the operator (e.g. `"agent"` for a `teammate` start). */
  modelInitiatedBy?: ModelInitiatedBy;
  /** The rule it is from, with `modelInitiatedBy: "rule"`. */
  modelRule?: ModelRule;
  /** The effort it runs at, by the harness's own name for it, already checked; absent, its harness's own. */
  effort?: string;
  /** True when `effort` was seeded from the agent's `harness.effort` default rather than explicitly picked. */
  effortFromAgentDefault?: true;
  /** Paired computer name chosen from the settled pool for an ordinary agent's machine-signed-in harness start. */
  machine?: string;
  /** Sign-in home chosen from the settled pool for a switched machine-signed-in harness start. */
  signInHome?: string;
  /** What chose the harness, recorded on the session's row with its target. */
  harnessChosenBy?: HarnessChosenBy;
  /** The account pool the person picked for this new chat: the start is checked on it, and its row is given it. */
  pickedPool?: PickedSessionPool;
  /** True only when a verified operator start opened this session; omitted fails closed. */
  forOperator?: boolean;
  backendId?: string;
  /** Optional abort signal to cancel a queued explicit-resume stream/seat wait. */
  signal?: AbortSignal;
  /** Optional callback invoked when an explicit-resume open waits for a machine seat or Sidekick stream slot. */
  onWaiting?: (wait: HarnessSeatWaitInfo) => Promise<void> | void;
};

/**
 * What a session's open handle reports: the models its harness offers and the one it runs, by Arc's names, and the
 * effort levels it offers for that model and the one it runs at, by the harness's own (absent until it lists them).
 */
export type ReportedSessionModels = {
  available: string[];
  current?: string;
  /** The harness's own names for `available`, by id, where it gives them. */
  names?: Record<string, string>;
  efforts?: { available: string[]; current?: string };
};

export type AcpTurnAttachment = {
  mediaType: string;
  data: string;
};

/** How a message sent as a prompt joins the turn ahead of it instead, once that turn takes messages. */
export type JoinRunningTurn = {
  /** Offers it to the running turn; true when the turn took it. */
  join: () => Promise<boolean>;
  /** Called once when the turn took it: it has no turn of its own, and none of the prompt's hooks is called. */
  onJoined: () => void;
};

export type AcpRunTurnInput = {
  cfg: PlayerOneConfig;
  sessionKey: string;
  text: string;
  attachments?: AcpTurnAttachment[];
  mode: AcpRuntimePromptMode;
  requestId: string;
  signal?: AbortSignal;
  /**
   * Withdraws a queued turn while waiting to take the session actor before `onTurnStart` runs
   * (`CommandLaneWithdrawnError`). Ignored once the turn has taken the session actor.
   */
  withdrawSignal?: AbortSignal;
  onEvent?: (event: AcpRuntimeEvent) => Promise<void> | void;
  /**
   * Called when the turn takes the session (on its actor queue), before the
   * harness gets the prompt; `onTurnSettled` when it gives the session back,
   * failed or not. A caller that writes the session's transcript writes there,
   * so the turn before it has finished writing and the next one has not
   * started. A hook that throws is logged and never fails the turn.
   *
   * `cancelled` is true when the turn was cut short on purpose, by a newer
   * prompt, a cancel or the caller's own signal. Such a turn is not an answer,
   * even when the harness reported its end or failed as it stopped.
   */
  onTurnStart?: () => Promise<void> | void;
  /**
   * Called once the turn holds its seat and its process, just before the prompt goes to the harness: from here on
   * the harness may read it. A turn cut before this point (a restart in the seat wait) never gave the harness its
   * prompt. A hook that throws is logged and never fails the turn.
   */
  onPromptSending?: () => Promise<void> | void;
  /** `supersededBy`: the `sentBy` of the newer prompt that cut this turn short, when one did. */
  onTurnSettled?: (outcome: { failed: boolean; cancelled: boolean; supersededBy?: string }) => Promise<void> | void;
  /**
   * Who sends this prompt: `"operator"`, or the key of the session whose
   * message it is. A running turn this prompt cuts short (cancel and send)
   * records it, so that turn's end can say who cut it.
   */
  sentBy?: string;
  /** The turn is a person's own message in its chat: the row records it as the turn starts (`SessionAcpMeta.ownChatTurn`). */
  ownChatTurn?: boolean;
  /**
   * Asked when the turn takes the session, before `onTurnStart`: true leaves
   * the turn unrun, with no hook called. For a check that must see the
   * session as it is once any turn ahead has ended (a halt that turn's stop
   * set), not as it was when the turn was queued.
   */
  skipTurn?: () => boolean;
  /**
   * When the prompt's message was queued, for a prompt the durable input queue delivers: it cuts only a running turn
   * that started before then (cancel and send), and waits behind a newer one, which it never cuts. Absent, the prompt
   * cuts whatever turn runs, as a message sent now does.
   */
  queuedAt?: number;
  /**
   * Called when a message is steered into this turn as it runs (`AcpSessionManager.steerTurn`), with the user row to
   * write for it, so the turn's own transcript writer writes it in place, between what the turn wrote before and after.
   */
  onSteered?: (row: Record<string, unknown>) => Promise<void> | void;
  /**
   * For a prompt that found no turn to join when it was sent: it is offered to the turn ahead of it as soon as that turn
   * takes messages, before any message sent later (`turn-messages.ts`), and `runTurn` returns once it was taken. Not
   * taken, it has its own turn, and cuts the one ahead only if that one already ran when the prompt came.
   */
  joinRunningTurn?: JoinRunningTurn;
};

export type AcpCloseSessionInput = {
  cfg: PlayerOneConfig;
  sessionKey: string;
  reason: string;
  clearMeta?: boolean;
  allowBackendUnavailable?: boolean;
  requireAcpSession?: boolean;
};

export type AcpCloseSessionResult = {
  runtimeClosed: boolean;
  runtimeNotice?: string;
  metaCleared: boolean;
};

export type AcpSessionStatus = {
  sessionKey: string;
  backend: string;
  agent: string;
  identity?: SessionAcpIdentity;
  state: SessionAcpMeta["state"];
  mode: AcpRuntimeSessionMode;
  runtimeOptions: AcpSessionRuntimeOptions;
  capabilities: AcpRuntimeCapabilities;
  runtimeStatus?: AcpRuntimeStatus;
  lastActivityAt: number;
  lastError?: string;
};

export type AcpManagerObservabilitySnapshot = {
  runtimeCache: {
    activeSessions: number;
    idleTtlMs: number;
    evictedTotal: number;
    lastEvictedAt?: number;
  };
  turns: {
    active: number;
    queueDepth: number;
    completed: number;
    failed: number;
    averageLatencyMs: number;
    maxLatencyMs: number;
  };
  errorsByCode: Record<string, number>;
};

export type AcpStartupIdentityReconcileResult = AcpIdentityReconcileSummary;

export type ActiveTurnState = {
  runtime: AcpRuntime;
  handle: AcpRuntimeHandle;
  abortController: AbortController;
  cancelPromise?: Promise<void>;
  /** Set when a newer prompt or a cancel aborted this turn (the settled hook reports it), with the newer prompt's sender. */
  cancelState?: { cancelled: boolean; supersededBy?: string };
  /** When the turn took the session, for a queued prompt that cuts only an older turn (`AcpRunTurnInput.queuedAt`). */
  startedAt: number;
  /** The turn's writer for a message steered into it (`AcpRunTurnInput.onSteered`). */
  onSteered?: (row: Record<string, unknown>) => Promise<void> | void;
};

export type TurnLatencyStats = {
  completed: number;
  failed: number;
  totalMs: number;
  maxMs: number;
};

export type AcpSessionManagerDeps = {
  listAcpSessions: typeof listAcpSessionEntries;
  readSessionEntry: typeof readAcpSessionEntry;
  upsertSessionMeta: typeof upsertAcpSessionMeta;
  requireRuntimeBackend: typeof requireAcpRuntimeBackend;
  /** Whether a session is in an arc: its tree has a division (`sessions/arc-team-store.ts`). */
  isInArc: (sessionKey: string) => Promise<boolean>;
  /** The `arc-worker` skill with its notes, for a harness worker in an arc (`arc-worker-skill.ts`). */
  loadArcWorkerSkill: (sessionKey: string) => Promise<string | undefined>;
  /** A harness session's endpoint key and the rule that decides it (`harness-endpoint.ts`). */
  harnessEndpoint: HarnessEndpointDeps;
  /**
   * What a harness agent's session starts with: its hand-over, extra folders and read-only flag
   * (`manager.hand-over.ts`). Absent, the real one, loaded on a session's first start.
   */
  harnessSessionStart?: (params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    cwd: string | undefined;
  }) => Promise<HarnessSessionStart>;
  /**
   * The routing profile a harness agent's row names for the session's agent, none for a harness started by name
   * (`manager.hand-over.ts`). Absent, the real one, loaded on a harness session's first route.
   */
  harnessAgentRouting?: (sessionKey: string) => Promise<HarnessAgentRouting | undefined>;
  /** Optional fallback wait cap in ms for paired-computer stream-slot queueing when no `seat.waitMinutes` is set (tests). */
  streamSlotWaitMs?: number;
  /** Optional poll interval in ms for paired-computer stream-slot queueing (tests). */
  streamSlotPollMs?: number;
};

type ArcTreeRuntimeModule = typeof import("./arc-tree.runtime.js");
type ArcWorkerSkillModule = typeof import("./arc-worker-skill.js");

let arcTreeRuntimePromise: Promise<ArcTreeRuntimeModule> | null = null;
let arcWorkerSkillPromise: Promise<ArcWorkerSkillModule> | null = null;

function loadArcTreeRuntime(): Promise<ArcTreeRuntimeModule> {
  arcTreeRuntimePromise ??= import("./arc-tree.runtime.js").catch((err: unknown) => {
    arcTreeRuntimePromise = null;
    throw err;
  });
  return arcTreeRuntimePromise;
}

function loadArcWorkerSkillModule(): Promise<ArcWorkerSkillModule> {
  arcWorkerSkillPromise ??= import("./arc-worker-skill.js").catch((err: unknown) => {
    arcWorkerSkillPromise = null;
    throw err;
  });
  return arcWorkerSkillPromise;
}

export const DEFAULT_DEPS: AcpSessionManagerDeps = {
  listAcpSessions: listAcpSessionEntries,
  readSessionEntry: readAcpSessionEntry,
  upsertSessionMeta: upsertAcpSessionMetaAndKind,
  requireRuntimeBackend: requireAcpRuntimeBackend,
  // Loaded on a harness's first prompt only: it reads the session tree, which no later turn needs.
  isInArc: async (sessionKey) => (await loadArcTreeRuntime()).isHarnessInArc(sessionKey),
  loadArcWorkerSkill: async (sessionKey) => (await loadArcWorkerSkillModule()).loadArcWorkerSkill(sessionKey),
  harnessEndpoint: DEFAULT_HARNESS_ENDPOINT_DEPS,
};

export type { AcpSessionRuntimeOptions, SessionAcpIdentityReconcile, SessionAcpMeta, SessionEntry };

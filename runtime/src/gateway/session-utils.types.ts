import type { HarnessId } from "../canon/harnesses/index.js";
import type { ChatType } from "../channels/chat-type.js";
import type { HarnessChosenBy, NATIVE_SESSION_HARNESS, SessionEntry } from "../config/sessions.js";
import type { TurnPauseReason } from "../process/turn-budget.js";
import type { SessionAccount } from "../sessions/session-account.js";
import type {
  GatewayAgentRow as SharedGatewayAgentRow,
  SessionsListResultBase,
  SessionsPatchResultBase,
} from "../shared/session-types.js";
import type { DeliveryContext } from "../utils/delivery-context.js";

export type GatewaySessionsDefaults = {
  modelProvider: string | null;
  model: string | null;
  contextTokens: number | null;
};

export type SessionRunStatus = "running" | "done" | "waiting" | "failed" | "killed" | "timeout";

/**
 * Display-safe projection of `SessionEntry.sessionTarget` for operator session rows.
 * Carries only what is stored (never recomputed from agent setup, no credentials or profile ids).
 * Malformed or conflicting stored targets report `{ kind: "unreadable" }` rather than native or absent.
 */
export type GatewaySessionTargetView =
  | {
      kind: "native";
      harness: typeof NATIVE_SESSION_HARNESS;
    }
  | {
      kind: "harness";
      harness: HarnessId;
      place: "gateway";
    }
  | {
      kind: "harness";
      harness: HarnessId;
      place: "sidekick";
      computer: { name: string; nodeId: string };
      signInHome?: string;
    }
  | {
      kind: "unreadable";
    };

export type GatewaySessionRow = {
  key: string;
  spawnedBy?: string;
  kind: "direct" | "group" | "global" | "unknown";
  label?: string;
  title?: SessionEntry["title"];
  titleSource?: SessionEntry["titleSource"];
  titleUpdatedAt?: SessionEntry["titleUpdatedAt"];
  displayName?: string;
  derivedTitle?: string;
  lastMessagePreview?: string;
  channel?: string;
  subject?: string;
  groupChannel?: string;
  space?: string;
  chatType?: ChatType;
  origin?: SessionEntry["origin"];
  updatedAt: number | null;
  sessionId?: string;
  playerOneSessionVersion?: SessionEntry["playerOneSessionVersion"];
  systemSent?: boolean;
  abortedLastRun?: boolean;
  thinkingLevel?: string;
  fastMode?: boolean;
  verboseLevel?: string;
  reasoningLevel?: string;
  elevatedLevel?: string;
  sendPolicy?: "allow" | "deny";
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  totalTokensFresh?: boolean;
  estimatedCostUsd?: number;
  status?: SessionRunStatus | "paused";
  pauseReason?: TurnPauseReason;
  startedAt?: number;
  endedAt?: number;
  runtimeMs?: number;
  parentSessionKey?: string;
  childSessions?: string[];
  responseUsage?: "on" | "off" | "tokens" | "full";
  modelProvider?: string;
  model?: string;
  /**
   * The session's pinned or requested model (`provider/model`, or the raw model id when no provider was recorded),
   * present only when it differs from the model the session's turns actually ran (`modelProvider`/`model`).
   */
  requestedModel?: string;
  contextTokens?: number;
  deliveryContext?: DeliveryContext;
  lastChannel?: SessionEntry["lastChannel"];
  lastTo?: string;
  lastAccountId?: string;
  /**
   * The provider account the session is on (`sessions/session-account.ts`): the account its last request went out on
   * when that is not its override (a model fallback, or a pin that yielded at a limit), with the override beside it
   * (`override`, the next turn's first try); else its override, else a harness session's endpoint pin, else the last
   * request's account, with which. Not `lastAccountId`, which is the channel account a reply was delivered through.
   */
  providerAccount?: SessionAccount;
  /**
   * The account pool bound to this chat itself (`SessionEntry.poolId`), with who assigned it and whether helpers
   * started from it inherit it. Absent for a chat with no pool of its own, which then follows its agent, project or
   * Default Pool: the pool in force comes from `routing.test`, not from here.
   */
  poolId?: string;
  poolAssignedBy?: SessionEntry["poolAssignedBy"];
  poolCoversChildren?: boolean;
  /**
   * G1 fork extension: tools the agent has loaded via tools_load this
   * session, in load order. Surfaced through sessions.list so the UI
   * can render per-session tier state without a second RPC.
   */
  loadedTools?: string[];
  /**
   * G1 fork extension: skills pinned via skills_load(persistent: true)
   * this session, in load order.
   */
  loadedSkills?: string[];
  /**
   * Project the session is filed under, populated in one batched lookup on `sessions.list` so cross-project lists
   * (such as Live arc's All-projects Chats tab) show each row's project without per-row calls.
   */
  projectId?: string;
  projectName?: string;
  /**
   * Display-safe view of the session's stored execution target (`SessionEntry.sessionTarget`),
   * omitted when no target is stored on the session row.
   */
  sessionTarget?: GatewaySessionTargetView;
  /** What chose that target's harness; omitted when it wasn't recorded or the target can't be read. */
  harnessChosenBy?: HarnessChosenBy;
};

export type GatewayAgentRow = SharedGatewayAgentRow;

export type SessionPreviewItem = {
  role: "user" | "assistant" | "tool" | "system" | "other";
  text: string;
};

export type SessionsPreviewEntry = {
  key: string;
  status: "ok" | "empty" | "missing" | "error";
  items: SessionPreviewItem[];
};

export type SessionsPreviewResult = {
  ts: number;
  previews: SessionsPreviewEntry[];
};

export type SessionsListResult = SessionsListResultBase<GatewaySessionsDefaults, GatewaySessionRow>;

export type SessionsPatchResult = SessionsPatchResultBase<SessionEntry> & {
  entry: SessionEntry;
  resolved?: {
    modelProvider?: string;
    model?: string;
    thinkingLevel?: string;
    thinkingLevelIsOverride?: boolean;
    /** Which tier of the thinking ladder answered (canon/thinking-precedence.ts). */
    thinkingLevelSource?: string;
  };
  /** Present when a requested model switch was refused -- by the context-fit
   *  guard (`required`/`candidateContextWindow` set) or by the provider arm
   *  (#488: the operator switched the provider off; only `candidate` and the
   *  calm `message`). Either way the switch was skipped (the session kept its
   *  current model) and the client should surface this and not leave the
   *  picker showing the refused model. */
  modelRefused?: {
    kind?: string;
    candidate: string;
    reason?: string;
    canBill?: boolean;
    retryAt?: number;
    required?: number;
    candidateContextWindow?: number;
    message: string;
    /** For the operator's client alone: the sentence with the account's own name, when `message` leaves it out. */
    operatorMessage?: string;
  };
};

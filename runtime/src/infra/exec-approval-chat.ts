/**
 * The approval question in the operator's own chat.
 *
 * When a turn the operator started on a channel (Telegram first, then any
 * channel that shows buttons) needs an exec approval, the question goes into
 * that same chat with Once, Always and No, as the web card asks it
 * (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 8, "Telegram and
 * `/approve`"; the operator's decision of 2026-09-27: buttons on Telegram). It
 * needs no `execApprovals` config: an explicit `execApprovals` block with
 * `enabled` set still decides for that channel (`enabled: false` turns the
 * buttons off, `enabled: true` hands it to the channel's own approval client).
 *
 * A press answers exactly as the web card does (`exec.approval.resolve`), and
 * however it is answered -- a button here, the web card, the bell -- the
 * message is edited: the question stays, the buttons go, and a mark says how
 * it ended. The marks are symbols, as on a settled operator question
 * (`channels/operator/request-entries.ts`), so they read the same in every
 * language. A chat that gets no buttons (a sender who is not the operator, a
 * channel without buttons, buttons turned off) gets one line with no words,
 * pointing to Player One, where the question waits.
 *
 * Who may press is checked again when a button is pressed, on its own terms:
 * the question's place comes from the turn that raised it, and a press is
 * accepted only from the operator's identity on that channel (the host's
 * `isOperatorSender`), never because the press came from the same chat.
 *
 * An accepted Once or Always starts the channel's typing in that chat until
 * the turn that reports the approved run is done (exec-approval-chat-typing.ts).
 */

import type { PlayerOneConfig } from "../config/types.player-one.js";
import type { InteractiveReply } from "../interactive/payload.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  isDeliverableMessageChannel,
  normalizeMessageChannel,
} from "../utils/message-channel.js";
import {
  __testing as typingTesting,
  startExecApprovalChatTyping,
  stopAllExecApprovalChatTyping,
} from "./exec-approval-chat-typing.js";
import {
  resolveExecApprovalCommandDisplay,
  withoutExecApprovalCommandReference,
} from "./exec-approval-command-display.js";
import {
  buildFence,
  describeExecApprovalRequestAlways,
  describeExecApprovalRequestQuestion,
  EXEC_APPROVAL_WAITING_IN_PLAYER_ONE_LINE,
  execApprovalAllowedDecisions,
  execApprovalAnswerLabels,
  resolveExecApprovalAgentName,
  type ExecApprovalReplyDecision,
} from "./exec-approval-reply.js";
import type { ExecApprovalRequest } from "./exec-approvals.js";

export { EXEC_APPROVAL_WAITING_IN_PLAYER_ONE_LINE };

/** A pressed button's value starts with this, as an operator choice's starts with `opr`. */
export const EXEC_APPROVAL_CHOICE_PREFIX = "exa";

/** How a settled question is marked when its message is edited. */
export const EXEC_APPROVAL_CHAT_MARKS: Readonly<Record<ExecApprovalReplyDecision | "expired", string>> = {
  "allow-once": "✅",
  "allow-always": "✅ ∞",
  deny: "⛔",
  expired: "⌛",
};

const CHOICE_PATTERN = /^exa:(allow-once|allow-always|deny):([A-Za-z0-9_-]{1,64})$/;

/** The value a button carries, well inside Telegram's 64-byte callback data. */
export function execApprovalChoiceValue(approvalId: string, decision: ExecApprovalReplyDecision): string {
  return `${EXEC_APPROVAL_CHOICE_PREFIX}:${decision}:${approvalId}`;
}

/** A pressed approval button's value, or null for anything else. */
export function parseExecApprovalChoiceValue(
  text: string | undefined,
): { approvalId: string; decision: ExecApprovalReplyDecision } | null {
  const match = CHOICE_PATTERN.exec((text ?? "").trim());
  if (!match) {
    return null;
  }
  return { decision: match[1] as ExecApprovalReplyDecision, approvalId: match[2] };
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * The channel's explicit `execApprovals.enabled`, for this account: the
 * account's own block first, then the channel's. Undefined when neither says.
 */
export function resolveChannelExecApprovalsEnabled(
  cfg: PlayerOneConfig,
  channel: string,
  accountId?: string | null,
): boolean | undefined {
  const channelConfig = readRecord(readRecord(cfg.channels)?.[channel]);
  const account = accountId?.trim() || "default";
  const accountEnabled = readRecord(readRecord(readRecord(channelConfig?.accounts)?.[account])?.execApprovals)?.enabled;
  if (typeof accountEnabled === "boolean") {
    return accountEnabled;
  }
  const channelEnabled = readRecord(channelConfig?.execApprovals)?.enabled;
  return typeof channelEnabled === "boolean" ? channelEnabled : undefined;
}

/**
 * Whether the question goes into the chat the turn came from, with buttons:
 * the operator's own turn on a channel that shows buttons, where no explicit
 * `execApprovals.enabled` decides otherwise.
 */
export function execApprovalChatButtonsApply(params: {
  cfg: PlayerOneConfig;
  channel?: string | null;
  accountId?: string | null;
  senderIsOwner?: boolean | null;
  channelHasButtons: (channel: string, accountId?: string | null) => boolean;
}): boolean {
  const channel = normalizeMessageChannel(params.channel);
  if (!channel || channel === INTERNAL_MESSAGE_CHANNEL || !isDeliverableMessageChannel(channel)) {
    return false;
  }
  if (params.senderIsOwner !== true) {
    return false;
  }
  if (resolveChannelExecApprovalsEnabled(params.cfg, channel, params.accountId) !== undefined) {
    return false;
  }
  return params.channelHasButtons(channel, params.accountId);
}

/**
 * The question as the chat reads it: the card's question and the command,
 * without the command's `[#hash]` reference (the buttons carry the id).
 */
export function describeExecApprovalForChat(cfg: PlayerOneConfig, request: ExecApprovalRequest): string {
  const agentName = resolveExecApprovalAgentName(cfg, request.request.agentId);
  const question = describeExecApprovalRequestQuestion(request.request, agentName);
  const command = withoutExecApprovalCommandReference(resolveExecApprovalCommandDisplay(request.request).commandText);
  const lines = [`🔒 ${question}`, buildFence(command)];
  if (request.request.nodeId) {
    lines.push(`💻 ${request.request.nodeId}`);
  }
  // What an Always on a delete keeps, beside the button that offers it.
  const alwaysNote = describeExecApprovalRequestAlways(request.request, agentName).note;
  if (alwaysNote && execApprovalAllowedDecisions(request.request).includes("allow-always")) {
    lines.push(alwaysNote);
  }
  return lines.join("\n\n");
}

/** Once, Always and No, with Always left out where it would not be kept. */
export function execApprovalChatButtons(request: ExecApprovalRequest): InteractiveReply {
  return {
    blocks: [
      {
        type: "buttons",
        buttons: execApprovalAllowedDecisions(request.request).map((decision) => ({
          label: execApprovalAnswerLabels(request.request)[decision],
          value: execApprovalChoiceValue(request.id, decision),
          style: decision === "deny" ? ("danger" as const) : ("primary" as const),
        })),
      },
    ],
  };
}

type ChatDelivery = { channel: string; accountId?: string; conversationId: string; messageId: string };

export type ExecApprovalChatHost = {
  getConfig: () => PlayerOneConfig;
  channelHasButtons: (channel: string, accountId?: string | null) => boolean;
  /** Sends the question; the messages it became, for editing later. */
  deliver: (params: {
    channel: string;
    to: string;
    accountId?: string;
    threadId?: string | number;
    text: string;
    /** The buttons; left out for the one-symbol answer to a stale press. */
    interactive?: InteractiveReply;
  }) => Promise<Array<{ conversationId: string; messageId: string }>>;
  /** Rewrites a delivered message; an edit without buttons drops them. */
  editMessage: (params: ChatDelivery & { text: string }) => Promise<boolean>;
  /** Answers the approval as the web card does. */
  resolve: (params: { approvalId: string; decision: ExecApprovalReplyDecision; resolvedBy: string }) => Promise<void>;
  /** Whether this sender is the operator on this channel. */
  isOperatorSender: (params: {
    cfg: PlayerOneConfig;
    channel: string;
    accountId?: string;
    senderId: string;
    isGroup: boolean;
  }) => boolean;
  /**
   * The channel's typing call for one chat, the one its inbound turns make
   * (channels/typing-pulse.ts). Where it is absent, or gives nothing for a
   * channel without one, an accepted press shows no typing.
   */
  typingPulse?: (target: {
    channel: string;
    accountId?: string;
    to: string;
    threadId?: string | number;
  }) => (() => Promise<void>) | undefined;
  warn: (message: string) => void;
};

type PendingChatApproval = {
  request: ExecApprovalRequest;
  text: string;
  channel: string;
  accountId?: string;
  deliveries: ChatDelivery[];
  timer: ReturnType<typeof setTimeout> | null;
};

const hostSlot: { current: ExecApprovalChatHost | null } = { current: null };
const pending = new Map<string, PendingChatApproval>();

/** Installed once by the gateway; nothing is presented without it. */
export function configureExecApprovalChat(host: ExecApprovalChatHost | null): void {
  hostSlot.current = host;
  if (!host) {
    for (const entry of pending.values()) {
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
    }
    pending.clear();
    stopAllExecApprovalChatTyping();
  }
}

/**
 * Puts a new request's question into the operator's chat when it belongs
 * there. Returns whether it will, synchronously: the send itself runs behind,
 * and a failed send is logged, never a failed request.
 */
export function presentExecApprovalInChat(request: ExecApprovalRequest): boolean {
  const host = hostSlot.current;
  if (!host) {
    return false;
  }
  const cfg = host.getConfig();
  const r = request.request;
  const channel = normalizeMessageChannel(r.turnSourceChannel);
  const to = r.turnSourceTo?.trim();
  if (
    !channel ||
    !to ||
    pending.has(request.id) ||
    !execApprovalChatButtonsApply({
      cfg,
      channel,
      accountId: r.turnSourceAccountId,
      senderIsOwner: r.turnSourceOwner,
      channelHasButtons: host.channelHasButtons,
    })
  ) {
    return false;
  }
  const accountId = r.turnSourceAccountId?.trim() || undefined;
  const text = describeExecApprovalForChat(cfg, request);
  const entry: PendingChatApproval = { request, text, channel, accountId, deliveries: [], timer: null };
  const expiresInMs = Math.max(0, request.expiresAtMs - Date.now());
  entry.timer = setTimeout(() => settleExecApprovalInChat(request.id, "expired"), expiresInMs);
  entry.timer.unref?.();
  pending.set(request.id, entry);
  const threadId = r.turnSourceThreadId ?? undefined;
  void host
    .deliver({
      channel,
      to,
      ...(accountId ? { accountId } : {}),
      ...(threadId !== undefined && threadId !== null && threadId !== "" ? { threadId } : {}),
      text,
      interactive: execApprovalChatButtons(request),
    })
    .then((messages) => {
      const current = pending.get(request.id);
      const deliveries = messages.map((message) => ({ channel, accountId, ...message }));
      if (current === entry) {
        entry.deliveries.push(...deliveries);
        return;
      }
      // Answered while the send was in flight: settle what was just sent.
      const outcome = settledOutcomes.get(request.id);
      if (outcome) {
        editDeliveries(host, deliveries, text, outcome);
      }
    })
    .catch((err) => host.warn(`exec approvals: could not put ${request.id} into its ${channel} chat: ${String(err)}`));
  return true;
}

// The last few outcomes, for a send that lands after its question was settled.
const settledOutcomes = new Map<string, ExecApprovalReplyDecision | "expired">();
const MAX_REMEMBERED_OUTCOMES = 64;

function rememberOutcome(approvalId: string, outcome: ExecApprovalReplyDecision | "expired"): void {
  settledOutcomes.set(approvalId, outcome);
  while (settledOutcomes.size > MAX_REMEMBERED_OUTCOMES) {
    const oldest = settledOutcomes.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    settledOutcomes.delete(oldest);
  }
}

function editDeliveries(
  host: ExecApprovalChatHost,
  deliveries: readonly ChatDelivery[],
  text: string,
  outcome: ExecApprovalReplyDecision | "expired",
): void {
  const settled = settledExecApprovalText(text, outcome);
  for (const delivery of deliveries) {
    void host
      .editMessage({ ...delivery, text: settled })
      .catch((err) =>
        host.warn(`exec approvals: could not edit ${delivery.channel} message ${delivery.messageId}: ${String(err)}`),
      );
  }
}

/** The question's message once it has ended: the question, then the mark. */
function settledExecApprovalText(text: string, outcome: ExecApprovalReplyDecision | "expired"): string {
  return `${text}\n\n${EXEC_APPROVAL_CHAT_MARKS[outcome]}`;
}

/**
 * Edits the question's messages once it is answered anywhere, or expires:
 * the buttons go and the mark says how it ended.
 */
export function settleExecApprovalInChat(approvalId: string, outcome: ExecApprovalReplyDecision | "expired"): void {
  const host = hostSlot.current;
  const entry = pending.get(approvalId);
  if (!host || !entry) {
    return;
  }
  pending.delete(approvalId);
  if (entry.timer) {
    clearTimeout(entry.timer);
  }
  rememberOutcome(approvalId, outcome);
  editDeliveries(host, entry.deliveries, entry.text, outcome);
}

/**
 * Whether a request raised by this turn would have its question put into the
 * turn's chat: what the exec host asks before it tells the chat anything
 * itself. False where no gateway has installed the host (a CLI, a test).
 */
export function execApprovalChatWouldPresent(params: {
  channel?: string | null;
  accountId?: string | null;
  senderIsOwner?: boolean | null;
}): boolean {
  const host = hostSlot.current;
  if (!host) {
    return false;
  }
  return execApprovalChatButtonsApply({
    cfg: host.getConfig(),
    channel: params.channel,
    accountId: params.accountId,
    senderIsOwner: params.senderIsOwner,
    channelHasButtons: host.channelHasButtons,
  });
}

/** Whether this approval's question is in its chat, for the channel's other paths to stay quiet. */
export function isExecApprovalInChat(approvalId: string): boolean {
  return pending.has(approvalId);
}

/**
 * A pressed approval button, arriving as an inbound whose text is its value.
 * Returns true when the inbound was one (it is then not something to say to
 * the chat's agent), whether or not the press counted: a press is accepted
 * only for a question this module put in a chat on the same channel, and only
 * from the operator's identity on that channel.
 */
export async function answerExecApprovalChoice(params: {
  content: string | undefined;
  channel: string;
  accountId?: string;
  senderId?: string;
  /** The chat the press came from, where a stale press is answered. */
  conversationId?: string;
  isGroup: boolean;
  /**
   * Answers the press itself with a short notice, where the channel lets a
   * press be answered (Telegram's callback answer). Given, a press on an
   * approval that is no longer waiting is told so there, over the chat,
   * instead of with a message in it.
   */
  answerPress?: (notice: string) => Promise<void>;
  /**
   * Rewrites the pressed message as settled, buttons gone, once the press has
   * answered the approval: for a channel whose edit keeps a message's buttons
   * (Slack keeps its blocks through a text-only edit), where the settling edit
   * every answer makes would leave them live.
   */
  settlePress?: (text: string) => Promise<void>;
}): Promise<boolean> {
  const choice = parseExecApprovalChoiceValue(params.content);
  if (!choice) {
    return false;
  }
  const host = hostSlot.current;
  const channel = normalizeMessageChannel(params.channel);
  const senderId = params.senderId?.trim();
  if (!host || !channel || !senderId) {
    return true;
  }
  const accountId = params.accountId?.trim() || undefined;
  const cfg = host.getConfig();
  if (!host.isOperatorSender({ cfg, channel, accountId, senderId, isGroup: params.isGroup })) {
    host.warn(
      `exec approvals: ignored a ${channel} button press on ${choice.approvalId} from a sender who is not the operator`,
    );
    return true;
  }
  const entry = pending.get(choice.approvalId);
  if (!entry || entry.channel !== channel || (entry.accountId ?? "default") !== (accountId ?? "default")) {
    // A question this process is not waiting on: answered or expired already,
    // or asked before a restart, whose approval ended with that process. The
    // operator is answered in the chat, with no words, rather than left
    // pressing a button that does nothing (mai, 2026-09-27). Where the press
    // itself can carry the answer, it does, and the chat stays as it was.
    if (params.answerPress) {
      await params
        .answerPress(EXEC_APPROVAL_CHAT_MARKS.expired)
        .catch((err) =>
          host.warn(
            `exec approvals: could not answer a stale ${channel} press on ${choice.approvalId}: ${String(err)}`,
          ),
        );
      return true;
    }
    answerStalePress(host, { approvalId: choice.approvalId, channel, accountId, to: params.conversationId });
    return true;
  }
  if (!execApprovalAllowedDecisions(entry.request.request).includes(choice.decision)) {
    return true;
  }
  try {
    await host.resolve({ approvalId: choice.approvalId, decision: choice.decision, resolvedBy: channel });
  } catch (err) {
    host.warn(`exec approvals: a ${channel} button press on ${choice.approvalId} was not taken: ${String(err)}`);
    return true;
  }
  if (params.settlePress) {
    await params
      .settlePress(settledExecApprovalText(entry.text, choice.decision))
      .catch((err) =>
        host.warn(
          `exec approvals: could not settle the pressed ${channel} message on ${choice.approvalId}: ${String(err)}`,
        ),
      );
  }
  if (choice.decision !== "deny") {
    startTypingForApprovedRun(host, entry, params.conversationId);
  }
  return true;
}

/**
 * Typing where the approved run's reply will land: the chat the question was
 * sent to, as the channel named it (a Discord DM's channel id rather than the
 * `user:` target), in the thread the turn came from.
 */
function startTypingForApprovedRun(
  host: ExecApprovalChatHost,
  entry: PendingChatApproval,
  pressedIn: string | undefined,
): void {
  const r = entry.request.request;
  const to = entry.deliveries[0]?.conversationId || pressedIn?.trim() || r.turnSourceTo?.trim();
  if (!to) {
    return;
  }
  const threadId = r.turnSourceThreadId ?? undefined;
  const pulse = host.typingPulse?.({
    channel: entry.channel,
    ...(entry.accountId ? { accountId: entry.accountId } : {}),
    to,
    ...(threadId !== undefined && threadId !== "" ? { threadId } : {}),
  });
  if (pulse) {
    startExecApprovalChatTyping({
      approvalId: entry.request.id,
      channel: entry.channel,
      target: to,
      pulse,
      warn: host.warn,
    });
  }
}

// Stale presses already answered, so pressing again does not repeat the mark.
const answeredStalePresses = new Set<string>();

function answerStalePress(
  host: ExecApprovalChatHost,
  params: { approvalId: string; channel: string; accountId?: string; to?: string },
): void {
  const to = params.to?.trim();
  const key = `${params.channel}\u0000${to ?? ""}\u0000${params.approvalId}`;
  if (!to || answeredStalePresses.has(key)) {
    return;
  }
  answeredStalePresses.add(key);
  while (answeredStalePresses.size > MAX_REMEMBERED_OUTCOMES) {
    const oldest = answeredStalePresses.values().next().value;
    if (oldest === undefined) {
      break;
    }
    answeredStalePresses.delete(oldest);
  }
  void host
    .deliver({
      channel: params.channel,
      to,
      ...(params.accountId ? { accountId: params.accountId } : {}),
      text: EXEC_APPROVAL_CHAT_MARKS.expired,
    })
    .catch((err) =>
      host.warn(
        `exec approvals: could not answer a stale ${params.channel} press on ${params.approvalId}: ${String(err)}`,
      ),
    );
}

export const __testing = {
  reset(): void {
    configureExecApprovalChat(null);
    settledOutcomes.clear();
    answeredStalePresses.clear();
    typingTesting.reset();
  },
};

import { resolveAgentName } from "../agents/agent-name.js";
import type { ReplyPayload } from "../auto-reply/types.js";
import { describeProgram, recursiveForceDeleteTargets } from "../canon/exec-permission-modes.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import type { ExecHost } from "./exec-approvals.js";

export type ExecApprovalReplyDecision = "allow-once" | "allow-always" | "deny";
export type ExecApprovalUnavailableReason =
  | "initiating-platform-disabled"
  | "initiating-platform-unsupported"
  | "no-approval-route";

export type ExecApprovalReplyMetadata = {
  approvalId: string;
  approvalSlug: string;
  allowedDecisions?: readonly ExecApprovalReplyDecision[];
};

export type ExecApprovalPendingReplyParams = {
  warningText?: string;
  approvalId: string;
  approvalSlug: string;
  approvalCommandId?: string;
  command: string;
  /** Accepted for the callers that still pass them; the message no longer shows them. */
  cwd?: string;
  host: ExecHost;
  nodeId?: string;
  expiresAtMs?: number;
  nowMs?: number;
  /** "Can Nova use Python?" (`describeExecApprovalRequestQuestion`); a generic question without it. */
  question?: string;
  /** The answers this card offers; Once, Always and No unless Always cannot be kept. */
  allowedDecisions?: readonly ExecApprovalReplyDecision[];
  /** What an Always on a delete keeps (`describeAlwaysChoice`), said under the answers when Always is one. */
  alwaysNote?: string;
};

// -- The question -------------------------------------------------------------

/**
 * What an approval question is built from. Structural, so an approval request
 * payload fits it as it is: the gate lists every program the command needs that
 * is not allowed yet (`programs`), and flags a recursive forced delete with what
 * it would remove. An older request has only `resolvedPath`.
 */
export type ExecApprovalQuestionFacts = {
  agentName?: string | null;
  programs?: readonly string[] | null;
  recursiveForceDelete?: boolean | null;
  deleteTargets?: readonly string[] | null;
  /** A take-on card (`openCommand`): asked as "Can Mai take on this work?". */
  openCommand?: boolean | null;
};

export type ExecApprovalQuestionRequest = {
  resolvedPath?: string | null;
  programs?: readonly string[] | null;
  recursiveForceDelete?: boolean | null;
  deleteTargets?: readonly string[] | null;
  alwaysAllowPersists?: boolean | null;
  security?: string | null;
  agentId?: string | null;
  openCommand?: boolean | null;
};

/**
 * The answer to `/approve <id> always`, or a stale Always button, where Always
 * would not be kept: a command the gate could store nothing for. The approval
 * stays open for Once or No; before this it quietly ran once while the reply
 * said "Always".
 */
export const EXEC_APPROVAL_ALWAYS_NOT_KEPT_MESSAGE =
  "Always would not be kept for this command, so nothing was run. Answer once or no.";

/**
 * The answer when an Arc app tries to approve a card that requires the operator
 * directly (over RPC or by typing `/approve` in an app).
 */
export const EXEC_APPROVAL_APP_CANNOT_APPROVE_MESSAGE =
  "An app can't approve this. Answer the card in the chat that asked.";

/**
 * What a recursive forced delete would remove, read off the rendered command
 * (shown and stored, never the raw one) without the hash that names it
 * (`[#caabe5a0]`), which is no part of the line and no target.
 */
export function execApprovalDeleteTargets(renderedCommand: string): string[] {
  return recursiveForceDeleteTargets(renderedCommand.replace(/\s*\[#[^\]\s]+\]$/u, ""));
}

/** How many things the question names before it says "and N more". */
const NAMED_IN_FULL = 3;

function joinInWords(items: readonly string[], conjunction: "and" | "or" = "and"): string {
  if (items.length <= 1) {
    return items[0] ?? "";
  }
  return `${items.slice(0, -1).join(", ")} ${conjunction} ${items[items.length - 1]}`;
}

function listCapped(items: readonly string[]): string {
  if (items.length <= NAMED_IN_FULL) {
    return joinInWords(items);
  }
  return joinInWords([...items.slice(0, NAMED_IN_FULL), `${items.length - NAMED_IN_FULL} more`]);
}

function programLabels(programs: readonly string[]): string[] {
  const labels: string[] = [];
  for (const program of programs) {
    const trimmed = program.trim();
    if (!trimmed) {
      continue;
    }
    const label = describeProgram(trimmed).label;
    if (!labels.includes(label)) {
      labels.push(label);
    }
  }
  return labels;
}

/**
 * The question an approval asks, in one sentence: "Can Nova use Python?",
 * "Can Nova use Python and rsync?", "Can Nova delete build/?", and on a
 * take-on card (`openCommand`, agents/tools/policy/take-on-card.ts) "Can Mai
 * take on this work?"
 * (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 5). Telegram and
 * the other chat channels ask it here; the web card asks it with a copy in
 * ui/src/lib/execApprovalQuestion.ts, pinned by
 * exec-approval-question.ui-parity.test.ts, so both ask the same question.
 */
export function describeExecApprovalQuestion(facts: ExecApprovalQuestionFacts): string {
  const who = facts.agentName?.trim() || "this agent";
  if (facts.openCommand === true) {
    return `Can ${who} take on this work?`;
  }
  if (facts.recursiveForceDelete === true) {
    const targets = (facts.deleteTargets ?? []).map((target) => target.trim()).filter(Boolean);
    return targets.length > 0 ? `Can ${who} delete ${listCapped(targets)}?` : `Can ${who} delete these files?`;
  }
  const labels = programLabels(facts.programs ?? []);
  return labels.length > 0 ? `Can ${who} use ${listCapped(labels)}?` : `Can ${who} run this command?`;
}

/** The programs a request asks about: the gate's list, else the one it resolved to. */
export function execApprovalProgramsOf(request: ExecApprovalQuestionRequest): string[] {
  const listed = (request.programs ?? []).map((program) => program.trim()).filter(Boolean);
  if (listed.length > 0) {
    return listed;
  }
  const resolved = request.resolvedPath?.trim() ?? "";
  const name = resolved ? resolved.split(/[\\/]/u).filter(Boolean).pop() : undefined;
  return name ? [name] : [];
}

/** The agent as the operator knows it: its contact card's name, or its id. */
export function resolveExecApprovalAgentName(
  cfg: PlayerOneConfig | undefined,
  agentId: string | null | undefined,
): string | undefined {
  const id = agentId?.trim();
  if (!id) {
    return undefined;
  }
  return cfg ? resolveAgentName(cfg, id) : id;
}

export function describeExecApprovalRequestQuestion(
  request: ExecApprovalQuestionRequest,
  agentName: string | undefined,
): string {
  return describeExecApprovalQuestion({
    agentName,
    programs: execApprovalProgramsOf(request),
    recursiveForceDelete: request.recursiveForceDelete,
    deleteTargets: request.deleteTargets,
    openCommand: request.openCommand,
  });
}

/**
 * The answers a request offers. Always means the program, with any arguments,
 * for good; it is left out where it would not be kept: a command the gate says
 * it cannot keep an entry for, or a policy with nothing durable to write. A
 * recursive forced delete offers it like any other command since 2026-10-20:
 * the agent's own confirmation and the hard stops run every time, whatever the
 * allowlist holds (exec-confirm/gate.ts).
 */
export function execApprovalAllowedDecisions(
  request: ExecApprovalQuestionRequest,
): readonly ExecApprovalReplyDecision[] {
  const security = request.security?.trim() ?? "";
  const keepsAlways = request.alwaysAllowPersists !== false && (security === "" || security === "allowlist");
  return keepsAlways ? ["allow-once", "allow-always", "deny"] : ["allow-once", "deny"];
}

/** How each answer is written on a button and after `/approve <id>`. */
export const EXEC_APPROVAL_ANSWER_WORDS: Readonly<Record<ExecApprovalReplyDecision, string>> = {
  "allow-once": "once",
  "allow-always": "always",
  deny: "no",
};

/** "Once", "Always", "No": the button labels on every surface. */
export const EXEC_APPROVAL_ANSWER_LABELS: Readonly<Record<ExecApprovalReplyDecision, string>> = {
  "allow-once": "Once",
  "allow-always": "Always",
  deny: "No",
};

// -- The Always answer -----------------------------------------------------------

export type ExecApprovalAlwaysChoice = {
  /** The button: "Always", or on a delete what it saves, "Always allow rm". */
  label: string;
  /** The longer words a button's tooltip carries. */
  title: string;
  /** On a delete, what Always keeps, said beside the answers on every surface. */
  note?: string;
};

/**
 * How the Always answer is worded, the one owner for every surface: the web
 * card and the notifications panel (the UI copy in
 * ui/src/lib/execApprovalQuestion.ts, pinned by
 * exec-approval-question.ui-parity.test.ts), the chat buttons, Telegram's
 * buttons and `/approve`.
 *
 * On a card for a recursive forced delete the question names the delete, but
 * Always keeps the program for good: from then on the agent runs `rm` in any
 * form without asking the operator, while a recursive forced delete still
 * needs the agent's own confirmation and the hard stops still apply
 * (operator and security review, 2026-10-20). So that Always says what it
 * saves, and the note says the rest.
 */
export function describeAlwaysChoice(facts: ExecApprovalQuestionFacts): ExecApprovalAlwaysChoice {
  const who = facts.agentName?.trim() || "this agent";
  const labels = joinInWords(programLabels(facts.programs ?? [])) || "this program";
  const title = `Let ${who} use ${labels} from now on, with any arguments`;
  if (facts.recursiveForceDelete !== true) {
    return { label: "Always", title };
  }
  const note =
    `Always lets ${who} run ${labels} in any form from now on without asking you. ` +
    `A recursive forced delete still needs ${who}'s own confirmation, and the protected places can never be deleted.`;
  return { label: `Always allow ${labels}`, title: note, note };
}

/** The Always wording for a request, as the gate described it. */
export function describeExecApprovalRequestAlways(
  request: ExecApprovalQuestionRequest,
  agentName?: string,
): ExecApprovalAlwaysChoice {
  return describeAlwaysChoice({
    agentName,
    programs: execApprovalProgramsOf(request),
    recursiveForceDelete: request.recursiveForceDelete,
  });
}

/** Each answer's label for one request: "Once", the request's Always, "No". */
export function execApprovalAnswerLabels(
  request: ExecApprovalQuestionRequest,
): Readonly<Record<ExecApprovalReplyDecision, string>> {
  return { ...EXEC_APPROVAL_ANSWER_LABELS, "allow-always": describeExecApprovalRequestAlways(request).label };
}

/** "/approve <id> once, always or no", for a surface without buttons. */
export function describeExecApprovalReplyCommand(
  approvalCommandId: string,
  allowed: readonly ExecApprovalReplyDecision[],
): string {
  const words = allowed.map((decision) => EXEC_APPROVAL_ANSWER_WORDS[decision]);
  return `/approve ${approvalCommandId} ${joinInWords(words, "or")}`;
}

export type ExecApprovalUnavailableReplyParams = {
  warningText?: string;
  channelLabel?: string;
  reason: ExecApprovalUnavailableReason;
  sentApproverDms?: boolean;
};

/**
 * What a chat that cannot answer an approval is told: a question is waiting,
 * in Player One. No words, so it needs no language (the operator's rule of
 * 2026-09-16); the agent is told in its own words
 * (`bash-tools.exec-host-shared.ts`).
 */
export const EXEC_APPROVAL_WAITING_IN_PLAYER_ONE_LINE = "🔐 ⏳ → Arc";

export function getExecApprovalApproverDmNoticeText(): string {
  return "Approval required. I sent the allowed approvers DMs.";
}

export function buildFence(text: string, language?: string): string {
  let fence = "```";
  while (text.includes(fence)) {
    fence += "`";
  }
  const languagePrefix = language ? language : "";
  return `${fence}${languagePrefix}\n${text}\n${fence}`;
}

export function getExecApprovalReplyMetadata(payload: ReplyPayload): ExecApprovalReplyMetadata | null {
  const channelData = payload.channelData;
  if (!channelData || typeof channelData !== "object" || Array.isArray(channelData)) {
    return null;
  }
  const execApproval = channelData.execApproval;
  if (!execApproval || typeof execApproval !== "object" || Array.isArray(execApproval)) {
    return null;
  }
  const record = execApproval as Record<string, unknown>;
  const approvalId = typeof record.approvalId === "string" ? record.approvalId.trim() : "";
  const approvalSlug = typeof record.approvalSlug === "string" ? record.approvalSlug.trim() : "";
  if (!approvalId || !approvalSlug) {
    return null;
  }
  const allowedDecisions = Array.isArray(record.allowedDecisions)
    ? record.allowedDecisions.filter(
        (value): value is ExecApprovalReplyDecision =>
          value === "allow-once" || value === "allow-always" || value === "deny",
      )
    : undefined;
  return {
    approvalId,
    approvalSlug,
    allowedDecisions,
  };
}

/**
 * The approval as a chat message: the question, the command, and how to answer
 * where there are no buttons. Quiet on purpose: no host, working directory or
 * countdown, which the web card does not show either.
 */
export function buildExecApprovalPendingReplyPayload(params: ExecApprovalPendingReplyParams): ReplyPayload {
  const approvalCommandId = params.approvalCommandId?.trim() || params.approvalSlug;
  const allowedDecisions = params.allowedDecisions ?? ["allow-once", "allow-always", "deny"];
  const lines: string[] = [];
  const warningText = params.warningText?.trim();
  if (warningText) {
    lines.push(warningText);
  }
  lines.push(params.question?.trim() || "Can this agent run this command?");
  lines.push(buildFence(params.command, "sh"));
  lines.push(`Or reply ${describeExecApprovalReplyCommand(approvalCommandId, allowedDecisions)}.`);
  const alwaysNote = params.alwaysNote?.trim();
  if (alwaysNote && allowedDecisions.includes("allow-always")) {
    lines.push(alwaysNote);
  }

  return {
    text: lines.join("\n\n"),
    channelData: {
      execApproval: {
        approvalId: params.approvalId,
        approvalSlug: params.approvalSlug,
        allowedDecisions: [...allowedDecisions],
      },
    },
  };
}

/**
 * What the chat a turn came from is told when it cannot answer the approval:
 * the one line with no words, whatever the reason. It never suggests turning
 * an approval client on (agents never change permissions); where approver DMs
 * were configured, it still says so.
 */
export function buildExecApprovalUnavailableReplyPayload(params: ExecApprovalUnavailableReplyParams): ReplyPayload {
  if (params.sentApproverDms) {
    const warningText = params.warningText?.trim();
    return {
      text: [...(warningText ? [warningText] : []), getExecApprovalApproverDmNoticeText()].join("\n\n"),
    };
  }
  return { text: EXEC_APPROVAL_WAITING_IN_PLAYER_ONE_LINE };
}

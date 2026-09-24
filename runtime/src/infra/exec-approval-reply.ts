import type { ReplyPayload } from "../auto-reply/types.js";
import { describeProgram, recursiveForceDeleteTargets } from "../canon/exec-permission-modes.js";
import type { EasyConfig } from "../config/types.easy.js";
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
};

export type ExecApprovalQuestionRequest = {
  resolvedPath?: string | null;
  programs?: readonly string[] | null;
  recursiveForceDelete?: boolean | null;
  deleteTargets?: readonly string[] | null;
  alwaysAllowPersists?: boolean | null;
  security?: string | null;
  agentId?: string | null;
};

/**
 * The answer to `/approve <id> always`, or a stale Always button, where Always
 * would not be kept: a recursive forced delete, or a command the gate could
 * store nothing for. The approval stays open for Once or No; before this it
 * quietly ran once while the reply said "Always".
 */
export const EXEC_APPROVAL_ALWAYS_NOT_KEPT_MESSAGE =
  "Always would not be kept for this command, so nothing was run. Answer once or no.";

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
 * "Can Nova use Python and rsync?", "Can Nova delete build/?"
 * (planning/exec-approvals/agent-permission-modes.md, section 5). Telegram and
 * the other chat channels ask it here; the web card asks it with a copy in
 * ui/src/lib/execApprovalQuestion.ts, pinned by
 * exec-approval-question.ui-parity.test.ts, so both ask the same question.
 */
export function describeExecApprovalQuestion(facts: ExecApprovalQuestionFacts): string {
  const who = facts.agentName?.trim() || "this agent";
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

/** The agent as the operator knows it: its identity name, its name, or its id. */
export function resolveExecApprovalAgentName(
  cfg: EasyConfig | undefined,
  agentId: string | null | undefined,
): string | undefined {
  const id = agentId?.trim();
  if (!id) {
    return undefined;
  }
  const entry = cfg?.agents?.list?.find((agent) => agent?.id === id);
  return entry?.identity?.name?.trim() || entry?.name?.trim() || id;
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
  });
}

/**
 * The answers a request offers. Always means the program, with any arguments,
 * for good; it is left out where it would not be kept: a recursive forced
 * delete (an Always there would switch the protection off), a command the gate
 * says it cannot keep an entry for, or a policy with nothing durable to write.
 */
export function execApprovalAllowedDecisions(
  request: ExecApprovalQuestionRequest,
): readonly ExecApprovalReplyDecision[] {
  const security = request.security?.trim() ?? "";
  const keepsAlways =
    request.recursiveForceDelete !== true &&
    request.alwaysAllowPersists !== false &&
    (security === "" || security === "allowlist");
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

export function getExecApprovalApproverDmNoticeText(): string {
  return "Approval required. I sent the allowed approvers DMs.";
}

function buildFence(text: string, language?: string): string {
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

export function buildExecApprovalUnavailableReplyPayload(params: ExecApprovalUnavailableReplyParams): ReplyPayload {
  const lines: string[] = [];
  const warningText = params.warningText?.trim();
  if (warningText) {
    lines.push(warningText);
  }

  if (params.sentApproverDms) {
    lines.push(getExecApprovalApproverDmNoticeText());
    return {
      text: lines.join("\n\n"),
    };
  }

  if (params.reason === "initiating-platform-disabled") {
    lines.push(
      `Exec approval is required, but chat exec approvals are not enabled on ${params.channelLabel ?? "this platform"}.`,
    );
    lines.push(
      "Approve it from the Web UI or terminal UI, or from Discord or Telegram if those approval clients are enabled.",
    );
  } else if (params.reason === "initiating-platform-unsupported") {
    lines.push(
      `Exec approval is required, but ${params.channelLabel ?? "this platform"} does not support chat exec approvals.`,
    );
    lines.push(
      "Approve it from the Web UI or terminal UI, or from Discord or Telegram if those approval clients are enabled.",
    );
  } else {
    lines.push("Exec approval is required, but no interactive approval client is currently available.");
    lines.push("Open the Web UI or terminal UI, or enable Discord or Telegram exec approvals, then retry the command.");
  }

  return {
    text: lines.join("\n\n"),
  };
}

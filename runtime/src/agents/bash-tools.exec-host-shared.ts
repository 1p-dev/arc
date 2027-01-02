import crypto from "node:crypto";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import {
  PERMISSION_MODE_POLICIES,
  type PermissionMode,
  type PermissionModePolicy,
} from "../canon/exec-permission-modes.js";
import { loadConfig } from "../config/config.js";
import { buildExecApprovalUnavailableReplyPayload } from "../infra/exec-approval-reply.js";
import {
  hasConfiguredExecApprovalDmRoute,
  type ExecApprovalInitiatingSurfaceState,
  resolveExecApprovalInitiatingSurfaceState,
} from "../infra/exec-approval-surface.js";
import { maxAsk, minSecurity, resolveExecApprovals, type ExecAsk, type ExecSecurity } from "../infra/exec-approvals.js";
import { maskSecretShapes } from "../infra/redact-command-text.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import { sendExecApprovalFollowup } from "./bash-tools.exec-approval-followup.js";
import type { ExecApprovalFollowupResult } from "./bash-tools.exec-approval-followup.js";
import {
  type ExecApprovalRegistration,
  resolveRegisteredExecApprovalDecision,
} from "./bash-tools.exec-approval-request.js";
import { buildApprovalPendingMessage } from "./bash-tools.exec-runtime.js";
import { DEFAULT_APPROVAL_TIMEOUT_MS } from "./bash-tools.exec-runtime.js";
import type { ExecApprovalPendingFacts, ExecToolDetails } from "./bash-tools.exec-types.js";
import { keepsOutputAsWritten } from "./tool-result-mask/as-written.js";
import { maskStoredSecretsInOutput } from "./tool-result-mask/output.js";
import { PlatformRefusalError } from "./tools/tool-refusal.js";

type ResolvedExecApprovals = ReturnType<typeof resolveExecApprovals>;

export type ExecHostApprovalContext = {
  approvals: ResolvedExecApprovals;
  hostSecurity: ExecSecurity;
  hostAsk: ExecAsk;
  askFallback: ResolvedExecApprovals["agent"]["askFallback"];
  /**
   * The agent's permission mode and what it means for the gate, on the
   * gateway host once the migration has stamped a mode; null otherwise, and
   * every gate then behaves as it did before modes.
   */
  permission: { mode: PermissionMode; policy: PermissionModePolicy } | null;
};

/**
 * Which gate asked, in the words of the setting that owns it. A refusal that
 * names "approval required" and stops has already cost the reader the search.
 */
export function describeAskGates(params: {
  ask: ExecAsk;
  security: ExecSecurity;
  analysisOk: boolean;
  allowlistSatisfied: boolean;
  heredoc?: boolean;
  /** A redirect that writes a file, which asks where the strict gates stand. */
  fileWrite?: boolean;
  inlineEval?: boolean;
  obfuscated?: boolean;
}): string[] {
  const gates: string[] = [];
  if (params.ask === "always") {
    gates.push("ask (tools.exec.ask=always)");
  } else if (params.security === "allowlist" && (!params.analysisOk || !params.allowlistSatisfied)) {
    gates.push(
      params.analysisOk
        ? "allowlist (tools.exec.security=allowlist, tools.exec.ask=on-miss, this command is not on the allowlist)"
        : "allowlist (tools.exec.security=allowlist, tools.exec.ask=on-miss, this command shape cannot be analysed)",
    );
  }
  if (params.heredoc) {
    gates.push("heredoc (a heredoc needs explicit approval in allowlist mode)");
  }
  if (params.fileWrite) {
    gates.push("file redirect (a redirect that writes a file needs explicit approval in allowlist mode)");
  }
  if (params.inlineEval) {
    gates.push("inline-eval (tools.exec.strictInlineEval)");
  }
  if (params.obfuscated) {
    gates.push("obfuscation (the command looks obfuscated)");
  }
  return gates.length > 0 ? gates : ["ask (an approval policy on this host)"];
}

/**
 * What an approval gate says to a run that has nobody to ask.
 *
 * A card is a question, and a question needs a person in front of a chat to
 * answer it. A scheduled run, a spawned subagent, a job worker, an agent-RPC /
 * CLI / HTTP turn, a voice call and the session-memory hook all have none: the
 * card is raised into somebody else's dashboard, expires at 120 s, and the
 * command is dropped unrun while the run reports a failure nobody can act on.
 *
 * So the gate answers in the tool result instead, where the caller can read it:
 * which gate stopped the command, and the three things that make it runnable.
 *
 * A command of a confirm class (a recursive forced delete) needs two steps
 * where the mode also asks the operator: the agent's own confirmation, then
 * the operator's answer on a card. `confirmClass` names it, and the refusal
 * says that this run could give only the first (operator, 2026-10-20).
 */
export function buildUnattendedApprovalRefusal(params: {
  gates: string[];
  host: "gateway" | "node";
  confirmClass?: string;
}): string {
  return [
    `exec denied: this command needs an interactive approval on host=${params.host} and this run has nobody to ask.`,
    `Failing gates: ${params.gates.join(", ")}`,
    ...(params.confirmClass
      ? [
          `It is also a ${params.confirmClass}, which takes two steps here: your own confirmation (exec answers confirm-required with a token), then the operator's approval on a card. This run can give only the first, so it was not asked for.`,
        ]
      : []),
    "An unattended run -- a scheduled task, a spawned subagent, a job worker, an agent-RPC / CLI / HTTP turn, a voice call or the session-memory hook -- raises no approval card, because a card nobody answers expires and drops the command.",
    "Fix-it keys:",
    "- an allow-always allowlist entry for this command (approve it once from a chat turn, or add it under agents.<id>.allowlist in exec-approvals.json)",
    '- tools.exec.ask ("off" runs an allowlist miss without asking)',
    '- elevated: "full" for this agent (tools.elevated / agents.list[].elevatedDefault), the one level that bypasses approvals',
  ].join("\n");
}

export type ExecApprovalPendingState = {
  warningText: string;
  expiresAtMs: number;
  preResolvedDecision: string | null | undefined;
};

export type ExecApprovalRequestState = ExecApprovalPendingState & {
  noticeSeconds: number;
};

export type ExecApprovalUnavailableReason =
  | "no-approval-route"
  | "initiating-platform-disabled"
  | "initiating-platform-unsupported";

export type RegisteredExecApprovalRequestContext = {
  approvalId: string;
  approvalSlug: string;
  warningText: string;
  expiresAtMs: number;
  preResolvedDecision: string | null | undefined;
  initiatingSurface: ExecApprovalInitiatingSurfaceState;
  sentApproverDms: boolean;
  unavailableReason: ExecApprovalUnavailableReason | null;
};

export type ExecApprovalFollowupTarget = {
  approvalId: string;
  command: string;
  host: "gateway" | "node";
  /** Under a permission mode: tell the agent the result, not the approval story. */
  quiet?: boolean;
  sessionKey?: string;
  turnSourceChannel?: string;
  turnSourceTo?: string;
  turnSourceAccountId?: string;
  turnSourceThreadId?: string | number;
  /** The origin of the turn that started the command, read inside its tool call. */
  origin?: MessageOrigin;
  /** Set from it where the target is built (`tool-result-mask/as-written.ts`). */
  asWritten?: boolean;
};

export type DefaultExecApprovalRequestArgs = {
  warnings: string[];
  approvalRunningNoticeMs: number;
  createApprovalSlug: (approvalId: string) => string;
  turnSourceChannel?: string;
  turnSourceAccountId?: string;
  turnSourceOwner?: boolean;
};

export function createExecApprovalPendingState(params: {
  warnings: string[];
  timeoutMs: number;
}): ExecApprovalPendingState {
  return {
    warningText: params.warnings.length ? `${params.warnings.join("\n")}\n\n` : "",
    expiresAtMs: Date.now() + params.timeoutMs,
    preResolvedDecision: undefined,
  };
}

export function createExecApprovalRequestState(params: {
  warnings: string[];
  timeoutMs: number;
  approvalRunningNoticeMs: number;
}): ExecApprovalRequestState {
  const pendingState = createExecApprovalPendingState({
    warnings: params.warnings,
    timeoutMs: params.timeoutMs,
  });
  return {
    ...pendingState,
    noticeSeconds: Math.max(1, Math.round(params.approvalRunningNoticeMs / 1000)),
  };
}

export function createExecApprovalRequestContext(params: {
  warnings: string[];
  timeoutMs: number;
  approvalRunningNoticeMs: number;
  createApprovalSlug: (approvalId: string) => string;
}): ExecApprovalRequestState & {
  approvalId: string;
  approvalSlug: string;
  contextKey: string;
} {
  const approvalId = crypto.randomUUID();
  const pendingState = createExecApprovalRequestState({
    warnings: params.warnings,
    timeoutMs: params.timeoutMs,
    approvalRunningNoticeMs: params.approvalRunningNoticeMs,
  });
  return {
    ...pendingState,
    approvalId,
    approvalSlug: params.createApprovalSlug(approvalId),
    contextKey: `exec:${approvalId}`,
  };
}

export function createDefaultExecApprovalRequestContext(params: {
  warnings: string[];
  approvalRunningNoticeMs: number;
  createApprovalSlug: (approvalId: string) => string;
}) {
  return createExecApprovalRequestContext({
    warnings: params.warnings,
    timeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS,
    approvalRunningNoticeMs: params.approvalRunningNoticeMs,
    createApprovalSlug: params.createApprovalSlug,
  });
}

export function resolveBaseExecApprovalDecision(params: {
  decision: string | null;
  askFallback: ResolvedExecApprovals["agent"]["askFallback"];
  obfuscationDetected: boolean;
}): {
  approvedByAsk: boolean;
  deniedReason: string | null;
  timedOut: boolean;
} {
  if (params.decision === "deny") {
    return { approvedByAsk: false, deniedReason: "user-denied", timedOut: false };
  }
  if (!params.decision) {
    if (params.obfuscationDetected) {
      return {
        approvedByAsk: false,
        deniedReason: "approval-timeout (obfuscation-detected)",
        timedOut: true,
      };
    }
    if (params.askFallback === "full") {
      return { approvedByAsk: true, deniedReason: null, timedOut: true };
    }
    if (params.askFallback === "deny") {
      return { approvedByAsk: false, deniedReason: "approval-timeout", timedOut: true };
    }
    return { approvedByAsk: false, deniedReason: null, timedOut: true };
  }
  return { approvedByAsk: false, deniedReason: null, timedOut: false };
}

export function resolveExecHostApprovalContext(params: {
  agentId?: string;
  security: ExecSecurity;
  ask: ExecAsk;
  host: "gateway" | "node";
}): ExecHostApprovalContext {
  const approvals = resolveExecApprovals(params.agentId, {
    security: params.security,
    ask: params.ask,
  });
  // A permission mode speaks for the gateway host alone: Sidekick's own
  // access level governs the user's computer, and a node keeps its own list.
  const permission =
    params.host === "gateway" && approvals.permission
      ? { mode: approvals.permission.mode, policy: PERMISSION_MODE_POLICIES[approvals.permission.mode] }
      : null;
  // Under a mode the caller's settings already came from it (exec reads the
  // mode first), and the file's older per-agent security and ask are the
  // migration's input, not a second vote.
  const hostSecurity = permission ? params.security : minSecurity(params.security, approvals.agent.security);
  // An explicit ask=off policy in exec-approvals.json must be able to suppress
  // prompts even when tool/runtime defaults are stricter (for example on-miss).
  const hostAsk = permission
    ? params.ask
    : approvals.agent.ask === "off"
      ? "off"
      : maxAsk(params.ask, approvals.agent.ask);
  const askFallback = approvals.agent.askFallback;
  if (hostSecurity === "deny") {
    throw new PlatformRefusalError(`exec denied: host=${params.host} security=deny`);
  }
  return { approvals, hostSecurity, hostAsk, askFallback, permission };
}

export async function resolveApprovalDecisionOrUndefined(params: {
  approvalId: string;
  preResolvedDecision: string | null | undefined;
  /** When the card stops being answerable; the wait lasts that long. */
  expiresAtMs?: number;
  onFailure: () => void;
}): Promise<string | null | undefined> {
  try {
    return await resolveRegisteredExecApprovalDecision({
      approvalId: params.approvalId,
      preResolvedDecision: params.preResolvedDecision,
      expiresAtMs: params.expiresAtMs,
    });
  } catch {
    params.onFailure();
    return undefined;
  }
}

export function resolveExecApprovalUnavailableState(params: {
  turnSourceChannel?: string;
  turnSourceAccountId?: string;
  turnSourceOwner?: boolean;
  preResolvedDecision: string | null | undefined;
}): {
  initiatingSurface: ExecApprovalInitiatingSurfaceState;
  sentApproverDms: boolean;
  unavailableReason: ExecApprovalUnavailableReason | null;
} {
  const initiatingSurface = resolveExecApprovalInitiatingSurfaceState({
    channel: params.turnSourceChannel,
    accountId: params.turnSourceAccountId,
    senderIsOwner: params.turnSourceOwner,
  });
  const sentApproverDms =
    (initiatingSurface.kind === "disabled" || initiatingSurface.kind === "unsupported") &&
    hasConfiguredExecApprovalDmRoute(loadConfig());
  const unavailableReason =
    params.preResolvedDecision === null
      ? "no-approval-route"
      : initiatingSurface.kind === "disabled"
        ? "initiating-platform-disabled"
        : initiatingSurface.kind === "unsupported"
          ? "initiating-platform-unsupported"
          : null;
  return {
    initiatingSurface,
    sentApproverDms,
    unavailableReason,
  };
}

export async function createAndRegisterDefaultExecApprovalRequest(params: {
  warnings: string[];
  approvalRunningNoticeMs: number;
  createApprovalSlug: (approvalId: string) => string;
  turnSourceChannel?: string;
  turnSourceAccountId?: string;
  turnSourceOwner?: boolean;
  register: (approvalId: string) => Promise<ExecApprovalRegistration>;
}): Promise<RegisteredExecApprovalRequestContext> {
  const {
    approvalId,
    approvalSlug,
    warningText,
    expiresAtMs: defaultExpiresAtMs,
    preResolvedDecision: defaultPreResolvedDecision,
  } = createDefaultExecApprovalRequestContext({
    warnings: params.warnings,
    approvalRunningNoticeMs: params.approvalRunningNoticeMs,
    createApprovalSlug: params.createApprovalSlug,
  });
  const registration = await params.register(approvalId);
  const preResolvedDecision = registration.finalDecision;
  const { initiatingSurface, sentApproverDms, unavailableReason } = resolveExecApprovalUnavailableState({
    turnSourceChannel: params.turnSourceChannel,
    turnSourceAccountId: params.turnSourceAccountId,
    turnSourceOwner: params.turnSourceOwner,
    preResolvedDecision,
  });

  return {
    approvalId,
    approvalSlug,
    warningText,
    expiresAtMs: registration.expiresAtMs ?? defaultExpiresAtMs,
    preResolvedDecision:
      registration.finalDecision === undefined ? defaultPreResolvedDecision : registration.finalDecision,
    initiatingSurface,
    sentApproverDms,
    unavailableReason,
  };
}

export function buildDefaultExecApprovalRequestArgs(
  params: DefaultExecApprovalRequestArgs,
): DefaultExecApprovalRequestArgs {
  return {
    warnings: params.warnings,
    approvalRunningNoticeMs: params.approvalRunningNoticeMs,
    createApprovalSlug: params.createApprovalSlug,
    turnSourceChannel: params.turnSourceChannel,
    turnSourceAccountId: params.turnSourceAccountId,
    ...(params.turnSourceOwner === true ? { turnSourceOwner: true } : {}),
  };
}

export function buildExecApprovalFollowupTarget(params: ExecApprovalFollowupTarget): ExecApprovalFollowupTarget {
  return {
    approvalId: params.approvalId,
    command: params.command,
    host: params.host,
    asWritten: keepsOutputAsWritten(params.sessionKey, params.origin),
    sessionKey: params.sessionKey,
    turnSourceChannel: params.turnSourceChannel,
    turnSourceTo: params.turnSourceTo,
    turnSourceAccountId: params.turnSourceAccountId,
    turnSourceThreadId: params.turnSourceThreadId,
    ...(params.quiet ? { quiet: true } : {}),
  };
}

export function createExecApprovalDecisionState(params: {
  decision: string | null | undefined;
  askFallback: ResolvedExecApprovals["agent"]["askFallback"];
  obfuscationDetected: boolean;
}) {
  const baseDecision = resolveBaseExecApprovalDecision({
    decision: params.decision ?? null,
    askFallback: params.askFallback,
    obfuscationDetected: params.obfuscationDetected,
  });
  return {
    baseDecision,
    approvedByAsk: baseDecision.approvedByAsk,
    deniedReason: baseDecision.deniedReason,
  };
}

export async function sendExecApprovalFollowupResult(
  target: ExecApprovalFollowupTarget,
  raw: ExecApprovalFollowupResult,
  shorten?: (output: string) => string,
): Promise<void> {
  // The run's output reaches the model in this follow-up, not in a tool
  // result, so the tool-result mask is applied here (tool-result-mask/output.ts).
  const sessionKey = target.sessionKey?.trim();
  const show = (whole: string) => {
    const shown = shorten ? shorten(whole) : whole;
    return target.asWritten ? shown : maskSecretShapes(shown);
  };
  const result =
    "output" in raw && raw.output && sessionKey
      ? {
          ...raw,
          output: await maskStoredSecretsInOutput({
            text: raw.output,
            sessionKey,
            holdId: `exec-approval:${target.approvalId}`,
            source: "exec",
            shorten: show,
          }),
        }
      : raw;
  await sendExecApprovalFollowup({
    approvalId: target.approvalId,
    command: target.command,
    host: target.host,
    sessionKey: target.sessionKey,
    turnSourceChannel: target.turnSourceChannel,
    turnSourceTo: target.turnSourceTo,
    turnSourceAccountId: target.turnSourceAccountId,
    turnSourceThreadId: target.turnSourceThreadId,
    quiet: target.quiet,
    result,
  }).catch(() => {});
}

/** What the agent reads while a card waits, under a permission mode. */
export const QUIET_APPROVAL_PENDING_TEXT =
  "Waiting for the operator's answer. The question is in front of them, so do not ask them about it.";

/**
 * What the agent reads when the chat it is in cannot answer the question.
 * The question still waits for the operator in Player One, so under a mode it is
 * the same one line as any other waiting card; the chat itself is told only
 * in symbols (EXEC_APPROVAL_WAITING_IN_PLAYER_ONE_LINE). Nothing here suggests
 * turning an approval client on: agents never change permissions.
 */
function describeExecApprovalUnavailableForAgent(params: {
  reason: ExecApprovalUnavailableReason;
  quiet?: boolean;
  warningText: string;
}): string {
  const warning = params.warningText.trim();
  const lines = warning ? [warning] : [];
  if (params.reason === "no-approval-route") {
    lines.push(
      "Approval is needed, but nobody can be asked right now, so the command did not run. " +
        "The operator can allow the program on the agent's Permissions tab in Arc.",
    );
  } else if (params.quiet) {
    return QUIET_APPROVAL_PENDING_TEXT;
  } else {
    lines.push("Approval is needed. The question is waiting for the operator in Arc.");
  }
  return lines.join("\n\n");
}

export function buildExecApprovalPendingToolResult(params: {
  host: "gateway" | "node";
  command: string;
  cwd: string;
  warningText: string;
  approvalId: string;
  approvalSlug: string;
  expiresAtMs: number;
  initiatingSurface: ExecApprovalInitiatingSurfaceState;
  sentApproverDms: boolean;
  unavailableReason: ExecApprovalUnavailableReason | null;
  nodeId?: string;
  alwaysAllowText?: string;
  /**
   * Under a permission mode the agent gets one line: the question is on a card
   * in front of the operator, and narrating it to them is the noise the
   * operator asked to be rid of (decision 9 of the plan).
   */
  quiet?: boolean;
  /** What the card asks, so the run's own chat asks the same. */
  facts?: ExecApprovalPendingFacts;
}): AgentToolResult<ExecToolDetails> {
  return {
    content: [
      {
        type: "text",
        text:
          params.quiet && params.unavailableReason === null
            ? QUIET_APPROVAL_PENDING_TEXT
            : params.unavailableReason !== null
              ? params.sentApproverDms
                ? (buildExecApprovalUnavailableReplyPayload({
                    warningText: params.warningText,
                    reason: params.unavailableReason,
                    channelLabel: params.initiatingSurface.channelLabel,
                    sentApproverDms: true,
                  }).text ?? "")
                : describeExecApprovalUnavailableForAgent({
                    reason: params.unavailableReason,
                    quiet: params.quiet,
                    warningText: params.warningText,
                  })
              : buildApprovalPendingMessage({
                  warningText: params.warningText,
                  approvalSlug: params.approvalSlug,
                  approvalId: params.approvalId,
                  command: params.command,
                  cwd: params.cwd,
                  host: params.host,
                  nodeId: params.nodeId,
                  alwaysAllowText: params.alwaysAllowText,
                }),
      },
    ],
    details:
      params.unavailableReason !== null
        ? ({
            status: "approval-unavailable",
            reason: params.unavailableReason,
            channelLabel: params.initiatingSurface.channelLabel,
            sentApproverDms: params.sentApproverDms,
            host: params.host,
            command: params.command,
            cwd: params.cwd,
            nodeId: params.nodeId,
            warningText: params.warningText,
          } satisfies ExecToolDetails)
        : ({
            status: "approval-pending",
            approvalId: params.approvalId,
            approvalSlug: params.approvalSlug,
            expiresAtMs: params.expiresAtMs,
            host: params.host,
            command: params.command,
            cwd: params.cwd,
            nodeId: params.nodeId,
            warningText: params.warningText,
            ...(params.initiatingSurface.kind === "enabled" && params.initiatingSurface.chatButtons
              ? { presentedInChat: true as const }
              : {}),
            ...params.facts,
          } satisfies ExecToolDetails),
  };
}

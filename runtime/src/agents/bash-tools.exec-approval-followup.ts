import path from "node:path";
import {
  renderExecApprovalCommandText,
  withoutExecApprovalCommandReference,
} from "../infra/exec-approval-command-display.js";
import type { AllowAlwaysShortfall } from "../infra/exec-approvals.js";
import { maskSecretShapes } from "../infra/redact-command-text.js";
import { createPluginRuntime } from "../plugins/runtime/index.js";
import type { GatewayMessageChannel } from "../utils/message-channel.js";
import { DEFAULT_NODE_SHOWN_CHARS, formatCount } from "./bash-tools.exec-node-output.js";
import { buildStreamTruncationMarker, linesConsumedBy } from "./bash-tools.exec-node-shell-result.js";

/**
 * Characters of an approved command's output the follow-up shows the model.
 *
 * The same budget a node result shows: both are output the model reads in
 * place of an ordinary tool result, and both leave the rest to `process log`.
 */
export const APPROVED_RUN_SHOWN_CHARS = DEFAULT_NODE_SHOWN_CHARS;

export type ApprovedRunOutput = {
  /** The output as it was kept, stdout and stderr in the order they arrived. */
  text: string;
  /** Where the whole of `text` stays pageable, when something keeps it. */
  page?: { sessionId: string; retainMs: number };
  /** The run printed more than was kept, so the start of its output is gone. */
  startDropped?: boolean;
};

/**
 * What the follow-up shows of an approved run's output (#791).
 *
 * An approved command never returns a tool result, because the pending result
 * went back before anyone answered, so this is the only copy of the output the
 * model gets. It used to be the background-completion snippet, the last 400
 * characters with every newline flattened, and nothing said so: a five-line
 * command on mai arrived four times starting mid-line, its first line gone,
 * and the agent reported the platform broken each time.
 *
 * So the lines stay lines, the head is shown up to the budget, and a cut says
 * so with the marker a node result uses: how much was shown, the `process log`
 * session and line offset that read the rest, and for how long.
 */
export function renderApprovedRunOutput(output: ApprovedRunOutput, budget = APPROVED_RUN_SHOWN_CHARS): string {
  const { text } = output;
  const shown = text.length > budget ? text.slice(0, budget) : text;
  const notes: string[] = [];
  if (shown.length < text.length) {
    notes.push(
      output.page
        ? buildStreamTruncationMarker({
            shown: shown.length,
            received: text.length,
            produced: text.length,
            companionCapped: false,
            retainChars: text.length,
            retainMs: output.page.retainMs,
            wireClampBytes: 0,
            sessionId: output.page.sessionId,
            logOffset: linesConsumedBy(shown),
          })
        : `[output truncated: showing first ${formatCount(shown.length)} of ${formatCount(text.length)} chars; the rest was not kept, so run a narrower command to see it]`,
    );
  }
  const body = notes.length > 0 ? `${shown}\n${notes.join("\n")}` : shown;
  return output.startDropped
    ? `[the run printed more than is kept, so the start of its output was dropped]\n${body}`
    : body;
}

/**
 * What the operator's answer covers from here on, as the host that acted on it
 * knows it (#793).
 */
export type ExecApprovalGrant = {
  decision: "allow-once" | "allow-always";
  /**
   * For an Always allow this host kept itself: the patterns it added to the
   * agent's allowed list, and why the same command would still ask, if it
   * would. Absent for a node, which keeps its own list.
   */
  allowAlways?: { keep: readonly string[]; shortfall?: AllowAlwaysShortfall };
};

export type ExecApprovalFollowupResult =
  | {
      status: "completed";
      output?: string;
      exitCode?: number;
      timedOut?: false;
      grant?: ExecApprovalGrant;
    }
  | {
      status: "failed";
      reason: string;
      output?: string;
      exitCode?: number;
      timedOut?: boolean;
      grant?: ExecApprovalGrant;
    }
  | {
      status: "denied";
      reason: string;
    }
  | {
      /**
       * Nobody answered in time. A timeout is not a decision, and reporting it
       * as one cost an operator the difference on 2026-09-07: the card read
       * "Command not run" with its buttons gone, byte-identical to a deny they
       * had made themselves.
       */
      status: "expired";
      reason: string;
      /** The instant the command was dropped, which the card prints. */
      expiredAtMs: number;
    };

type ExecApprovalFollowupParams = {
  approvalId: string;
  command: string;
  host: "gateway" | "node";
  sessionKey?: string;
  turnSourceChannel?: string;
  turnSourceTo?: string;
  turnSourceAccountId?: string;
  turnSourceThreadId?: string | number;
  /** Under a permission mode: the result and one short sentence, no approval story. */
  quiet?: boolean;
  result: ExecApprovalFollowupResult;
};

/** Why an Always allow was not kept, in a clause the model can plan from. */
const SHORTFALL_CLAUSES: Record<AllowAlwaysShortfall, string> = {
  policy: "this agent's command policy has no allowed list to add to",
  "ask-always": "this agent asks before every command, whatever its allowed list holds",
  gate: "its shape (a heredoc, a redirect that writes a file, inline code or an obfuscated form) asks every time",
  unreadable:
    "Player One cannot break it into programs, because it uses shell syntax it does not read (such as a subshell in parentheses, a background &, or $'...')",
  interpreter: "an interpreter runs whatever code it is given, so it gets no standing entry",
  "unnamed-part":
    "part of it is not a program a rule can name (such as an assignment to PATH, or a program that is not installed)",
};

/** `["/usr/bin/ps", "/usr/bin/grep", "/usr/bin/head"]` -> `ps, grep and head`. */
function listPrograms(patterns: readonly string[]): string {
  const names = patterns.map((pattern) => path.basename(pattern));
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * What an Always allow on this command would cover, for the pending result, so
 * the agent can plan before the operator answers (#793): tell them what the
 * button does, or reshape a command that no rule can cover.
 */
export function describeAllowAlwaysOffer(plan: { keep: readonly string[]; shortfall?: AllowAlwaysShortfall }): string {
  return plan.shortfall
    ? `Always allow cannot be kept for this command: ${SHORTFALL_CLAUSES[plan.shortfall]}. The same command would ask again.`
    : `Always allow would let this agent run ${listPrograms(plan.keep)} without asking from now on, with any arguments.`;
}

/**
 * The sentence that tells the agent what the operator's answer covers (#793).
 *
 * The model was told only "Command approved", so on mai it could not tell a
 * working Always allow from a broken one, asked the operator which button they
 * had pressed, and promised them Always allow would let "this exact command"
 * run, which is not what it does. It now reads the scope it got.
 */
export function describeExecApprovalGrant(grant: ExecApprovalGrant): string {
  if (grant.decision === "allow-once") {
    return "The operator approved it once. The same command will ask again next time.";
  }
  const kept = grant.allowAlways;
  if (!kept) {
    return "The operator chose Always allow. The computer it ran on keeps its own allowed list, so whether the same command asks again is up to that computer.";
  }
  if (!kept.shortfall) {
    return `The operator chose Always allow: this agent now runs ${listPrograms(kept.keep)} without asking, with any arguments.`;
  }
  const added = kept.keep.length > 0 ? ` It did add ${listPrograms(kept.keep)} to the allowed list.` : "";
  return `The operator chose Always allow, but it could not be kept for this command: ${SHORTFALL_CLAUSES[kept.shortfall]}. It ran once, and the same command will ask again.${added}`;
}

/**
 * The same answer in one short sentence, for an agent under a permission mode:
 * enough to plan the next command, and nothing to repeat to the operator, who
 * answered it on the card themselves.
 */
export function describeQuietExecApprovalGrant(grant: ExecApprovalGrant): string {
  if (grant.decision === "allow-once") {
    return "Allowed once.";
  }
  const kept = grant.allowAlways;
  if (!kept) {
    return "Allowed for good on the computer it ran on.";
  }
  if (!kept.shortfall) {
    return `Allowed for good: ${listPrograms(kept.keep)}.`;
  }
  return `Allowed once; Always could not be kept, because ${SHORTFALL_CLAUSES[kept.shortfall]}.`;
}

function readableReason(reason: string): string {
  return reason
    .trim()
    .replace(/^approval-/u, "")
    .replaceAll("-", " ")
    .replace(/\s+/gu, " ");
}

/**
 * The model still has to know which command finished, and must not be handed
 * the secret it carried (#682). It gets the same rendering the approval request
 * got -- redacted literals, masked token shapes, and the hash that names the
 * command -- because both sides render deterministically from the same raw
 * string. The echoed output is masked for token shapes only: stripping quoted
 * literals is a command-line rule and would destroy structured output.
 */
export function buildExecApprovalFollowupPrompt(params: {
  command: string;
  result: ExecApprovalFollowupResult;
  quiet?: boolean;
  /** The approval this run answered, named so the agent can tell one run from the next. */
  approvalId?: string;
}): string {
  const { result } = params;
  const command = renderExecApprovalCommandText(params.command);
  const approval = params.approvalId?.trim().slice(0, 8) || undefined;
  if (params.quiet) {
    return buildQuietExecApprovalFollowupPrompt(command, result, approval);
  }
  const lines =
    result.status === "completed"
      ? [
          "An approved command has finished. Do not run it again.",
          `Command: ${command}`,
          `Result: exited with code ${result.exitCode ?? 0}.`,
        ]
      : result.status === "denied"
        ? [
            "The command was not run. Do not run it without a new operator request.",
            `Command: ${command}`,
            `Reason: ${readableReason(result.reason)}.`,
          ]
        : result.status === "expired"
          ? [
              "The approval expired and the command was not run. Ask the operator whether to run it again.",
              `Command: ${command}`,
              `Reason: ${readableReason(result.reason)}.`,
            ]
          : [
              "An approved command could not be completed. Do not retry it automatically.",
              `Command: ${command}`,
              result.timedOut
                ? "Result: timed out."
                : result.exitCode !== undefined
                  ? `Result: exited with code ${result.exitCode}.`
                  : `Reason: ${readableReason(result.reason)}.`,
            ];
  if (approval) {
    lines.push(`Approval: ${approval} (the operator's answer to this run).`);
  }
  if ("grant" in result && result.grant) {
    lines.push(describeExecApprovalGrant(result.grant));
  }
  if ("output" in result && result.output?.trim()) {
    lines.push("", "Command output:", maskSecretShapes(result.output.trim()));
  }
  lines.push("", "Briefly tell the operator what happened and include useful output.");
  return lines.join("\n");
}

/**
 * Under a permission mode (decision 9 of the plan): what happened and what it
 * printed, then back to work. No "tell the operator what happened": they
 * answered the card, and the agent narrating approvals is the noise the
 * operator asked to be rid of.
 *
 * It names the approval this run answered and says plainly that this is that
 * run's result. The command is shown without its `[#hash]` reference: under a
 * mode nothing else the agent reads carries it (the requested and resolved
 * entries are the card's alone), and the same command always has the same
 * hash, so on mai (2026-09-27) the agent read it as the previous approval's id
 * and doubted a fresh `nproc` had run.
 */
function buildQuietExecApprovalFollowupPrompt(
  renderedCommand: string,
  result: ExecApprovalFollowupResult,
  approval?: string,
): string {
  const command = withoutExecApprovalCommandReference(renderedCommand);
  const under = approval ? ` (approval ${approval})` : "";
  const lines =
    result.status === "completed"
      ? [
          `Your command ran just now${under} and has finished. This is the result of that run; do not run it again.`,
          `Command: ${command}`,
          `Result: exited with code ${result.exitCode ?? 0}.`,
        ]
      : result.status === "denied"
        ? [`The operator said no${under}, so the command was not run.`, `Command: ${command}`]
        : result.status === "expired"
          ? [`Nobody answered in time${under}, so the command was not run.`, `Command: ${command}`]
          : [
              `Your command ran${under} but could not be completed. Do not retry it automatically.`,
              `Command: ${command}`,
              result.timedOut
                ? "Result: timed out."
                : result.exitCode !== undefined
                  ? `Result: exited with code ${result.exitCode}.`
                  : `Reason: ${readableReason(result.reason)}.`,
            ];
  if ("grant" in result && result.grant) {
    lines.push(describeQuietExecApprovalGrant(result.grant));
  }
  if ("output" in result && result.output?.trim()) {
    lines.push("", "Command output:", maskSecretShapes(result.output.trim()));
  }
  lines.push(
    "",
    result.status === "denied" || result.status === "expired" ? "Continue the task without it." : "Continue the task.",
  );
  return lines.join("\n");
}

export async function sendExecApprovalFollowup(params: ExecApprovalFollowupParams): Promise<boolean> {
  const sessionKey = params.sessionKey?.trim();
  const command = params.command.trim();
  if (!sessionKey || !command) {
    return false;
  }

  const channel = params.turnSourceChannel?.trim();
  const to = params.turnSourceTo?.trim();
  const threadId =
    params.turnSourceThreadId != null && params.turnSourceThreadId !== ""
      ? String(params.turnSourceThreadId)
      : undefined;

  const result = params.result;
  // The event IS the status, expiry included: the card reads this word to
  // decide what happened, so an expired approval must not arrive wearing a
  // decision nobody made.
  const event = result.status;
  // `data` is as durable as the text and is read by the UI card, so it carries
  // the rendering, never the raw command (#682).
  const renderedCommand = renderExecApprovalCommandText(command);
  const hasExternalDelivery = Boolean(channel && to);
  const runtime = createPluginRuntime({ allowGatewaySessionInputBinding: true });
  await runtime.sessionInput.deliver({
    sessionKey,
    idempotencyKey: `exec-approval-followup:${params.approvalId}`,
    steerMode: "defer",
    input: {
      kind: "system",
      type: "exec-approval",
      text: buildExecApprovalFollowupPrompt({
        command,
        result,
        quiet: params.quiet,
        approvalId: params.approvalId,
      }),
      severity: result.status === "completed" ? "info" : "warn",
      rollupKey: `exec-approval:${params.approvalId}`,
      modelContextLimit: 1,
      data: {
        source: "exec-approval",
        event,
        approvalId: params.approvalId,
        command: renderedCommand,
        host: params.host,
        ...("reason" in result ? { reason: result.reason } : {}),
        ...("exitCode" in result && result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
        ...("timedOut" in result && result.timedOut ? { timedOut: true } : {}),
        ...("expiredAtMs" in result ? { expiredAtMs: result.expiredAtMs } : {}),
        // The answer, so the card still reads "Always: python3" after a reload,
        // when this entry is the only one the rollup keeps.
        ...("grant" in result && result.grant ? { decision: result.grant.decision } : {}),
      },
    },
    delivery: {
      deliver: hasExternalDelivery,
      ...(hasExternalDelivery && channel && to
        ? {
            channel: channel as GatewayMessageChannel,
            to,
            accountId: params.turnSourceAccountId?.trim() || undefined,
            threadId,
          }
        : {}),
    },
  });

  return true;
}

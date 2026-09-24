import { renderExecApprovalCommandText } from "../infra/exec-approval-command-display.js";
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

export type ExecApprovalFollowupResult =
  | {
      status: "completed";
      output?: string;
      exitCode?: number;
      timedOut?: false;
    }
  | {
      status: "failed";
      reason: string;
      output?: string;
      exitCode?: number;
      timedOut?: boolean;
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
  result: ExecApprovalFollowupResult;
};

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
}): string {
  const { result } = params;
  const command = renderExecApprovalCommandText(params.command);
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
  if ("output" in result && result.output?.trim()) {
    lines.push("", "Command output:", maskSecretShapes(result.output.trim()));
  }
  lines.push("", "Briefly tell the operator what happened and include useful output.");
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
      text: buildExecApprovalFollowupPrompt({ command, result }),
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

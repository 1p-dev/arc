import { renderExecApprovalCommandText } from "../infra/exec-approval-command-display.js";
import { maskSecretShapes } from "../infra/redact-command-text.js";
import { createPluginRuntime } from "../plugins/runtime/index.js";
import type { GatewayMessageChannel } from "../utils/message-channel.js";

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

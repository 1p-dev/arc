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

export function buildExecApprovalFollowupPrompt(params: {
  command: string;
  result: ExecApprovalFollowupResult;
}): string {
  const { command, result } = params;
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
    lines.push("", "Command output:", result.output.trim());
  }
  lines.push("", "Briefly tell the operator what happened and include useful output.");
  return lines.join("\n");
}

export async function sendExecApprovalFollowup(
  params: ExecApprovalFollowupParams,
): Promise<boolean> {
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
  const event = result.status;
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
        command,
        host: params.host,
        ...("reason" in result ? { reason: result.reason } : {}),
        ...("exitCode" in result && result.exitCode !== undefined
          ? { exitCode: result.exitCode }
          : {}),
        ...("timedOut" in result && result.timedOut ? { timedOut: true } : {}),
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

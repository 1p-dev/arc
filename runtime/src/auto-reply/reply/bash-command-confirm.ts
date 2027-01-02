import type { ExecToolDetails } from "../../agents/bash-tools.exec-types.js";
/**
 * A `!` command that waits for its sender's confirmation. Exec answers some
 * commands, a recursive forced delete for one, with what they would do and a
 * one-time token instead of running them. The token belongs to the exec tool
 * that gave it, so that tool is kept here until the sender sends `! confirm`.
 */
import type { createExecTool } from "../../agents/bash-tools.js";

export type ChatExecTool = ReturnType<typeof createExecTool>;
type ConfirmRequired = Extract<ExecToolDetails, { status: "confirm-required" }>;

export type HeldBashCommand = {
  tool: ChatExecTool;
  command: string;
  token: string;
  expiresAtMs: number;
  senderId?: string;
};

/** By session key, one each: a newer command replaces the one that waited. */
const held = new Map<string, HeldBashCommand>();

export function holdBashCommand(sessionKey: string, command: HeldBashCommand, now = Date.now()): void {
  for (const [key, waiting] of held) {
    if (waiting.expiresAtMs <= now) {
      held.delete(key);
    }
  }
  held.set(sessionKey, command);
}

export function forgetHeldBashCommand(sessionKey: string): void {
  held.delete(sessionKey);
}

/** The session's waiting command, taken once and only by whoever typed it. In a group the sender must be known. */
export function takeHeldBashCommand(
  params: { sessionKey: string; senderId?: string; isGroup: boolean },
  now = Date.now(),
): HeldBashCommand | undefined {
  const waiting = held.get(params.sessionKey);
  if (!waiting || waiting.senderId !== params.senderId || (params.isGroup && !params.senderId)) {
    return undefined;
  }
  held.delete(params.sessionKey);
  return waiting.expiresAtMs > now ? waiting : undefined;
}

/** What the command would reach, in lines a person reads. */
function reachOf(details: ConfirmRequired): string[] {
  if (!("targets" in details)) {
    return [`- ${details.target}`];
  }
  return [
    ...details.targets.map(
      (target) =>
        `- ${target.path}${target.localLookup ? ` (${target.localLookup})` : target.exists ? "" : " (not there)"}`,
    ),
    ...(details.moreTargets ? [`- and ${details.moreTargets} more`] : []),
    ...details.unresolved.map((operand) => `- ${operand.operand}: ${operand.reason}`),
  ];
}

export function confirmRequiredText(command: string, details: ConfirmRequired): string {
  const minutes = Math.max(1, Math.floor(details.confirm.expiresInSeconds / 60));
  const note = "localLookupNote" in details && details.localLookupNote ? [details.localLookupNote] : [];
  return [
    `⚠️ bash did not run: ${command}`,
    `It needs your confirmation (${details.classLabel}):`,
    ...note,
    ...reachOf(details),
    `To run it, send ! confirm within ${minutes} minute${minutes === 1 ? "" : "s"}.`,
  ].join("\n");
}

export function resetHeldBashCommandsForTests(): void {
  held.clear();
}

/**
 * What a coding harness is told when Player One sends it on again after its
 * turn was cut off: the heartbeat finding that nothing was running for it, or
 * the reset it waited for having come (`gateway/harness-heartbeat.ts`). It
 * reaches the harness as the restart notice does, a typed `gateway-restart`
 * entry under Player One's own tag (`acp/harness-system-notice.ts`), so the tag
 * already says it is not the operator and not the manager.
 *
 * Short on purpose: the harness keeps its own context and knows its task. It
 * needs the time, why it stopped, and the one thing it cannot know, that
 * whatever it had running in the background went with the turn.
 */

export type HarnessResumeKind = "orphan" | "reset";

export function buildHarnessResumeText(params: { kind: HarnessResumeKind; at: number }): string {
  const at = Number.isFinite(params.at) ? new Date(params.at).toISOString() : "an earlier time";
  const cutOff =
    params.kind === "reset"
      ? `Your last turn was cut off at ${at} because every account you may use had reached its limit. The limit has now reset.`
      : `Your last turn, started at ${at}, was cut off by a restart or a crash, and nothing resumed it.`;
  return (
    `${cutOff} Carry on from where you stopped. ` +
    "Check your own task list and the git state (status and log in each worktree) to see what is already done. " +
    "Anything you had running in the background, such as helper agents or long commands, may have died with that turn: " +
    "restart what still matters."
  );
}

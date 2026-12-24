import type { AnswerTarget } from "../auto-reply/answer-target.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { isDeliverableMessageChannel } from "../utils/message-channel.js";
import { getSubagentRunByChildSessionKey } from "./subagent-registry.js";

/** What a run's own parameters say of where its answer goes. They last as long as the run, whatever events it emits. */
export type RunAnswerFacts = {
  answerTarget?: AnswerTarget;
  /** The helper whose report started the run. */
  reportingHelperKey?: string;
};

export function runAnswerFactsOf(run: {
  answerTarget?: AnswerTarget;
  trigger?: string;
  channel?: string;
  to?: string;
  accountId?: string;
  inputProvenance?: InputProvenance;
}): RunAnswerFacts {
  const { trigger, channel, to, accountId, inputProvenance } = run;
  // A heartbeat with no target answers nobody.
  const heartbeatTarget =
    trigger === "heartbeat" && channel && isDeliverableMessageChannel(channel) ? { channel, to, accountId } : undefined;
  return {
    answerTarget: run.answerTarget ?? heartbeatTarget,
    reportingHelperKey:
      inputProvenance?.sourceTool === "subagent_announce" ? inputProvenance.sourceSessionKey : undefined,
  };
}

/**
 * Where a run's answer goes when no message in its own chat started it: a scheduled job's delivery, a heartbeat's
 * target, or, for a helper and for the turn its report starts, that of the run that started it. Undefined for every
 * other run. Read when a tool is called, not when the run starts: a helper is registered just after its run begins.
 */
export function readRunAnswerTarget(facts: RunAnswerFacts | undefined, sessionKey: string): AnswerTarget | undefined {
  if (facts?.answerTarget) {
    return facts.answerTarget;
  }
  if (facts?.reportingHelperKey) {
    const helper = getSubagentRunByChildSessionKey(facts.reportingHelperKey);
    // A report can be delivered after its helper's record is gone: then nobody can say where the answer goes.
    return helper ? helper.answerTarget : {};
  }
  return getSubagentRunByChildSessionKey(sessionKey)?.answerTarget;
}

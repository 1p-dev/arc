/**
 * The account pool each call pays from: settled once, when the call connects, and held to its end for listening, speech
 * and replies. Core decides which pool it is (`settlePhoneLinePool`): the one the line names, else the one of the project
 * the call's chat is in. A helper a reply starts takes that pool over; where neither names one, it follows the caller's
 * chat like any other helper.
 *
 * It is kept on the call's record, so a call restored after a restart goes on from the same pool. The record is written
 * with the call's next event or sentence.
 */

import { settlePhoneLinePool } from "player-one/plugin-sdk/speech-runtime";
import { callerSessionKey, callSessionKey } from "./call-session.js";
import { phoneLineOf, type VoiceCallConfig } from "./config.js";
import type { AccountPoolRefusal, CallRecord } from "./types.js";

/** No pool id: neither the line nor the project names one, and the Default Pool pays. */
export type CallPool = {
  poolId?: string;
  /** The project that decided, where the line names no pool of its own. */
  project?: { id: string; name: string };
};

export type CallPoolAnswer = { kind: "settled"; pool: CallPool } | ({ kind: "refused" } & AccountPoolRefusal);

function keptPool(call: CallRecord): CallPool | undefined {
  const kept = call.metadata?.accountPool;
  return kept && typeof kept === "object" ? (kept as CallPool) : undefined;
}

export class CallPools {
  /** Calls being settled now, so that listening and the greeting wait for one answer. */
  private readonly settling = new WeakMap<CallRecord, Promise<CallPoolAnswer>>();

  constructor(private readonly config: VoiceCallConfig) {}

  /** The pool this call pays from. */
  async of(call: CallRecord): Promise<CallPoolAnswer> {
    const kept = keptPool(call);
    if (kept) {
      return { kind: "settled", pool: kept };
    }
    let asked = this.settling.get(call);
    if (!asked) {
      asked = this.settle(call);
      this.settling.set(call, asked);
    }
    return await asked;
  }

  /** The pool a call from this number would pay from now, before there is a call. */
  async before(from: string | undefined): Promise<CallPoolAnswer> {
    return await this.ask(callerSessionKey(from));
  }

  private async settle(call: CallRecord): Promise<CallPoolAnswer> {
    try {
      const answer = await this.ask(callSessionKey(call));
      if (answer.kind === "settled") {
        call.metadata = { ...call.metadata, accountPool: answer.pool };
      }
      return answer;
    } finally {
      this.settling.delete(call);
    }
  }

  private async ask(sessionKey: string | undefined): Promise<CallPoolAnswer> {
    const answer = await settlePhoneLinePool({ ...phoneLineOf(this.config), sessionKey });
    if (answer.kind === "refused") {
      return answer;
    }
    const { poolId, project } = answer;
    return { kind: "settled", pool: { ...(poolId ? { poolId } : {}), ...(project ? { project } : {}) } };
  }
}

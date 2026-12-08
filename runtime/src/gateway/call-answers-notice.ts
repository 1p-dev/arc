import { listAgentIds } from "../agents/agent-scope.js";
import { isRoutingStoreReadable, readKindOrder, writeKindOrder } from "../agents/routing/store.js";
import { OUTSIDE_ANY_TURN } from "../agents/turn-use-scope.js";
import { playerOneStatePath } from "../canon/paths.js";
import { notifyOperator } from "../channels/operator/registry.js";
import { loadConfig } from "../config/config.js";
import { formatErrorMessage } from "../infra/errors.js";
import { readJsonFile, writeJsonAtomic } from "../infra/json-files.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  callAnswersNotice,
  keepCallAnswers,
  type CallAnswersDeps,
  type CallAnswersRecord,
} from "../voice/call-answers-upgrade.js";
import { callListeningKindOrder } from "../voice/call-listening-kind.js";
import { callSpeakingKindOrder } from "../voice/call-speaking-order.js";
import { getAgentVoiceConfig, setAgentVoiceConfig } from "../voice/config.js";
import { connectedVoiceProviders } from "../voice/connection.js";
import { liveVoiceKindOrder } from "../voice/live-voice-kind.js";

/**
 * The boot step of the upgrade that keeps every call's answer (voice/call-answers-upgrade.ts): it runs at once, before
 * a call can start on the new lists, and its one bell notice waits for the bell (`CALL_ANSWERS_NOTICE_DELAY_MS`). The
 * record is `call-answers-upgrade.json` in the state directory, as the routable-keys check keeps its own.
 */

const log = createSubsystemLogger("gateway/call-answers");

export const CALL_ANSWERS_NOTICE_DELAY_MS = 30_000;

const EMPTY: CallAnswersRecord = { version: 1, pending: [] };

function parseRecord(value: unknown): CallAnswersRecord {
  if (!value || typeof value !== "object") {
    return EMPTY;
  }
  const raw = value as Partial<CallAnswersRecord>;
  const pending = Array.isArray(raw.pending) ? raw.pending.filter((line) => typeof line === "string") : [];
  return { version: 1, ...(raw.done === true ? { done: true as const } : {}), pending };
}

function productionDeps(): CallAnswersDeps {
  const file = playerOneStatePath("call-answers-upgrade.json");
  const cfg = loadConfig();
  return {
    cfg,
    agentIds: () => listAgentIds(cfg),
    readVoice: (agentId) => getAgentVoiceConfig(agentId),
    writeVoice: (agentId, patch) => {
      setAgentVoiceConfig(agentId, patch);
    },
    storeReadable: () => isRoutingStoreReadable(),
    // A boot step, for no turn: the accounts as the operator set them up (T-1207).
    connected: () => connectedVoiceProviders({ cfg, turnContext: OUTSIDE_ANY_TURN }),
    liveCallsOrder: (connected) => liveVoiceKindOrder({ connected }),
    speakingOrder: (connected) => callSpeakingKindOrder({ connected }),
    listeningOrder: (connected) => callListeningKindOrder({ cfg, connected }),
    placedLiveCalls: () => readKindOrder("live-voice"),
    placedListening: () => readKindOrder("call-listening"),
    writeListeningOrder: (keys) => writeKindOrder("call-listening", keys),
    readRecord: async () => parseRecord(await readJsonFile<unknown>(file)),
    writeRecord: (record) => writeJsonAtomic(file, record, { trailingNewline: true }),
  };
}

/** The upgrade, once. It swallows its own failures: the next boot tries again, since nothing was recorded. */
export async function runCallAnswersUpgrade(deps: CallAnswersDeps = productionDeps()): Promise<void> {
  try {
    const record = await keepCallAnswers(deps);
    log.info(`evt=call_answers_kept lines=${record.pending.length}`);
  } catch (err) {
    log.warn(`evt=call_answers_failed error=${formatErrorMessage(err)}`);
  }
}

/** The one bell notice, then the record without its lines, so it rings once. */
export async function announceCallAnswers(
  deps: Pick<CallAnswersDeps, "readRecord" | "writeRecord"> = productionDeps(),
  notify: (message: string) => Promise<unknown> = (message) =>
    notifyOperator({ message, source: { kind: "agent", agentId: "system" }, urgency: "normal" }),
): Promise<void> {
  try {
    const record = await deps.readRecord();
    const message = callAnswersNotice(record);
    if (!message) {
      return;
    }
    await notify(message);
    await deps.writeRecord({ ...record, pending: [] });
    log.info(`evt=call_answers_announced lines=${record.pending.length}`);
  } catch (err) {
    log.warn(`evt=call_answers_announce_failed error=${formatErrorMessage(err)}`);
  }
}

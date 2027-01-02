/**
 * A message steered into a coding harness's running turn: added to the turn as it runs, without cutting it
 * (`acp/harness-client/steering.ts`, the adapters' `_session/steering`). The one door for every caller that would
 * otherwise wait for the turn or cut it (Frank, 24 Nov 2026: a message to a busy harness is added to its running turn):
 *
 * - the durable input queue's steer, which a `teammate` message takes (`agents/session-input/gateway.ts`);
 * - the operator's message sent while the harness works (`chat.send`, `auto-reply/reply/dispatch-acp.ts`);
 * - `subagents` steer (`agents/subagent-control.ts`).
 *
 * The message reads as it would have read as its own turn (`harness-input-text.ts`), and its row is written by the
 * running turn's writer in place, with the sender's provenance, team-chat record and client id. Anything but
 * `injected` took nothing, and the caller sends the message its usual way: a queued turn, or cancel and send.
 *
 * A steered message joins a turn whose tools were judged by that turn's origin (`harness-turn-origin.ts`), so it joins
 * only a turn of its own origin: a message whose own turn would be refused (outside), or would be judged differently,
 * takes a turn of its own as before (`origin-differs`).
 */

import { buildAgentRequestTimeContext } from "../agents/current-time.js";
import {
  harnessAgentUseRefusal,
  harnessTurnOutsideRefusal,
  scheduledHarnessTurnRefusal,
} from "../agents/harness-permissions/index.js";
import { hasPendingSessionTurn } from "../agents/pi-embedded-runner/runs.js";
import { operatorTimeZoneForTurn } from "../agents/prompt/operator-section.js";
import { operatorJoinsRun, readTurnOrigin } from "../agents/turn-origin.js";
import type { PlayerOneConfig } from "../config/config.js";
import { isGatewayDraining } from "../process/command-queue.js";
import { applyClientMessageIdToUserMessage } from "../sessions/client-message-id.js";
import { applyInputProvenanceToUserMessage, type InputProvenance } from "../sessions/input-provenance.js";
import { isHarnessWorkNotice, type TurnOrigin } from "../sessions/message-origin.js";
import { isHarnessSessionPeerId } from "../sessions/remote-author.js";
import { buildSystemEntryMessage, type InputSystemEntry } from "../sessions/system-entry.js";
import { advanceTeamChatTurnChain } from "../sessions/team-chat-turn-chain.js";
import { applyTeamChatToPersistedMessage, type TeamChatRunContext } from "../sessions/team-chat.js";
import { isPersonsInsideMessage } from "../sessions/turn-use-context.js";
import { readHarnessTurnOrigin } from "./control-plane/harness-turn-origin.js";
import { getAcpSessionManager } from "./control-plane/manager.js";
import { buildHarnessInputText } from "./harness-input-text.js";
import { buildHarnessSystemNoticeText, harnessSystemEntryRefusal } from "./harness-system-notice.js";
import { readAcpSessionEntry } from "./runtime/session-meta.js";
import type { AcpSteerOutcome } from "./runtime/types.js";

/**
 * `not-harness`: the chat is no harness session; `origin-differs`: see the header; `agent-use-off`: the harness agent's
 * account has its "Let my agents use it" switch off and this steer is no person's own chat (`harnessAgentUseRefusal`),
 * so it joins nothing, and its sender is told; `dropped`: a pre-delivery staleness check (`shouldDrop`) found the
 * message no longer valid (such as a lock grant whose claim ended or passed on) so it must never be delivered.
 */
export type HarnessSteerResult = AcpSteerOutcome | "not-harness" | "origin-differs" | "agent-use-off" | "dropped";

export type HarnessSteerInput = {
  cfg: PlayerOneConfig;
  sessionKey: string;
  /** The message as sent: written as the row's text, and built into what the harness reads. */
  text: string;
  /** The sender's id for the message, stamped on its row: the chat's delivery proof and the queue's. */
  clientMessageId?: string;
  inputProvenance?: InputProvenance;
  teamChat?: TeamChatRunContext;
  senderIsOwner?: boolean;
  /** What else the message's own turn would be judged by (`readTurnOrigin`): set by a door that has them. */
  ownerAuthoritySource?: string;
  messageChannel?: string;
  /** A typed system notice (such as `run-result`) joining the running turn under Arc's notice tag (T-1201). */
  systemEntry?: InputSystemEntry;
  /** It waited for the turn to take messages (`AcpRunTurnInput.joinRunningTurn`), so it goes in ahead of later ones. */
  waitedForTurn?: boolean;
  /** The message was taken back, or its delivery ended another way: it joins nothing any more. */
  withdrawn?: () => boolean;
  /** Pre-delivery staleness check (e.g. a lock grant whose claim ended): `drop` discards it, `defer` leaves it queued. */
  shouldDrop?: () => "keep" | "drop" | "defer";
};

function checkHarnessSteerDrop(shouldDrop: HarnessSteerInput["shouldDrop"]): "dropped" | "no-turn" | undefined {
  const verdict = shouldDrop?.();
  return verdict === "drop" ? "dropped" : verdict === "defer" ? "no-turn" : undefined;
}

/** Whether two turn origins are judged alike: the same origin, from the same scheduled jobs. */
function sameTurnOrigin(a: TurnOrigin, b: TurnOrigin): boolean {
  const jobs = (origin: TurnOrigin) => (origin.scheduledJobs ?? []).toSorted().join("\n");
  return a.origin === b.origin && jobs(a) === jobs(b);
}

type SteerGate =
  | { ok: true; sessionKey: string; agentId: string; own: TurnOrigin }
  | { ok: false; result: Exclude<HarnessSteerResult, "injected" | "failed" | "dropped"> };

/** Whether `input` may be steered into the session's running turn now, before anything is built or sent. */
/** A turn of the session is about to start: the ACP manager holds one, or the input queue dispatched one. */
export function harnessTurnIsComing(sessionKey: string): boolean {
  return getAcpSessionManager().hasLiveTurn(sessionKey) || hasPendingSessionTurn(sessionKey);
}

/** The message's own turn, as its delivery door would read it (`readTurnOrigin`). */
function ownTurnOf(input: Omit<HarnessSteerInput, "text" | "clientMessageId" | "teamChat">, sessionKey: string) {
  return readTurnOrigin({
    sessionKey,
    ...(input.inputProvenance ? { inputProvenance: input.inputProvenance } : {}),
    ...(input.systemEntry ? { inputSystemEntries: [input.systemEntry] } : {}),
    trigger: "user",
    ...(input.senderIsOwner !== undefined ? { senderIsOwner: input.senderIsOwner } : {}),
    ...(input.ownerAuthoritySource ? { ownerAuthoritySource: input.ownerAuthoritySource } : {}),
    ...(input.messageChannel ? { messageChannel: input.messageChannel } : {}),
  });
}

/** The agent-use switch on a message's own turn (A-1127-11): the sentence when it may not join, else undefined. */
async function agentUseRefusalOf(
  input: Omit<HarnessSteerInput, "text" | "clientMessageId" | "teamChat">,
  sessionKey: string,
  own: TurnOrigin,
): Promise<string | undefined> {
  return await harnessAgentUseRefusal({
    sessionKey,
    origin: own,
    ...(input.inputProvenance ? { inputProvenance: input.inputProvenance } : {}),
    ...(input.systemEntry ? { systemEntries: [input.systemEntry] } : {}),
  });
}

function gateHarnessSteer(input: Omit<HarnessSteerInput, "text" | "clientMessageId" | "teamChat">): SteerGate {
  if (input.systemEntry && harnessSystemEntryRefusal([input.systemEntry])) {
    return { ok: false, result: "unsupported" };
  }
  const manager = getAcpSessionManager();
  const resolution = manager.resolveSession({ cfg: input.cfg, sessionKey: input.sessionKey });
  if (resolution.kind !== "ready") {
    return { ok: false, result: "not-harness" };
  }
  const sessionKey = resolution.sessionKey;
  if (!manager.hasRunningTurn(sessionKey)) {
    return { ok: false, result: "no-turn" };
  }
  if (!manager.runningTurnOffersSteering(sessionKey)) {
    // A harness says what it offers once its session is open: until its turn is set up, the answer is not known.
    return { ok: false, result: manager.isSettingUpTurn(sessionKey) ? "no-turn" : "unsupported" };
  }
  const running = readHarnessTurnOrigin(sessionKey);
  const own = ownTurnOf(input, sessionKey);
  // With the driver the runtime stamped on the message (`harnessDriverStamp`), as the delivery door asks it: a steer from
  // a session that may not drive is refused here too (the #208 second look, item 8).
  const driver = input.inputProvenance?.driverSessionKey
    ? { driverSessionKey: input.inputProvenance.driverSessionKey }
    : {};
  const operatorMessage =
    !input.systemEntry &&
    input.inputProvenance?.kind !== "inter_session" &&
    input.inputProvenance?.kind !== "remote_peer" &&
    (input.senderIsOwner === true || (own.origin === "operator" && !own.passedOn && !own.ownerAuthorityWithheld));
  const withheldHarnessReport =
    !input.systemEntry &&
    input.inputProvenance?.kind === "remote_peer" &&
    isHarnessSessionPeerId(input.inputProvenance.remoteAuthor?.peerId) &&
    own.ownerAuthorityWithheld === true;
  if (
    isHarnessWorkNotice(input.systemEntry) ||
    !running.runId ||
    harnessTurnOutsideRefusal(sessionKey, own, driver) ||
    !sameTurnOrigin(own, running.origin) ||
    (operatorMessage && running.origin.ownerAuthorityWithheld === true) ||
    (withheldHarnessReport && running.origin.ownerAuthorityWithheld !== true)
  ) {
    return { ok: false, result: "origin-differs" };
  }
  return { ok: true, sessionKey, agentId: resolution.meta.agent, own };
}

/**
 * What a sender is told of a message it just sent to a harness: `{ refused }` with the agent-use switch's sentence
 * when the harness agent's account is off and the message is no person's own chat, so it joins no turn (A-1127-11);
 * `joins-turn` when its running turn will take it,
 * `own-turn` when it is busy and cannot (no steering, or a turn of another origin), so the message takes a turn of its
 * own; `next-turn` when it is between turns, with one about to start (held by the manager or dispatched by the input
 * queue), which the armed steer joins (`steerIntoHarnessTurnWhenItStarts`); undefined for anything else (no harness, or
 * an idle one, which starts a turn on it at once). A send always says what will happen to it: the 11:07 send of 25 Nov
 * 2026, between two turns, said nothing and looked lost. A harness with no running turn whose paired computer is not
 * connected is `computer_away`: the message waits for the computer (`agents/session-input/computer-wait.ts`).
 */
export async function harnessDeliveryOutlook(
  input: Omit<HarnessSteerInput, "text" | "clientMessageId" | "teamChat">,
): Promise<
  | "joins-turn"
  | "next-turn"
  | "own-turn"
  | { queued: "origin_mismatch" | "busy" }
  | { queued: "computer_away"; computerName: string }
  | { refused: string }
  | undefined
> {
  const gate = gateHarnessSteer(input);
  if (!gate.ok && gate.result === "no-turn") {
    const computerName = getAcpSessionManager().absentComputerNameOf({ cfg: input.cfg, sessionKey: input.sessionKey });
    if (computerName) {
      return { queued: "computer_away", computerName };
    }
  }
  const joining = gate.ok || (gate.result === "no-turn" && harnessTurnIsComing(input.sessionKey));
  if (joining) {
    // The same rule the steer itself asks: a steer it would refuse is never announced as joining.
    const refused = gate.ok
      ? await agentUseRefusalOf(input, gate.sessionKey, gate.own)
      : await agentUseRefusalOf(input, input.sessionKey, ownTurnOf(input, input.sessionKey));
    if (refused) {
      return { refused };
    }
  }
  if (!gate.ok && gate.result === "no-turn" && harnessTurnIsComing(input.sessionKey)) {
    return isGatewayDraining() ? { queued: "busy" } : "next-turn";
  }
  // A draining gateway joins no turn: the send waits in the queue for the next process (25 Nov 2026, a send at 11:06
  // said it joined the running turn and was delivered 87 s later, after the restart).
  if (gate.ok && isGatewayDraining()) {
    return { queued: "busy" };
  }
  if (gate.ok) {
    return "joins-turn";
  }
  if (gate.result === "origin-differs") {
    return { queued: "origin_mismatch" };
  }
  return gate.result === "unsupported" ? { queued: "busy" } : undefined;
}

export async function steerIntoHarnessTurn(input: HarnessSteerInput): Promise<HarnessSteerResult> {
  const gate = gateHarnessSteer(input);
  if (!gate.ok) {
    return gate.result;
  }
  const { sessionKey, agentId } = gate;
  if (input.systemEntry) {
    const scheduledRefusal = await scheduledHarnessTurnRefusal({
      sessionKey,
      origin: gate.own,
      ...(input.inputProvenance ? { inputProvenance: input.inputProvenance } : {}),
      systemEntries: [input.systemEntry],
      cfg: input.cfg,
    });
    if (scheduledRefusal) {
      return "origin-differs";
    }
  }
  // The agent-use switch on the steer's own turn, as its delivery door would ask it: a controller's steer into a
  // person's own running turn is no person's own chat (A-1127-11).
  if (await agentUseRefusalOf(input, sessionKey, gate.own)) {
    return "agent-use-off";
  }
  const manager = getAcpSessionManager();
  const sessionEntry = readAcpSessionEntry({ cfg: input.cfg, sessionKey })?.entry;
  // Dated as a turn's prompt is (`commands/agent.ts`), so the harness reads when it was sent.
  const timeLine = buildAgentRequestTimeContext(Date.now(), operatorTimeZoneForTurn({ agentId, sessionKey }));
  const harnessText = input.systemEntry
    ? `${timeLine}\n\n${buildHarnessSystemNoticeText([input.systemEntry])}`
    : `${timeLine}\n\n${buildHarnessInputText({
        body: input.text,
        sessionEntry,
        sessionAgentId: agentId,
        sessionKey,
        ...(input.teamChat ? { teamChat: input.teamChat } : {}),
        ...(input.inputProvenance ? { inputProvenance: input.inputProvenance } : {}),
      })}`;
  const row = input.systemEntry
    ? (buildSystemEntryMessage({
        type: input.systemEntry.type,
        text: input.systemEntry.text,
        severity: input.systemEntry.severity,
        ...(input.systemEntry.rollupKey ? { rollupKey: input.systemEntry.rollupKey } : {}),
        ...(input.systemEntry.modelContextLimit !== undefined
          ? { modelContextLimit: input.systemEntry.modelContextLimit }
          : {}),
        ...(input.systemEntry.data ? { data: input.systemEntry.data } : {}),
        ...(input.clientMessageId ? { idempotencyKey: input.clientMessageId } : {}),
        now: Date.now(),
      }) as unknown as Record<string, unknown>)
    : (applyTeamChatToPersistedMessage(
        applyInputProvenanceToUserMessage(
          applyClientMessageIdToUserMessage(
            {
              role: "user",
              content: input.text,
              timestamp: Date.now(),
              ...(input.clientMessageId ? { idempotencyKey: input.clientMessageId } : {}),
            } as never,
            input.clientMessageId,
          ),
          input.inputProvenance,
        ),
        input.teamChat,
      ) as unknown as Record<string, unknown>);
  const beforeSend = checkHarnessSteerDrop(input.shouldDrop);
  if (beforeSend) {
    return beforeSend;
  }
  let droppedAtSend = false;
  const withdrawn =
    input.withdrawn || input.shouldDrop
      ? () => {
          if (input.withdrawn?.()) {
            return true;
          }
          const verdict = input.shouldDrop?.();
          if (verdict === "drop") {
            droppedAtSend = true;
            return true;
          }
          return verdict === "defer";
        }
      : undefined;
  const operatorJoined = operatorJoinsRun(readHarnessTurnOrigin(sessionKey).runId);
  const outcome = await manager.steerTurn({
    cfg: input.cfg,
    sessionKey,
    text: harnessText,
    row,
    ...(input.systemEntry ? { doNotCutToolCalls: true } : {}),
    ...(input.waitedForTurn ? { waitedForTurn: true } : {}),
    ...(withdrawn ? { withdrawn } : {}),
  });
  if (droppedAtSend) {
    return "dropped";
  }
  if (outcome === "injected") {
    const { inputProvenance, systemEntry } = input;
    const entry = { inputProvenance, systemEntries: systemEntry ? [systemEntry] : [] };
    if (isPersonsInsideMessage(gate.own, entry)) {
      operatorJoined();
    }
    // A teammate's message the turn read counts on its chain, as a steer into an embedded run does (`steering.ts`).
    const chain =
      (input.teamChat?.record.direction === "incoming" ? input.teamChat.record.chain : undefined) ??
      input.inputProvenance?.chain;
    advanceTeamChatTurnChain(sessionKey, chain);
  }
  return outcome;
}

/** How long an armed steer waits at most for a turn that is coming to start; the time its set-up takes is not counted. */
export const HARNESS_STEER_ARM_MAX_MS = 15_000;
const ARM_POLL_MS = 200;

export type HarnessSteerArmDeps = {
  /** A turn of the session is coming: pending in the manager, or dispatched or queued by the input queue. */
  turnComing: (sessionKey: string) => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * `steerIntoHarnessTurn`, armed: a message that finds no running turn while one is about to start waits for it, then
 * joins it, as an embedded run's steer is armed for its next run (`agents/steering.ts`). Between two queued turns there
 * is a gap of a few milliseconds; a steer that met it fell back to the queue and waited behind the next turn, its whole
 * length (25 Nov 2026, 09c5c458: a send at 11:07:15 Malta met the gap 17 ms before a turn started, and reached the
 * harness 212 s later, after messages sent after it). With nothing coming, it answers `no-turn` at once.
 *
 * A turn being set up is certain to come, and its set-up can take minutes (a machine seat, a harness's first start), so
 * the message stays armed all that time. Given back to the queue, it would wait out the whole turn while messages sent
 * after it joined.
 */
export async function steerIntoHarnessTurnWhenItStarts(
  input: HarnessSteerInput,
  deps: HarnessSteerArmDeps,
): Promise<HarnessSteerResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const manager = getAcpSessionManager();
  let armedAt = now();
  for (;;) {
    if (input.withdrawn?.()) {
      return "no-turn";
    }
    const drop = checkHarnessSteerDrop(input.shouldDrop);
    if (drop) {
      return drop;
    }
    // Nothing is offered while the turn is being set up, so the message can still be taken back.
    if (manager.isSettingUpTurn(input.sessionKey)) {
      armedAt = now();
    } else {
      const outcome = await steerIntoHarnessTurn(input);
      if (outcome !== "no-turn") {
        return outcome;
      }
    }
    if (!deps.turnComing(input.sessionKey) || now() - armedAt >= HARNESS_STEER_ARM_MAX_MS) {
      return "no-turn";
    }
    await sleep(ARM_POLL_MS);
  }
}

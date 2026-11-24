import { type MessageEntryFacts, resolveTurnOrigin, type TurnOrigin } from "../../sessions/message-origin.js";
import type { TeamChatRunContext } from "../../sessions/team-chat.js";
import type { OperatorRunFacts } from "./operator-run.js";

/**
 * Messages that start a run, each with the origin the real rule gives it
 * (`resolveTurnOrigin`), for the tests of who goes first (#224b).
 */
export type StartingMessage = { run: OperatorRunFacts; turn: TurnOrigin };

const teammateRecord: TeamChatRunContext = {
  record: {
    threadId: "thread-1",
    fromAgentId: "arc-manager",
    fromSessionKey: "agent:arc-manager:main",
    toAgentId: "main",
    deliveryMode: "wake",
    direction: "incoming",
  },
};

function entering(run: OperatorRunFacts, entry: MessageEntryFacts): StartingMessage {
  return {
    run,
    turn: resolveTurnOrigin({ fromAnotherSession: false, systemEntry: false, entry }),
  };
}

export const STARTING_MESSAGES = {
  /** Typed in the dashboard by the operator. */
  operator: entering(
    { trigger: "user" },
    { trigger: "user", senderIsOwner: true, ownerAuthoritySource: "connection" },
  ),
  /** Somebody else on a channel: the speaker test reads a plain row as "User", the inside rule does not. */
  contact: entering(
    { trigger: "user", inputProvenance: { kind: "external_user" } },
    { provenanceKind: "external_user", trigger: "user", senderIsOwner: false, externalChannel: true },
  ),
  /** A teammate's message in a chain the operator started: it carries the operator's stamp. */
  teammate: {
    run: {
      trigger: "user",
      inputProvenance: { kind: "inter_session", origin: "operator" },
      teamChat: teammateRecord,
    },
    turn: resolveTurnOrigin({
      messageOrigin: "operator",
      fromAnotherSession: true,
      systemEntry: false,
      entry: { provenanceKind: "inter_session" },
    }),
  },
  /** The runtime's own entry (a notice) continuing the operator's last turn: it takes the operator's origin. */
  systemEntry: {
    run: { trigger: "user", inputProvenance: { kind: "internal_system" }, inputSystemEntry: { type: "notice" } },
    turn: resolveTurnOrigin({
      fromAnotherSession: false,
      systemEntry: true,
      lastTurnOrigin: "operator",
      entry: { provenanceKind: "internal_system" },
    }),
  },
  /** An app on the API. */
  app: entering(
    { trigger: "user", inputProvenance: { kind: "external_user" } },
    { provenanceKind: "external_user", trigger: "user", httpApi: true },
  ),
} satisfies Record<string, StartingMessage>;

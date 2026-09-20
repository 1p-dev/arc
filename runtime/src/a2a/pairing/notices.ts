/**
 * The three pairing cards, written into the operator's own chat.
 *
 * Passive appends, all of them, through `appendSystemEntryInSessionLane` --
 * the same mechanism the Fold unindexed notice uses and for the same reason it
 * uses it. `dev-skills/system-entry-turns` records the measurement: a notice
 * whose only remedy is a person doing something was delivered as a TURN nine
 * times on mai, and every one of those turns was tool-free and could only
 * report that the agent could do nothing. Approving a pairing means typing a
 * code another person read out. No turn can do that. So these start no turn.
 *
 * What the card carries is the request id and safe facts. Never the code: the
 * transcript is a model path, and `docs/access.md` requires the secret to move
 * through authenticated UI calls only. The UI fetches it by request id.
 */

import { createHash } from "node:crypto";
import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { loadConfig } from "../../config/config.js";
import { appendSystemEntryInSessionLane } from "../../gateway/system-entry.js";
import { buildAgentMainSessionKey } from "../../routing/session-key.js";
import { A2A_PAIR_CARD_TYPES, type A2aPairCardData } from "../contract.js";

export type A2aPairingNotice =
  | {
      kind: "requested";
      /** The LOCAL request id. The UI resolves the rest from it. */
      requestId: string;
      peerLabel: string;
      agentLabel: string;
      direction: "import" | "export";
    }
  | { kind: "approved"; grantId: string; peerLabel: string; agentLabel: string; direction: "import" | "export" }
  | {
      kind: "revoked";
      grantId: string;
      peerLabel: string;
      agentLabel: string;
      direction: "import" | "export";
      /**
       * WHO lost access, when the answer is not a peer.
       *
       * An open publication's grantee is the reserved literal `@open` and there
       * is no peer row behind it, so the ordinary label falls back to "a peer"
       * and an operator closing a public link is told a grant to "a peer" was
       * revoked. Absent means a peer, which is every pairing.
       */
      grantee?: "peer" | "open";
    };

function noticeText(notice: A2aPairingNotice): string {
  if (notice.kind === "requested") {
    return notice.direction === "export"
      ? `${notice.peerLabel} asked to use ${notice.agentLabel}. Open Connections to review it and enter the code they send you.`
      : `Access to ${notice.agentLabel} on ${notice.peerLabel} has been requested. Open Connections for the code to send them.`;
  }
  if (notice.kind === "approved") {
    return notice.direction === "export"
      ? `${notice.peerLabel} can now use ${notice.agentLabel}.`
      : `${notice.agentLabel} on ${notice.peerLabel} is now available here.`;
  }
  if (notice.grantee === "open") {
    return `The public link to ${notice.agentLabel} is closed. Nobody can reach it at that address any more, and the conversations it was holding have ended.`;
  }
  return notice.direction === "export"
    ? `${notice.peerLabel} can no longer use ${notice.agentLabel}. Anything already sent to them stays with them.`
    : `Access to ${notice.agentLabel} on ${notice.peerLabel} has ended. Anything already sent stays with them.`;
}

// The trio has one owner: `../contract.ts`, which the UI lane reads too.

/**
 * Append one pairing card to the default agent's main chat.
 *
 * Never throws: a notice that fails must not take the pairing with it. The
 * approval already happened in the store by the time this runs, and a missing
 * card is a cosmetic loss where a thrown error would be an operator whose
 * approval appeared to fail after it had in fact succeeded.
 */
/**
 * A test's window onto what the operator would be told.
 *
 * The cards go through `appendSystemEntryInSessionLane`, which needs a booted
 * session lane; a test that wants to assert WHICH cards fired, rather than that
 * the transcript received them, hooks here. Production never sets it.
 */
type A2aPairingNoticeSink = (notice: A2aPairingNotice) => void;
let noticeSink: A2aPairingNoticeSink | null = null;

export function setA2aPairingNoticeSinkForTests(sink: A2aPairingNoticeSink): () => void {
  noticeSink = sink;
  return () => {
    noticeSink = null;
  };
}

export async function appendA2aPairingNotice(notice: A2aPairingNotice): Promise<void> {
  noticeSink?.(notice);
  try {
    const cfg = loadConfig();
    const sessionKey = buildAgentMainSessionKey({ agentId: resolveDefaultAgentId(cfg) });
    const subject = notice.kind === "requested" ? notice.requestId : notice.grantId;
    await appendSystemEntryInSessionLane({
      sessionKey,
      type: A2A_PAIR_CARD_TYPES[notice.kind],
      text: noticeText(notice),
      severity: "info",
      // Safe facts only. The code is never here; the UI fetches it by id.
      data: (notice.kind === "requested"
        ? { requestId: notice.requestId, direction: notice.direction }
        : { grantId: notice.grantId, direction: notice.direction }) satisfies A2aPairCardData,
      // Keyed on the subject so a retried approval, or the same pass rewritten
      // after a restart, is discarded by the transcript rather than said twice.
      idempotencyKey: `a2a-pair:${notice.kind}:${createHash("sha256").update(subject).digest("hex").slice(0, 16)}`,
    });
  } catch {
    // Cosmetic. The store is the record of what happened.
  }
}

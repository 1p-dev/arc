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
import { A2A_PAIR_CARD_TYPES, type A2aPairCardData, type A2aPairCardProfile } from "../contract.js";
import { findA2aSharedAvatarPath } from "../profile/avatar-store.js";

/**
 * What a card needs to draw the shared agent, beyond the sentence.
 *
 * ALREADY DISCLOSED, BOTH OF THEM. `agentLabel` is the name on the roster and
 * on the Connections page, and the picture is a local path this instance
 * already serves to this operator's browser. Carrying them lets the three
 * pairing cards use the one share-card component every other surface uses,
 * rather than a chat card doing its own lookup or showing a nameless row.
 *
 * The local agent id is here ONLY to find that picture. It never reaches the
 * card's `data`: what goes in the transcript is the path, which is a thing the
 * browser can already ask for.
 */
export type A2aPairingNotice =
  | {
      kind: "requested";
      /** The LOCAL request id. The UI resolves the rest from it. */
      requestId: string;
      peerLabel: string;
      agentLabel: string;
      /** The roster row this notice is about, when there is one yet. */
      localAgentId?: string;
      direction: "import" | "export";
    }
  | {
      kind: "approved";
      grantId: string;
      peerLabel: string;
      agentLabel: string;
      localAgentId?: string;
      direction: "import" | "export";
    }
  | {
      kind: "revoked";
      grantId: string;
      peerLabel: string;
      agentLabel: string;
      localAgentId?: string;
      direction: "import" | "export";
    };

/** The card's profile, or undefined when there is nothing to draw with. */
function noticeProfile(notice: A2aPairingNotice): A2aPairCardProfile | undefined {
  const displayName = notice.agentLabel.trim();
  if (!displayName) {
    return undefined;
  }
  const avatarPath = notice.localAgentId ? findA2aSharedAvatarPath(notice.localAgentId) : null;
  return { displayName, ...(avatarPath ? { avatarPath } : {}) };
}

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
        ? { requestId: notice.requestId, direction: notice.direction, profile: noticeProfile(notice) }
        : {
            grantId: notice.grantId,
            direction: notice.direction,
            profile: noticeProfile(notice),
          }) satisfies A2aPairCardData,
      // Keyed on the subject so a retried approval, or the same pass rewritten
      // after a restart, is discarded by the transcript rather than said twice.
      idempotencyKey: `a2a-pair:${notice.kind}:${createHash("sha256").update(subject).digest("hex").slice(0, 16)}`,
    });
  } catch {
    // Cosmetic. The store is the record of what happened.
  }
}

/**
 * The three pairing cards, written into the operator's own chat.
 *
 * Passive appends, all of them, through `appendSystemEntryInSessionLane` --
 * the same mechanism the Fold unindexed notice uses and for the same reason it
 * uses it. `dev-skills/system-entry-turns` records the measurement: a notice
 * whose only remedy is a person doing something was delivered as a TURN nine
 * times on mai, and every one of those turns was tool-free and could only
 * report that the agent could do nothing. Approving a pairing means entering
 * a code another person sent. No turn can do that. So these start no turn.
 *
 * What the card carries is the request id and safe facts. NEVER THE CODE: under
 * pairing wire 4 it is a bearer secret, a notice is persisted and outlives a
 * ten-minute code, and it is written on both sides, where only the requester's
 * has a code to show. The person sees that in the copy box the tool's answer
 * carries, or on the page, and nowhere else (`secret-never-logged.test.ts`).
 *
 * A sentence that sends a person to the page names the TAB, by the label the
 * page gives it (`a2aConnectionsTabName`, the contract's pinned copy). The card
 * beside the sentence carries the real link; a bare path in words a person
 * reads would be noise.
 */

import { createHash } from "node:crypto";
import { resolveAgentConfig, resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { appendSystemEntryInSessionLane } from "../../gateway/system-entry.js";
import { buildAgentMainSessionKey } from "../../routing/session-key.js";
import {
  A2A_PAIR_CARD_TYPES,
  a2aConnectionsTabName,
  type A2aPairCardData,
  type A2aPairCardProfile,
} from "../contract.js";
import { findA2aSharedAvatarPath } from "../profile/avatar-store.js";
import { A2A_NEUTRAL_SHARE_NAME } from "../profile/share-profile.js";
import type { A2aPublishedAgent } from "../store/types.js";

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
/**
 * WHAT TO CALL THE AGENT A NOTICE IS ABOUT, and it is not one rule but two.
 *
 * A notice is a PERSISTED SYSTEM ENTRY in the operator's main chat, which a
 * model reads. So the name in it is a model-facing surface and the operator's
 * ruling of 2026-09-20 applies: what a share shows is authored for the share,
 * and a field left empty shows a neutral default rather than internal data.
 *
 * On an IMPORT the publication is a PEER'S, and `hostAgentId` is the name its
 * operator uses privately -- exactly the string the ruling keeps off a shared
 * surface. It is also unbounded peer text until it reaches this instance, so
 * falling back to it would put an arbitrary string into a line the module below
 * requires to stay one line.
 *
 * On an EXPORT the publication is OURS, and the notice is read by our own
 * operator, who knows the agent by the name the agent list gives it: its
 * configured `identity.name`, then its `name` (the roster's own order,
 * `listAgentsForGateway`). That comes first, then the share's name, and
 * `hostAgentId` only when the agent has no name at all: it is this instance's
 * own id for its own agent, so it is safe, but it is not a name (operator,
 * 2026-09-23: a row that said "eira" was an agent the roster calls something
 * else). The config is optional so a caller without one still gets the old,
 * safe answer.
 *
 * The callers used to write `publication.displayName ?? publication.hostAgentId`
 * inline at six sites, three of them on the import side, and every one of those
 * three was the ruling broken. Taking the publication instead of a rendered
 * label is what makes a seventh site impossible to get wrong.
 */
export function a2aPairingNoticeAgentLabel(notice: A2aPairingNotice, cfg?: PlayerOneConfig): string {
  const named = notice.publication?.displayName?.trim();
  if (notice.direction === "export" && notice.publication) {
    return (
      (cfg ? configuredAgentName(cfg, notice.publication.hostAgentId) : undefined) ||
      named ||
      notice.publication.hostAgentId
    );
  }
  return named || A2A_NEUTRAL_SHARE_NAME;
}

/** The name the agent list shows for one of our agents, or undefined when it has none. */
function configuredAgentName(cfg: PlayerOneConfig, agentId: string): string | undefined {
  const agent = resolveAgentConfig(cfg, agentId);
  return agent?.identity?.name?.trim() || agent?.name?.trim() || undefined;
}

type A2aPairingNoticeCommon = {
  peerLabel: string;
  /**
   * The publication the notice is about, or null when the chain behind a grant
   * has already gone. The label is derived from it and from the direction; a
   * caller never renders one itself.
   */
  publication: A2aPublishedAgent | null;
  /** The roster row this notice is about, when there is one yet. */
  localAgentId?: string;
  direction: "import" | "export";
};

export type A2aPairingNotice =
  | (A2aPairingNoticeCommon & {
      kind: "requested";
      /** The LOCAL request id. The UI resolves the rest from it. */
      requestId: string;
    })
  | (A2aPairingNoticeCommon & {
      kind: "approved";
      grantId: string;
      /**
       * WHO was admitted, when the answer is not a peer.
       *
       * An open publication admits anybody, so the peer wording is wrong twice
       * over: there is no peer to name and nobody approved anything. Absent
       * means a peer, which is every pairing.
       */
      grantee?: "peer" | "open";
      /**
       * The sentence an open link's notice carries instead of the peer one.
       *
       * The operator's ruling of 2026-09-20 is that they are TOLD when a link
       * opens rather than asked, and told "which protections are on and which
       * are off". Those words are composed by `a2a/open/limits.ts`, which owns
       * the split; this carries them rather than restating them, because a
       * second sentence about the same caps is a second thing to keep in step.
       */
      openedDetail?: string;
    })
  | (A2aPairingNoticeCommon & {
      kind: "revoked";
      grantId: string;
      /**
       * WHO lost access, when the answer is not a peer.
       *
       * An open publication's grantee is the reserved literal `@open` and there
       * is no peer row behind it, so `peerLabel` falls back to "a peer" and an
       * operator closing a public link is told a grant to "a peer" was revoked.
       * Absent means a peer, which is every pairing.
       */
      grantee?: "peer" | "open";
    });

/** The card's profile, or undefined when there is nothing to draw with. */
function noticeProfile(notice: A2aPairingNotice, cfg?: PlayerOneConfig): A2aPairCardProfile | undefined {
  const displayName = a2aPairingNoticeAgentLabel(notice, cfg).trim();
  if (!displayName) {
    return undefined;
  }
  const avatarPath = notice.localAgentId ? findA2aSharedAvatarPath(notice.localAgentId) : null;
  return { displayName, ...(avatarPath ? { avatarPath } : {}) };
}

function noticeText(notice: A2aPairingNotice, cfg?: PlayerOneConfig): string {
  const agentLabel = a2aPairingNoticeAgentLabel(notice, cfg);
  if (notice.kind === "requested") {
    return notice.direction === "export"
      ? `${notice.peerLabel} asked to use ${agentLabel}. Open ${a2aConnectionsTabName("requests")} to review it and enter the code they give you. If you were not expecting it, enter nothing.`
      : `Access to ${agentLabel} on ${notice.peerLabel} has been requested. The code to give them is under ${a2aConnectionsTabName("sharedWithYou")}, and your agent can show it. They enter it on their own Player One, under ${a2aConnectionsTabName("requests")}.`;
  }
  if (notice.kind === "approved") {
    if (notice.grantee === "open") {
      return (
        `${agentLabel} is now open to anyone who has its address, with no pairing and no approval. ` +
        `${notice.openedDetail ?? ""} ` +
        `Open ${a2aConnectionsTabName("publicLinks")} to see the link, suspend it, change it or close it.`
      ).replace(/\s+/g, " ");
    }
    return notice.direction === "export"
      ? `${notice.peerLabel} can now use ${agentLabel}.`
      : `${agentLabel} on ${notice.peerLabel} is now available here.`;
  }
  if (notice.grantee === "open") {
    return `The public link to ${agentLabel} is closed. Nobody can reach it at that address any more, and the conversations it was holding have ended.`;
  }
  return notice.direction === "export"
    ? `${notice.peerLabel} can no longer use ${agentLabel}. Anything already sent to them stays with them.`
    : `Access to ${agentLabel} on ${notice.peerLabel} has ended. Anything already sent stays with them.`;
}

/** The sentence a notice would carry, for the test that pins where it sends a person. */
export function a2aPairingNoticeTextForTests(notice: A2aPairingNotice, cfg?: PlayerOneConfig): string {
  return noticeText(notice, cfg);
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
      text: noticeText(notice, cfg),
      severity: "info",
      // Safe facts only. The code is never here.
      data: (notice.kind === "requested"
        ? { requestId: notice.requestId, direction: notice.direction, profile: noticeProfile(notice, cfg) }
        : {
            grantId: notice.grantId,
            direction: notice.direction,
            profile: noticeProfile(notice, cfg),
          }) satisfies A2aPairCardData,
      // Keyed on the subject so a retried approval, or the same pass rewritten
      // after a restart, is discarded by the transcript rather than said twice.
      idempotencyKey: `a2a-pair:${notice.kind}:${createHash("sha256").update(subject).digest("hex").slice(0, 16)}`,
    });
  } catch {
    // Cosmetic. The store is the record of what happened.
  }
}

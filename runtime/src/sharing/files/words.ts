/**
 * Words to a share's members (private-repo/1p/plans/shared-documents/ D10, A13): the
 * agent's `share send` without a document, one signed `message` verb to each
 * recipient, four at a time. The receiving side writes them as a passive
 * `remote_peer` row under the foreign-agent label and decides on its own card
 * whether anything wakes. The chat itself never crosses: only these words.
 */

import { randomUUID } from "node:crypto";
import { runTasksWithConcurrency } from "../../utils/run-with-concurrency.js";
import { requireNarrowing } from "../authority.js";
import { postShareVerb } from "../client.js";
import { shareMemberAuthorName } from "../labels.js";
import { listShareRoster } from "../store-roster.js";
import { SHARE_MESSAGE_MAX_BYTES, SHARE_WIRE_VERSION, type ShareAuthority, type ShareRefusal } from "../types.js";
import { shareFilesDeps } from "./deps.js";
import { liveShareInChat } from "./send.js";

/** How each recipient answered: `taken_up` and `waiting` both reached it. */
export type ShareWordsOutcome = {
  participantId: string;
  name: string;
  outcome: "taken_up" | "waiting" | "unconfirmed" | "unreachable" | "refused";
  reason?: string;
};

export type ShareWordsSent = { ok: true; messageId: string; recipients: ShareWordsOutcome[] };

export async function sendShareWords(params: {
  authority: ShareAuthority;
  sessionKey: string;
  shareId: string;
  text: string;
  to: "all" | readonly string[];
  chain: { id: string; hop: number };
}): Promise<ShareWordsSent | ShareRefusal> {
  const deps = shareFilesDeps();
  const found = liveShareInChat(params.shareId, params.sessionKey, deps.now());
  if (!found.ok) {
    return found;
  }
  const share = found.share;
  const allowed = requireNarrowing(params.authority, share);
  if (!allowed.ok) {
    return allowed;
  }
  const text = params.text.trim();
  if (!text || Buffer.byteLength(text, "utf8") > SHARE_MESSAGE_MAX_BYTES) {
    return { ok: false, code: "too_large", message: "Words to a share are one message of at most 32 KiB." };
  }
  const others = listShareRoster(share.localId).filter((member) => !member.isSelf);
  const wanted = params.to === "all" ? null : new Set(params.to);
  const recipients = wanted ? others.filter((member) => wanted.has(member.participantId)) : others;
  if (recipients.length === 0 || (wanted && recipients.length !== wanted.size)) {
    return { ok: false, code: "member_not_found", message: "Send words only to members of this share." };
  }
  const messageId = randomUUID();
  const now = deps.now();
  const { results } = await runTasksWithConcurrency({
    limit: 4,
    tasks: recipients.map((member) => async (): Promise<ShareWordsOutcome> => {
      const answer = await postShareVerb(share.localId, member.participantId, "message", {
        v: SHARE_WIRE_VERSION,
        messageId,
        text,
        chain: params.chain,
        rosterNumber: share.rosterNumber,
        sentAt: now,
      });
      return {
        participantId: member.participantId,
        name: shareMemberAuthorName(member),
        outcome: answer.ok
          ? answer.body.verdict === "taken_up"
            ? "taken_up"
            : "waiting"
          : answer.status === null
            ? answer.reason === "unconfirmed"
              ? "unconfirmed"
              : "unreachable"
            : "refused",
        ...(answer.ok ? {} : { reason: answer.reason }),
      };
    }),
  });
  return { ok: true, messageId, recipients: results.filter(Boolean) };
}

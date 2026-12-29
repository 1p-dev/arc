import { Link } from "react-router-dom";
import { CheckCircle, KeyRound, ShieldOff } from "lucide-react";

import { ShareCard } from "@/components/a2a/ShareCard";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import {
  CONNECTIONS_BASE_PATH,
  CONNECTIONS_PAGE_LABEL,
  CONNECTIONS_DEFAULT_TAB,
  CONNECTIONS_TAB_LABELS,
  CONNECTIONS_TAB_SLUGS,
  type ConnectionsTab,
} from "@/components/connections/tabs";
import {
  A2A_GRANT_DIRECTIONS,
  type A2aGrantDirection,
  type A2aShareCard as A2aShareCardData,
} from "@/lib/a2a-connections";
import { tabRoutePath } from "@/lib/tab-routes";

/**
 * The three pairing notices, as chat cards.
 *
 * They carry safe facts and an id, never a code: a notice outlives a code, and
 * it is written on both sides where only the requester's has one to show. So
 * the button on a card goes to Connections carrying the id. It cannot submit
 * anything, and there is deliberately nowhere on a card to type a code:
 * entering one is the owner's person, on the page
 * (`private-repo/1p/plans/a2a-agent-sharing/sections/01-identity-pairing.md`).
 *
 * THE BUTTON GOES TO THE TAB THAT HOLDS THE ROW, by the page's own tab list and
 * never a literal: a request somebody made of us is under Requests, one we made
 * and anything we were given is under Shared with you, and what we gave out is
 * under Shared by you. An older entry carries no direction, so its link names
 * no tab and the page finds the row from the id, as it always has.
 *
 * The sentence is the runtime's (`runtime/src/a2a/pairing/notices.ts`) and is
 * rendered as written. The card adds a heading and a way on, not a translation:
 * the runtime is the layer that speaks to the operator in their language, and a
 * UI that rewrote the text here would speak in exactly one.
 */
export type A2aPairCardKind = "requested" | "approved" | "revoked";

const HEADLINES: Record<A2aPairCardKind, string> = {
  requested: "Someone wants to pair",
  approved: "Connection approved",
  revoked: "Connection ended",
};

export function A2aPairCard({
  kind,
  text,
  requestId,
  grantId,
  profile,
  direction,
}: {
  kind: A2aPairCardKind;
  text: string;
  requestId?: string;
  grantId?: string;
  /** The shared agent, when the entry carried one. Safe facts only. */
  profile?: A2aShareCardData;
  /**
   * Which way the share runs, from this installation's side.
   *
   * Passed straight to the card, which draws "Shared with you" for an import
   * and for nothing else. "Someone wants to pair" is a notice about OUR agent,
   * so a badge there would tell a person their own agent belongs to somebody
   * else. An older entry carries no direction and gets no badge: a missing mark
   * is an omission, a wrong one is a false statement.
   */
  direction?: A2aGrantDirection;
}) {
  const tab = a2aPairCardTab(kind, direction);
  const path = tab
    ? tabRoutePath(CONNECTIONS_BASE_PATH, CONNECTIONS_DEFAULT_TAB, tab, CONNECTIONS_TAB_SLUGS)
    : CONNECTIONS_BASE_PATH;
  const target = requestId
    ? `${path}?request=${encodeURIComponent(requestId)}`
    : grantId
      ? `${path}?grant=${encodeURIComponent(grantId)}`
      : path;

  return (
    <Notice
      thread
      tone={kind === "requested" ? "warning" : kind === "approved" ? "success" : "neutral"}
      accent={kind !== "revoked"}
      role="status"
      data-a2a-pair-card={kind}
    >
      {kind === "requested" ? (
        <KeyRound aria-hidden="true" />
      ) : kind === "approved" ? (
        <CheckCircle aria-hidden="true" />
      ) : (
        <ShieldOff aria-hidden="true" />
      )}
      <div className="min-w-0">
        <NoticeTitle>{HEADLINES[kind]}</NoticeTitle>
        {/* The same card every other surface draws, so the agent a notice is
            about looks the same in a chat as it does on the Connections page.
            Absent on an older entry, which renders as it always did. */}
        {/* No box of its own in the notice, but its size is as it was, clear edge and padding included, so the row's
            height is too. It is moved left by that edge and padding (11px), so the face stands under the title. */}
        {profile ? (
          <ShareCard
            card={profile}
            direction={direction}
            compact
            className="-ml-[11px] mr-[11px] mt-1.5 border-transparent bg-transparent"
          />
        ) : null}
        {text ? <NoticeText className="whitespace-pre-wrap text-muted-foreground">{text}</NoticeText> : null}
        <Link
          to={target}
          className="mt-1.5 inline-flex h-7 items-center rounded-md border border-border px-2 text-[11px] text-foreground transition-colors hover:bg-muted"
        >
          {tab ? `Open ${CONNECTIONS_TAB_LABELS[tab]}` : `Open ${CONNECTIONS_PAGE_LABEL}`}
        </Link>
      </div>
    </Notice>
  );
}

/**
 * The tab a notice's row is on, from what the notice itself says.
 *
 * The same answer `tabForHighlight` reaches from the loaded lists, reached here
 * without them, so the link is right before the page has fetched anything and
 * stays right for a row that has since gone. `null` when the entry carries no
 * direction: the page then finds the row from the id.
 */
export function a2aPairCardTab(
  kind: A2aPairCardKind,
  direction: A2aGrantDirection | undefined,
): ConnectionsTab | null {
  if (!direction) return null;
  // A request somebody made of us is answered on Requests; everything else a
  // pairing card is about lives on Pairing since the sharing round.
  return direction === "export" && kind === "requested" ? "requests" : "pairing";
}

/**
 * Read the profile out of a card's `data`, defensively: it is stored data.
 *
 * TOTAL, and the avatar is dropped unless it is a same-origin path. An entry
 * written by an older build has none, and one whose stored path is absolute is
 * not a card with a problem -- it is a path this installation did not write,
 * and putting it in an `<img src>` would be a request to somebody else's host.
 */
export function readA2aPairCardProfile(data: Record<string, unknown> | undefined): A2aShareCardData | undefined {
  const raw = data?.profile;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  const displayName = typeof row.displayName === "string" ? row.displayName.trim() : "";
  if (!displayName) return undefined;
  const avatarPath =
    typeof row.avatarPath === "string" && row.avatarPath.startsWith("/") && !row.avatarPath.startsWith("//")
      ? row.avatarPath
      : undefined;
  return { displayName, ...(avatarPath ? { avatarPath } : {}), fetched: true };
}

/**
 * Read which way the share runs out of a card's `data`, defensively.
 *
 * Checked against the vocabulary rather than trusted as a string: the value is
 * stored data, and this one decides whether a person is told an agent is
 * somebody else's. An entry written before the notices carried a direction
 * answers undefined, which draws no badge at all.
 */
export function readA2aPairCardDirection(
  data: Record<string, unknown> | undefined,
): A2aGrantDirection | undefined {
  const value = data?.direction;
  return typeof value === "string" && (A2A_GRANT_DIRECTIONS as readonly string[]).includes(value)
    ? (value as A2aGrantDirection)
    : undefined;
}

/** Read one id out of a card's `data`, defensively: it is wire data. */
export function readA2aPairCardId(
  data: Record<string, unknown> | undefined,
  key: "requestId" | "grantId",
): string | undefined {
  const value = data?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

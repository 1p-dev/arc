import { Link } from "react-router-dom";
import { CheckCircle, KeyRound, ShieldOff } from "lucide-react";

import { ShareCard } from "@/components/a2a/ShareCard";
import {
  A2A_GRANT_DIRECTIONS,
  type A2aGrantDirection,
  type A2aShareCard as A2aShareCardData,
} from "@/lib/a2a-connections";
import { cn } from "@/lib/utils";

/**
 * The three pairing notices, as chat cards.
 *
 * They carry safe facts and an id, never a code: a transcript is a model path,
 * and the secret moves only through authenticated calls the page makes
 * (`planning/a2a-agent-sharing/docs/access.md`). So the button on a card goes
 * to Connections carrying the id. It cannot submit anything, and there is
 * deliberately nowhere on a card to type a code -- a card that took one would
 * put the secret in the one place the whole design keeps it out of.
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
  const target = requestId
    ? `/admin/connections?request=${encodeURIComponent(requestId)}`
    : grantId
      ? `/admin/connections?grant=${encodeURIComponent(grantId)}`
      : "/admin/connections";

  return (
    <div
      className={cn(
        "my-2 flex items-start gap-2.5 rounded-lg border border-border bg-card px-3 py-2 text-xs border-l-4",
        kind === "requested" && "border-l-amber-400 dark:border-l-amber-500",
        kind === "approved" && "border-l-[hsl(var(--status-done))]",
        kind === "revoked" && "border-l-border",
      )}
      role="status"
      data-a2a-pair-card={kind}
    >
      {kind === "requested" ? (
        <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" aria-hidden="true" />
      ) : kind === "approved" ? (
        <CheckCircle className="mt-0.5 h-4 w-4 shrink-0 text-[hsl(var(--status-done))]" aria-hidden="true" />
      ) : (
        <ShieldOff className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      )}
      <div className="min-w-0">
        <div className="font-medium text-foreground/90">{HEADLINES[kind]}</div>
        {/* The same card every other surface draws, so the agent a notice is
            about looks the same in a chat as it does on the Connections page.
            Absent on an older entry, which renders as it always did. */}
        {profile ? <ShareCard card={profile} direction={direction} compact className="mt-1.5" /> : null}
        {text ? <div className="mt-0.5 whitespace-pre-wrap break-words text-muted-foreground">{text}</div> : null}
        <Link
          to={target}
          className="mt-1.5 inline-flex h-7 items-center rounded-md border border-border px-2 text-[11px] text-foreground transition-colors hover:bg-muted"
        >
          Open Connections
        </Link>
      </div>
    </div>
  );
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

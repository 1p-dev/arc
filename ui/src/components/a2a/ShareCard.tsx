import { RemoteAgentBadge } from "@/components/agents/RemoteAgentBadge";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import {
  A2A_NEUTRAL_SHARE_NAME,
  type A2aGrantDirection,
  type A2aShareCard as A2aShareCardData,
} from "@/lib/a2a-connections";
import { cn } from "@/lib/utils";

/**
 * What a shared agent looks like, everywhere it is shown.
 *
 * ONE COMPONENT, FIVE PLACES: the publish step's live preview, the paste step
 * before "ask for access", the owner's approval row, and the three `a2a-pair-*`
 * chat cards. The operator's ruling of 2026-09-20 asked for "a nicely formatted
 * card with the avatar and a light description", and a card that looked one way
 * when you published it and another way when somebody opened your link would
 * be the first thing to make an operator distrust the preview.
 *
 * NO A2A IN HERE. The runtime fetches the other instance's card, sanitises it
 * and hands the UI a native shape with a LOCAL path for the picture; this
 * component renders that shape and knows nothing about tokens, wires or peers.
 *
 * THE PICTURE IS ALWAYS SAME-ORIGIN. `avatarPath` is a path this instance
 * serves, and the guard here is the same one `remoteAuthorPresentation.ts`
 * applies to a peer-scoped author: anything absolute is dropped rather than put
 * in an `<img src>`, because that would be a request from the operator's
 * browser to somebody else's host, and a tracking pixel with it. When there is
 * no local picture the existing deterministic fallback draws a face, seeded on
 * the name rather than on any id, so two agents called the same thing on two
 * instances do not both take a local agent's face.
 */
export function ShareCard({
  card,
  /**
   * Which way the share runs, from this installation's side.
   *
   * THE BADGE IS A CLAIM ABOUT WHOSE AGENT THIS IS, so it is drawn for an
   * import and for nothing else. The card used to wear "Shared with you"
   * everywhere, which on the owner's own list of what they share, and on the
   * request somebody sends them for it, told a person their own agent belonged
   * to somebody else. A caller that cannot say which way the share runs gets no
   * badge: a missing mark is an omission, a wrong one is a false statement.
   */
  direction,
  /** A line under the card, for whatever the surface needs to say about it. */
  footnote,
  /** Actions for this card: "Ask for access", "Approve", and so on. */
  actions,
  /** Tighter, for a chat card or a list row. */
  compact,
  className,
}: {
  card: A2aShareCardData;
  direction?: A2aGrantDirection;
  footnote?: React.ReactNode;
  actions?: React.ReactNode;
  compact?: boolean;
  className?: string;
}) {
  const displayName = card.displayName?.trim() || A2A_NEUTRAL_SHARE_NAME;
  const avatarSubject = {
    // Seeded on the NAME and never on an agent id: an id that collided with a
    // local agent's would hand a stranger's card that agent's face.
    id: `a2a-share:${displayName}`,
    name: displayName,
    identity: {
      name: displayName,
      ...(isLocallyServedPath(card.avatarPath) ? { avatarUrl: card.avatarPath } : {}),
    },
  };

  return (
    <div
      className={cn(
        "flex min-w-0 items-start gap-3 rounded-lg border border-border bg-card",
        compact ? "p-2.5" : "p-3",
        className,
      )}
      data-a2a-share-card="true"
    >
      <img
        src={getAgentAvatarUrl(avatarSubject)}
        onError={handleAvatarError(avatarSubject)}
        alt=""
        aria-hidden="true"
        className={cn("shrink-0 rounded-full object-cover", compact ? "h-8 w-8" : "h-10 w-10")}
      />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <p className="truncate text-sm font-medium text-foreground">{displayName}</p>
          {/* THE ROSTER'S OWN BADGE, not a second one. This drew its own span
              saying "Runs elsewhere" until the merge with `{roster}`'s work
              showed the cost: one fact had two wordings, and the browser
              journey selects the marker by `data-remote-agent-badge` precisely
              because selecting it by its prose is what left a step waiting on a
              sentence somebody had deleted. Using the component gives both the
              attribute and the one wording. */}
          {direction === "import" ? <RemoteAgentBadge /> : null}
        </div>
        {card.description ? (
          <p className="mt-0.5 whitespace-pre-wrap break-words text-xs text-muted-foreground">{card.description}</p>
        ) : null}
        {card.fetched === false ? (
          // HONEST, AND STILL USABLE. A link that could not be read is very
          // often a good link behind a slow network, so this says what happened
          // and the surface still offers whatever it was going to offer.
          <p className="mt-1 text-[11px] text-muted-foreground">
            Easy could not read the details from that installation, so this is all it can show.
          </p>
        ) : null}
        {footnote ? <div className="mt-1 text-[11px] text-muted-foreground">{footnote}</div> : null}
        {actions ? <div className="mt-2 flex flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
    </div>
  );
}

/**
 * Is this reference safe to put in an `<img src>`?
 *
 * Only a same-origin path is, and the rule is `remoteAuthorPresentation.ts`'s:
 * `getAgentAvatarUrl` passes an absolute `http(s):`, `data:` or `blob:` value
 * straight through, which for anything another instance had a hand in would be
 * a request to somebody else's host from the operator's browser. The runtime
 * only ever sends a local path here, and this is the check that keeps that true
 * if something upstream ever stops being careful.
 */
function isLocallyServedPath(value: string | undefined): value is string {
  return Boolean(value && value.startsWith("/") && !value.startsWith("//"));
}

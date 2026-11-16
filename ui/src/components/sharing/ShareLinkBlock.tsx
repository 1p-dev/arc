/**
 * The owner's link (Q12, finding 15). It is never in a list or an event: the
 * block asks `shares.get` once, on this person's connection, and the runtime
 * re-derives the link and checks it against the row. A link the page would not
 * draw (`isShareJoinLink`, or `isReadonlyCopyLink` for a read-only copy), an
 * answer without one, or a refusal reads "This link cannot be shown. New link
 * makes a new one." New link asks first and shows the link it answers.
 *
 * The link is one line, cut short with an ellipsis, with Copy always in view;
 * under it the expiry the entry passes in, with New link as a small text action
 * beside it.
 */

import { useEffect, useState, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { ShareLink } from "@/components/connections/ShareLink";
import { useGateway } from "@/gateway/hooks";
import { getShare, rotateShareLink, shareErrorCode } from "@/gateway/sharesApi";
import { isReadonlyCopyLink, isShareJoinLink, shareRefusalSentence } from "@/lib/sharing-vocabulary";
import { ConfirmAction } from "./ConfirmAction";
import { ShareFailure } from "./ShareSection";
import type { ShareView } from "./share-types";

type LinkState = { kind: "loading" } | { kind: "shown"; link: string } | { kind: "unavailable" };

/** What a New link press says first, by the kind of link. */
const ROTATE_WORDS = {
  share: "The old link stops working at once. Members already in the share stay in it.",
  readonly: "The old link stops working at once, and anyone who has it can no longer read the copy.",
} as const;

export function ShareLinkBlock({
  share,
  madeLink,
  onChanged,
  expiry,
  kind = "share",
}: {
  share: ShareView;
  madeLink?: string | null;
  onChanged?: () => void;
  /** The expiry field, drawn beside Rotate. */
  expiry?: ReactNode;
  /** A read-only copy's link, drawn by its own guard and words; a share link otherwise. */
  kind?: "share" | "readonly";
}) {
  const gateway = useGateway();
  const linkState = (link: string | null): LinkState =>
    (kind === "readonly" ? isReadonlyCopyLink(link) : isShareJoinLink(link)) ? { kind: "shown", link } : { kind: "unavailable" };
  const [state, setState] = useState<LinkState>(() => (madeLink !== undefined && madeLink !== null ? linkState(madeLink) : { kind: "loading" }));
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const needsRead = madeLink === undefined || madeLink === null;

  useEffect(() => {
    if (!needsRead) return;
    let live = true;
    getShare(gateway, share.shareId)
      .then((answer) => live && setState(answer.linkUnavailable ? { kind: "unavailable" } : linkState(answer.link)))
      .catch(() => live && setState({ kind: "unavailable" }));
    return () => {
      live = false;
    };
    // Once per opened entry: the link is read on a person's own action, not on every change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gateway, share.shareId, needsRead]);

  const rotate = async () => {
    setBusy(true);
    setFailure(null);
    try {
      const answer = await rotateShareLink(gateway, share.shareId);
      setState(linkState(answer.link));
      onChanged?.();
    } catch (error) {
      setFailure(shareRefusalSentence(shareErrorCode(error)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-share-link-block className="min-w-0 space-y-2 py-1">
      {state.kind === "shown" ? (
        <ShareLink url={state.link} label="Link" clickToCopy className="min-h-9 rounded-lg border border-input bg-background pl-1 pr-1" />
      ) : state.kind === "unavailable" ? (
        <p data-share-link-unavailable className="text-xs text-muted-foreground">
          This link cannot be shown. New link makes a new one.
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">Reading the link…</p>
      )}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        {expiry}
        <ConfirmAction
          label="New link"
          title="Make a new link?"
          description={ROTATE_WORDS[kind]}
          confirmLabel="New link"
          destructive={false}
          tone="quiet"
          disabled={busy}
          onConfirm={() => void rotate()}
        />
      </div>
      <ShareFailure sentence={failure} />
    </div>
  );
}

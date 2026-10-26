/**
 * The owner's link (Q12, finding 15). It is never in a list or an event: the
 * block asks `shares.get` once, on this person's connection, and the runtime
 * re-derives the link and checks it against the row. A link the page would not
 * draw (`isShareJoinLink`), an answer without one, or a refusal reads "This
 * link cannot be shown. Rotate makes a new one." Rotate asks first and shows
 * the link it answers.
 */

import { useEffect, useState } from "react";
import { ShareLink } from "@/components/connections/ShareLink";
import { useGateway } from "@/gateway/hooks";
import { getShare, rotateShareLink, shareErrorCode } from "@/gateway/sharesApi";
import { isShareJoinLink, shareRefusalSentence } from "@/lib/sharing-vocabulary";
import { ConfirmAction } from "./ConfirmAction";
import type { ShareView } from "./share-types";

type LinkState = { kind: "loading" } | { kind: "shown"; link: string } | { kind: "unavailable" };

function linkState(link: string | null): LinkState {
  return isShareJoinLink(link) ? { kind: "shown", link } : { kind: "unavailable" };
}

export function ShareLinkBlock({ share, madeLink, onChanged }: { share: ShareView; madeLink?: string | null; onChanged?: () => void }) {
  const gateway = useGateway();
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
    <div data-share-link-block className="space-y-1.5">
      {state.kind === "shown" ? (
        <ShareLink url={state.link} label="Link" className="rounded-md border border-border bg-muted/40 pl-2" />
      ) : state.kind === "unavailable" ? (
        <p data-share-link-unavailable className="text-xs text-muted-foreground">
          This link cannot be shown. Rotate makes a new one.
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">Reading the link…</p>
      )}
      <div className="flex items-center gap-2">
        <ConfirmAction
          label="Rotate link"
          title="Make a new link?"
          description="The old link stops working at once. Members already in the share stay in it."
          confirmLabel="Rotate"
          destructive={false}
          disabled={busy}
          onConfirm={() => void rotate()}
        />
      </div>
      {failure ? (
        <p role="alert" className="text-[11px] text-destructive">
          {failure}
        </p>
      ) : null}
    </div>
  );
}

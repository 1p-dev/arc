/**
 * Stop sharing, on the Share dialog's choice itself, at its bottom right on
 * the status line (Frank, 2026-11-16: the End button was hard to see; "bottom
 * right, in red box"): a small filled red button that asks first. It ends the
 * read-only copy (its link stops and the copy is deleted), or the one share
 * this chat owns under Work with other agents. It sits beside the choice, never
 * inside it, so pressing it neither selects the choice nor moves between them.
 */

import type { KeyboardEvent, MouseEvent, PointerEvent } from "react";
import { endShare } from "@/gateway/sharesApi";
import { ConfirmAction } from "./ConfirmAction";
import { PeerText } from "./PeerText";
import type { ShareView } from "./share-types";
import { useShareAction } from "./useShareAction";

const WORDS = {
  copy: {
    title: () => "Stop sharing the read-only copy?",
    description: "The link stops working and the copy is deleted. This cannot be undone.",
  },
  agents: {
    title: (share: ShareView) => (
      <>
        Stop sharing <PeerText value={share.name || "this share"} />?
      </>
    ),
    description: "Every member is told the share has ended. Their copies stay theirs; nothing more is sent either way.",
  },
} as const;

/** The choice's own events stop here, the confirm's included (a portal still bubbles through React). */
function keep(event: MouseEvent | KeyboardEvent | PointerEvent) {
  event.stopPropagation();
}

export function ShareStopSharing({
  sessionKey,
  share,
  what,
}: {
  sessionKey: string;
  share: ShareView;
  what: "copy" | "agents";
}) {
  // The choice has no room for a sentence, so a refusal is a toast.
  const { busy, run } = useShareAction(sessionKey, { toastFailures: true });
  const words = WORDS[what];
  return (
    <div data-share-stop={what} onClick={keep} onPointerDown={keep} onKeyDown={keep}>
      <ConfirmAction
        label="Stop sharing"
        title={words.title(share)}
        description={words.description}
        confirmLabel="Stop sharing"
        tone="solid"
        disabled={busy}
        onConfirm={() => void run((gw) => endShare(gw, share.shareId))}
      />
    </div>
  );
}

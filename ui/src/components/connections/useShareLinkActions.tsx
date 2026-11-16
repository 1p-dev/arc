import { useState } from "react";
import { toast } from "sonner";

import { useConfirmDialog } from "@/components/connections/useConfirmDialog";
import type { ShareView } from "@/components/sharing/share-types";
import { useGateway } from "@/gateway/hooks";
import { endShare, getShare, rotateShareLink } from "@/gateway/sharesApi";
import { copyText } from "@/lib/copy-text";

/** A link the runtime just handed back, shown until the person moves on. */
export type FreshShareLink = { shareId: string; link: string; title: string };

/** What each kind calls its link and its end, in the words the page uses. */
function wordsFor(share: ShareView, name: string) {
  if (share.kind === "agent") {
    return {
      label: "Address",
      rotateTitle: `Give ${name} a new address?`,
      rotateText:
        "The address you have now stops working straight away, and every conversation it is carrying ends. Anywhere you have already put the old one will need the new one.",
      rotateAction: "New address",
      endTitle: `Stop sharing the public link for ${name}?`,
      endText:
        "The address stops working for good. Opening it again later gives a different address; this one does not come back.",
      endAction: "Stop sharing",
      ended: `Stopped sharing the public link for ${name}.`,
    };
  }
  if (share.kind === "readonly") {
    return {
      label: "Link",
      rotateTitle: `A new link for the copy of ${name}?`,
      rotateText: "The link you sent stops working at once, and anyone who has it can no longer read the copy.",
      rotateAction: "New link",
      endTitle: `Stop sharing the read-only copy of ${name}?`,
      endText: "The link stops working and the copy is deleted. This cannot be undone.",
      endAction: "Stop sharing",
      ended: `Stopped sharing the read-only copy of ${name}.`,
    };
  }
  if (share.kind === "chat") {
    return {
      label: "Invite link",
      rotateTitle: `A new invite link for ${name}?`,
      rotateText: "The invite link you sent stops working. Nobody already in the chat is affected.",
      rotateAction: "New link",
      endTitle: `Stop sharing the invite to ${name}?`,
      endText: "The invite link stops working for good. Nobody already in the chat is affected.",
      endAction: "Stop sharing",
      ended: `Stopped sharing the invite to ${name}.`,
    };
  }
  return {
    label: "Link",
    rotateTitle: `A new link for ${name}?`,
    rotateText:
      "The link you sent stops working, and anyone still waiting to be let in on it has to ask again with the new one. People already in the share stay in.",
    rotateAction: "New link",
    endTitle: `Stop sharing ${name}?`,
    endText: "Everyone in it is told it has ended, and nothing more crosses. It cannot be started again.",
    endAction: "Stop sharing",
    ended: `Stopped sharing ${name}.`,
  };
}

/**
 * Copy link, Open, Rotate and Stop sharing for a share this installation owns, the same on
 * every kind (private-repo/1p/plans/shared-documents/ Q12, finding 15): the link is never on
 * a row, so Copy link asks the runtime to re-derive it for this person's own
 * connection, and a link that cannot be shown any more says so and points at
 * Rotate. Rotate and End ask first, saying what they cost.
 */
export function useShareLinkActions(onChanged: () => Promise<void>) {
  const gateway = useGateway();
  const { confirm, dialog } = useConfirmDialog();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [fresh, setFresh] = useState<FreshShareLink | null>(null);

  const run = async (shareId: string, what: () => Promise<string | null>) => {
    setBusyId(shareId);
    try {
      const said = await what();
      if (said) toast.success(said);
      await onChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };

  const copyLink = (share: ShareView, name: string) =>
    run(share.shareId, async () => {
      const got = await getShare(gateway, share.shareId);
      const { label, rotateAction } = wordsFor(share, name);
      if (got.link) {
        copyText(got.link, label);
        return null;
      }
      toast.error(`This link cannot be shown any more. ${rotateAction} gives a new one.`);
      return null;
    });

  /**
   * Open a read-only copy at its own address, in a new tab. The tab is opened
   * before the link is asked for, because a browser lets only a click open one.
   */
  const openCopy = async (share: ShareView, name: string) => {
    const tab = window.open("about:blank", "_blank");
    if (tab) tab.opener = null;
    setBusyId(share.shareId);
    try {
      const got = await getShare(gateway, share.shareId);
      if (got.link && tab) {
        tab.location.href = got.link;
      } else if (got.link) {
        copyText(got.link, wordsFor(share, name).label);
      } else {
        tab?.close();
        toast.error(`This link cannot be shown any more. ${wordsFor(share, name).rotateAction} gives a new one.`);
      }
    } catch (error) {
      tab?.close();
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };

  const rotate = async (share: ShareView, name: string) => {
    const words = wordsFor(share, name);
    const go = await confirm({ title: words.rotateTitle, description: words.rotateText, action: words.rotateAction });
    if (!go) return;
    await run(share.shareId, async () => {
      const result = await rotateShareLink(gateway, share.shareId);
      if (result.link) setFresh({ shareId: share.shareId, link: result.link, title: `The new link for ${name}.` });
      const ended = result.endedConversations ?? 0;
      return ended > 0 ? `${words.rotateAction}. ${ended} ${ended === 1 ? "conversation" : "conversations"} ended.` : `${words.rotateAction}.`;
    });
  };

  const end = async (share: ShareView, name: string): Promise<boolean> => {
    const words = wordsFor(share, name);
    const go = await confirm({ title: words.endTitle, description: words.endText, action: words.endAction });
    if (!go) return false;
    await run(share.shareId, async () => {
      await endShare(gateway, share.shareId);
      if (fresh?.shareId === share.shareId) setFresh(null);
      return words.ended;
    });
    return true;
  };

  return { busyId, fresh, setFresh, run, copyLink, openCopy, rotate, end, dialog };
}

import { useId } from "react";

import { SectionCount, SubsectionHeader } from "@/components/SectionHeader";
import { ConnectionsSection } from "@/components/connections/ConnectionsSection";
import { ShareRequestsList } from "@/components/sharing/ShareRequestsList";
import type { ShareRequestView, ShareView } from "@/components/sharing/share-types";

import { sharesWithJoinRequests } from "./share-lists";

/**
 * Join requests on this installation's shares, on the Requests tab beside the
 * pairing requests (private-repo/1p/plans/shared-documents/ D6).
 *
 * One group per share with somebody waiting, headed by the share's name and
 * drawn by the chat's own request list (`ShareRequestsList`, shared with the
 * chat's Share dialog): the asker's name, installation, agent and host, the key
 * that proves it (finding 20), no picture before approval (finding 14), and
 * the pending-cap line with Refuse all (finding 19). Approve and No are a
 * person's alone and go through `shares.requests.answer`. Only `files` shares
 * take requests: a public link admits anyone and a chat invite admits a paired
 * installation, neither of them asking (D13).
 */
export function ShareRequestsSection({
  shares,
  requests,
  onChanged,
}: {
  shares: ShareView[];
  requests: ShareRequestView[];
  onChanged: () => Promise<void>;
}) {
  const headingId = useId();
  const asked = sharesWithJoinRequests(shares, requests);
  if (asked.length === 0) return null;
  const waiting = requests.filter((request) => request.state === "pending").length;
  return (
    <ConnectionsSection
      headingId={headingId}
      title="Asking to join your shares"
      count={waiting > 0 ? <SectionCount value={waiting} label="waiting" /> : undefined}
      description="Each one names the person, their installation, their agent and the address they asked from. Approve lets their agent work with yours on the share's files; No turns them away. Only you can answer."
    >
      <div className="space-y-8">
        {asked.map((share) => (
          <div
            key={share.shareId}
            // The chat dialog's own list and request cards. Here the share's
            // name heads them, so the list's own "Join requests" label is left
            // to screen readers, and its buttons take a 44px press on a phone.
            className="space-y-3 [&_[data-share-requests]>h4]:sr-only [&_[data-share-requests]_button]:min-h-11 sm:[&_[data-share-requests]_button]:min-h-0"
            data-share-requests-for={share.shareId}
          >
            <SubsectionHeader title={share.name} />
            <ShareRequestsList share={share} onAnswered={() => void onChanged()} />
          </div>
        ))}
      </div>
    </ConnectionsSection>
  );
}

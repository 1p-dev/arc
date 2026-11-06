import { ConnectionsSection } from "@/components/connections/ConnectionsSection";
import { ShareRequestsList } from "@/components/sharing/ShareRequestsList";
import type { ShareRequestView, ShareView } from "@/components/sharing/share-types";

/**
 * Join requests on this installation's shares, on the Requests tab beside the
 * pairing requests (private-repo/1p/plans/shared-documents/ D6).
 *
 * One block per share with somebody waiting, drawn by the chat's own request
 * row (`ShareRequestsList`): the asker's name, installation, agent and host,
 * the key that proves it (finding 20), no picture before approval (finding 14),
 * and the pending-cap line with Refuse all (finding 19). Approve and No are a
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
  const waitingOn = new Set(requests.filter((request) => request.state === "pending").map((request) => request.shareId));
  const asked = shares.filter(
    (share) => share.role === "owner" && share.kind === "files" && (waitingOn.has(share.shareId) || share.pendingRequests > 0),
  );
  if (asked.length === 0) return null;
  return (
    <ConnectionsSection title="Asking to join your shares">
      <div className="space-y-4">
        {asked.map((share) => (
          <div key={share.shareId} className="space-y-1.5" data-share-requests-for={share.shareId}>
            <p className="text-xs text-muted-foreground">{share.name}</p>
            <ShareRequestsList share={share} onAnswered={() => void onChanged()} />
          </div>
        ))}
      </div>
    </ConnectionsSection>
  );
}

import { useState } from "react";
import { Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { ShareCard } from "@/components/a2a/ShareCard";
import { ConnectionsEmpty, ConnectionsSection } from "@/components/connections/ConnectionsSection";
import { Button } from "@/components/ui/button";
import { a2aImportedRemove } from "@/gateway/a2aApi";
import { useGateway } from "@/gateway/hooks";
import {
  importedUnavailableReason,
  peerName,
  publicationCard,
  shortKeyId,
  type A2aImportedAgentRow,
  type A2aPeerRow,
  type A2aPublicationRow,
} from "@/lib/a2a-connections";

/**
 * Agents other instances have shared with us, as rows on this page.
 *
 * They also appear in the ordinary agent list with the same badge; this block
 * exists for the one thing the roster should not offer, which is taking a row
 * away. Removing is not revoking and the two are deliberately separate: ending
 * access stops the authority, removing forgets the row, and doing the second
 * without the first would leave a live grant nobody can see.
 *
 * `dispatchable` is reported honestly, and it is a claim about AUTHORITY rather
 * than about reachability: a live grant a person approved says true while the
 * other installation is switched off, and an unreachable peer is learned by
 * trying. A row that cannot be used says why rather than going quiet.
 */
export function ImportedAgentsSection({
  imported,
  peerById,
  publicationById,
  onChanged,
}: {
  imported: A2aImportedAgentRow[];
  peerById: Map<string, A2aPeerRow>;
  publicationById: Map<string, A2aPublicationRow>;
  onChanged: () => Promise<void>;
}) {
  const gateway = useGateway();
  const [busyId, setBusyId] = useState<string | null>(null);

  const remove = async (row: A2aImportedAgentRow) => {
    // The CARD's name, not `publicationName`, which falls back to the host's
    // own agent id. The row above already draws the card; a confirm dialog and
    // a toast naming the other operator's private word for their agent is the
    // same defect in a smaller place.
    const what = publicationCard(publicationById.get(row.publicationId)).displayName;
    if (
      !window.confirm(
        `Remove ${what} from your agents?\n\nThis takes the row away here. If access has not been ended, it is ended too.`,
      )
    ) {
      return;
    }
    setBusyId(row.localAgentId);
    try {
      const result = await a2aImportedRemove(gateway, row.localAgentId);
      toast.success(result.revokedGrant ? `Removed ${what} and ended its access.` : `Removed ${what}.`);
      await onChanged();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <ConnectionsSection
      title="Agents shared with you"
      description="These sit in your agent list with the rest. They run on the instance that shared them, so their model, tools, files and memory are set there."
    >
      {imported.length === 0 ? (
        <ConnectionsEmpty>Nobody has shared an agent with you yet.</ConnectionsEmpty>
      ) : (
        <ul className="space-y-2">
          {imported.map((row) => {
            const unavailable = importedUnavailableReason(row);
            const peer = peerById.get(row.peerId);
            return (
              <li key={row.localAgentId} data-a2a-imported={row.localAgentId}>
                {/* The card its operator wrote, with the picture this
                    installation imported and keeps. The same component the
                    person saw before they asked, so what they approved and what
                    they got are visibly the same thing.

                    The unavailable sentence keeps `{roster}`'s attribute: "this
                    agent is usable" is a fact the browser journey asserts, and
                    the sentence is the wrong handle for it -- the spec pinned
                    the pre-flip wording and went red the day remote dispatch
                    became available, because the words it waited for had been
                    deleted rather than changed. */}
                <ShareCard
                  card={publicationCard(publicationById.get(row.publicationId))}
                  direction="import"
                  footnote={
                    <>
                      {peerName(peer, row.peerId)}
                      {peer ? ` · ${shortKeyId(peer.keyId)}` : ""}
                      {unavailable ? (
                        <span className="block" data-a2a-imported-unavailable={row.localAgentId}>
                          {unavailable}
                        </span>
                      ) : null}
                    </>
                  }
                  actions={
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 shrink-0 text-xs"
                      disabled={busyId === row.localAgentId}
                      onClick={() => void remove(row)}
                    >
                      {busyId === row.localAgentId ? (
                        <Loader2 className="animate-spin" aria-hidden="true" />
                      ) : (
                        <Trash2 aria-hidden="true" />
                      )}
                      Remove
                    </Button>
                  }
                />
              </li>
            );
          })}
        </ul>
      )}
    </ConnectionsSection>
  );
}

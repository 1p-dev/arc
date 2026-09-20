import { useState } from "react";
import { Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { ConnectionsEmpty, ConnectionsSection } from "@/components/connections/ConnectionsSection";
import { RemoteAgentBadge } from "@/components/agents/RemoteAgentBadge";
import { Button } from "@/components/ui/button";
import { a2aImportedRemove } from "@/gateway/a2aApi";
import { useGateway } from "@/gateway/hooks";
import {
  importedUnavailableReason,
  peerName,
  publicationName,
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
    const what = publicationName(publicationById.get(row.publicationId), row.publicationId);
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
              <li
                key={row.localAgentId}
                className="flex items-start gap-2 rounded-lg border border-border bg-card p-3"
                data-a2a-imported={row.localAgentId}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <p className="truncate text-sm font-medium text-foreground">
                      {publicationName(publicationById.get(row.publicationId), row.publicationId)}
                    </p>
                    <RemoteAgentBadge />
                  </div>
                  <p className="truncate text-[11px] text-muted-foreground">
                    {peerName(peer, row.peerId)}
                    {peer ? ` · ${shortKeyId(peer.keyId)}` : ""}
                  </p>
                  {unavailable ? (
                    // Attributed, not just styled: "this agent is usable" is a
                    // fact the journey has to assert, and the sentence itself
                    // is the wrong handle for it. The e2e spec pinned the
                    // pre-flip wording and went red the day remote dispatch
                    // became available, because the sentence it waited for had
                    // been deleted rather than changed.
                    <p
                      className="mt-0.5 text-[11px] text-muted-foreground"
                      data-a2a-imported-unavailable={row.localAgentId}
                    >
                      {unavailable}
                    </p>
                  ) : null}
                </div>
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
              </li>
            );
          })}
        </ul>
      )}
    </ConnectionsSection>
  );
}

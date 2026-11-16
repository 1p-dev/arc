import { useId, useState } from "react";
import { Link } from "react-router-dom";
import { Bot, Trash2, Users } from "lucide-react";
import { toast } from "sonner";

import { ShareCard } from "@/components/a2a/ShareCard";
import { ImportedProfileRefresh } from "@/components/agents/ImportedProfileRefresh";
import { SectionCount } from "@/components/SectionHeader";
import {
  ConnectionsEmpty,
  ConnectionsList,
  ConnectionsSection,
} from "@/components/connections/ConnectionsSection";
import { refocusSection } from "@/components/connections/refocus-section";
import { RowAction } from "@/components/connections/RowAction";
import { useConfirmDialog } from "@/components/connections/useConfirmDialog";
import { a2aImportedRemove } from "@/gateway/a2aApi";
import { useGateway } from "@/gateway/hooks";
import {
  importedAgentName,
  importedLocalAgent,
  importedUnavailableReason,
  peerName,
  publicationCard,
  type A2aImportedAgentRow,
  type A2aPeerRow,
  type A2aPublicationRow,
} from "@/lib/a2a-connections";
import { useAgentList } from "@/monitors/hooks";

import { SHARING_ACTION_CLASS, SHARING_ROW_ACTIONS_CLASS, SHARING_ROW_CLASS } from "./sharing-page-classes";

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
 *
 * REFRESHING THE CARD is the roster's own control (`ImportedProfileRefresh`),
 * not a second one: it owns the two sentences that tell a card that arrived
 * from one this installation kept because the other side could not be reached.
 * It tells this page when it is done, so the row shows the new card at once
 * rather than on the next fifteen-second read.
 */
export function ImportedAgentsSection({
  imported,
  peerById,
  publicationById,
  peerHostById,
  onChanged,
}: {
  imported: A2aImportedAgentRow[];
  peerById: Map<string, A2aPeerRow>;
  publicationById: Map<string, A2aPublicationRow>;
  peerHostById: Map<string, string>;
  onChanged: () => Promise<void>;
}) {
  const gateway = useGateway();
  const roster = useAgentList();
  const headingId = useId();
  const { confirm, dialog } = useConfirmDialog();
  const [busyId, setBusyId] = useState<string | null>(null);

  const remove = async (row: A2aImportedAgentRow) => {
    // The name the row shows: this installation's roster name for it, then its
    // card's, and never the other operator's private word for their agent.
    const what = importedAgentName(row, publicationById.get(row.publicationId), roster);
    const go = await confirm({
      title: `Remove ${what} from your agents?`,
      description: "This takes it out of your agent list. If access has not been ended, it is ended too.",
      action: "Remove",
    });
    if (!go) return;
    setBusyId(row.localAgentId);
    try {
      const result = await a2aImportedRemove(gateway, row.localAgentId);
      toast.success(result.revokedGrant ? `Removed ${what} and ended its access.` : `Removed ${what}.`);
      await onChanged();
      // The row is gone, and the control that had focus went with it.
      refocusSection(headingId);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <ConnectionsSection
      headingId={headingId}
      title="Agents shared with you"
      count={imported.length > 0 ? <SectionCount value={imported.length} label={imported.length === 1 ? "agent" : "agents"} /> : undefined}
      description="These sit in your agent list with the rest. They run on the installation that shared them, so their model, tools, files and memory are set there."
    >
      {imported.length === 0 ? (
        <ConnectionsEmpty icon={Users} title="Nobody has shared an agent with you yet">
          When somebody sends you a link, paste it above and ask. The agent arrives here once they approve you.
        </ConnectionsEmpty>
      ) : (
        <ConnectionsList label="Agents shared with you">
          {imported.map((row) => {
            const unavailable = importedUnavailableReason(row);
            const peer = peerById.get(row.peerId);
            const publication = publicationById.get(row.publicationId);
            return (
              <li key={row.localAgentId} className={SHARING_ROW_CLASS} data-a2a-imported={row.localAgentId}>
                {/* The card its operator wrote, with the picture this
                    installation imported and keeps. The same component the
                    person saw before they asked, so what they approved and what
                    they got are visibly the same thing.

                    THE FACE IS THE ROSTER ROW'S, which carries that imported
                    picture, so this row and the agent list cannot disagree:
                    with no picture imported, both fall back to the one face
                    generated from the local agent id. So is THE NAME: the
                    roster's, which the operator may have changed, before the
                    card's.

                    The unavailable sentence keeps `{roster}`'s attribute: "this
                    agent is usable" is a fact the browser journey asserts, and
                    the sentence is the wrong handle for it -- the spec pinned
                    the pre-flip wording and went red the day remote dispatch
                    became available, because the words it waited for had been
                    deleted rather than changed. */}
                <ShareCard
                  card={{ ...publicationCard(publication), displayName: importedAgentName(row, publication, roster) }}
                  agent={importedLocalAgent(row, roster)}
                  direction="import"
                  className="rounded-none border-0 bg-transparent p-0"
                  footnote={
                    <div className="space-y-1 pt-0.5 text-xs">
                      <span className="block">From {peerName(peer, peerHostById.get(row.peerId))}</span>
                      {unavailable ? (
                        <span className="block text-foreground" data-a2a-imported-unavailable={row.localAgentId}>
                          {unavailable}
                        </span>
                      ) : null}
                    </div>
                  }
                />
                <div className={SHARING_ROW_ACTIONS_CLASS}>
                  {/* WHERE IT IS FILED: the agent's own page, in the list with
                      the rest. A link and not a button, because it goes
                      somewhere. */}
                  <RowAction asChild>
                    <Link to={`/agents/${encodeURIComponent(row.localAgentId)}`}>
                      <Bot aria-hidden="true" />
                      View agent
                    </Link>
                  </RowAction>
                  <ImportedProfileRefresh
                    localAgentId={row.localAgentId}
                    className={`${SHARING_ACTION_CLASS} shrink-0`}
                    onRefreshed={() => void onChanged()}
                  />
                  <RowAction
                    destructive
                    icon={Trash2}
                    busy={busyId === row.localAgentId}
                    disabled={busyId === row.localAgentId}
                    onClick={() => void remove(row)}
                  >
                    Remove
                  </RowAction>
                </div>
              </li>
            );
          })}
        </ConnectionsList>
      )}
      {dialog}
    </ConnectionsSection>
  );
}

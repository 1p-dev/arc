import { useMemo, useState, type ReactNode } from "react";
import { Globe } from "lucide-react";

import { RowAction } from "@/components/connections/RowAction";
import { useGateway } from "@/gateway/hooks";
import { createShare } from "@/gateway/sharesApi";
import { isSharedPublication, publicationName, type A2aPublicationRow } from "@/lib/a2a-connections";
import { useAgentList } from "@/monitors/hooks";

import { NO_LIMITS, OpenLinkLimitsForm, type OpenLinkLimits } from "./OpenLinkLimitsForm";
import { openLinkEligibility } from "./openLinkEligibility";

/**
 * Open to anyone: a public link for a sandboxed agent that has none yet, made
 * as a share of kind `agent` (`shares.create { kind: "agent" }`,
 * private-repo/1p/plans/shared-documents/ D29).
 *
 * THE SECOND ADMISSION CLASS, and the operator's ruling of 2026-09-20 shapes
 * it: "the sandboxed public share must not need approval ... it's for things
 * like website chats, or 3rd party systems that need a chat bot". The visitor
 * is never asked for, so there is no proposal step and no confirm click; one
 * control opens the link and the address comes back in the same breath. The
 * opening is this person's own act on their own page, which is what lets it
 * through the share gate.
 *
 * ONLY A SANDBOXED AGENT YOU ALREADY PUBLISHED, asked of the roster the way
 * every other local-only affordance asks it, and an agent that cannot be opened
 * is NOT LISTED (operator, 2026-09-23: "no point showing agents there that cant
 * be shared"). The limits are asked first, every one off unless the operator
 * says otherwise.
 */
export function PublicLinkMaker({
  publications,
  linkedPublicationIds,
  faceOf,
  onOpened,
  onChanged,
}: {
  publications: A2aPublicationRow[];
  /** Publications that already have a public link: not offered again. */
  linkedPublicationIds: ReadonlySet<string>;
  faceOf: (publicationId: string) => ReactNode;
  onOpened: (opened: { shareId: string; link: string; name: string }) => void;
  onChanged: () => Promise<void>;
}) {
  const gateway = useGateway();
  const roster = useAgentList();
  const [opening, setOpening] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [limits, setLimits] = useState<OpenLinkLimits>(NO_LIMITS);

  const candidates = useMemo(
    () =>
      publications
        .filter((row) => isSharedPublication(row) && !linkedPublicationIds.has(row.publicationId))
        .filter((row) => openLinkEligibility(roster, row.hostAgentId).allowed),
    [publications, linkedPublicationIds, roster],
  );

  if (candidates.length === 0) return null;

  const create = async (row: A2aPublicationRow) => {
    setBusyId(row.publicationId);
    setFailure(null);
    try {
      const made = await createShare(gateway, { kind: "agent", publicationId: row.publicationId, terms: limits });
      setOpening(null);
      setLimits(NO_LIMITS);
      if (made.link && made.share) {
        onOpened({ shareId: made.share.shareId, link: made.link, name: publicationName(row, roster) });
      }
      await onChanged();
    } catch (error) {
      // The runtime's refusal, in the page's own words, kept on screen.
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-2" data-a2a-open-maker="true">
      <p className="text-xs text-muted-foreground">
        A public link lets anyone talk to a sandboxed agent, with no pairing and no approval of each visitor. Only
        sandboxed agents you already publish are offered.
      </p>
      <ul className="space-y-2">
        {candidates.map((row) => (
          <li
            key={row.publicationId}
            className="space-y-2 rounded-lg border border-border bg-card p-3"
            data-a2a-open-candidate={row.publicationId}
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2.5">
                {faceOf(row.publicationId)}
                <p className="truncate text-sm font-medium text-foreground">{publicationName(row, roster)}</p>
              </div>
              <RowAction
                icon={Globe}
                disabled={busyId === row.publicationId}
                aria-expanded={opening === row.publicationId}
                onClick={() => setOpening((current) => (current === row.publicationId ? null : row.publicationId))}
              >
                Open to anyone
              </RowAction>
            </div>
            {opening === row.publicationId ? (
              <OpenLinkLimitsForm
                value={limits}
                onChange={setLimits}
                onSubmit={() => void create(row)}
                submitLabel="Open the link"
                busy={busyId === row.publicationId}
              >
                <p className="text-[11px] text-muted-foreground">
                  Anyone with the address can talk to this agent. Nobody asks you first, and you will not know who
                  they are.
                </p>
              </OpenLinkLimitsForm>
            ) : null}
          </li>
        ))}
      </ul>
      {failure ? (
        <p role="alert" className="text-xs text-destructive">
          {failure}
        </p>
      ) : null}
    </div>
  );
}

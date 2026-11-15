import { useState, type ReactNode } from "react";
import { AlertTriangle, Globe } from "lucide-react";

import { SharingStateBadge } from "@/components/connections/ConnectionsSection";
import { RowAction } from "@/components/connections/RowAction";
import { Notice, NoticeText } from "@/components/ui/notice";
import { useGateway } from "@/gateway/hooks";
import { createShare } from "@/gateway/sharesApi";
import { publicationName, type A2aPublicationRow } from "@/lib/a2a-connections";
import { useAgentList } from "@/monitors/hooks";

import { NO_LIMITS, OpenLinkLimitsForm, type OpenLinkLimits } from "./OpenLinkLimitsForm";
import { SHARING_ROW_ACTIONS_CLASS, SHARING_ROW_CLASS } from "./sharing-page-classes";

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
export function PublicLinkCandidates({
  candidates,
  faceOf,
  onOpened,
  onChanged,
}: {
  candidates: A2aPublicationRow[];
  faceOf: (publicationId: string) => ReactNode;
  onOpened: (opened: { shareId: string; link: string; name: string }) => void;
  onChanged: () => Promise<void>;
}) {
  const gateway = useGateway();
  const roster = useAgentList();
  const [opening, setOpening] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ publicationId: string; sentence: string } | null>(null);
  const [limits, setLimits] = useState<OpenLinkLimits>(NO_LIMITS);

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
      setFailure({ publicationId: row.publicationId, sentence: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      {candidates.map((row) => (
        <li key={row.publicationId} className={SHARING_ROW_CLASS} data-a2a-open-candidate={row.publicationId}>
          <div className="flex min-w-0 items-start gap-3">
            {faceOf(row.publicationId)}
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <p className="min-w-0 break-words text-sm font-semibold text-foreground">{publicationName(row, roster)}</p>
                <SharingStateBadge tone="neutral">No public link</SharingStateBadge>
              </div>
              <p className="text-xs text-muted-foreground">Sandboxed and published on Pairing, so it can be opened to anyone.</p>
            </div>
          </div>
          <div className={SHARING_ROW_ACTIONS_CLASS}>
            <RowAction
              icon={Globe}
              className="col-span-2 sm:col-span-1"
              disabled={busyId === row.publicationId}
              aria-expanded={opening === row.publicationId}
              onClick={() => setOpening((current) => (current === row.publicationId ? null : row.publicationId))}
            >
              Open to anyone
            </RowAction>
          </div>
          {opening === row.publicationId ? (
            <div className="min-w-0 border-t border-border pt-4 lg:col-span-2">
              <OpenLinkLimitsForm
                value={limits}
                onChange={setLimits}
                onSubmit={() => void create(row)}
                submitLabel="Open the link"
                busy={busyId === row.publicationId}
              >
                <Notice tone="warning" accent>
                  <AlertTriangle aria-hidden="true" />
                  <NoticeText>
                    Anyone with the address can talk to this agent. Nobody asks you first, and you will not know who
                    they are.
                  </NoticeText>
                </Notice>
              </OpenLinkLimitsForm>
            </div>
          ) : null}
          {failure?.publicationId === row.publicationId ? (
            <p role="alert" className="text-xs text-destructive lg:col-span-2">
              {failure.sentence}
            </p>
          ) : null}
        </li>
      ))}
    </>
  );
}

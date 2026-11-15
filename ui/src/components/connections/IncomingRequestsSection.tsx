import { useId, useMemo, useState } from "react";
import { Check, X } from "lucide-react";
import { toast } from "sonner";

import { ShareCard } from "@/components/a2a/ShareCard";
import { SectionCount } from "@/components/SectionHeader";
import {
  ConnectionsList,
  ConnectionsSection,
  SharingStateBadge,
} from "@/components/connections/ConnectionsSection";
import { refocusSection } from "@/components/connections/refocus-section";
import { RowAction } from "@/components/connections/RowAction";
import { isIncomingRequest } from "@/components/connections/tabs";
import { useConfirmDialog, type ConfirmQuestion } from "@/components/connections/useConfirmDialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { a2aPairApprove, a2aPairReject } from "@/gateway/a2aApi";
import { useGateway } from "@/gateway/hooks";
import { useNow } from "@/hooks/useNow";
import {
  attemptsLeftWords,
  directionWords,
  ownPublicationAgent,
  peerName,
  publicationCard,
  publicationName,
  sharedAsWords,
  type A2aPairingRequestRow,
  type A2aPeerRow,
  type A2aPublicationRow,
} from "@/lib/a2a-connections";
import { formatLocalInstant, formatTimeUntil } from "@/lib/duration";
import { useAgentList } from "@/monitors/hooks";

import { SHARING_HINT_CLASS, SHARING_INPUT_CLASS, SHARING_LABEL_CLASS } from "./sharing-page-classes";

/**
 * Requests waiting on a person here: the approve half of pairing.
 *
 * Every fact on a row is one a peer is allowed to know we know -- who is
 * asking, which of our agents, which way the access runs, how long the code
 * lasts and how many tries have been spent. The code itself is on neither side
 * of this list and this installation does not have it in any form: it is a
 * secret the ASKING installation minted (pairing wire 4), it arrives in a
 * message from the other person, and it goes straight from the box to
 * `a2a.pair.approve`, which the runtime refuses to everything except an
 * authenticated person.
 *
 * THE BOX TAKES A LONG PASTED CODE AND CHANGES NOTHING IN IT. Thirty characters
 * in six groups, so it is pasted and not typed, and the box is as wide as the
 * row. Grouping, spaces and capitals are forgiven by the ONE decoder the code
 * has, `normalizeA2aPairingSecret` in the runtime's `a2a/pairing-code.ts`: the
 * page sends exactly what is in the box, because a second decoder here would be
 * a second opinion about what a valid code is.
 *
 * A refusal is shown exactly as the runtime worded it, beside the box and not
 * only in a toast. The page does not read the words to decide anything: Player One is
 * used in every language, and a UI that branched on "expired" would work in one
 * of them (`AGENTS.md`, never gate behaviour on English).
 *
 * Shown only while somebody is waiting; the Requests tab says what it is for
 * when nobody is.
 */
export function IncomingRequestsSection({
  requests,
  peerById,
  publicationById,
  peerHostById,
  onChanged,
}: {
  requests: A2aPairingRequestRow[];
  peerById: Map<string, A2aPeerRow>;
  publicationById: Map<string, A2aPublicationRow>;
  peerHostById: Map<string, string>;
  onChanged: () => Promise<void>;
}) {
  const incoming = useMemo(() => requests.filter(isIncomingRequest), [requests]);
  const { confirm, dialog } = useConfirmDialog();
  const headingId = useId();

  // An answered request leaves the list and takes the focused control with it.
  const answered = async () => {
    await onChanged();
    refocusSection(headingId);
  };

  if (incoming.length === 0) return <>{dialog}</>;

  return (
    <ConnectionsSection
      headingId={headingId}
      title="Pairing requests"
      count={<SectionCount value={incoming.length} label="waiting" />}
      description="Somebody opened a pairing link you sent and asked for the agent. They send you a code in a message: paste it here and approve, or turn the request down. Only you can let them in."
    >
      <ConnectionsList label="Pairing requests waiting for you">
        {incoming.map((row) => (
          <IncomingRequestRow
            key={row.requestId}
            row={row}
            peer={peerById.get(row.granteePeerId)}
            host={peerHostById.get(row.granteePeerId)}
            publication={publicationById.get(row.publicationId)}
            confirm={confirm}
            onChanged={onChanged}
            onAnswered={answered}
          />
        ))}
      </ConnectionsList>
      {dialog}
    </ConnectionsSection>
  );
}

function IncomingRequestRow({
  row,
  peer,
  host,
  publication,
  confirm,
  onChanged,
  onAnswered,
}: {
  row: A2aPairingRequestRow;
  peer: A2aPeerRow | undefined;
  /** Where the asking installation answers, from the reply address in its request. */
  host: string | undefined;
  publication: A2aPublicationRow | undefined;
  confirm: (question: ConfirmQuestion) => Promise<boolean>;
  onChanged: () => Promise<void>;
  onAnswered: () => Promise<void>;
}) {
  const gateway = useGateway();
  const roster = useAgentList();
  const now = useNow(15_000).getTime();
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);

  const remaining = formatTimeUntil(row.expiresAtMs, now);
  const who = peerName(peer, host);
  const what = publicationName(publication, roster);

  const approve = async () => {
    setBusy("approve");
    setRefusal(null);
    try {
      // The box is sent as it stands, empty included: the runtime decides what
      // a wrong code costs, and a local guard here would answer differently.
      await a2aPairApprove(gateway, { requestId: row.requestId, code });
      toast.success(`Approved. ${who} can use ${what}.`);
      setCode("");
      await onAnswered();
    } catch (e) {
      setRefusal(e instanceof Error ? e.message : String(e));
      await onChanged();
    } finally {
      setBusy(null);
    }
  };

  const reject = async () => {
    const go = await confirm({
      title: `Turn down the request from ${who}?`,
      description: "They get no access. They can ask again with the same link.",
      action: "Turn down",
    });
    if (!go) return;
    setBusy("reject");
    try {
      await a2aPairReject(gateway, row.requestId);
      toast.success(`Turned down ${who}.`);
      await onAnswered();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <li
      className="grid gap-5 px-4 py-5 first:rounded-t-xl last:rounded-b-xl sm:px-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,24rem)] lg:gap-8"
      data-a2a-request={row.requestId}
    >
      <div className="min-w-0 space-y-3">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h3 className="min-w-0 break-words text-sm font-semibold text-foreground">{who} wants this agent</h3>
          <SharingStateBadge tone={remaining ? "warning" : "neutral"}>{remaining ? "Waiting for you" : "Code run out"}</SharingStateBadge>
        </div>
        {/* WHAT THEY WILL GET, as the card they were shown when they opened the
            link. The same component the publish preview drew, so an operator
            approving somebody is looking at what that person is looking at.
            The agent they are asking for is OURS, so it wears its own face and
            the name the roster gives it, with the name they were shown beside
            it when that is a different one. */}
        <ShareCard
          card={{ ...publicationCard(publication), displayName: what }}
          agent={ownPublicationAgent(publication, roster)}
          direction="export"
          compact
          className="rounded-lg border-0 bg-muted p-3"
          footnote={sharedAsWords(publication, what)}
        />
        <div className="space-y-1 text-xs text-muted-foreground">
          <p>{directionWords(row.direction).sentence}</p>
          <p title={formatLocalInstant(row.expiresAtMs)}>
            {remaining ? `Their code is good for another ${remaining}` : "Their code has run out"}
            {` · ${attemptsLeftWords(row)}`}
          </p>
          {/* WHAT ELSE APPROVING DOES, said before they press it. A grant lets
              this installation send later messages in those conversations back
              to the other one, and that needs an address the other side gave
              in its signed request. The person is told which address, or that
              there is none and what that costs, because "approve" should not
              quietly also mean "and you may call us". */}
          <p>
            {row.returnOrigin
              ? `Approving also lets this installation send later messages in those conversations back to ${row.returnOrigin}.`
              : "They gave no address to reply to, so this installation will not be able to send them anything after a conversation goes quiet. They can still start one and get answers."}
          </p>
        </div>
      </div>
      <div className="min-w-0 space-y-3 lg:pt-7">
        <div className="space-y-1.5">
          <Label htmlFor={inputId} className={SHARING_LABEL_CLASS}>
            Code they sent you
          </Label>
          <Input
            id={inputId}
            value={code}
            onChange={(event) => setCode(event.target.value)}
            autoComplete="off"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            placeholder="XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX"
            disabled={busy !== null}
            aria-describedby={refusal ? `${hintId} ${errorId}` : hintId}
            aria-invalid={refusal !== null}
            className={`${SHARING_INPUT_CLASS} font-mono`}
          />
          <p id={hintId} className={SHARING_HINT_CLASS}>
            Paste it as it came. Spaces, hyphens and capitals do not matter.
          </p>
        </div>
        {refusal ? (
          <p id={errorId} role="alert" className="text-xs text-destructive">
            {refusal}
          </p>
        ) : null}
        <div className="grid grid-cols-2 gap-2 sm:flex sm:justify-end">
          <RowAction destructive icon={X} busy={busy === "reject"} disabled={busy !== null} onClick={() => void reject()}>
            Turn down
          </RowAction>
          <RowAction primary icon={Check} busy={busy === "approve"} disabled={busy !== null} onClick={() => void approve()}>
            Approve
          </RowAction>
        </div>
      </div>
    </li>
  );
}

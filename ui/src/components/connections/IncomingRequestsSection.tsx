import { useId, useMemo, useState } from "react";
import { Check, Loader2, X } from "lucide-react";
import { toast } from "sonner";

import { ConnectionsEmpty, ConnectionsSection } from "@/components/connections/ConnectionsSection";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { a2aPairApprove, a2aPairReject } from "@/gateway/a2aApi";
import { useGateway } from "@/gateway/hooks";
import { useNow } from "@/hooks/useNow";
import { ShareCard } from "@/components/a2a/ShareCard";
import {
  attemptsLeftWords,
  directionWords,
  peerName,
  publicationCard,
  publicationName,
  shortKeyId,
  type A2aPairingRequestRow,
  type A2aPeerRow,
  type A2aPublicationRow,
} from "@/lib/a2a-connections";
import { formatLocalInstant, formatTimeUntil } from "@/lib/duration";

/**
 * Requests waiting on a person here: the approve half of pairing.
 *
 * Every fact on a row is one a peer is allowed to know we know -- who is
 * asking, which of our agents, which way the access runs, how long the code
 * lasts and how many tries have been spent. The code itself is on neither side
 * of this list; it arrives by voice or message from the other person and goes
 * straight from the box to `a2a.pair.approve`, which the runtime refuses to
 * everything except an authenticated person.
 *
 * A refusal is shown exactly as the runtime worded it, beside the box and not
 * only in a toast. The page does not read the words to decide anything: Easy is
 * used in every language, and a UI that branched on "expired" would work in one
 * of them (`AGENTS.md`, never gate behaviour on English).
 */
export function IncomingRequestsSection({
  requests,
  peerById,
  publicationById,
  onChanged,
}: {
  requests: A2aPairingRequestRow[];
  peerById: Map<string, A2aPeerRow>;
  publicationById: Map<string, A2aPublicationRow>;
  onChanged: () => Promise<void>;
}) {
  const incoming = useMemo(() => requests.filter((row) => !row.holdsCode), [requests]);

  return (
    <ConnectionsSection
      title="Waiting for you"
      description="Someone has asked for access. Check who it is, then enter the code they read out to you."
    >
      {incoming.length === 0 ? (
        <ConnectionsEmpty>Nothing is waiting for you.</ConnectionsEmpty>
      ) : (
        <ul className="space-y-2">
          {incoming.map((row) => (
            <IncomingRequestRow
              key={row.requestId}
              row={row}
              peer={peerById.get(row.granteePeerId)}
              publication={publicationById.get(row.publicationId)}
              onChanged={onChanged}
            />
          ))}
        </ul>
      )}
    </ConnectionsSection>
  );
}

function IncomingRequestRow({
  row,
  peer,
  publication,
  onChanged,
}: {
  row: A2aPairingRequestRow;
  peer: A2aPeerRow | undefined;
  publication: A2aPublicationRow | undefined;
  onChanged: () => Promise<void>;
}) {
  const gateway = useGateway();
  const now = useNow(15_000).getTime();
  const inputId = useId();
  const errorId = useId();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);

  const remaining = formatTimeUntil(row.expiresAtMs, now);
  const who = peerName(peer, row.granteePeerId);
  const what = publicationName(publication, row.publicationId);

  const approve = async () => {
    setBusy("approve");
    setRefusal(null);
    try {
      // The box is sent as it stands, empty included: the runtime decides what
      // a wrong code costs, and a local guard here would answer differently.
      await a2aPairApprove(gateway, { requestId: row.requestId, code });
      toast.success(`Approved. ${who} can use ${what}.`);
      setCode("");
      await onChanged();
    } catch (e) {
      setRefusal(e instanceof Error ? e.message : String(e));
      await onChanged();
    } finally {
      setBusy(null);
    }
  };

  const reject = async () => {
    if (!window.confirm(`Turn down the request from ${who}?\n\nThey can ask again.`)) return;
    setBusy("reject");
    try {
      await a2aPairReject(gateway, row.requestId);
      toast.success(`Turned down ${who}.`);
      await onChanged();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <li
      className="rounded-lg border border-border border-l-4 border-l-amber-400 bg-card p-3 dark:border-l-amber-500"
      data-a2a-request={row.requestId}
    >
      <p className="text-sm font-medium text-foreground">{who} wants this agent</p>
      {/* WHAT THEY WILL GET, as the card they were shown when they opened the
          link. The same component the publish preview drew, so an operator
          approving somebody is looking at what that person is looking at. */}
      <ShareCard card={publicationCard(publication)} direction="export" compact className="mt-1.5" />
      <p className="mt-1.5 text-[11px] text-muted-foreground">
        {peer ? `${shortKeyId(peer.keyId)} · ` : ""}
        {directionWords(row.direction).sentence}
      </p>
      <p className="text-[11px] text-muted-foreground" title={formatLocalInstant(row.expiresAtMs)}>
        {remaining ? `Their code is good for another ${remaining}` : "Their code has run out"}
        {` · ${attemptsLeftWords(row)}`}
      </p>
      {/* WHAT ELSE APPROVING DOES, said before they press it. A grant lets this
          installation send later messages in those conversations back to the
          other one, and that needs an address the other side gave in its signed
          request. The person is told which address, or that there is none and
          what that costs, because "approve" should not quietly also mean
          "and you may call us". */}
      <p className="text-[11px] text-muted-foreground">
        {row.returnOrigin
          ? `Approving also lets this installation send later messages in those conversations back to ${row.returnOrigin}.`
          : "They gave no address to reply to, so this installation will not be able to send them anything after a conversation goes quiet. They can still start one and get answers."}
      </p>
      <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
        <label htmlFor={inputId} className="text-xs text-muted-foreground sm:sr-only">
          Code they read out
        </label>
        <Input
          id={inputId}
          value={code}
          onChange={(event) => setCode(event.target.value)}
          placeholder="Code they read out"
          autoComplete="off"
          spellCheck={false}
          disabled={busy !== null}
          aria-describedby={refusal ? errorId : undefined}
          aria-invalid={refusal !== null}
          className="h-11 font-mono text-sm tracking-widest sm:h-8 sm:w-56"
        />
        <Button
          size="sm"
          className="h-11 text-xs sm:h-8"
          disabled={busy !== null}
          onClick={() => void approve()}
        >
          {busy === "approve" ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Check aria-hidden="true" />}
          Approve
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="h-11 border-destructive/40 text-xs text-destructive hover:bg-destructive/5 hover:text-destructive sm:h-8"
          disabled={busy !== null}
          onClick={() => void reject()}
        >
          {busy === "reject" ? <Loader2 className="animate-spin" aria-hidden="true" /> : <X aria-hidden="true" />}
          Turn down
        </Button>
      </div>
      {refusal ? (
        <p id={errorId} role="alert" className="mt-2 text-xs text-destructive">
          {refusal}
        </p>
      ) : null}
    </li>
  );
}

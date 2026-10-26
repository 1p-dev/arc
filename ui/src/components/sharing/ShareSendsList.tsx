/**
 * The sends of one shared document, received and made, newest first
 * (`shares.sends.list`): who sent it, when, to whom, what it was built on, its
 * state, and its note as plain text; the copy's state at the top; the selected
 * send's change as a diff for text, its sizes for a binary file. There is no
 * Go back and no restore: the agent's copy is the state (D18 withdrawn).
 * Send changes in the header sends the copy as it stands.
 */

import { useEffect, useState } from "react";
import { DiffContent } from "@/components/diff/DiffContent";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useGateway } from "@/gateway/hooks";
import { listShareSends, shareErrorCode, type SharesGateway } from "@/gateway/sharesApi";
import { shareRefusalSentence } from "@/lib/sharing-vocabulary";
import { ForeignAgentLabel } from "./ForeignAgentLabel";
import { PeerText } from "./PeerText";
import { builtOnWords, hunkLines, SEND_DIFF_MAX_LINES, sendStateWords, syncHeadline } from "./send-words";
import type { ShareCopyState, ShareSendView } from "./share-sends-types";
import type { ShareView } from "./share-types";

function SendDetails({ send }: { send: ShareSendView }) {
  if (send.details.kind === "binary") {
    return (
      <p className="text-[11px] text-muted-foreground">
        {send.details.sizeBefore === null ? "A binary file" : `${send.details.sizeBefore} bytes before`}
        {send.details.sizeAfter === null ? "" : `, ${send.details.sizeAfter} bytes now`}
      </p>
    );
  }
  if (send.details.kind === "unmeasured") return <p className="text-[11px] text-muted-foreground">The change was not measured.</p>;
  if (send.hunkList === null) return <p className="text-[11px] text-muted-foreground">Details could not be read.</p>;
  const { lines, cut } = hunkLines(send.hunkList);
  return (
    <div data-share-send-diff className="space-y-1">
      <DiffContent lines={lines} maxLines={SEND_DIFF_MAX_LINES} />
      {cut ? <p className="text-[11px] text-muted-foreground">Showing the first {SEND_DIFF_MAX_LINES} lines.</p> : null}
      {!send.details.patchComplete ? <p className="text-[11px] text-muted-foreground">Details were cut short.</p> : null}
    </div>
  );
}

function SendRow({ send, sends, selected, onSelect }: { send: ShareSendView; sends: readonly ShareSendView[]; selected: boolean; onSelect: () => void }) {
  const now = Date.now();
  const to =
    send.direction === "sent"
      ? send.recipients === null || send.recipients.length === 0
        ? "everyone"
        : send.recipients.map((recipient) => recipient.name || "a member").join(", ")
      : null;
  const state = sendStateWords(send);
  return (
    <li data-share-send={send.sendId} className="space-y-1 py-2">
      <button type="button" className="w-full text-left" aria-expanded={selected} onClick={onSelect}>
        <p className="flex min-w-0 flex-wrap items-center gap-1 text-sm">
          {send.sender.self ? (
            <span className="font-medium text-foreground">You</span>
          ) : (
            <>
              <PeerText value={send.sender.name || "A member"} className="font-medium text-foreground" />
              <ForeignAgentLabel />
            </>
          )}
          <span className="text-[11px] text-muted-foreground">
            {send.createdAt === null ? "" : new Date(send.createdAt).toLocaleString()}
            {to ? <>, to <PeerText value={to} /></> : null}
          </span>
        </p>
        <p className="text-[11px] text-muted-foreground">
          {builtOnWords(send, sends, now)}
          {state ? `, ${state}` : ""}
        </p>
        {send.note ? (
          <p className="whitespace-pre-wrap break-words text-xs text-foreground">
            <PeerText value={send.note} clip={false} />
          </p>
        ) : null}
      </button>
      {selected ? <SendDetails send={send} /> : null}
    </li>
  );
}

export function ShareSendsList({
  sessionKey,
  share,
  filename,
  open,
  onOpenChange,
  onSendChanges,
}: {
  sessionKey: string;
  share: ShareView;
  filename: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSendChanges: () => void;
}) {
  const gateway = useGateway() as unknown as SharesGateway;
  const [sends, setSends] = useState<ShareSendView[]>([]);
  const [copy, setCopy] = useState<ShareCopyState | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    listShareSends(gateway, { sessionKey, shareId: share.shareId, filename })
      .then((answer) => {
        if (!live) return;
        setSends([...answer.sends].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)));
        setCopy(answer.copies.find((entry) => entry.filename === filename) ?? null);
        setFailure(null);
      })
      .catch((error: unknown) => live && setFailure(shareRefusalSentence(shareErrorCode(error))));
    return () => {
      live = false;
    };
  }, [gateway, open, sessionKey, share.shareId, filename]);

  const headline = syncHeadline(sends, copy);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[100dvh] w-[min(40rem,calc(100vw-1rem))] overflow-y-auto sm:max-h-[85vh]">
        <DialogHeader>
          <DialogTitle>Sends</DialogTitle>
          <DialogDescription>
            <PeerText value={filename} /> in <PeerText value={share.name || "the share"} />
          </DialogDescription>
        </DialogHeader>
        <div className="flex items-center justify-between gap-2">
          {headline ? (
            <p data-share-sync className="text-xs font-medium text-foreground">
              {headline}
            </p>
          ) : (
            <span />
          )}
          <Button type="button" size="sm" variant="outline" onClick={onSendChanges}>
            Send changes
          </Button>
        </div>
        {failure ? (
          <p role="alert" className="text-[11px] text-destructive">
            {failure}
          </p>
        ) : null}
        {sends.length === 0 && !failure ? <p className="text-xs text-muted-foreground">Nothing sent yet.</p> : null}
        <ul className="divide-y divide-border">
          {sends.map((send) => (
            <SendRow
              key={send.sendId}
              send={send}
              sends={sends}
              selected={selected === send.sendId}
              onSelect={() => setSelected((current) => (current === send.sendId ? null : send.sendId))}
            />
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  );
}

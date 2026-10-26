/**
 * Send changes (D19): the file as it is now, with a note, to everyone in the
 * share or to chosen members. The note is required and capped at the runtime's
 * note cap, measured in UTF-8 bytes before anything is sent (A42). Recipients
 * are roster participant ids only. Each recipient's outcome is worded by the
 * page from its enum and reason, never from the runtime's text.
 */

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { sendShareChanges } from "@/gateway/sharesApi";
import { SHARE_NOTE_MAX_BYTES, utf8ByteLength } from "@/lib/sharing-vocabulary";
import { PeerText } from "./PeerText";
import { sendOutcomeWords } from "./send-words";
import type { ShareView } from "./share-types";
import { useShareAction } from "./useShareAction";

export function SendChangesDialog({
  sessionKey,
  share,
  filename,
  open,
  onOpenChange,
}: {
  sessionKey: string;
  share: ShareView;
  filename: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const action = useShareAction(sessionKey);
  const [note, setNote] = useState("");
  const [everyone, setEveryone] = useState(true);
  const [chosen, setChosen] = useState<string[]>([]);
  const others = share.members.filter((member) => !member.isSelf);
  const bytes = utf8ByteLength(note);
  const tooLong = bytes > SHARE_NOTE_MAX_BYTES;
  const canSend = note.trim().length > 0 && !tooLong && (everyone || chosen.length > 0) && !action.busy;

  const send = async () => {
    if (!canSend) return;
    const to = everyone ? "all" : others.filter((member) => chosen.includes(member.participantId)).map((m) => m.participantId);
    const answer = await action.run((gw) => sendShareChanges(gw, { sessionKey, shareId: share.shareId, filename, note, to }));
    if (!answer) return;
    const names = new Map(others.map((member) => [member.participantId, member.displayName]));
    const lines = answer.recipients.map((outcome) => `${names.get(outcome.participantId) ?? "A member"}: ${sendOutcomeWords(outcome)}`);
    toast.success(`Sent ${filename}`, lines.length > 0 ? { description: lines.join("\n") } : undefined);
    setNote("");
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !action.busy && onOpenChange(next)}>
      <DialogContent className="w-[min(30rem,calc(100vw-1rem))]">
        <DialogHeader>
          <DialogTitle>Send changes</DialogTitle>
          <DialogDescription>
            <PeerText value={filename} /> as it is now, to <PeerText value={share.name || "the share"} />.
          </DialogDescription>
        </DialogHeader>
        <label className="block space-y-1 text-xs">
          <span className="font-medium text-foreground">Note</span>
          <Textarea aria-label="Note" value={note} rows={3} onChange={(event) => setNote(event.target.value)} />
          {tooLong ? (
            <span role="alert" className="text-[11px] text-destructive">
              The note is longer than {SHARE_NOTE_MAX_BYTES / 1024} KiB.
            </span>
          ) : null}
        </label>
        <fieldset className="space-y-1.5 text-xs">
          <legend className="font-medium text-foreground">To</legend>
          <label className="flex items-center gap-2">
            <Checkbox checked={everyone} onCheckedChange={(next) => setEveryone(next === true)} aria-label="Everyone" />
            Everyone
          </label>
          {everyone
            ? null
            : others.map((member) => (
                <label key={member.participantId} className="flex items-center gap-2">
                  <Checkbox
                    aria-label={member.displayName}
                    checked={chosen.includes(member.participantId)}
                    onCheckedChange={(next) =>
                      setChosen((list) =>
                        next === true ? [...list, member.participantId] : list.filter((id) => id !== member.participantId),
                      )
                    }
                  />
                  <PeerText value={member.displayName} />
                </label>
              ))}
        </fieldset>
        {action.failure ? (
          <p role="alert" className="text-[11px] text-destructive">
            {action.failure.sentence}
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={action.busy} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="button" disabled={!canSend} onClick={() => void send()}>
            Send
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

import { useId, useMemo, useRef, useState } from "react";
import { Pencil, ShieldCheck, ShieldOff } from "lucide-react";
import { toast } from "sonner";

import { ConnectionsEmpty, ConnectionsSection } from "@/components/connections/ConnectionsSection";
import { RowAction } from "@/components/connections/RowAction";
import { useConfirmDialog } from "@/components/connections/useConfirmDialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { a2aGrantRevoke, a2aPeerRename } from "@/gateway/a2aApi";
import { useGateway } from "@/gateway/hooks";
import {
  A2A_PEER_LABEL_MAX_CHARS,
  counterpartPeerId,
  grantStateWords,
  peerName,
  publicationName,
  shortKeyId,
  type A2aGrantDirection,
  type A2aGrantRow,
  type A2aPeerRow,
  type A2aPublicationRow,
} from "@/lib/a2a-connections";
import { cn } from "@/lib/utils";

/** The words for each direction: one owner, so the heading, its line and the empty state agree. */
const WORDS: Record<
  A2aGrantDirection,
  { title: string; description: string; empty: string; next: string }
> = {
  export: {
    title: "Who has access",
    description: "Every installation you have approved for one of your agents. Ending one leaves any access they have given you alone.",
    empty: "Nobody has access to your agents yet",
    next: "Send somebody a link from above. Once they ask and you approve them, they are listed here.",
  },
  import: {
    title: "Access you have been given",
    description: "Every approval another installation has given you. Ending one leaves any access you have given them alone.",
    empty: "No other installation has approved you yet",
    next: "Paste a link above and ask. Once they approve you, the approval is listed here.",
  },
};

/**
 * Every approved connection, live or ended, with the one control that ends one.
 *
 * Ended rows stay. A grant is the record of a decision two people made, and a
 * list that quietly drops the revoked ones cannot answer "did I already turn
 * this off" (`docs/access.md`: a registration stays visible with its state).
 *
 * Revoking is narrow and the confirmation says so: it ends this one grant, it
 * does not touch the opposite-direction grant of a pair, and it cannot recall
 * anything the other side already has.
 *
 * ONE DIRECTION PER BLOCK. The page is split into what this installation lets
 * out and what it has been given, and a grant belongs to exactly one of those,
 * so each tab draws this block for its own direction. A mixed list made the
 * person read "which way does this one run" off every row.
 */
export function GrantsSection({
  direction,
  grants,
  peerById,
  publicationById,
  peerHostById,
  onChanged,
}: {
  direction: A2aGrantDirection;
  grants: A2aGrantRow[];
  peerById: Map<string, A2aPeerRow>;
  publicationById: Map<string, A2aPublicationRow>;
  peerHostById: Map<string, string>;
  onChanged: () => Promise<void>;
}) {
  const gateway = useGateway();
  const heading = useRef<HTMLHeadingElement>(null);
  const { confirm, dialog } = useConfirmDialog();
  const [busyId, setBusyId] = useState<string | null>(null);
  // The one row whose connection name is being edited. Keyed on the grant
  // because one installation can sit on several rows, and the box opens on the
  // row that was clicked.
  const [renamingId, setRenamingId] = useState<string | null>(null);

  const rows = useMemo(
    () =>
      grants
        .filter((row) => row.direction === direction)
        .sort((a, b) => {
          if (a.state === "revoked" && b.state !== "revoked") return 1;
          if (b.state === "revoked" && a.state !== "revoked") return -1;
          return b.createdAtMs - a.createdAtMs;
        }),
    [grants, direction],
  );

  // The OTHER installation, which for access we were given is the agent's host
  // and not the row's grantee (that is us).
  const otherSide = (row: A2aGrantRow) => {
    const peerId = counterpartPeerId(row, publicationById.get(row.publicationId));
    const peer = peerById.get(peerId);
    return { peer, name: peerName(peer, peerId, peerHostById.get(peerId)) };
  };

  const revoke = async (row: A2aGrantRow) => {
    const who = otherSide(row).name;
    const what = publicationName(publicationById.get(row.publicationId), row.publicationId);
    const go = await confirm({
      title: row.direction === "export" ? `End ${who}'s access to ${what}?` : `End your access to ${what} on ${who}?`,
      description: "This ends only this one connection. Anything already sent stays where it went.",
      action: "End access",
    });
    if (!go) return;
    setBusyId(row.grantId);
    try {
      await a2aGrantRevoke(gateway, row.grantId);
      toast.success("Access ended.");
      await onChanged();
      // The row stays, marked Ended, but its control is gone.
      heading.current?.focus();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  // The name is the peer's, so every row for that installation changes with it.
  // Null clears it, and the row goes back to the installation's address.
  const rename = async (row: A2aGrantRow, peer: A2aPeerRow, label: string | null) => {
    setBusyId(row.grantId);
    try {
      await a2aPeerRename(gateway, peer.peerId, label);
      toast.success(label?.trim() ? "Renamed." : "Name cleared.");
      setRenamingId(null);
      await onChanged();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <ConnectionsSection title={WORDS[direction].title} description={WORDS[direction].description} headingRef={heading}>
      {rows.length === 0 ? (
        <ConnectionsEmpty icon={ShieldCheck} title={WORDS[direction].empty}>
          {WORDS[direction].next}
        </ConnectionsEmpty>
      ) : (
        <ul className="space-y-2">
          {rows.map((row) => {
            const { peer, name } = otherSide(row);
            const ended = row.state === "revoked";
            return (
              <li
                key={row.grantId}
                className={cn(
                  "flex flex-wrap items-start gap-2 rounded-lg border border-border p-3",
                  ended ? "bg-muted/30" : "bg-card",
                )}
                data-a2a-grant={row.grantId}
              >
                <div className="min-w-0 flex-1">
                  <p className={cn("truncate text-sm font-medium", ended ? "text-muted-foreground" : "text-foreground")}>
                    {publicationName(publicationById.get(row.publicationId), row.publicationId)}
                  </p>
                  <p className="truncate text-[11px] text-muted-foreground">
                    {name}
                    {peer ? ` · ${shortKeyId(peer.keyId)}` : ""}
                  </p>
                  {/* The state only. Which way it runs is the heading's to say,
                      now that a block holds one direction. */}
                  <p className="text-[11px] text-muted-foreground" data-a2a-grant-state={row.state}>
                    {grantStateWords(row.state)}
                  </p>
                </div>
                {/* Only for a real connection: an open link's grantee is not a peer
                    and has no name to give. Offered on ended rows too, because the
                    name is the installation's and outlives any one approval. */}
                {peer && !peer.isSelf ? (
                  <RowAction
                    icon={Pencil}
                    disabled={busyId === row.grantId}
                    onClick={() => setRenamingId((open) => (open === row.grantId ? null : row.grantId))}
                    aria-expanded={renamingId === row.grantId}
                  >
                    Rename
                  </RowAction>
                ) : null}
                {ended ? null : (
                  <RowAction
                    destructive
                    icon={ShieldOff}
                    busy={busyId === row.grantId}
                    disabled={busyId === row.grantId}
                    onClick={() => void revoke(row)}
                  >
                    End access
                  </RowAction>
                )}
                {peer && renamingId === row.grantId ? (
                  <RenameConnection
                    current={peer.label}
                    fallback={peerName(undefined, peer.peerId, peerHostById.get(peer.peerId))}
                    busy={busyId === row.grantId}
                    onSave={(label) => void rename(row, peer, label)}
                    onCancel={() => setRenamingId(null)}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {dialog}
    </ConnectionsSection>
  );
}

/**
 * This installation's own name for a connection, typed in place.
 *
 * The name stays here: the other side never sees it. Saving an empty box and
 * **Clear name** both clear it, and the row then names the installation by its
 * address again, which the box says as its placeholder before anything is
 * clicked.
 */
function RenameConnection({
  current,
  fallback,
  busy,
  onSave,
  onCancel,
}: {
  current: string | undefined;
  /** What the row will say with no name: its address, or the start of its key. */
  fallback: string;
  busy: boolean;
  onSave: (label: string | null) => void;
  onCancel: () => void;
}) {
  const inputId = useId();
  const hintId = useId();
  const [value, setValue] = useState(current ?? "");
  const save = () => onSave(value.trim() ? value.trim() : null);

  return (
    <div className="basis-full space-y-2 rounded-lg border border-border bg-muted/30 p-3">
      <div className="space-y-1">
        <Label htmlFor={inputId} className="text-xs font-medium text-foreground">
          Your name for them
        </Label>
        <Input
          id={inputId}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              save();
            } else if (event.key === "Escape") {
              event.preventDefault();
              onCancel();
            }
          }}
          maxLength={A2A_PEER_LABEL_MAX_CHARS}
          placeholder={fallback}
          autoComplete="off"
          aria-describedby={hintId}
          disabled={busy}
          autoFocus
          className="h-11 w-full text-xs sm:h-8"
        />
        <p id={hintId} className="text-[11px] text-muted-foreground">
          Only you see this name. They are not told.
        </p>
      </div>
      <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
        <RowAction disabled={busy} onClick={onCancel}>
          Cancel
        </RowAction>
        {current ? (
          <RowAction disabled={busy} onClick={() => onSave(null)}>
            Clear name
          </RowAction>
        ) : null}
        <RowAction primary busy={busy} disabled={busy} onClick={save}>
          Save
        </RowAction>
      </div>
    </div>
  );
}

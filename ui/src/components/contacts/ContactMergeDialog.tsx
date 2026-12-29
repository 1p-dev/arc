import { useEffect, useState } from "react";

import { ContactFace } from "@/components/contacts/ContactFace";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { GatewayClient } from "@/gateway/client";
import { contactsListPage, contactsMerge } from "@/gateway/contactsApi";
import { agentCardAgentId } from "@/lib/agentCard";
import type { UiContact } from "@/lib/remoteContacts";

/** The contact being merged away, as the editor holds it. */
export type MergeSource = {
  id: string;
  listId: string;
  displayName: string;
  handle?: string | null;
  description?: string | null;
  metadata: Record<string, unknown> | null;
  tags: string[];
  channels: Array<{ id: string }>;
};

type Candidate = UiContact & { operatorCard?: boolean };

const SEARCH_LIMIT = 20;
const SEARCH_DELAY_MS = 200;

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * "Merge into…" on the contact editor: pick the contact this one is the same
 * person as, see what moves, confirm (`contacts.merge`).
 *
 * The picker searches one list at a time by name, tag or exact handle (the
 * handle a chat label shows), starting with this contact's own list. The
 * operator's own card and an agent's own card are never offered: the runtime
 * refuses either, in both directions.
 * The confirmation says what moves and that it cannot be undone; the runtime's
 * refusal (the other contact already holds an address, the notes would be too
 * long) is shown as given.
 */
export function ContactMergeDialog({
  open,
  source,
  lists,
  gateway,
  onClose,
  onMerged,
}: {
  open: boolean;
  source: MergeSource;
  lists: Array<{ id: string; name: string }>;
  gateway: GatewayClient;
  onClose: () => void;
  onMerged: (target: UiContact) => void;
}) {
  const [listId, setListId] = useState(source.listId);
  const [query, setQuery] = useState("");
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [searching, setSearching] = useState(false);
  const [target, setTarget] = useState<Candidate | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setListId(source.listId);
    setQuery("");
    setTarget(null);
    setError(null);
  }, [open, source.id, source.listId]);

  useEffect(() => {
    if (!open || target) return;
    let current = true;
    setSearching(true);
    const timer = setTimeout(() => {
      contactsListPage(gateway, { listId, query: query.trim() || undefined, limit: SEARCH_LIMIT, offset: 0 })
        .then((page) => {
          if (!current) return;
          setCandidates(
            page.contacts.filter(
              (row) => row.id !== source.id && !(row as Candidate).operatorCard && !agentCardAgentId(row),
            ),
          );
          setError(null);
        })
        .catch((e) => {
          if (current) setError(e instanceof Error ? e.message : String(e));
        })
        .finally(() => {
          if (current) setSearching(false);
        });
    }, SEARCH_DELAY_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [gateway, listId, open, query, source.id, target]);

  const notes = typeof source.metadata?.notes === "string" && source.metadata.notes.trim() !== "";
  const moves = [
    plural(source.channels.length, "channel", "channels"),
    plural(source.tags.length, "tag", "tags"),
    ...(notes || source.description ? ["the notes and description"] : []),
  ];

  const merge = async () => {
    if (!target) return;
    setBusy(true);
    setError(null);
    try {
      onMerged(await contactsMerge(gateway, source.id, target.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <DialogContent>
        {target ? (
          <>
            <DialogHeader>
              <DialogTitle>Merge {source.displayName} into {target.displayName}?</DialogTitle>
              <DialogDescription>
                Moves {moves.join(", ")} to {target.displayName}. {source.displayName} leaves your lists, and chats
                and agents that name {source.handle ? source.handle : "them"} reach {target.displayName} instead. This
                cannot be undone.
              </DialogDescription>
            </DialogHeader>
            {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
            <DialogFooter>
              <Button variant="outline" onClick={() => setTarget(null)} disabled={busy}>Back</Button>
              <Button variant="destructive" onClick={merge} disabled={busy}>
                {busy ? "Merging…" : "Merge"}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Merge {source.displayName} into…</DialogTitle>
              <DialogDescription>
                Choose the contact this is the same person or agent as. Merge only when you know they are, never
                because the names match.
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor="contact-merge-list">List</Label>
                <Select value={listId} onValueChange={setListId}>
                  <SelectTrigger id="contact-merge-list" aria-label="List">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {lists.map((list) => (
                      <SelectItem key={list.id} value={list.id}>{list.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="contact-merge-search">Search</Label>
                <Input
                  id="contact-merge-search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Name, tag or handle (c-7kq2)"
                  autoComplete="off"
                />
              </div>
              <ul className="max-h-72 overflow-y-auto border-y border-[hsl(var(--divider))] divide-y divide-[hsl(var(--divider))]" aria-label="Contacts to merge into" aria-busy={searching}>
                {candidates.length === 0 ? (
                  <li className="px-3 py-2 text-xs text-muted-foreground">
                    {searching ? "Searching…" : "No other contact matches."}
                  </li>
                ) : candidates.map((row) => (
                  <li key={row.id}>
                    <button
                      type="button"
                      onClick={() => setTarget(row)}
                      className="flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-muted focus-visible:outline-offset-[-2px]"
                      data-merge-candidate={row.id}
                    >
                      <ContactFace contact={row} className="h-7 w-7 shrink-0 rounded-full object-cover" />
                      <span className="min-w-0 flex-1 truncate text-sm">{row.displayName}</span>
                      {row.handle ? <span className="font-mono text-[11px] text-muted-foreground" translate="no">{row.handle}</span> : null}
                    </button>
                  </li>
                ))}
              </ul>
              {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={onClose}>Cancel</Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

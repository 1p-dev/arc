import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { BadgeCheck, ChevronLeft, ChevronRight, Copy, ExternalLink, Loader2, Pencil, Users } from "lucide-react";
import { toast } from "sonner";

import { ConnectionsEmpty, ConnectionsSection } from "@/components/connections/ConnectionsSection";
import { RowAction } from "@/components/connections/RowAction";
import { Input } from "@/components/ui/input";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { contactsListPage, contactsRename } from "@/gateway/contactsApi";
import { useGateway } from "@/gateway/hooks";
import { peerName, type A2aPeerRow, type A2aPublicationRow } from "@/lib/a2a-connections";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { copyText } from "@/lib/copy-text";
import { isLocalAvatarRef } from "@/lib/localAvatarRef";
import {
  A2A_CONTACT_CHANNEL,
  CONNECTIONS_CONTACT_LIST_ID,
  OPEN_LINK_CONTACT_CHANNEL,
  contactHandle,
  contactPagePath,
  hasVerifiedChannel,
  peerConnectionFilter,
  publicLinkConnectionFilter,
  readContactConnection,
  type ContactConnectionFilter,
  type UiContact,
} from "@/lib/remoteContacts";

/** Rows per page. One `contacts.list` call per page, which also answers the total. */
export const PEOPLE_PAGE_SIZE = 25;

type KindFilter = "all" | "agent" | "person";
type VerifiedFilter = "all" | "verified" | "unverified";
type SortOrder = "name" | "updated";

/** The connection select's values: nothing, a whole channel, or one connection by id. */
const ANY_CONNECTION = "";
const ALL_INSTALLATIONS = `${A2A_CONTACT_CHANNEL}:*`;
const ALL_PUBLIC_LINKS = `${OPEN_LINK_CONTACT_CHANNEL}:*`;

function connectionFilterFor(
  value: string,
  peerById: Map<string, A2aPeerRow>,
): ContactConnectionFilter | undefined {
  if (value === ALL_INSTALLATIONS) return { channel: A2A_CONTACT_CHANNEL };
  if (value === ALL_PUBLIC_LINKS) return { channel: OPEN_LINK_CONTACT_CHANNEL };
  if (value.startsWith("peer:")) {
    // A speaker's address starts with the KEY id, which is what the runtime
    // authenticated; the peer id is only this installation's row for it.
    const peer = peerById.get(value.slice("peer:".length));
    return peer ? peerConnectionFilter(peer.keyId) : undefined;
  }
  if (value.startsWith("publication:")) return publicLinkConnectionFilter(value.slice("publication:".length));
  return undefined;
}

const SELECT_CLASS =
  "h-11 min-w-0 rounded-full border border-border bg-card px-3 text-xs focus:outline-none focus:ring-1 focus:ring-ring sm:h-8";

/**
 * People & agents: everybody who has reached one of this installation's agents
 * from outside, as the contacts the runtime filed them under.
 *
 * THE CONTACTS LIST, NOT A SECOND DIRECTORY. The rows are the `Connections`
 * contact list, read with the Contacts page's own call and paging, so a rename
 * here is a rename there and in every chat that draws the name
 * (`planning/a2a-agent-sharing/contacts-for-remote-parties.md`). This tab does
 * the one thing an operator does most, naming somebody; everything else about a
 * contact (tags, channels, verifying) opens it on the Contacts page.
 *
 * ONE CALL PER PAGE. The runtime answers a page and the number of matches in
 * the same call, and each row is drawn from what that call and the page's own
 * connection lists already hold: the face is the contact's picture, else the
 * anonymous person for a person and a face generated from the contact id for
 * an agent; the connection is named from the loaded peers and publications. No
 * per-row read.
 *
 * LAST CHANGED, NOT LAST SEEN. The directory keeps no last-seen time: a
 * speaker's later messages read it and write nothing. The sort says what it is.
 */
export function PeopleSection({
  peerById,
  publicationById,
  peerHostById,
}: {
  peerById: Map<string, A2aPeerRow>;
  publicationById: Map<string, A2aPublicationRow>;
  peerHostById: Map<string, string>;
}) {
  const gateway = useGateway();
  const { query } = useHeaderSearch();
  const [kind, setKind] = useState<KindFilter>("all");
  const [connection, setConnection] = useState(ANY_CONNECTION);
  const [verified, setVerified] = useState<VerifiedFilter>("all");
  const [sort, setSort] = useState<SortOrder>("name");

  // The page belongs to the filters it was turned under: a new filter or search
  // starts at the first page without a second read for the page it left.
  const filterKey = [query.trim(), kind, connection, verified, sort].join("\u0000");
  const [paging, setPaging] = useState({ key: filterKey, page: 0 });
  const page = paging.key === filterKey ? paging.page : 0;
  const goToPage = (next: number) => setPaging({ key: filterKey, page: next });

  const [rows, setRows] = useState<UiContact[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestSeq = useRef(0);

  // As two strings, so the connection lists being read again (they poll) is
  // never a reason to read the page again.
  const connectionFilter = connectionFilterFor(connection, peerById);
  const filterChannel = connectionFilter?.channel;
  const filterPrefix = connectionFilter?.channelAddressPrefix;

  useEffect(() => {
    const seq = ++requestSeq.current;
    setLoading(true);
    contactsListPage(gateway, {
      listId: CONNECTIONS_CONTACT_LIST_ID,
      query: query.trim() || undefined,
      isAgent: kind === "all" ? undefined : kind === "agent",
      connection: filterChannel ? { channel: filterChannel, channelAddressPrefix: filterPrefix } : undefined,
      verified: verified === "all" ? undefined : verified === "verified",
      sort,
      limit: PEOPLE_PAGE_SIZE,
      offset: page * PEOPLE_PAGE_SIZE,
    })
      .then((result) => {
        if (seq !== requestSeq.current) return;
        setRows(result.contacts);
        setTotal(result.total);
        setError(null);
      })
      .catch((e: unknown) => {
        if (seq !== requestSeq.current) return;
        setRows([]);
        setTotal(0);
        setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (seq === requestSeq.current) setLoading(false);
      });
  }, [gateway, query, kind, filterChannel, filterPrefix, verified, sort, page]);

  // A connection this installation has, by what it calls it; public links by
  // the name on their card. Only connections that can have spoken here.
  const peerOptions = useMemo(
    () =>
      [...peerById.values()]
        .filter((peer) => !peer.isSelf)
        .map((peer) => ({ value: `peer:${peer.peerId}`, label: peerName(peer, peer.peerId, peerHostById.get(peer.peerId)) }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [peerById, peerHostById],
  );
  const publicationOptions = useMemo(
    () =>
      [...publicationById.values()]
        .filter((publication) => publication.isLocal)
        .map((publication) => ({
          value: `publication:${publication.publicationId}`,
          label: publication.displayName ?? publication.hostAgentId,
        }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [publicationById],
  );

  const connectionName = (contact: UiContact): string | undefined => {
    const recorded = readContactConnection(contact.metadata);
    if (!recorded) return undefined;
    if (recorded.channel === A2A_CONTACT_CHANNEL) {
      const peer = peerById.get(recorded.peerId);
      return peer ? peerName(peer, recorded.peerId, peerHostById.get(recorded.peerId)) : recorded.name;
    }
    return publicationById.get(recorded.publicationId)?.displayName ?? recorded.name;
  };

  const replaceRow = (next: UiContact) => setRows((current) => current.map((row) => (row.id === next.id ? next : row)));

  const filtered = query.trim() !== "" || kind !== "all" || connection !== ANY_CONNECTION || verified !== "all";
  const first = total === 0 ? 0 : page * PEOPLE_PAGE_SIZE + 1;
  const last = Math.min(total, (page + 1) * PEOPLE_PAGE_SIZE);

  return (
    <ConnectionsSection title="People & agents" headingHidden>
      <div className="flex flex-wrap items-center gap-2" data-people-filters="true">
        <select
          aria-label="Agents or people"
          value={kind}
          onChange={(event) => setKind(event.target.value as KindFilter)}
          className={SELECT_CLASS}
        >
          <option value="all">Agents and people</option>
          <option value="agent">Agents</option>
          <option value="person">People</option>
        </select>
        <select
          aria-label="Connection"
          value={connection}
          onChange={(event) => setConnection(event.target.value)}
          className={SELECT_CLASS}
        >
          <option value={ANY_CONNECTION}>Every connection</option>
          <option value={ALL_INSTALLATIONS}>Connected installations</option>
          {peerOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
          <option value={ALL_PUBLIC_LINKS}>Public links</option>
          {publicationOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <select
          aria-label="Verified"
          value={verified}
          onChange={(event) => setVerified(event.target.value as VerifiedFilter)}
          className={SELECT_CLASS}
        >
          <option value="all">Verified or not</option>
          <option value="verified">Verified</option>
          <option value="unverified">Not verified</option>
        </select>
        <select
          aria-label="Sort"
          value={sort}
          onChange={(event) => setSort(event.target.value as SortOrder)}
          className={SELECT_CLASS}
        >
          <option value="name">By name</option>
          <option value="updated">Last changed</option>
        </select>
      </div>

      {error ? (
        <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          {error}
        </div>
      ) : null}

      {loading && rows.length === 0 ? (
        <div role="status" className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          Loading people and agents…
        </div>
      ) : rows.length === 0 && !error ? (
        <ConnectionsEmpty
          icon={Users}
          title={filtered ? "Nobody matches these filters" : "Nobody has reached your agents from outside yet"}
        />
      ) : (
        <ul className="space-y-2" aria-busy={loading}>
          {rows.map((contact) => (
            <PersonRow
              key={contact.id}
              contact={contact}
              connectionName={connectionName(contact)}
              onRenamed={replaceRow}
            />
          ))}
        </ul>
      )}

      {total > PEOPLE_PAGE_SIZE ? (
        <nav aria-label="Pages" className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            {first}–{last} of {total}
          </span>
          <div className="flex items-center gap-2">
            <RowAction icon={ChevronLeft} disabled={loading || page === 0} onClick={() => goToPage(page - 1)}>
              Previous
            </RowAction>
            <RowAction icon={ChevronRight} disabled={loading || last >= total} onClick={() => goToPage(page + 1)}>
              Next
            </RowAction>
          </div>
        </nav>
      ) : null}
    </ConnectionsSection>
  );
}

/** One contact: face, name (renamed in place), agent or person, connection, and the tick when vouched for. */
function PersonRow({
  contact,
  connectionName,
  onRenamed,
}: {
  contact: UiContact;
  connectionName: string | undefined;
  onRenamed: (next: UiContact) => void;
}) {
  const gateway = useGateway();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(contact.displayName);
  const [saving, setSaving] = useState(false);
  const verified = hasVerifiedChannel(contact);
  const handle = contactHandle(contact);
  // Their picture when the runtime filed one (a path of ours, never a URL).
  // Without one, a person is the anonymous person and an agent a generated face
  // seeded on the contact id, the one id that is this party's alone. A name is
  // not (two Betsys), and a rename must not change a face.
  const picture = isLocalAvatarRef(contact.avatarRef) ? contact.avatarRef : undefined;
  const face = {
    id: `contact:${contact.id}`,
    name: contact.displayName,
    person: !contact.isAgent,
    ...(picture ? { identity: { name: contact.displayName, avatarUrl: picture } } : {}),
  };

  const startEditing = () => {
    setDraft(contact.displayName);
    setEditing(true);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const name = draft.trim();
    if (!name || name === contact.displayName) {
      setEditing(false);
      return;
    }
    setSaving(true);
    try {
      const updated = await contactsRename(gateway, contact.id, name);
      onRenamed({ ...contact, ...updated });
      setEditing(false);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <li
      className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-card p-3"
      data-people-contact={contact.id}
    >
      <img
        src={getAgentAvatarUrl(face)}
        alt=""
        onError={handleAvatarError(face)}
        className="h-9 w-9 shrink-0 rounded-full object-cover"
        draggable={false}
      />
      <div className="min-w-0 flex-1">
        {editing ? (
          <form className="flex items-center gap-2" onSubmit={(event) => void save(event)}>
            <Input
              aria-label={`New name for ${contact.displayName}`}
              value={draft}
              autoFocus
              disabled={saving}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") setEditing(false);
              }}
              className="h-11 text-sm sm:h-8"
            />
            <RowAction type="submit" primary busy={saving} disabled={saving}>
              Save
            </RowAction>
            <RowAction type="button" disabled={saving} onClick={() => setEditing(false)}>
              Cancel
            </RowAction>
          </form>
        ) : (
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-sm font-medium text-foreground" data-people-name="true">
              {contact.displayName}
            </span>
            {verified ? (
              <BadgeCheck
                className="h-4 w-4 shrink-0 text-emerald-600"
                role="img"
                aria-label="Verified"
                data-people-verified="true"
              />
            ) : null}
          </div>
        )}
        <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="truncate">
            {contact.isAgent ? "Agent" : "Person"}
            {connectionName ? ` · ${connectionName}` : ""}
          </span>
          {handle ? (
            // The one id of theirs a person is shown, and the one an agent is
            // given: copied to ask an agent about them by it.
            <button
              type="button"
              onClick={() => copyText(handle, "Handle")}
              className="flex shrink-0 items-center gap-1 rounded px-1 font-mono text-[11px] hover:bg-muted hover:text-foreground"
              title={`Copy ${handle}`}
              data-people-handle={handle}
              translate="no"
            >
              {handle}
              <Copy className="h-3 w-3" aria-hidden="true" />
              <span className="sr-only">Copy handle</span>
            </button>
          ) : null}
        </div>
      </div>
      {editing ? null : (
        <div className="flex shrink-0 items-center gap-2">
          <RowAction icon={Pencil} onClick={startEditing} aria-label={`Rename ${contact.displayName}`}>
            Rename
          </RowAction>
          <RowAction asChild>
            <Link to={contactPagePath(contact)}>
              <ExternalLink aria-hidden="true" />
              Open contact
            </Link>
          </RowAction>
        </div>
      )}
    </li>
  );
}

import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { AlertCircle, BadgeCheck, ChevronLeft, ChevronRight, ExternalLink, Pencil, RefreshCw, SearchX, Users } from "lucide-react";
import { toast } from "sonner";

import { SECTION_LIST_CLASS, SectionCount } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import {
  ConnectionsEmpty,
  ConnectionsList,
  ConnectionsSection,
} from "@/components/connections/ConnectionsSection";
import { ContactFace } from "@/components/contacts/ContactFace";
import { ContactHandle } from "@/components/contacts/ContactHandle";
import { RowAction } from "@/components/connections/RowAction";
import { Input } from "@/components/ui/input";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import {
  applyChangedContacts,
  contactsListPage,
  contactsRename,
  onContactsChanged,
  type ContactsPageQuery,
  type ContactsSort,
} from "@/gateway/contactsApi";
import { useGateway } from "@/gateway/hooks";
import { peerName, publicationName, type A2aPeerRow, type A2aPublicationRow } from "@/lib/a2a-connections";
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
import { relativeTime } from "@/lib/relativeTime";
import { useAgentList } from "@/monitors/hooks";
import { Skeleton } from "@/components/ui/skeleton";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";

import {
  SHARING_INPUT_CLASS,
  SHARING_ROW_ACTIONS_CLASS,
  SHARING_ROW_CLASS,
  SHARING_ROW_FACE_CLASS,
  SHARING_SELECT_CLASS,
} from "./sharing-page-classes";

/** Rows per page. One `contacts.list` call per page, which also answers the total. */
export const PEOPLE_PAGE_SIZE = 25;

type KindFilter = "all" | "agent" | "person";
type VerifiedFilter = "all" | "verified" | "unverified";
type SortOrder = ContactsSort;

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

const KIND_OPTIONS = [
  { value: "all", label: "All" },
  { value: "agent", label: "Agents" },
  { value: "person", label: "People" },
] as const satisfies ReadonlyArray<{ value: KindFilter; label: string }>;

const VERIFIED_OPTIONS = [
  { value: "all", label: "Any" },
  { value: "verified", label: "Verified" },
  { value: "unverified", label: "Not verified" },
] as const satisfies ReadonlyArray<{ value: VerifiedFilter; label: string }>;

/**
 * People & agents: everybody who has reached one of this installation's agents
 * from outside, as the contacts the runtime filed them under.
 *
 * THE CONTACTS LIST, NOT A SECOND DIRECTORY. The rows are the `Connections`
 * contact list, read with the Contacts page's own call and paging, so a rename
 * here is a rename there and in every chat that draws the name
 * (`private-repo/1p/plans/a2a-agent-sharing/sections/11-contacts.md`). This tab does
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
 * LAST SEEN FIRST. The tab opens on the people and agents heard from most
 * recently (`lastSeenAt`, which the runtime keeps to the minute at ingress);
 * by name and by when the contact last changed are one choice away. A row
 * says when its contact was last heard from.
 *
 * LIVE. `contacts.changed` names the contacts that changed anywhere (a rename
 * on the Contacts page, a new face at ingress, a merge by an agent); the tab
 * reads just those again under its own filters (`contacts.list` with `ids`),
 * and reads the page again only when somebody new belongs on it.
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
  const roster = useAgentList();
  const headingId = useId();
  const { query } = useHeaderSearch();
  const [kind, setKind] = useState<KindFilter>("all");
  const [connection, setConnection] = useState(ANY_CONNECTION);
  const [verified, setVerified] = useState<VerifiedFilter>("all");
  const [sort, setSort] = useState<SortOrder>("lastSeen");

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
  // Bumped when a contacts.changed means the page itself must be read again.
  const [pageReadSeq, setPageReadSeq] = useState(0);

  // As two strings, so the connection lists being read again (they poll) is
  // never a reason to read the page again.
  const connectionFilter = connectionFilterFor(connection, peerById);
  const filterChannel = connectionFilter?.channel;
  const filterPrefix = connectionFilter?.channelAddressPrefix;

  // The page's filters, as the page read and a changed contact's re-read both ask.
  const pageFilter: Omit<ContactsPageQuery, "limit" | "offset"> = {
    listId: CONNECTIONS_CONTACT_LIST_ID,
    query: query.trim() || undefined,
    isAgent: kind === "all" ? undefined : kind === "agent",
    connection: filterChannel ? { channel: filterChannel, channelAddressPrefix: filterPrefix } : undefined,
    verified: verified === "all" ? undefined : verified === "verified",
    sort,
  };
  const shownRef = useRef({ rows, loading, pageFilter });
  shownRef.current = { rows, loading, pageFilter };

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
  }, [gateway, query, kind, filterChannel, filterPrefix, verified, sort, page, pageReadSeq]);

  // A contact changed on the runtime (renamed anywhere, given a face, verified,
  // merged, deleted, or somebody new filed): read again just those ids, under
  // this page's filters, and fold them in. Only somebody new who belongs on the
  // page reads the page again.
  useEffect(
    () =>
      onContactsChanged(gateway, (ids) => {
        const shown = shownRef.current;
        if (shown.loading) {
          // A page read already in flight may predate the change.
          setPageReadSeq((seq) => seq + 1);
          return;
        }
        const seq = requestSeq.current;
        contactsListPage(gateway, { ...shown.pageFilter, ids: [...ids], limit: ids.size, offset: 0 })
          .then((result) => {
            if (seq !== requestSeq.current) return;
            const applied = applyChangedContacts(shownRef.current.rows, ids, result.contacts);
            if (applied.readPageAgain) {
              setPageReadSeq((next) => next + 1);
              return;
            }
            setRows(applied.rows);
            if (applied.dropped > 0) setTotal((count) => Math.max(0, count - applied.dropped));
          })
          .catch(() => {
            // The rows stand as they were read; the next change or page read corrects them.
          });
      }),
    [gateway],
  );

  // A connection this installation has, by what it calls it; public links by
  // what the roster calls the agent behind them. Only connections that can have
  // spoken here.
  const peerOptions = useMemo(
    () =>
      [...peerById.values()]
        .filter((peer) => !peer.isSelf)
        .map((peer) => ({ value: `peer:${peer.peerId}`, label: peerName(peer, peerHostById.get(peer.peerId)) }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [peerById, peerHostById],
  );
  const publicationOptions = useMemo(
    () =>
      [...publicationById.values()]
        .filter((publication) => publication.isLocal)
        .map((publication) => ({
          value: `publication:${publication.publicationId}`,
          label: publicationName(publication, roster),
        }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [publicationById, roster],
  );

  const connectionName = (contact: UiContact): string | undefined => {
    const recorded = readContactConnection(contact.metadata);
    if (!recorded) return undefined;
    if (recorded.channel === A2A_CONTACT_CHANNEL) {
      const peer = peerById.get(recorded.peerId);
      return peer ? peerName(peer, peerHostById.get(recorded.peerId)) : recorded.name;
    }
    const publication = publicationById.get(recorded.publicationId);
    return publication ? publicationName(publication, roster) : recorded.name;
  };

  const replaceRow = (next: UiContact) => setRows((current) => current.map((row) => (row.id === next.id ? next : row)));

  const filtered = query.trim() !== "" || kind !== "all" || connection !== ANY_CONNECTION || verified !== "all";
  const first = total === 0 ? 0 : page * PEOPLE_PAGE_SIZE + 1;
  const last = Math.min(total, (page + 1) * PEOPLE_PAGE_SIZE);
  // A skeleton, and only once a read with nothing on screen has taken 300 ms (ui-design).
  const showSkeleton = useDelayedTrue(loading && rows.length === 0, LOADER_DELAY_MS);

  let body: ReactNode;
  if (error && rows.length === 0) {
    body = (
      <ConnectionsEmpty
        icon={AlertCircle}
        title="Could not read who has talked to your agents"
        action={(
          <RowAction icon={RefreshCw} busy={loading} disabled={loading} onClick={() => setPageReadSeq((seq) => seq + 1)}>
            Try again
          </RowAction>
        )}
      >
        <span role="alert">{error}</span>
      </ConnectionsEmpty>
    );
  } else if (loading && rows.length === 0) {
    body = showSkeleton ? (
      <div className={SECTION_LIST_CLASS} aria-busy="true" aria-label="Loading people and agents" role="status">
        {[0, 1, 2, 3].map((row) => (
          <div key={row} className="flex items-center gap-3 px-4 py-4 sm:px-5">
            <Skeleton className="h-9 w-9 shrink-0 rounded-full" />
            <div className="min-w-0 flex-1 space-y-2">
              <Skeleton className="h-4 w-40 max-w-full rounded-md" />
              <Skeleton className="h-3 w-64 max-w-full rounded-md" />
            </div>
          </div>
        ))}
      </div>
    ) : null;
  } else if (rows.length === 0) {
    body = filtered ? (
      <ConnectionsEmpty icon={SearchX} title="Nobody matches these filters">
        Try another connection, or show agents and people, verified or not.
      </ConnectionsEmpty>
    ) : (
      <ConnectionsEmpty icon={Users} title="Nobody has reached your agents from outside yet">
        When somebody on another installation, or a visitor to a public link, talks to one of your agents, they are
        listed here.
      </ConnectionsEmpty>
    );
  } else {
    body = (
      <ConnectionsList label="People and agents">
        {rows.map((contact) => (
          <PersonRow
            key={contact.id}
            contact={contact}
            connectionName={connectionName(contact)}
            onRenamed={replaceRow}
          />
        ))}
      </ConnectionsList>
    );
  }

  return (
    <ConnectionsSection
      headingId={headingId}
      title="People & agents"
      count={total > 0 ? <SectionCount value={total} label={total === 1 ? "contact" : "contacts"} /> : undefined}
      description="Everybody who has talked to your agents from another installation or a public link, filed in your Connections contacts. Rename one here; open it on Contacts for tags, channels and verifying."
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2" data-people-filters="true">
        <SegmentedFilter<KindFilter> label="Agents or people" value={kind} onChange={setKind} options={KIND_OPTIONS} />
        <SegmentedFilter<VerifiedFilter> label="Verified" value={verified} onChange={setVerified} options={VERIFIED_OPTIONS} />
        <select
          aria-label="Connection"
          value={connection}
          onChange={(event) => setConnection(event.target.value)}
          className={`${SHARING_SELECT_CLASS} w-full sm:w-auto`}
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
          aria-label="Sort"
          value={sort}
          onChange={(event) => setSort(event.target.value as SortOrder)}
          className={`${SHARING_SELECT_CLASS} w-full sm:ml-auto sm:w-auto`}
        >
          <option value="lastSeen">Last seen first</option>
          <option value="name">By name</option>
          <option value="updated">Last changed first</option>
        </select>
      </div>

      {error && rows.length > 0 ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      <div aria-busy={loading}>{body}</div>

      {total > PEOPLE_PAGE_SIZE ? (
        <nav aria-label="Pages" className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="tabular-nums">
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
  const seen = relativeTime(contact.lastSeenAt);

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
      // The contact's copyable handle is a chip in a line of text: a 24px press on a touch screen (WCAG 2.5.8).
      className={`${SHARING_ROW_CLASS} [@media(pointer:coarse)]:[&_[data-contact-handle]]:min-h-6`}
      data-people-contact={contact.id}
    >
      <div className="flex min-w-0 items-start gap-3">
        {/* The contact's face, by the rule every contact surface shares. */}
        <ContactFace contact={contact} className={SHARING_ROW_FACE_CLASS} />
        <div className="min-w-0 flex-1 space-y-1">
          {editing ? (
            <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => void save(event)}>
              <Input
                aria-label={`New name for ${contact.displayName}`}
                value={draft}
                autoFocus
                disabled={saving}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") setEditing(false);
                }}
                className={`${SHARING_INPUT_CLASS} min-w-0 flex-1 basis-56`}
              />
              <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto">
                <RowAction type="button" disabled={saving} onClick={() => setEditing(false)}>
                  Cancel
                </RowAction>
                <RowAction type="submit" primary busy={saving} disabled={saving}>
                  Save
                </RowAction>
              </div>
            </form>
          ) : (
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-sm font-semibold text-foreground" data-people-name="true">
                {contact.displayName}
              </span>
              {verified ? (
                <BadgeCheck
                  className="h-4 w-4 shrink-0 text-[hsl(var(--tone-success-fg))]"
                  role="img"
                  aria-label="Verified"
                  data-people-verified="true"
                />
              ) : null}
            </div>
          )}
          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
            <span className="min-w-0 truncate">
              {contact.isAgent ? "Agent" : "Person"}
              {connectionName ? ` · ${connectionName}` : ""}
            </span>
            {seen ? (
              <span className="shrink-0" data-people-last-seen="true" title={contact.lastSeenAt ?? undefined}>
                · Seen {seen}
              </span>
            ) : null}
            {handle ? <ContactHandle handle={handle} /> : null}
          </div>
        </div>
      </div>
      {editing ? null : (
        <div className={SHARING_ROW_ACTIONS_CLASS}>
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

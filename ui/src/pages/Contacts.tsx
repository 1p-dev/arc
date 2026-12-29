import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link as RouterLink, useSearchParams } from "react-router-dom";
import PageShell from "@/components/PageShell";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { useGateway } from "@/gateway/hooks";
import { Plus, Trash2, Star, Contact2, Mail, MessageCircle, Phone, AtSign, Globe, BadgeCheck, X, GripVertical, Network, Link2, Merge, Terminal, Bot, AlertTriangle, Check, Clock, Loader2, Radio, Send } from "lucide-react";
import { DragDropContext, Droppable, Draggable, type DropResult, type DraggableProvidedDragHandleProps } from "@hello-pangea/dnd";
import PageHeader from "@/components/PageHeader";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import EmptyState from "@/components/EmptyState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ContactAvatarEditor, type ContactPicture } from "@/components/contacts/ContactAvatarEditor";
import { ContactFace } from "@/components/contacts/ContactFace";
import { notifyOperatorCardChanged } from "@/contexts/OperatorIdentityContext";
import { applyChangedContacts, onContactsChanged } from "@/gateway/contactsApi";
import { contactTrustSet } from "@/gateway/contactTrustApi";
import {
  AGENT_CARD_CHANNEL,
  OWN_AGENT_CARD_KIND,
  agentCardAgentId,
  agentCardEmoji,
  agentPagePath,
  isAgentCardLink,
  isOwnAgentCard,
} from "@/lib/agentCard";
import { relativeTime } from "@/lib/relativeTime";
import { ContactHandle } from "@/components/contacts/ContactHandle";
import { ContactMergeDialog } from "@/components/contacts/ContactMergeDialog";
import { ContactTrustSection, useContactTrustDraft } from "@/components/contacts/ContactTrustSection";
import { OperatorCardAgentFields, type OperatorCardFieldRefusal } from "@/components/contacts/OperatorCardAgentFields";
import { formatBytes, utf8ByteLength } from "@/lib/bytes";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  A2A_CONTACT_CHANNEL,
  MCP_CONTACT_CHANNEL,
  OPEN_LINK_CONTACT_CHANNEL,
  channelVerifiedLabel,
  contactClaimedName,
  contactHandle,
  remoteChannelLabel,
  type ContactAvatarSource,
} from "@/lib/remoteContacts";
import { EntityProjectsTab } from "@/components/projects/EntityProjectsTab";
import { useProject } from "@/contexts/ProjectContext";
import { isEntityInProject, useProjectLinksState } from "@/hooks/useProjectLinks";
import { ProjectActionGuardTooltip } from "@/components/ProjectActionGuardTooltip";
import { useProjectActionGuard } from "@/hooks/useProjectActionGuard";
import { Notice, NoticeText } from "@/components/ui/notice";
import {
  buildChannelRowTargetPayload,
  formatAvailabilityBadge,
  formatModeActor,
  formatModeUntil,
  testContactChannel,
  useActiveContactMode,
  useNotificationChannelDeclarations,
  type ActiveContactMode,
  type NotificationChannelDeclaration,
  type TestContactChannelResult,
} from "@/gateway/notificationsApi";
import { ChannelGlyph } from "@/components/alerts/ChannelGlyph";

// ---------------------------------------------------------------------------
// Types matching plugin/src/runtime/types.ts
// ---------------------------------------------------------------------------

type ContactList = {
  id: string;
  name: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
};

type ContactKind = "operator" | "team" | "customer" | "external";

type ContactChannel = {
  id: string;
  contactId: string;
  listId: string;
  channel: string;
  account: string | null;
  address: string;
  label?: string | null;
  targetMetadata?: Record<string, string> | null;
  urgencies: string[];
  priority: number;
  verified: boolean;
  /** Who set `verified`, as the runtime records it: `operator`, `platform` or `agent:<id>`. */
  verifiedBy?: string | null;
  verifiedAt?: string | null;
  notifyVia: string | null;
};

type Contact = {
  id: string;
  listId: string;
  workspaceId: string;
  displayName: string;
  /** The contact's short stable handle (`c-7kq2`); absent on an older runtime. */
  handle?: string | null;
  kind: ContactKind;
  /** An agent rather than a person. */
  isAgent: boolean;
  /**
   * An agent's own card, local (`team`) or imported (`external`): the agent
   * whose name, picture and emoji it holds (`lib/agentCard`). Renaming the card
   * renames the agent; it is never deleted or merged here.
   */
  agentId?: string | null;
  /** An agent card's emoji, shown beside its name. Absent when it has none. */
  emoji?: string | null;
  /** The contact's picture, a bare path this instance serves. Absent when there is none. */
  avatarRef?: string | null;
  /** Who filed the picture: a peer, or the operator (whose upload only they remove). */
  avatarSource?: ContactAvatarSource;
  /** One line about who this is, shown under the name. */
  description?: string | null;
  isPrimary: boolean;
  /**
   * The operator's own card (the runtime's rule: the primary operator in the
   * main list). It holds their name, description and picture, so it can be
   * edited but never deleted, demoted or re-kinded.
   */
  operatorCard?: boolean;
  /**
   * The operator card only: the timezone agents give times in (an IANA name
   * such as `Europe/Malta`), absent while none is chosen.
   */
  timezone?: string | null;
  /**
   * The operator card only: the language their voice notes are transcribed in
   * (an ISO 639-1 code such as `mt`), set by agents; absent while none is set.
   */
  language?: string | null;
  /**
   * The operator card only, and only on its own reads (`contacts.operator.get`,
   * `contacts.get`, `contacts.update`), never in a list: the notes for agents,
   * which replaced each agent's USER.md, and the revision a write must name.
   */
  agentNotes?: string | null;
  agentNotesRevision?: string;
  metadata: Record<string, unknown> | null;
  tags: string[];
  channels: ContactChannel[];
  /** When they were last heard from (ISO 8601, to the minute); absent for somebody never heard from. */
  lastSeenAt?: string | null;
};

/** What `contacts.operator.get` says beside the card, for its editor. */
type OperatorCardContext = {
  /** The browser's zone as the gateway last heard it (`contacts.operator.timezoneHint.set`). */
  timezoneHint?: string;
  /** The most the notes for agents may hold, in UTF-8 bytes. */
  agentNotesMaxBytes?: number;
};

const KIND_OPTIONS: ContactKind[] = ["operator", "team", "customer", "external"];

// One neutral outline chip for every kind: the label names the kind, and a
// kind is not a status, so it takes no colour (private-repo/1p/plans/ui-shell/ ruling 7).
// The old pastels had no dark values.
const KIND_BADGE_CLASS = "border-border text-muted-foreground";

const COMMON_CHANNELS = ["email", "telegram", "whatsapp", "slack", "sms", "web"];

const CHANNEL_ICON: Record<string, typeof Mail> = {
  email: Mail,
  telegram: MessageCircle,
  whatsapp: MessageCircle,
  slack: AtSign,
  sms: Phone,
  web: Globe,
  [A2A_CONTACT_CHANNEL]: Network,
  [OPEN_LINK_CONTACT_CHANNEL]: Link2,
  [MCP_CONTACT_CHANNEL]: Terminal,
  [AGENT_CARD_CHANNEL]: Bot,
};

/**
 * Agents only, people only, both, or this installation's own agents (their
 * cards): the `isAgent`, `channel` and `kind` filters `contacts.list` takes.
 */
type PartyFilter = "all" | "people" | "agents" | "ownAgents";

/** The orders the page offers: by name, or the contact heard from most recently first. */
type ContactsPageSort = "name" | "lastSeen";

const PARTY_FILTERS: Array<{ value: PartyFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "people", label: "People" },
  { value: "agents", label: "Agents" },
  { value: "ownAgents", label: "Your agents" },
];

/**
 * What `contacts.list` is asked for under a party filter. Your agents are the
 * local agents' own cards: linked by their `agent` channel row, and `team` by
 * kind. An imported agent's card carries the link too but is `external`, so it
 * shows under Agents only.
 */
function partyFilterParams(filter: PartyFilter): Record<string, unknown> {
  if (filter === "people") return { isAgent: false };
  if (filter === "agents") return { isAgent: true };
  if (filter === "ownAgents") return { isAgent: true, channel: AGENT_CARD_CHANNEL, kind: OWN_AGENT_CARD_KIND };
  return {};
}

// ---------------------------------------------------------------------------
// Gateway-call helper
//
// gw.request returns the full ResponseFrame { ok, payload, error? }.
// Handlers respond(true, {...data}) on success and respond(false,
// {error, message, ...}) on known-bad input. This helper unwraps that
// to either the data object (success) or throws a friendly Error
// (failure) so call sites can use try/catch + the value directly.
// ---------------------------------------------------------------------------

type GwClient = ReturnType<typeof useGateway>;

async function gwCall<T = Record<string, unknown>>(gw: GwClient, method: string, params: Record<string, unknown> = {}): Promise<T> {
  const res = await gw.request(method, params);
  if (res.ok) return (res.payload ?? {}) as T;
  const payload = (res.payload ?? {}) as { error?: string; message?: string };
  const errMsg = payload.message ?? payload.error ?? res.error?.message ?? `${method} failed`;
  const e = new Error(errMsg);
  (e as Error & { code?: string; payload?: unknown }).code = payload.error ?? res.error?.code;
  (e as Error & { code?: string; payload?: unknown }).payload = payload;
  throw e;
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

const CONTACTS_ASSIST_DEF = defineAssist({
  id: "manage-contacts",
  title: "Contacts",
  coverage: {
    level: "partial",
    notes:
      "Adding, finding, and editing contacts and lists is supported through the contact tools; large " +
      "hand-curation may be quicker on the page.",
  },
  summary:
    "The Contacts page: the address book agents use to reach people, plus the lists they group into. " +
    "The assistant can add, find, and edit contacts and build lists, and the page reflects the changes.",
  skills: ["ui-contacts"],
  panel: {
    title: "Contacts",
    placeholder: "Ask about your contacts…",
    greeting: "I can add a contact, find one, or build a list for you.",
  },
  prompts: [
    {
      id: "add-contact",
      label: "Add a contact",
      mode: "draft",
      prompt: "Add a new contact: ",
    },
    {
      id: "make-list",
      label: "Build a contact list",
      prompt: "Help me build a contact list. Ask who should be on it, then create it.",
    },
  ],
});

export default function Contacts() {
  useAssistDefinition(CONTACTS_ASSIST_DEF, "page");
  const gw = useGateway();
  const {
    enabled: projectsEnabled,
    ready: projectScopeReady,
    allProjects,
    scopeProjectId,
    requireProjectId,
  } = useProject();
  const createListGuard = useProjectActionGuard("create");
  const createListProjectId = projectsEnabled ? requireProjectId() : null;
  const { membership: projectLinks, ready: projectLinksReady } = useProjectLinksState("contact_list");

  // A link to one contact (`?list=<id>&contact=<id>`, `lib/remoteContacts`
  // `contactPagePath`): the People & agents tab and a shared chat open a contact
  // here for everything they do not do themselves.
  const [searchParams] = useSearchParams();
  const linkedListId = searchParams.get("list");
  const linkedContactId = searchParams.get("contact");
  const [lists, setLists] = useState<ContactList[]>([]);
  const [activeListId, setActiveListId] = useState<string>(linkedListId || "list_main");
  const [contactRows, setContactRows] = useState<Contact[]>([]);
  const { query: search } = useHeaderSearch();
  const [partyFilter, setPartyFilter] = useState<PartyFilter>("all");
  const [sortOrder, setSortOrder] = useState<ContactsPageSort>("name");
  const concreteProjectScope = projectsEnabled && !allProjects && scopeProjectId !== undefined;
  const contactsScopeReady = projectScopeReady && (!concreteProjectScope || projectLinksReady);
  const requestListId = contactsScopeReady
    && activeListId
    && (!concreteProjectScope || isEntityInProject(projectLinks, activeListId, scopeProjectId))
    ? activeListId
    : "";
  const projectScopeKey = !projectScopeReady
    ? "pending"
    : scopeProjectId
      ? `project:${scopeProjectId}`
      : "all-projects";
  const contactsRequestKey = `${projectScopeKey}\u0000${requestListId}\u0000${search}\u0000${partyFilter}\u0000${sortOrder}`;
  const [loadedContactsRequestKey, setLoadedContactsRequestKey] = useState("");
  const activeContactsRequestKeyRef = useRef(contactsRequestKey);
  activeContactsRequestKeyRef.current = contactsRequestKey;
  const contacts = useMemo(
    () => loadedContactsRequestKey === contactsRequestKey ? contactRows : [],
    [contactRows, contactsRequestKey, loadedContactsRequestKey],
  );
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const contactsLoading = loading || loadedContactsRequestKey !== contactsRequestKey;
  const [listTab, setListTab] = useState<"contacts" | "projects">("contacts");

  const [showNewList, setShowNewList] = useState(false);
  const [showNewContact, setShowNewContact] = useState(false);
  const [editingContactId, setEditingContactId] = useState<string | null>(linkedContactId);
  // The linked contact read on its own when the loaded page does not hold it: a
  // list longer than one read, or a project scope that hides its list.
  const [linkedContact, setLinkedContact] = useState<Contact | null>(null);
  const linkedContactReadRef = useRef<string | null>(null);
  // The operator's own card, read by itself: contacts are scoped by their list,
  // and this card belongs to every project (operator ruling, 2026-09-23), so it
  // is shown above the lists whatever the scope hides.
  const [operatorCard, setOperatorCard] = useState<Contact | null>(null);
  const [operatorCardContext, setOperatorCardContext] = useState<OperatorCardContext>({});
  const { active: activeNotificationMode } = useActiveContactMode(gw);
  const {
    declarations: channelDeclarations,
    byId: channelDeclarationsById,
  } = useNotificationChannelDeclarations(gw);
  const refreshOperatorCard = useCallback(async () => {
    try {
      const data = await gwCall<{ contact?: Contact } & OperatorCardContext>(gw, "contacts.operator.get");
      setOperatorCard(data.contact ?? null);
      setOperatorCardContext({
        ...(typeof data.timezoneHint === "string" && data.timezoneHint ? { timezoneHint: data.timezoneHint } : {}),
        ...(typeof data.agentNotesMaxBytes === "number" ? { agentNotesMaxBytes: data.agentNotesMaxBytes } : {}),
      });
    } catch {
      // An older runtime without the method: the card still shows in its list.
      setOperatorCard(null);
    }
  }, [gw]);
  useEffect(() => { void refreshOperatorCard(); }, [refreshOperatorCard]);
  // The card's notes are written by agents too: read them afresh whenever its
  // editor opens, so the draft starts from what is there now.
  const operatorCardId = operatorCard?.id;
  useEffect(() => {
    if (operatorCardId && editingContactId === operatorCardId) void refreshOperatorCard();
  }, [editingContactId, operatorCardId, refreshOperatorCard]);
  useEffect(() => {
    if (linkedListId) setActiveListId(linkedListId);
    if (linkedContactId) setEditingContactId(linkedContactId);
  }, [linkedListId, linkedContactId]);

  const refreshLists = useCallback(async () => {
    if (!projectScopeReady) {
      setLists([]);
      return;
    }
    try {
      const data = await gwCall<{ lists: ContactList[] }>(gw, "contacts.lists.list");
      setLists(Array.isArray(data.lists) ? data.lists : []);
    } catch (e) {
      setError((e as Error).message);
      setLists([]);
    }
  }, [gw, projectScopeReady]);

  const refreshContacts = useCallback(async () => {
    const requestedKey = contactsRequestKey;
    if (!requestListId) {
      setContactRows([]);
      setLoadedContactsRequestKey(requestedKey);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      // One query covers names and tags now; the runtime matches both.
      const data = await gwCall<{ contacts: Contact[] }>(gw, "contacts.list", {
        listId: requestListId,
        query: search || undefined,
        ...partyFilterParams(partyFilter),
        ...(sortOrder === "name" ? {} : { sort: sortOrder }),
        limit: 500,
      });
      if (activeContactsRequestKeyRef.current !== requestedKey) return;
      setContactRows(Array.isArray(data.contacts) ? data.contacts : []);
      setLoadedContactsRequestKey(requestedKey);
      setError(null);
    } catch (e) {
      if (activeContactsRequestKeyRef.current !== requestedKey) return;
      setError((e as Error).message);
      setContactRows([]);
      setLoadedContactsRequestKey(requestedKey);
    } finally {
      if (activeContactsRequestKeyRef.current === requestedKey) setLoading(false);
    }
  }, [contactsRequestKey, gw, partyFilter, requestListId, search, sortOrder]);

  useEffect(() => { refreshLists(); }, [refreshLists]);
  useEffect(() => { refreshContacts(); }, [refreshContacts]);

  // A contact changed on the runtime (an agent renamed or merged it, a
  // connection gave it a face, somebody new was filed): read just those ids
  // again under this page's list, search and filter (`contacts.list` with
  // `ids`), and fold them in; the page itself is read again only when somebody
  // new belongs on it. The card and a linked contact read outside the list are
  // read again by themselves.
  const shownRef = useRef({
    contactRows,
    requestKey: contactsRequestKey,
    requestListId,
    search,
    partyFilter,
    loaded: loadedContactsRequestKey === contactsRequestKey && !loading,
    operatorCardId: operatorCard?.id,
    linkedContactId: linkedContact?.id,
    refreshContacts,
    refreshOperatorCard,
  });
  shownRef.current = {
    contactRows,
    requestKey: contactsRequestKey,
    requestListId,
    search,
    partyFilter,
    loaded: loadedContactsRequestKey === contactsRequestKey && !loading,
    operatorCardId: operatorCard?.id,
    linkedContactId: linkedContact?.id,
    refreshContacts,
    refreshOperatorCard,
  };
  useEffect(
    () =>
      onContactsChanged(gw, (ids) => {
        const shown = shownRef.current;
        if (shown.operatorCardId && ids.has(shown.operatorCardId)) void shown.refreshOperatorCard();
        if (shown.linkedContactId && ids.has(shown.linkedContactId)) {
          gwCall<{ contact: Contact }>(gw, "contacts.get", { id: shown.linkedContactId })
            .then((data) => setLinkedContact(data.contact ?? null))
            .catch(() => setLinkedContact(null));
        }
        if (!shown.requestListId) return;
        if (!shown.loaded) {
          // A read already in flight may predate the change.
          void shown.refreshContacts();
          return;
        }
        const requestedKey = shown.requestKey;
        gwCall<{ contacts: Contact[] }>(gw, "contacts.list", {
          listId: shown.requestListId,
          query: shown.search || undefined,
          ...partyFilterParams(shown.partyFilter),
          ids: [...ids],
          limit: ids.size,
        })
          .then((data) => {
            if (activeContactsRequestKeyRef.current !== requestedKey) return;
            const applied = applyChangedContacts(
              shownRef.current.contactRows,
              ids,
              Array.isArray(data.contacts) ? data.contacts : [],
            );
            if (applied.readPageAgain) void shownRef.current.refreshContacts();
            else setContactRows(applied.rows);
          })
          .catch(() => {
            // The page stands as it was read; the next change or read corrects it.
          });
      }),
    [gw],
  );

  const projectLists = useMemo(
    () => !projectScopeReady || (projectsEnabled && !allProjects && !projectLinksReady)
      ? []
      : projectsEnabled && !allProjects && scopeProjectId
      ? lists.filter((list) => isEntityInProject(projectLinks, list.id, scopeProjectId))
      : lists,
    [allProjects, lists, projectLinks, projectLinksReady, projectScopeReady, projectsEnabled, scopeProjectId],
  );

  useEffect(() => {
    if (!projectScopeReady || (projectsEnabled && !allProjects && !projectLinksReady)) return;
    if (projectLists.some((list) => list.id === activeListId)) return;
    // The linked list once the lists are in, else the first.
    setActiveListId(projectLists.find((list) => list.id === linkedListId)?.id ?? projectLists[0]?.id ?? "");
  }, [activeListId, allProjects, linkedListId, projectLinksReady, projectLists, projectScopeReady, projectsEnabled]);

  useEffect(() => { setListTab("contacts"); }, [activeListId]);

  const activeList = useMemo(
    () => projectLists.find((list) => list.id === activeListId) ?? null,
    [projectLists, activeListId],
  );

  useEffect(() => {
    if (!linkedContactId || editingContactId !== linkedContactId || contactsLoading) return;
    // Only once the list shown has settled on one of the lists read, so the
    // moment before the lists arrive is not taken for "not on this page".
    if (!projectLists.some((list) => list.id === activeListId)) return;
    if (contacts.some((contact) => contact.id === linkedContactId)) return;
    if (linkedContactReadRef.current === linkedContactId) return;
    linkedContactReadRef.current = linkedContactId;
    gwCall<{ contact: Contact }>(gw, "contacts.get", { id: linkedContactId })
      .then((data) => setLinkedContact(data.contact ?? null))
      .catch((e) => setError((e as Error).message));
  }, [activeListId, contacts, contactsLoading, editingContactId, gw, linkedContactId, projectLists]);

  const editingContact = useMemo(
    () =>
      // The card's own read first: a list row never carries its notes for agents.
      (operatorCard && operatorCard.id === editingContactId ? operatorCard : null)
      ?? contacts.find((c) => c.id === editingContactId)
      ?? (linkedContact && linkedContact.id === editingContactId ? linkedContact : null),
    [contacts, editingContactId, linkedContact, operatorCard],
  );

  return (
    <PageShell
      padding="px-[var(--page-gutter)] py-4 md:py-6"
      // The title block is PageShell's own slot, which starts it below the status corner at md and up.
      pageHeader={
        <PageHeader
          icon={Contact2}
          title="Contacts"
          description="People your agents can reach over channels. Organise them into lists and link them to identities."
          titleAction={
            <AssistExplainButton
              prompt="Explain what Contacts are in Arc: what a contact and a contact list are for, how agents reach people over channels, and how identities link to them."
              title="Help with contacts"
            />
          }
          actions={activeList ? (
            <Button
              type="button"
              size="sm"
              className="h-8 gap-1.5 px-3 text-xs"
              onClick={() => setShowNewContact(true)}
            >
              <Plus aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={2.5} />
              Add contact
            </Button>
          ) : undefined}
        />
      }
    >
      <div className="flex flex-col gap-6 pt-2 md:pt-0">
        {error && (() => {
          const isMissingMethod = /unknown method:/i.test(error);
          const title = isMissingMethod ? "Contacts needs a newer version of Arc" : "Couldn't reach the runtime";
          const detail = isMissingMethod
            ? "Update Arc, then reload this page."
            : error;
          return (
            <div className="rounded-lg border border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.08)] px-4 py-3 flex items-start gap-3">
              <span className="inline-flex w-5 h-5 rounded-full bg-[hsl(var(--status-warn)/0.15)] items-center justify-center text-[hsl(var(--tone-warning-fg))] text-xs font-bold shrink-0 mt-0.5">!</span>
              <div className="flex-1 min-w-0">
                <div className="text-sm font-semibold text-foreground">{title}</div>
                <div className="text-xs text-muted-foreground mt-0.5">{detail}</div>
              </div>
              <button
                type="button"
                onClick={() => setError(null)}
                className="text-xs font-semibold text-muted-foreground hover:text-foreground cursor-pointer shrink-0 px-2 py-1 rounded-full hover:bg-[hsl(var(--status-warn)/0.12)] transition-colors"
              >
                Dismiss
              </button>
            </div>
          );
        })()}

        {operatorCard ? (
          <OperatorCardStrip
            contact={operatorCard}
            activeMode={activeNotificationMode}
            onOpen={() => setEditingContactId(operatorCard.id)}
          />
        ) : null}

        {/* Lists row: the list tabs and New list share the same rounded-full
            pill geometry so the row reads as one toolbar. Add contact sits in
            the header actions instead, matching Agents' New agent. */}
        <div className="flex items-center gap-2 overflow-x-auto pb-1">
          {projectsEnabled && !projectLinksReady ? (
            <span className="px-3 py-1.5 text-sm text-muted-foreground whitespace-nowrap">
              Loading lists…
            </span>
          ) : projectLists.map((l) => (
            <button
              key={l.id}
              onClick={() => setActiveListId(l.id)}
              className={`px-3 py-1.5 rounded-full text-sm border whitespace-nowrap transition-colors ${
                l.id === activeListId
                  ? "bg-primary text-primary-foreground border-primary"
                  : "bg-card text-foreground border-border hover:bg-muted"
              }`}
            >
              {l.name}
            </button>
          ))}
          <ProjectActionGuardTooltip reason={createListGuard.reason}>
            <button
              onClick={() => setShowNewList(true)}
              disabled={createListGuard.disabled}
              className="px-3 py-1.5 rounded-full text-sm border border-dashed text-muted-foreground hover:bg-muted whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="inline w-4 h-4 mr-1" aria-hidden="true" />
              New list
            </button>
          </ProjectActionGuardTooltip>
        </div>

        {/* List header */}
        {activeList && (
          <div className="flex items-baseline justify-between gap-3">
            <div className="min-w-0">
              <h2 className="text-lg font-semibold">{activeList.name}</h2>
              {activeList.description && <p className="text-sm text-muted-foreground">{activeList.description}</p>}
              <p className="text-xs text-muted-foreground mt-0.5">id: <code className="text-xs">{activeList.id}</code></p>
            </div>
            {activeList.id !== "list_main" && (
              <Button
                variant="outline"
                size="sm"
                className="border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive shrink-0"
                onClick={async () => {
                  if (!confirm(`Delete list '${activeList.name}'? Only works if empty.`)) return;
                  try {
                    await gwCall(gw, "contacts.lists.delete", { id: activeList.id });
                    setActiveListId("list_main");
                    refreshLists();
                  } catch (e) {
                    setError((e as Error).message);
                  }
                }}
              >
                <Trash2 className="w-4 h-4 mr-1" />
                Delete list
              </Button>
            )}
          </div>
        )}

        {activeList && (
          <div className="flex flex-wrap items-center gap-1 border-b border-border pb-2">
            <Button size="sm" variant={listTab === "contacts" ? "secondary" : "ghost"} onClick={() => setListTab("contacts")}>Contacts</Button>
            <Button size="sm" variant={listTab === "projects" ? "secondary" : "ghost"} onClick={() => setListTab("projects")}>Projects</Button>
            {listTab === "contacts" && (
              <div className="ml-auto flex flex-wrap items-center gap-1">
                <div className="flex gap-1" role="group" aria-label="Show people or agents">
                  {PARTY_FILTERS.map((option) => (
                    <Button
                      key={option.value}
                      size="sm"
                      variant={partyFilter === option.value ? "secondary" : "ghost"}
                      aria-pressed={partyFilter === option.value}
                      onClick={() => setPartyFilter(option.value)}
                    >
                      {option.label}
                    </Button>
                  ))}
                </div>
                <select
                  aria-label="Sort contacts"
                  value={sortOrder}
                  onChange={(event) => setSortOrder(event.target.value as ContactsPageSort)}
                  className="h-11 min-w-0 rounded-full border border-border bg-card px-3 text-xs focus:outline-none focus:ring-1 focus:ring-ring sm:h-8"
                >
                  <option value="name">By name</option>
                  <option value="lastSeen">Last seen</option>
                </select>
              </div>
            )}
          </div>
        )}

        {activeList && listTab === "contacts" ? (
          <>
        {/* Contacts grid */}
        {contactsLoading && <div className="text-sm text-muted-foreground">Loading…</div>}
        {!contactsLoading && contacts.length === 0 && (
          <EmptyState
            icon={Contact2}
            title={<>No contacts in &ldquo;{activeList?.name ?? "this list"}&rdquo;</>}
            description={<>Click <strong className="font-semibold text-foreground">Add contact</strong> to get started.</>}
          />
        )}
        {!contactsLoading && contacts.length > 0 && (
          <div className="grid gap-3 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {contacts.map((c) => (
              <ContactCard
                key={c.id}
                contact={c}
                onClick={() => setEditingContactId(c.id)}
              />
            ))}
          </div>
        )}
          </>
        ) : activeList && listTab === "projects" ? (
          <EntityProjectsTab
            entityType="contact_list"
            entityId={activeList.id}
            entityLabel={`contact list '${activeList.name}'`}
          />
        ) : null}
      </div>

      {/* Editor sheet */}
      <Sheet
        open={!!editingContact}
        onOpenChange={(open) => { if (!open) setEditingContactId(null); }}
      >
        <SheetContent side="right" scrolls className="w-full sm:max-w-2xl">
          {editingContact && (
            <ContactEditor
              // A merge opens the kept contact in the same sheet: a fresh editor, not the merged one's drafts.
              key={editingContact.id}
              contact={editingContact}
              lists={projectLists}
              gw={gw}
              operatorCardContext={operatorCardContext}
              activeMode={activeNotificationMode}
              channelDeclarations={channelDeclarations}
              channelDeclarationsById={channelDeclarationsById}
              onRefreshOperatorCard={() => { void refreshOperatorCard(); }}
              onClose={() => setEditingContactId(null)}
              onPictureChanged={() => {
                void refreshContacts();
                void refreshOperatorCard();
                if (editingContact.operatorCard) notifyOperatorCardChanged();
              }}
              onSaved={() => {
                setEditingContactId(null);
                refreshContacts();
                void refreshOperatorCard();
                if (editingContact.operatorCard) notifyOperatorCardChanged();
              }}
              onDeleted={() => { setEditingContactId(null); refreshContacts(); }}
              onMerged={(target) => {
                // The kept contact may sit in another list than the one shown,
                // so it is held as the linked contact is, and opened.
                setLinkedContact(target);
                setEditingContactId(target.id);
                refreshContacts();
              }}
            />
          )}
        </SheetContent>
      </Sheet>

      {/* New contact dialog */}
      <Dialog
        open={showNewContact && !!activeList}
        onOpenChange={(open) => { if (!open) setShowNewContact(false); }}
      >
        <DialogContent>
          {activeList && (
            <NewContactDialog
              listId={activeList.id}
              gw={gw}
              onClose={() => setShowNewContact(false)}
              onCreated={(id) => {
                setShowNewContact(false);
                refreshContacts().then(() => setEditingContactId(id));
              }}
            />
          )}
        </DialogContent>
      </Dialog>

      {/* New list dialog */}
      <Dialog open={showNewList} onOpenChange={(open) => { if (!open) setShowNewList(false); }}>
        <DialogContent>
          <NewListDialog
            gw={gw}
            projectIds={createListProjectId ? [createListProjectId] : undefined}
            onClose={() => setShowNewList(false)}
            onCreated={(id) => { setShowNewList(false); refreshLists().then(() => setActiveListId(id)); }}
          />
        </DialogContent>
      </Dialog>
    </PageShell>
  );
}

// ---------------------------------------------------------------------------
// Contact card
// ---------------------------------------------------------------------------

/**
 * The operator's own card, pinned above the lists in every project scope: the
 * name, description and picture here are how the operator appears in chats and
 * to their connections, and Admin > User links here to edit them.
 */
function OperatorCardStrip({
  contact,
  activeMode,
  onOpen,
}: {
  contact: Contact;
  activeMode: ActiveContactMode | null;
  onOpen: () => void;
}) {
  const until = formatModeUntil(activeMode?.endsAt);
  return (
    <div className="w-full max-w-lg rounded-lg border border-border bg-card overflow-hidden">
      <button
        type="button"
        data-operator-card={contact.id}
        onClick={onOpen}
        className="flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-accent/40"
      >
        <ContactFace contact={contact} className="h-9 w-9 shrink-0 rounded-full object-cover" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{contact.displayName}</span>
          {contact.description ? (
            <span className="block truncate text-xs text-muted-foreground">{contact.description}</span>
          ) : null}
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">Your card</span>
      </button>
      {activeMode ? (
        <div
          data-testid="operator-card-active-mode"
          className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/20 px-3 py-2 text-xs"
        >
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            <Radio className="h-3.5 w-3.5 text-primary shrink-0" aria-hidden="true" />
            <span className="font-semibold text-foreground">{activeMode.modeName}</span>
            <span className="text-muted-foreground">· set by {formatModeActor(activeMode.setBy)}</span>
            {until ? (
              <span className="inline-flex items-center gap-1 text-muted-foreground">
                <Clock className="h-3 w-3" aria-hidden="true" />
                {until.short}
              </span>
            ) : null}
          </div>
          <RouterLink
            to="/admin/alerts"
            className="shrink-0 font-medium text-primary underline-offset-4 hover:underline"
          >
            Edit modes
          </RouterLink>
        </div>
      ) : null}
    </div>
  );
}

function ContactCard({ contact, onClick }: { contact: Contact; onClick: () => void }) {
  const channels = contact.channels ?? [];
  const visible = channels.slice(0, 2);
  const more = channels.length - visible.length;
  const emoji = agentCardEmoji(contact);

  return (
    <Card
      onClick={onClick}
      className="p-4 cursor-pointer hover:border-primary/50 hover:shadow-sm transition-all"
    >
      <div className="flex items-start justify-between gap-2 mb-2">
        <span className={`text-xs px-2 py-0.5 rounded-full border ${KIND_BADGE_CLASS}`}>
          {contact.kind}
        </span>
        {contact.isPrimary && (
          <Star className="w-4 h-4 text-amber-500 fill-amber-500" aria-label="Primary" />
        )}
      </div>

      <div className="flex items-center gap-2.5 min-w-0">
        <ContactFace contact={contact} className="h-9 w-9 shrink-0 rounded-full object-cover" />
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-1.5">
            {emoji ? <span className="shrink-0 text-sm" data-contact-emoji={contact.id}>{emoji}</span> : null}
            <div className="font-medium text-sm truncate" title={contact.displayName}>
              {contact.displayName}
            </div>
          </div>
          {contact.description ? (
            <div className="text-xs text-muted-foreground truncate" title={contact.description}>{contact.description}</div>
          ) : null}
          <div className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
            {/* An imported agent's card reads Agent, like any agent from elsewhere. */}
            <span data-contact-party={contact.id}>
              {contact.operatorCard ? "You" : isOwnAgentCard(contact) ? "Your agent" : contact.isAgent ? "Agent" : "Person"}
            </span>
          </div>
          {contact.lastSeenAt ? (
            <div
              className="text-xs text-muted-foreground truncate"
              data-contact-last-seen={contact.id}
              title={contact.lastSeenAt}
            >
              Seen {relativeTime(contact.lastSeenAt)}
            </div>
          ) : null}
        </div>
      </div>

      {(contact.tags ?? []).length > 0 && (
        <div className="flex gap-1 flex-wrap mt-2">
          {(contact.tags ?? []).map((t) => (
            <Badge key={t} variant="secondary" className="text-[10px] font-normal">{t}</Badge>
          ))}
        </div>
      )}

      <div className="mt-3 space-y-1 min-h-[2rem]">
        {channels.length === 0 && (
          <div className="text-xs text-muted-foreground italic">No channels</div>
        )}
        {visible.map((ch) => {
          const Icon = CHANNEL_ICON[ch.channel] ?? Globe;
          const remote = remoteChannelLabel(ch, contact.metadata);
          const shown = remote ? [remote.name, remote.kind].filter(Boolean).join(" · ") : ch.address;
          return (
            <div key={ch.id} className="flex items-center gap-1.5 text-xs text-muted-foreground" data-channel-row={ch.id}>
              <Icon className="w-3 h-3 shrink-0" aria-hidden="true" />
              <span className="truncate" title={shown}>{shown}</span>
              {(!contact.operatorCard || (ch.verified && ch.verifiedBy === "operator")) && (
                <VerifiedTick channel={ch} className="w-3 h-3" />
              )}
            </div>
          );
        })}
        {more > 0 && (
          <div className="text-xs text-muted-foreground">+{more} more</div>
        )}
      </div>
    </Card>
  );
}

/** The tick on a verified channel, saying who vouched for it and when. Nothing when unverified. */
function VerifiedTick({ channel, className }: { channel: ContactChannel; className: string }) {
  const label = channelVerifiedLabel(channel);
  if (!label) return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex shrink-0" role="img" aria-label={label} tabIndex={0}>
          <BadgeCheck className={`${className} text-emerald-600`} aria-hidden="true" />
        </span>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

// ---------------------------------------------------------------------------
// Contact editor (sheet content)
// ---------------------------------------------------------------------------

type DraftChannel = ContactChannel & { _state?: "new" | "dirty" };

let draftCounter = 0;
function newDraftId() { return `tmp-${++draftCounter}`; }

function ContactEditor({
  contact,
  lists,
  gw,
  operatorCardContext,
  activeMode,
  channelDeclarations,
  channelDeclarationsById,
  onRefreshOperatorCard,
  onClose,
  onPictureChanged,
  onSaved,
  onDeleted,
  onMerged,
}: {
  contact: Contact;
  /** The lists the merge picker may search. */
  lists: ContactList[];
  gw: GwClient;
  /** Beside the operator card: the browser's timezone hint and the notes limit. */
  operatorCardContext: OperatorCardContext;
  activeMode: ActiveContactMode | null;
  channelDeclarations: readonly NotificationChannelDeclaration[];
  channelDeclarationsById: ReadonlyMap<string, NotificationChannelDeclaration>;
  /** Read the operator card again (its notes, after a conflict). */
  onRefreshOperatorCard: () => void;
  onClose: () => void;
  /** The picture was uploaded or removed: applied at once, not on Save, so the rows follow. */
  onPictureChanged: () => void;
  /** Saved: the page closes the editor. A refusal of the details never gets here; the editor stays open. */
  onSaved: () => void;
  onDeleted: () => void;
  /** This contact was merged into `target`, which the page opens next. */
  onMerged: (target: Contact) => void;
}) {
  const [merging, setMerging] = useState(false);
  const [picture, setPicture] = useState<ContactPicture>(() => ({
    avatarRef: contact.avatarRef ?? null,
    avatarSource: contact.avatarSource,
  }));
  const [displayName, setDisplayName] = useState(contact.displayName);
  const [description, setDescription] = useState(contact.description ?? "");
  const operatorCard = contact.operatorCard === true;
  // An agent's own card, local or imported: its name, picture and emoji are the
  // agent's, and the card stays while the agent does.
  const agentId = agentCardAgentId(contact);
  const [kind, setKind] = useState<ContactKind>(contact.kind);
  const [isAgent, setIsAgent] = useState(contact.isAgent === true);
  const [isPrimary, setIsPrimary] = useState(contact.isPrimary);
  const [tagsInput, setTagsInput] = useState((contact.tags ?? []).join(", "));
  // An agent card's emoji, the agent's own (the Agent page sets the same one).
  const [emoji, setEmoji] = useState(contact.emoji ?? "");
  // The details as last read. The contact is read again while the editor is
  // open (`contacts.changed`: an agent or another tab renamed it), so a fresh
  // read is taken up at render time for each draft nobody touched, and a save
  // after somebody else's rename never writes the old name back. An edited
  // draft stays the operator's.
  const incomingMeta = {
    displayName: contact.displayName,
    description: contact.description ?? "",
    kind: contact.kind,
    isAgent: contact.isAgent === true,
    isPrimary: contact.isPrimary,
    tagsInput: (contact.tags ?? []).join(", "),
    emoji: contact.emoji ?? "",
  };
  const [metaBase, setMetaBase] = useState(incomingMeta);
  if (
    metaBase.displayName !== incomingMeta.displayName ||
    metaBase.description !== incomingMeta.description ||
    metaBase.kind !== incomingMeta.kind ||
    metaBase.isAgent !== incomingMeta.isAgent ||
    metaBase.isPrimary !== incomingMeta.isPrimary ||
    metaBase.tagsInput !== incomingMeta.tagsInput ||
    metaBase.emoji !== incomingMeta.emoji
  ) {
    setMetaBase(incomingMeta);
    if (displayName === metaBase.displayName) setDisplayName(incomingMeta.displayName);
    if (description === metaBase.description) setDescription(incomingMeta.description);
    if (kind === metaBase.kind) setKind(incomingMeta.kind);
    if (isAgent === metaBase.isAgent) setIsAgent(incomingMeta.isAgent);
    if (isPrimary === metaBase.isPrimary) setIsPrimary(incomingMeta.isPrimary);
    if (tagsInput === metaBase.tagsInput) setTagsInput(incomingMeta.tagsInput);
    if (emoji === metaBase.emoji) setEmoji(incomingMeta.emoji);
  }
  // The operator card's fields for agents. `cardBase` is what the drafts were
  // read from. Agents write these too, so a fresh read of the card is taken up
  // at render time (ui/AGENTS.md) for each field whose draft is untouched, and
  // never over an edit: an edited draft keeps the revision it started from, so
  // saving it over newer notes is refused as a conflict rather than lost.
  const incomingTimezone = contact.timezone ?? "";
  const incomingNotes = contact.agentNotes ?? "";
  const incomingCardKey = `${incomingTimezone}\u0000${contact.agentNotesRevision ?? incomingNotes}`;
  const [seenCardKey, setSeenCardKey] = useState(incomingCardKey);
  const [cardBase, setCardBase] = useState({
    timezone: incomingTimezone,
    agentNotes: incomingNotes,
    agentNotesRevision: contact.agentNotesRevision,
  });
  const [timezone, setTimezone] = useState(incomingTimezone);
  const [agentNotes, setAgentNotes] = useState(incomingNotes);
  if (seenCardKey !== incomingCardKey) {
    setSeenCardKey(incomingCardKey);
    const takeTimezone = timezone === cardBase.timezone;
    const takeNotes = agentNotes === cardBase.agentNotes;
    setCardBase({
      timezone: takeTimezone ? incomingTimezone : cardBase.timezone,
      agentNotes: takeNotes ? incomingNotes : cardBase.agentNotes,
      agentNotesRevision: takeNotes ? contact.agentNotesRevision : cardBase.agentNotesRevision,
    });
    if (takeTimezone) setTimezone(incomingTimezone);
    if (takeNotes) setAgentNotes(incomingNotes);
  }
  const [timezoneRefusal, setTimezoneRefusal] = useState<OperatorCardFieldRefusal | null>(null);
  const [notesRefusal, setNotesRefusal] = useState<(OperatorCardFieldRefusal & { conflict?: boolean }) | null>(null);
  const timezoneDirty = operatorCard && timezone !== cardBase.timezone;
  const notesDirty = operatorCard && agentNotes !== cardBase.agentNotes;
  const notesMaxBytes = operatorCardContext.agentNotesMaxBytes;
  const notesOverLimit = notesDirty && notesMaxBytes !== undefined && utf8ByteLength(agentNotes) > notesMaxBytes;
  const handle = contactHandle(contact);
  const claimedName = contactClaimedName(contact);
  // Beside the name in the title, as drafted, like the name itself.
  const titleEmoji = agentCardEmoji({ agentId, emoji });

  // The Trusted switch, on a person's card only. It is read again when the card's channels change.
  const trust = useContactTrustDraft(
    gw,
    operatorCard || agentId || contact.isAgent || contact.kind === "operator" ? undefined : contact.id,
    (contact.channels ?? []).map((c) => `${c.id}:${c.channel}:${c.address}:${c.account ?? ""}:${c.verifiedBy ?? ""}`).join("|"),
  );

  // The row linking an agent's card to its agent is shown, never drafted: only
  // the runtime writes it, so it is neither edited, reordered nor removed here.
  const agentLinks = (contact.channels ?? []).filter(isAgentCardLink);
  const [channels, setChannels] = useState<DraftChannel[]>(
    () => (contact.channels ?? []).filter((c) => !isAgentCardLink(c)).map((c) => ({ ...c })),
  );
  const [deletedIds, setDeletedIds] = useState<string[]>([]);

  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // After a new channel is added, scroll it into view and focus the address input.
  const [pendingScrollId, setPendingScrollId] = useState<string | null>(null);
  const channelsListRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!pendingScrollId) return;
    const root = channelsListRef.current;
    if (!root) return;
    const el = root.querySelector<HTMLElement>(`[data-channel-id="${pendingScrollId}"]`);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      const input = el.querySelector<HTMLInputElement>('input[data-channel-address="1"]');
      if (input) input.focus();
    }
    setPendingScrollId(null);
  }, [pendingScrollId, channels.length]);

  // Only an agent card has an emoji to change.
  const emojiDirty = agentId !== undefined && emoji !== (contact.emoji ?? "");
  const metaDirty =
    displayName !== contact.displayName ||
    description !== (contact.description ?? "") ||
    kind !== contact.kind ||
    isAgent !== (contact.isAgent === true) ||
    isPrimary !== contact.isPrimary ||
    tagsInput !== (contact.tags ?? []).join(", ") ||
    emojiDirty ||
    timezoneDirty ||
    notesDirty;

  const markChannelDirty = (id: string, patch: Partial<DraftChannel>) => {
    setChannels((prev) =>
      prev.map((c) => (c.id === id ? { ...c, ...patch, _state: c._state === "new" ? "new" : "dirty" } : c)),
    );
  };

  const addDraftChannel = () => {
    const id = newDraftId();
    setChannels((prev) => [
      ...prev,
      {
        id,
        contactId: contact.id,
        listId: contact.listId,
        channel: "email",
        account: null,
        address: "",
        urgencies: [],
        priority: 0, // recomputed from position on save
        verified: false,
        notifyVia: null,
        _state: "new",
      },
    ]);
    setPendingScrollId(id);
  };

  const onChannelDragEnd = (result: DropResult) => {
    const { source, destination } = result;
    if (!destination) return;
    if (source.index === destination.index) return;
    setChannels((prev) => {
      const next = [...prev];
      const [moved] = next.splice(source.index, 1);
      next.splice(destination.index, 0, moved);
      return next;
    });
  };

  const removeChannel = (id: string) => {
    const target = channels.find((c) => c.id === id);
    if (!target) return;
    if (target._state === "new") {
      setChannels((prev) => prev.filter((c) => c.id !== id));
    } else {
      setChannels((prev) => prev.filter((c) => c.id !== id));
      setDeletedIds((prev) => [...prev, id]);
    }
  };

  /**
   * The operator card's own fields are refused inline, beside the field, in
   * words for the operator. True when the error was one of those.
   */
  const showCardFieldRefusal = (error: Error & { code?: string; payload?: Record<string, unknown> }): boolean => {
    if (error.code === "invalid_timezone") {
      const suggestions = Array.isArray(error.payload?.suggestions)
        ? (error.payload.suggestions as unknown[]).filter((zone): zone is string => typeof zone === "string")
        : [];
      setTimezoneRefusal({
        message: `\u201c${timezone}\u201d is not a timezone your agents can use. Choose a place from the list.`,
        suggestions,
      });
      return true;
    }
    if (error.code === "notes_too_long") {
      const maxBytes = typeof error.payload?.maxBytes === "number" ? error.payload.maxBytes : notesMaxBytes;
      setNotesRefusal({
        message: maxBytes !== undefined
          ? `Too long to save: the notes may hold at most ${formatBytes(maxBytes)}.`
          : "Too long to save: shorten the notes and try again.",
      });
      return true;
    }
    if (error.code === "revision_conflict") {
      setNotesRefusal({
        conflict: true,
        message:
          "These notes changed after you opened them, most likely an agent adding to them. Copy anything of yours you want to keep, then load the latest notes.",
      });
      return true;
    }
    return false;
  };

  const save = async () => {
    if (notesOverLimit) return;
    // Asked before anything is saved, so the card is never half applied.
    if (trust.dirty && trust.trusted && !trust.chat) {
      setErr("Choose which of your chats their messages reach, then save.");
      return;
    }
    setSaving(true);
    setErr(null);
    setTimezoneRefusal(null);
    setNotesRefusal(null);

    // The details go first and alone: a refusal of them (a timezone, the
    // notes) keeps the editor open with every draft, so nothing else may have
    // been applied yet, or a second Save would add the same channel twice.
    if (metaDirty) {
      const tags = tagsInput.split(",").map((t) => t.trim()).filter(Boolean);
      try {
        await gwCall(gw, "contacts.update", {
          id: contact.id,
          displayName: displayName.trim(),
          description: description.trim() || null,
          kind,
          isAgent,
          isPrimary,
          tags,
          // An agent card's emoji, only when changed: empty clears it, and the
          // runtime refuses one it cannot show, in a sentence shown below.
          ...(emojiDirty ? { emoji: emoji.trim() || null } : {}),
          // The card's own fields, only when changed: the runtime checks the
          // zone strictly and refuses notes written over a newer revision.
          ...(timezoneDirty ? { timezone } : {}),
          ...(notesDirty
            ? {
                agentNotes: agentNotes.trim() ? agentNotes : null,
                ...(cardBase.agentNotesRevision ? { agentNotesRevision: cardBase.agentNotesRevision } : {}),
              }
            : {}),
        });
      } catch (e) {
        const error = e as Error & { code?: string; payload?: Record<string, unknown> };
        if (!showCardFieldRefusal(error)) setErr(`Contact details were not saved: ${error.message}`);
        setSaving(false);
        return;
      }
    }

    // Beside the details and before the channels, for the same reason: a refusal keeps the editor open.
    if (trust.dirty) {
      try {
        await contactTrustSet(
          gw,
          contact.id,
          trust.trusted ? { trusted: true, messageSessionKey: trust.chat } : { trusted: false },
        );
      } catch (e) {
        setErr(`Trusted was not changed: ${(e as Error).message}`);
        setSaving(false);
        return;
      }
    }

    const tasks: Array<{ label: string; run: () => Promise<unknown> }> = [];
    for (const id of deletedIds) {
      tasks.push({
        label: `delete channel ${id}`,
        run: () => gwCall(gw, "contacts.channels.delete", { id }),
      });
    }

    // Priority is derived from position. Top of the list = highest priority
    // (server orders channels by priority DESC).
    const total = channels.length;
    const originalById = new Map((contact.channels ?? []).map((c) => [c.id, c]));

    for (let i = 0; i < channels.length; i++) {
      const ch = channels[i];
      const desiredPriority = total - i;
      const original = originalById.get(ch.id);
      const priorityChanged = original ? original.priority !== desiredPriority : false;

      if (ch._state === "new") {
        const addr = ch.address.trim();
        if (!addr) continue; // skip empty drafts
        const decl = channelDeclarationsById.get(ch.channel.trim().toLowerCase());
        const built = decl ? buildChannelRowTargetPayload(decl, { address: addr, account: ch.account ?? "", label: ch.label ?? "" }, ch.targetMetadata) : null;
        tasks.push({
          label: `add channel ${ch.channel}`,
          run: () => gwCall(gw, "contacts.channels.add", {
            contactId: contact.id,
            channel: ch.channel,
            address: addr,
            account: (ch.account ?? "").trim() || null,
            ...(built?.targetMetadata ? { targetMetadata: built.targetMetadata } : {}),
            priority: desiredPriority,
            // Recorded as the operator's by the runtime (`verifiedBy`).
            verified: ch.verified,
          }),
        });
      } else if (ch._state === "dirty" || priorityChanged) {
        const legacyOperatorPromotion =
          operatorCard &&
          Boolean(original?.verified) &&
          original?.verifiedBy == null &&
          ch.verified &&
          ch.verifiedBy === "operator";
        const verifiedChanged = original ? original.verified !== ch.verified || legacyOperatorPromotion : false;
        const decl = channelDeclarationsById.get(ch.channel.trim().toLowerCase());
        const built =
          decl && (ch.targetMetadata || ch.address !== original?.address)
            ? buildChannelRowTargetPayload(
                decl,
                { address: ch.address.trim(), account: ch.account ?? "", label: ch.label ?? "" },
                ch.targetMetadata,
              )
            : null;
        tasks.push({
          label: `update channel ${ch.channel}`,
          run: () => gwCall(gw, "contacts.channels.update", {
            id: ch.id,
            address: ch.address.trim(),
            account: (ch.account ?? "").trim() || null,
            ...(built?.targetMetadata ? { targetMetadata: built.targetMetadata } : {}),
            priority: desiredPriority,
            // Only a change or explicit operator promotion: the runtime checks the caller is the operator.
            ...(verifiedChanged ? { verified: ch.verified } : {}),
          }),
        });
      }
    }

    if (!metaDirty && !trust.dirty && tasks.length === 0) {
      setSaving(false);
      onClose();
      return;
    }

    const results = await Promise.allSettled(tasks.map((t) => t.run()));
    const failures = results
      .map((r, i) => (r.status === "rejected" ? { label: tasks[i].label, reason: (r.reason as Error).message } : null))
      .filter((x): x is { label: string; reason: string } => x !== null);

    setSaving(false);
    if (failures.length > 0) {
      setErr(`${failures.length} change(s) failed: ${failures.map((f) => `${f.label} (${f.reason})`).join("; ")}`);
    }
    // Still refresh so the user sees the partial success.
    onSaved();
  };

  const reloadNotes = () => {
    // Take the notes as last read, and read again: a newer read is then taken
    // up too, because the draft no longer differs from what it came from.
    setCardBase((base) => ({ ...base, agentNotes: incomingNotes, agentNotesRevision: contact.agentNotesRevision }));
    setAgentNotes(incomingNotes);
    setNotesRefusal(null);
    onRefreshOperatorCard();
  };

  const deleteContact = async () => {
    if (!confirm(`Delete contact '${contact.displayName}' and all their channels?`)) return;
    try {
      await gwCall(gw, "contacts.delete", { id: contact.id });
      onDeleted();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const selfRegisteredDeclarations = useMemo(
    () => (operatorCard ? channelDeclarations.filter((d) => d.addressing.kind === "self-registered") : []),
    [channelDeclarations, operatorCard],
  );
  const selectableChannels = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const decl of channelDeclarations) {
      if (decl.addressing.kind !== "configured") continue;
      const id = decl.id.trim().toLowerCase();
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    for (const id of COMMON_CHANNELS) {
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  }, [channelDeclarations]);
  const editorModeUntil = formatModeUntil(activeMode?.endsAt);

  return (
    <>
      <SheetHeader className="pr-8">
        <div className="flex items-start gap-4">
          <ContactAvatarEditor
            contact={{ ...contact, ...picture }}
            gateway={gw}
            onChanged={(next) => {
              setPicture(next);
              onPictureChanged();
            }}
          />
          <div className="min-w-0 space-y-1.5">
            <SheetTitle className="flex items-center gap-2">
              <span className={`text-xs px-2 py-0.5 rounded-full border ${KIND_BADGE_CLASS}`}>{kind}</span>
              {titleEmoji ? <span data-contact-emoji={contact.id}>{titleEmoji}</span> : null}
              <span>{displayName || "Untitled contact"}</span>
              {isPrimary && <Star className="w-4 h-4 text-amber-500 fill-amber-500" />}
            </SheetTitle>
            {(handle || claimedName) && (
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {handle ? <ContactHandle handle={handle} /> : null}
                {claimedName ? <span data-contact-claimed-name="true">They call themselves: {claimedName}</span> : null}
              </div>
            )}
            <SheetDescription>
              {operatorCard
                ? <>This is your own card: its name, description and picture are how you appear in chats and to your connections. Changes are applied when you click <strong>Save</strong>.</>
                : agentId
                  ? (
                    <span data-agent-card-note={agentId}>
                      This is the agent&rsquo;s own card: renaming it renames the agent, and its picture and emoji are the agent&rsquo;s too.{" "}
                      <RouterLink
                        to={agentPagePath(agentId)}
                        className="font-medium text-foreground underline underline-offset-4 hover:text-primary"
                      >
                        Open the agent
                      </RouterLink>
                    </span>
                  )
                  : <>Edit details and channels. Changes are applied when you click <strong>Save</strong>.</>}
            </SheetDescription>
          </div>
        </div>
      </SheetHeader>

      <div className="mt-6 space-y-6">
        {operatorCard && activeMode ? (
          <div className="rounded-lg border border-border bg-muted/20 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
              <Radio className="h-3.5 w-3.5 text-primary shrink-0" aria-hidden="true" />
              <span className="text-muted-foreground">Active alert mode:</span>
              <span className="font-semibold text-foreground">{activeMode.modeName}</span>
              <span className="text-muted-foreground">· set by {formatModeActor(activeMode.setBy)}</span>
              {editorModeUntil ? (
                <span className="text-muted-foreground">· {editorModeUntil.full}</span>
              ) : null}
            </div>
            <RouterLink
              to="/admin/alerts"
              className="shrink-0 font-medium text-primary underline-offset-4 hover:underline"
            >
              Admin &gt; Alerts
            </RouterLink>
          </div>
        ) : null}

        <ContactTrustSection name={displayName.trim() || "This contact"} draft={trust} />

        {/* Details */}
        <section className="space-y-3">
          <h3 className="text-sm font-semibold text-foreground">Details</h3>
          <div className="grid gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="contact-name">Display name</Label>
              <Input
                id="contact-name"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="contact-description">Description</Label>
              <Input
                id="contact-description"
                placeholder={operatorCard ? "e.g. Head of AI" : "One line about who this is"}
                maxLength={200}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
            {agentId ? (
              <div className="grid gap-1.5">
                <Label htmlFor="contact-emoji">Emoji</Label>
                <Input
                  id="contact-emoji"
                  className="w-24"
                  autoComplete="off"
                  value={emoji}
                  onChange={(e) => setEmoji(e.target.value)}
                />
                <p className="text-xs text-muted-foreground">One emoji, shown beside the agent&rsquo;s name. Leave it empty for none.</p>
              </div>
            ) : null}
            {/* Under each other on a phone, where half the card is too narrow for the switch's words. */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label htmlFor="contact-kind">Kind</Label>
                <Select value={kind} onValueChange={(v) => setKind(v as ContactKind)} disabled={operatorCard}>
                  <SelectTrigger id="contact-kind">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {KIND_OPTIONS.map((k) => (
                      <SelectItem key={k} value={k}>{k}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid gap-1.5">
                <Label className="invisible hidden sm:block">Primary</Label>
                <div className="flex min-h-10 items-center gap-2 rounded-md border border-input bg-background px-3 py-1.5">
                  <Switch
                    id="contact-primary"
                    checked={isPrimary}
                    onCheckedChange={setIsPrimary}
                    disabled={operatorCard}
                  />
                  <Label htmlFor="contact-primary" className="cursor-pointer text-sm font-normal">
                    Primary {kind} for this list
                  </Label>
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 rounded-md border border-input bg-background px-3 py-2">
              {/* An agent's card stays an agent's (the runtime refuses the change). */}
              <Switch id="contact-is-agent" checked={isAgent} onCheckedChange={setIsAgent} disabled={agentId !== undefined} />
              <Label htmlFor="contact-is-agent" className="cursor-pointer text-sm font-normal">
                This contact is an agent, not a person
              </Label>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="contact-tags">Tags</Label>
              <Input
                id="contact-tags"
                placeholder="Comma separated, e.g. admin, vip"
                value={tagsInput}
                onChange={(e) => setTagsInput(e.target.value)}
              />
            </div>
          </div>
        </section>

        {operatorCard ? (
          <OperatorCardAgentFields
            timezone={timezone}
            onTimezoneChange={(zone) => {
              setTimezone(zone);
              setTimezoneRefusal(null);
            }}
            timezoneHint={operatorCardContext.timezoneHint}
            timezoneRefusal={timezoneRefusal}
            language={contact.language ?? undefined}
            agentNotes={agentNotes}
            onAgentNotesChange={setAgentNotes}
            agentNotesMaxBytes={notesMaxBytes}
            notesRefusal={notesRefusal}
            onReloadNotes={reloadNotes}
          />
        ) : null}

        {/* Channels */}
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-foreground">
              Channels <span className="text-muted-foreground font-normal">({channels.length + agentLinks.length + selfRegisteredDeclarations.length})</span>
            </h3>
            <Button variant="outline" size="sm" onClick={addDraftChannel}>
              <Plus className="w-4 h-4 mr-1" />
              Add channel
            </Button>
          </div>

          {selfRegisteredDeclarations.length > 0 && (
            <div className="space-y-2">
              {selfRegisteredDeclarations.map((decl) => (
                <SelfRegisteredChannelRow
                  key={decl.id}
                  contactId={contact.id}
                  declaration={decl}
                  gw={gw}
                />
              ))}
            </div>
          )}

          {channels.length === 0 && agentLinks.length === 0 && selfRegisteredDeclarations.length === 0 && (
            <p className="text-sm text-muted-foreground italic">
              No channels yet. Add one to let agents reach this contact.
            </p>
          )}

          {agentLinks.map((link) => (
            <AgentCardLinkRow key={link.id} channel={link} />
          ))}

          {channels.length > 1 && (
            <p className="text-xs text-muted-foreground">
              Drag to reorder. Modes try channels in this order.
            </p>
          )}

          <DragDropContext onDragEnd={onChannelDragEnd}>
            <Droppable droppableId="channels">
              {(provided) => (
                <div
                  ref={(el) => {
                    provided.innerRef(el);
                    channelsListRef.current = el;
                  }}
                  {...provided.droppableProps}
                  className="space-y-2"
                >
                  {channels.map((ch, index) => (
                    <Draggable key={ch.id} draggableId={ch.id} index={index}>
                      {(dragProvided, snapshot) => (
                        <div
                          ref={dragProvided.innerRef}
                          {...dragProvided.draggableProps}
                          data-channel-id={ch.id}
                          className={snapshot.isDragging ? "opacity-90" : ""}
                        >
                          <ChannelEditor
                            draft={ch}
                            index={index}
                            gw={gw}
                            metadata={contact.metadata}
                            operatorCard={operatorCard}
                            declaration={channelDeclarationsById.get(ch.channel.trim().toLowerCase())}
                            selectableChannels={selectableChannels}
                            dragHandleProps={dragProvided.dragHandleProps}
                            onChange={(patch) => markChannelDirty(ch.id, patch)}
                            onRemove={() => removeChannel(ch.id)}
                          />
                        </div>
                      )}
                    </Draggable>
                  ))}
                  {provided.placeholder}
                </div>
              )}
            </Droppable>
          </DragDropContext>
        </section>

        {err && (
          <Notice tone="danger" accent>
            <NoticeText>{err}</NoticeText>
          </Notice>
        )}
      </div>

      <SheetFooter className="mt-6 pt-4 border-t border-border gap-2 sm:gap-2">
        {/* The operator's own card and an agent's own card are never deleted (the */}
        {/* runtime refuses it too), nor merged, in either direction. */}
        {operatorCard || agentId ? <span className="sm:mr-auto" /> : (
          <div className="flex flex-wrap gap-2 sm:mr-auto">
            <Button
              variant="outline"
              className="border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive"
              onClick={deleteContact}
            >
              <Trash2 className="w-4 h-4 mr-1" />
              Delete contact
            </Button>
            <Button variant="outline" onClick={() => setMerging(true)}>
              <Merge className="w-4 h-4 mr-1" aria-hidden="true" />
              Merge into…
            </Button>
          </div>
        )}
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button onClick={save} disabled={saving || notesOverLimit}>
          {saving ? "Saving…" : "Save"}
        </Button>
      </SheetFooter>
      {operatorCard || agentId ? null : (
        <ContactMergeDialog
          open={merging}
          source={contact}
          lists={lists}
          gateway={gw}
          onClose={() => setMerging(false)}
          onMerged={(target) => {
            setMerging(false);
            onMerged(target as Contact);
          }}
        />
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Channel editor row
// ---------------------------------------------------------------------------

/**
 * The row that links an agent's card to its agent (its address is the agent's
 * id). Shown as it is: only the runtime writes it, so it has no controls.
 */
function AgentCardLinkRow({ channel }: { channel: ContactChannel }) {
  return (
    <div className="rounded-md border border-border bg-muted/40 p-3 space-y-1" data-agent-link-row={channel.id}>
      <div className="flex items-center gap-2 min-w-0">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium px-2 py-1 rounded bg-muted">
          <Bot className="w-3.5 h-3.5" aria-hidden="true" />
          {channel.channel}
        </span>
        <code className="min-w-0 truncate text-xs text-muted-foreground">{channel.address}</code>
        <VerifiedTick channel={channel} className="w-4 h-4" />
      </div>
      <p className="text-xs text-muted-foreground">Links this card to its agent. Only Arc changes it.</p>
    </div>
  );
}

function SelfRegisteredChannelRow({
  contactId,
  declaration,
  gw,
}: {
  contactId: string;
  declaration: NotificationChannelDeclaration;
  gw: GwClient;
}) {
  const avail = formatAvailabilityBadge(declaration);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<TestContactChannelResult | null>(null);

  const runTest = async () => {
    setTesting(true);
    setResult(null);
    try {
      const res = await testContactChannel(gw, { contactId, channel: declaration.id });
      setResult(res);
    } finally {
      setTesting(false);
    }
  };

  return (
    <div
      data-testid={`self-registered-row-${declaration.id}`}
      className="rounded-md border border-border bg-muted/30 p-3 space-y-1.5"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium px-2 py-1 rounded bg-muted">
          <ChannelGlyph declaration={declaration} active={avail.available} className="w-3.5 h-3.5" />
          {declaration.label}
        </span>
        <Badge variant="outline" className="text-[10px] font-normal">
          Self-registered
        </Badge>
        <span
          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
            avail.available
              ? "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--tone-success-fg))]"
              : "bg-muted text-muted-foreground"
          }`}
        >
          {avail.available ? <Check className="w-2.5 h-2.5" aria-hidden="true" /> : <AlertTriangle className="w-2.5 h-2.5" aria-hidden="true" />}
          {avail.label}
        </span>
        {declaration.testable && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="ml-auto h-7 px-2.5 text-xs"
            disabled={testing}
            onClick={() => void runTest()}
          >
            {testing ? <Loader2 className="w-3 h-3 animate-spin mr-1" aria-hidden="true" /> : <Send className="w-3 h-3 mr-1" aria-hidden="true" />}
            {testing ? "Testing…" : "Test"}
          </Button>
        )}
      </div>
      {result && (
        <p className={`text-xs ${result.ok ? "text-[hsl(var(--tone-success-fg))]" : "text-destructive"}`}>
          {result.ok ? "Test sent" : `Test failed: ${result.availabilityReason || result.error || "send_failed"}`}
        </p>
      )}
    </div>
  );
}

function ChannelEditor({
  draft,
  index,
  gw,
  metadata,
  operatorCard,
  declaration,
  selectableChannels,
  dragHandleProps,
  onChange,
  onRemove,
}: {
  draft: DraftChannel;
  index: number;
  gw: GwClient;
  /** The contact's metadata, for the connection a remote channel belongs to. */
  metadata: Record<string, unknown> | null;
  operatorCard: boolean;
  declaration?: NotificationChannelDeclaration;
  selectableChannels: readonly string[];
  dragHandleProps: DraggableProvidedDragHandleProps | null | undefined;
  onChange: (patch: Partial<DraftChannel>) => void;
  onRemove: () => void;
}) {
  const isNew = draft._state === "new";
  const isDirty = draft._state === "dirty";
  const needsOperatorPromotion = operatorCard && !isNew && draft.verified && draft.verifiedBy == null;
  const isEffectivelyVerified = operatorCard ? draft.verified && draft.verifiedBy === "operator" : draft.verified;
  const Icon = CHANNEL_ICON[draft.channel] ?? Globe;
  // A connection's channel: its address is an internal key, never shown or edited.
  const remote = isNew ? undefined : remoteChannelLabel(draft, metadata);
  const canTestRow = operatorCard && !isNew && declaration?.testable === true;
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestContactChannelResult | null>(null);

  const runRowTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await testContactChannel(gw, { contactId: draft.contactId, rowId: draft.id });
      setTestResult(res);
    } finally {
      setTesting(false);
    }
  };

  // Provider suggestion (hint when address matches a known provider).
  // Only meaningful when a new channel is being drafted.
  const [suggestion, setSuggestion] = useState<{ providerName: string; accountId: string | null } | null>(null);

  useEffect(() => {
    if (!isNew) { setSuggestion(null); return; }
    const addr = draft.address.trim();
    if (!addr || !draft.channel) { setSuggestion(null); return; }
    const cancelToken = { cancelled: false };
    const t = setTimeout(async () => {
      try {
        const data = await gwCall<{ providers: Array<{ providerName: string; accountId: string | null }> }>(
          gw, "contacts.findProviderForAddress", { channel: draft.channel, address: addr },
        );
        if (cancelToken.cancelled) return;
        if (data.providers && data.providers.length > 0) {
          setSuggestion({ providerName: data.providers[0].providerName, accountId: data.providers[0].accountId });
        } else {
          setSuggestion(null);
        }
      } catch { /* ignore */ }
    }, 300);
    return () => { cancelToken.cancelled = true; clearTimeout(t); };
  }, [gw, draft.channel, draft.address, isNew]);

  return (
    <div className={`rounded-md border p-3 space-y-2 ${
      isNew ? "border-dashed border-primary/40 bg-primary/5" : "border-border bg-card"
    }`}>
      <div className="flex items-center gap-2">
        <button
          type="button"
          {...(dragHandleProps ?? {})}
          className="p-1 -ml-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted cursor-grab active:cursor-grabbing"
          aria-label="Drag to reorder"
        >
          <GripVertical className="w-4 h-4" />
        </button>

        <span
          className="text-[10px] font-mono w-5 text-center rounded bg-muted text-muted-foreground"
          title="Priority rank"
        >
          #{index + 1}
        </span>

        {isNew ? (
          <Select value={draft.channel} onValueChange={(v) => onChange({ channel: v })}>
            <SelectTrigger className="h-8 w-32 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {selectableChannels.map((c) => (
                <SelectItem key={c} value={c}>{c}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium px-2 py-1 rounded bg-muted">
            <Icon className="w-3.5 h-3.5" />
            {draft.channel}
          </span>
        )}

        {isEffectivelyVerified && !isNew && draft._state !== "dirty" && <VerifiedTick channel={draft} className="w-4 h-4" />}
        {operatorCard && !isNew && !isEffectivelyVerified && (
          <span
            data-testid={`channel-unverified-${draft.id}`}
            className="inline-flex items-center gap-1 text-[11px] font-medium text-[hsl(var(--tone-warning-fg))]"
          >
            <AlertTriangle className="w-3 h-3" aria-hidden="true" />
            Not verified
          </span>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 px-2 text-xs"
          onClick={() =>
            needsOperatorPromotion
              ? onChange({ verified: true, verifiedBy: "operator" })
              : onChange({
                  verified: !draft.verified,
                  ...(operatorCard ? { verifiedBy: !draft.verified ? "operator" : null } : {}),
                })
          }
        >
          {isEffectivelyVerified ? "Unverify" : "Verify"}
        </Button>
        {canTestRow && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2 text-xs"
            disabled={isDirty || testing}
            title={isDirty ? "Save changes before testing" : `Send a test alert to ${draft.address}`}
            onClick={() => void runRowTest()}
          >
            {testing ? <Loader2 className="w-3 h-3 animate-spin mr-1" aria-hidden="true" /> : <Send className="w-3 h-3 mr-1" aria-hidden="true" />}
            {testing ? "Testing…" : "Test"}
          </Button>
        )}
        {isNew && (
          <Badge variant="outline" className="text-[10px] border-primary/30 text-primary bg-primary/5">
            new
          </Badge>
        )}
        {draft._state === "dirty" && (
          <Badge variant="outline" className="text-[10px] border-amber-300 text-amber-700 bg-amber-50">
            unsaved
          </Badge>
        )}

        <button
          onClick={onRemove}
          className="ml-auto p-1 rounded hover:bg-destructive/10 text-muted-foreground hover:text-destructive transition-colors"
          aria-label="Remove channel"
          type="button"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {remote ? (
        <p className="text-sm text-foreground" data-remote-channel={draft.id}>
          {remote.kind}
          {remote.name ? <span className="text-muted-foreground"> · {remote.name}</span> : null}
        </p>
      ) : null}

      {remote ? null : (
        <div className="grid gap-2 sm:grid-cols-2">
          <div className="grid gap-1 sm:col-span-2">
            <Label className="text-xs">Address</Label>
            <Input
              data-channel-address="1"
              value={draft.address}
              onChange={(e) => onChange({ address: e.target.value })}
              placeholder={draft.channel === "email" ? "alice@example.com" : "chat id / handle / number"}
            />
          </div>
          <div className="grid gap-1 sm:col-span-2">
            <Label className="text-xs">Account (optional)</Label>
            <Input
              value={draft.account ?? ""}
              onChange={(e) => onChange({ account: e.target.value })}
              placeholder="provider account id"
            />
          </div>
        </div>
      )}

      {testResult && (
        <p
          data-testid={`channel-test-result-${draft.id}`}
          className={`text-xs ${testResult.ok ? "text-[hsl(var(--tone-success-fg))]" : "text-destructive"}`}
        >
          {testResult.ok
            ? "Test sent"
            : `Test failed: ${testResult.availabilityReason || testResult.error || "send_failed"}`}
        </p>
      )}

      {suggestion && suggestion.accountId && (draft.account ?? "").trim() !== suggestion.accountId && (
        <div className="text-xs text-brand-icon bg-brand-icon/10 border border-brand-icon/30 rounded px-2 py-1 flex items-center justify-between gap-2">
          <span>
            Provider <strong>{suggestion.providerName}</strong> already serves this address. Set <code>account</code> to <code>{suggestion.accountId}</code>?
          </span>
          <button
            type="button"
            onClick={() => suggestion.accountId && onChange({ account: suggestion.accountId })}
            className="px-2 py-0.5 rounded bg-primary text-primary-foreground text-xs"
          >Use it</button>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// New contact dialog
// ---------------------------------------------------------------------------

function NewContactDialog({
  listId,
  gw,
  onClose,
  onCreated,
}: {
  listId: string;
  gw: GwClient;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const [displayName, setDisplayName] = useState("");
  const [kind, setKind] = useState<ContactKind>("external");
  const [tagsInput, setTagsInput] = useState("");
  const [isPrimary, setIsPrimary] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true); setErr(null);
    try {
      const tags = tagsInput.split(",").map((t) => t.trim()).filter(Boolean);
      const data = await gwCall<{ contact: Contact }>(gw, "contacts.create", {
        listId, displayName: displayName.trim(), kind, isPrimary, tags,
      });
      onCreated(data.contact.id);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>New contact</DialogTitle>
        <DialogDescription>Create a contact, then add channels in the editor.</DialogDescription>
      </DialogHeader>
      <div className="grid gap-3 py-2">
        <div className="grid gap-1.5">
          <Label htmlFor="new-contact-name">Display name</Label>
          <Input
            id="new-contact-name"
            autoFocus
            placeholder="e.g. Alice Smith"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="new-contact-kind">Kind</Label>
          <Select value={kind} onValueChange={(v) => setKind(v as ContactKind)}>
            <SelectTrigger id="new-contact-kind">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {KIND_OPTIONS.map((k) => (
                <SelectItem key={k} value={k}>{k}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="new-contact-tags">Tags</Label>
          <Input
            id="new-contact-tags"
            placeholder="Comma separated, e.g. admin, vip"
            value={tagsInput}
            onChange={(e) => setTagsInput(e.target.value)}
          />
        </div>
        <label className="flex items-center gap-2 text-sm">
          <Switch checked={isPrimary} onCheckedChange={setIsPrimary} />
          <span>Primary {kind} for this list</span>
        </label>
        {err && <div className="text-xs text-destructive">{err}</div>}
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button onClick={submit} disabled={busy || !displayName.trim()}>
          {busy ? "Creating…" : "Create contact"}
        </Button>
      </DialogFooter>
    </>
  );
}

// ---------------------------------------------------------------------------
// New list dialog
// ---------------------------------------------------------------------------

function NewListDialog({
  gw,
  projectIds,
  onClose,
  onCreated,
}: {
  gw: GwClient;
  projectIds?: string[];
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const projectGuard = useProjectActionGuard("create");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async () => {
    if (projectGuard.disabled) return;
    setBusy(true); setErr(null);
    try {
      const data = await gwCall<{ list: ContactList }>(gw, "contacts.lists.create", {
        name: name.trim(),
        description: description.trim() || null,
        projectIds,
      });
      onCreated(data.list.id);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>New contact list</DialogTitle>
        <DialogDescription>Organise contacts into named groups.</DialogDescription>
      </DialogHeader>
      <div className="grid gap-3 py-2">
        <div className="grid gap-1.5">
          <Label htmlFor="new-list-name">Name</Label>
          <Input
            id="new-list-name"
            autoFocus
            placeholder="e.g. Conference 2026 attendees"
            value={name}
            disabled={projectGuard.disabled}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="new-list-desc">Description (optional)</Label>
          <Input
            id="new-list-desc"
            value={description}
            disabled={projectGuard.disabled}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>
        {err && <div className="text-xs text-destructive">{err}</div>}
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <ProjectActionGuardTooltip reason={projectGuard.reason}>
          <Button onClick={submit} disabled={busy || projectGuard.disabled || !name.trim()}>
            {busy ? "Creating…" : "Create list"}
          </Button>
        </ProjectActionGuardTooltip>
      </DialogFooter>
    </>
  );
}

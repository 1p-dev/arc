import { useCallback, useEffect, useMemo, useState } from "react";
import PageShell from "@/components/PageShell";
import { useGateway } from "@/gateway/hooks";
import { Plus, Trash2, Pencil, Check, X, Star } from "lucide-react";

// ---------------------------------------------------------------------------
// Types matching plugin/src/runtime-v4/types.ts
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
  urgencies: string[];
  priority: number;
  verified: boolean;
  notifyVia: string | null;
};

type Contact = {
  id: string;
  listId: string;
  workspaceId: string;
  displayName: string;
  kind: ContactKind;
  isPrimary: boolean;
  metadata: Record<string, unknown> | null;
  tags: string[];
  channels: ContactChannel[];
};

const KIND_OPTIONS: ContactKind[] = ["operator", "team", "customer", "external"];
const KIND_BADGE: Record<ContactKind, string> = {
  operator: "bg-blue-100 text-blue-700 border-blue-200",
  team:     "bg-emerald-100 text-emerald-700 border-emerald-200",
  customer: "bg-violet-100 text-violet-700 border-violet-200",
  external: "bg-slate-100 text-slate-700 border-slate-200",
};

const COMMON_CHANNELS = ["email", "telegram", "whatsapp", "slack", "sms", "web"];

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

type WorkspaceSummary = { id: string; name: string; slug?: string };

export default function Contacts() {
  const gw = useGateway();

  const [lists, setLists] = useState<ContactList[]>([]);
  const [activeListId, setActiveListId] = useState<string>("list_main");
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [filterTags, setFilterTags] = useState<string>("");
  const [search, setSearch] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // Workspace-scope context. Contacts in the DB carry a `workspaceId`
  // and the flow runtime only sees contacts in the workspace the flow
  // runs in. Without this selector, the page silently showed all
  // contacts across workspaces while a flow in a different workspace
  // got "no primary operator" -- caught 2026-05-17.
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>("__all__");

  const [showNewList, setShowNewList] = useState(false);
  const [showNewContact, setShowNewContact] = useState(false);
  const [editingChannelOnContact, setEditingChannelOnContact] = useState<string | null>(null);

  const refreshLists = useCallback(async () => {
    try {
      const data = await gwCall<{ lists: ContactList[] }>(gw, "contacts.lists.list");
      setLists(Array.isArray(data.lists) ? data.lists : []);
    } catch (e) {
      setError((e as Error).message);
      setLists([]);
    }
  }, [gw]);

  const refreshContacts = useCallback(async () => {
    setLoading(true);
    try {
      const tags = filterTags.split(",").map((t) => t.trim()).filter(Boolean);
      const data = await gwCall<{ contacts: Contact[] }>(gw, "contacts.list", {
        listId: activeListId,
        query: search || undefined,
        tags: tags.length ? tags : undefined,
        limit: 500,
      });
      setContacts(Array.isArray(data.contacts) ? data.contacts : []);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
      setContacts([]);
    } finally {
      setLoading(false);
    }
  }, [gw, activeListId, search, filterTags]);

  const refreshWorkspaces = useCallback(async () => {
    try {
      const data = await gwCall<{ workspaces: WorkspaceSummary[] }>(gw, "workspace.list");
      setWorkspaces(Array.isArray(data.workspaces) ? data.workspaces : []);
    } catch {
      // Workspace list is best-effort; falling back to "__all__" view
      // is fine. The badge column will still show each contact's
      // workspaceId as raw uuid.
      setWorkspaces([]);
    }
  }, [gw]);

  useEffect(() => { refreshLists(); }, [refreshLists]);
  useEffect(() => { refreshContacts(); }, [refreshContacts]);
  useEffect(() => { refreshWorkspaces(); }, [refreshWorkspaces]);

  const activeList = useMemo(
    () => (Array.isArray(lists) ? lists.find((l) => l.id === activeListId) : undefined) ?? null,
    [lists, activeListId],
  );

  // Map workspaceId -> display label for the badge column.
  const workspaceLabelById = useMemo(() => {
    const m = new Map<string, string>();
    for (const w of workspaces) m.set(w.id, w.slug || w.name || w.id);
    return m;
  }, [workspaces]);

  // Client-side workspace filter. The gateway's contacts.list doesn't
  // accept workspaceId today, so we fetch everything and filter here.
  // For mai-scale (< 100 contacts) this is fine; revisit if it grows.
  const filteredContacts = useMemo(() => {
    if (selectedWorkspaceId === "__all__") return contacts;
    return contacts.filter((c) => c.workspaceId === selectedWorkspaceId);
  }, [contacts, selectedWorkspaceId]);

  return (
    <PageShell>
      <div className="flex flex-col gap-4 p-4 md:p-6">
        {error && (
          <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            {error}
            <button className="ml-2 underline" onClick={() => setError(null)}>dismiss</button>
          </div>
        )}

        {/* Workspace context. Contacts are workspace-scoped in the
            runtime: a flow only sees contacts in the workspace it runs
            in. Without this selector, you could create Frank in the
            'default' workspace and wonder why a flow in the 'main'
            workspace can't find him (real failure, 2026-05-17). */}
        <div className="rounded-md border border-amber-200/60 bg-amber-50/40 px-3 py-2 text-xs text-amber-900 flex flex-wrap items-center gap-3">
          <span className="font-medium">Workspace scope:</span>
          <select
            value={selectedWorkspaceId}
            onChange={(e) => setSelectedWorkspaceId(e.target.value)}
            className="text-xs bg-background border border-border rounded px-2 py-1"
          >
            <option value="__all__">All workspaces (show all)</option>
            {workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}{w.slug ? ` (${w.slug})` : ""}
              </option>
            ))}
          </select>
          <span className="text-amber-800/80">
            Contacts are scoped per workspace. A flow only sees contacts in the workspace it runs in — if your flow is in <code>main</code> but the contact is in <code>default</code>, the flow's runtime will report "no primary operator".
          </span>
        </div>

        {/* Lists row */}
        <div className="flex items-center gap-2 overflow-x-auto pb-1">
          {lists.map((l) => (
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
          <button
            onClick={() => setShowNewList(true)}
            className="px-3 py-1.5 rounded-full text-sm border border-dashed text-muted-foreground hover:bg-muted whitespace-nowrap"
          >
            <Plus className="inline w-4 h-4 mr-1" />
            New list
          </button>
        </div>

        {showNewList && <NewListForm onClose={() => setShowNewList(false)} onCreated={(id) => { setShowNewList(false); refreshLists().then(() => setActiveListId(id)); }} gw={gw} />}

        {/* List header */}
        {activeList && (
          <div className="flex items-baseline justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold">{activeList.name}</h2>
              {activeList.description && <p className="text-sm text-muted-foreground">{activeList.description}</p>}
              <p className="text-xs text-muted-foreground mt-0.5">id: <code className="text-xs">{activeList.id}</code></p>
            </div>
            <div className="flex gap-2">
              <button
                onClick={() => setShowNewContact(true)}
                className="px-3 py-1.5 rounded-md text-sm bg-primary text-primary-foreground hover:opacity-90"
              >
                <Plus className="inline w-4 h-4 mr-1" />
                Add contact
              </button>
              {activeList.id !== "list_main" && (
                <button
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
                  className="px-3 py-1.5 rounded-md text-sm border border-red-200 text-red-700 hover:bg-red-50"
                >
                  <Trash2 className="inline w-4 h-4 mr-1" />
                  Delete list
                </button>
              )}
            </div>
          </div>
        )}

        {/* Filters */}
        <div className="flex gap-2">
          <input
            placeholder="Search by name…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="flex-1 px-3 py-1.5 rounded-md text-sm border border-border bg-background"
          />
          <input
            placeholder="Filter tags (comma separated)…"
            value={filterTags}
            onChange={(e) => setFilterTags(e.target.value)}
            className="flex-1 px-3 py-1.5 rounded-md text-sm border border-border bg-background"
          />
        </div>

        {/* New contact form */}
        {showNewContact && activeList && (
          <NewContactForm
            listId={activeList.id}
            onClose={() => setShowNewContact(false)}
            onCreated={() => { setShowNewContact(false); refreshContacts(); }}
            gw={gw}
          />
        )}

        {/* Contacts list */}
        <div className="border border-border rounded-md overflow-hidden">
          {loading && <div className="p-4 text-sm text-muted-foreground">Loading…</div>}
          {!loading && filteredContacts.length === 0 && contacts.length === 0 && (
            <div className="p-8 text-center text-sm text-muted-foreground">
              No contacts yet in <em>{activeList?.name ?? "this list"}</em>. Click <strong>Add contact</strong> to get started.
            </div>
          )}
          {!loading && filteredContacts.length === 0 && contacts.length > 0 && (
            <div className="p-8 text-center text-sm text-muted-foreground">
              {contacts.length} contact{contacts.length === 1 ? "" : "s"} in this list, but none in the selected workspace.
              {" "}
              <button
                onClick={() => setSelectedWorkspaceId("__all__")}
                className="underline text-primary hover:opacity-80"
              >
                Show all workspaces
              </button>
              {" "}to see them.
            </div>
          )}
          {!loading && filteredContacts.map((c) => (
            <ContactRow
              key={c.id}
              contact={c}
              workspaceLabel={workspaceLabelById.get(c.workspaceId) ?? c.workspaceId.slice(0, 8)}
              isEditingChannels={editingChannelOnContact === c.id}
              onToggleChannelEdit={() => setEditingChannelOnContact(editingChannelOnContact === c.id ? null : c.id)}
              onChanged={refreshContacts}
              gw={gw}
            />
          ))}
        </div>
      </div>
    </PageShell>
  );
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function NewListForm({ onClose, onCreated, gw }: { onClose: () => void; onCreated: (id: string) => void; gw: GwClient }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  return (
    <div className="border border-border rounded-md p-3 bg-card">
      <h3 className="font-medium text-sm mb-2">New contact list</h3>
      <div className="grid gap-2">
        <input
          autoFocus
          placeholder="Name (e.g. Conference 2026 attendees)"
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="px-3 py-1.5 rounded-md text-sm border border-border bg-background"
        />
        <input
          placeholder="Optional description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          className="px-3 py-1.5 rounded-md text-sm border border-border bg-background"
        />
        {err && <div className="text-xs text-red-600">{err}</div>}
        <div className="flex gap-2 justify-end">
          <button onClick={onClose} className="px-3 py-1.5 text-sm rounded-md border">Cancel</button>
          <button
            disabled={busy || !name.trim()}
            onClick={async () => {
              setBusy(true); setErr(null);
              try {
                const data = await gwCall<{ list: ContactList }>(gw, "contacts.lists.create", { name: name.trim(), description: description.trim() || null });
                onCreated(data.list.id);
              } catch (e) {
                setErr((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
            className="px-3 py-1.5 text-sm rounded-md bg-primary text-primary-foreground disabled:opacity-50"
          >
            {busy ? "Creating…" : "Create list"}
          </button>
        </div>
      </div>
    </div>
  );
}

function NewContactForm({ listId, onClose, onCreated, gw }: { listId: string; onClose: () => void; onCreated: () => void; gw: GwClient }) {
  const [displayName, setDisplayName] = useState("");
  const [kind, setKind] = useState<ContactKind>("external");
  const [tagsInput, setTagsInput] = useState("");
  const [isPrimary, setIsPrimary] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  return (
    <div className="border border-border rounded-md p-3 bg-card">
      <h3 className="font-medium text-sm mb-2">New contact in this list</h3>
      <div className="grid gap-2 md:grid-cols-2">
        <input autoFocus placeholder="Display name" value={displayName} onChange={(e) => setDisplayName(e.target.value)} className="px-3 py-1.5 rounded-md text-sm border border-border bg-background" />
        <select value={kind} onChange={(e) => setKind(e.target.value as ContactKind)} className="px-3 py-1.5 rounded-md text-sm border border-border bg-background">
          {KIND_OPTIONS.map((k) => <option key={k} value={k}>{k}</option>)}
        </select>
        <input placeholder="Tags (comma separated, e.g. admin,vip)" value={tagsInput} onChange={(e) => setTagsInput(e.target.value)} className="px-3 py-1.5 rounded-md text-sm border border-border bg-background md:col-span-2" />
        <label className="flex items-center gap-2 text-sm md:col-span-2">
          <input type="checkbox" checked={isPrimary} onChange={(e) => setIsPrimary(e.target.checked)} />
          Mark as the primary {kind} for this list
        </label>
      </div>
      {err && <div className="text-xs text-red-600 mt-2">{err}</div>}
      <div className="flex gap-2 justify-end mt-2">
        <button onClick={onClose} className="px-3 py-1.5 text-sm rounded-md border">Cancel</button>
        <button
          disabled={busy || !displayName.trim()}
          onClick={async () => {
            setBusy(true); setErr(null);
            try {
              const tags = tagsInput.split(",").map((t) => t.trim()).filter(Boolean);
              await gwCall(gw, "contacts.create", { listId, displayName: displayName.trim(), kind, isPrimary, tags });
              onCreated();
            } catch (e) {
              setErr((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
          className="px-3 py-1.5 text-sm rounded-md bg-primary text-primary-foreground disabled:opacity-50"
        >
          {busy ? "Creating…" : "Create contact"}
        </button>
      </div>
    </div>
  );
}

function ContactRow({ contact, workspaceLabel, isEditingChannels, onToggleChannelEdit, onChanged, gw }: {
  contact: Contact;
  workspaceLabel: string;
  isEditingChannels: boolean;
  onToggleChannelEdit: () => void;
  onChanged: () => void;
  gw: GwClient;
}) {
  const [editing, setEditing] = useState(false);

  return (
    <div className="border-b border-border last:border-b-0">
      <div className="flex items-center justify-between gap-3 p-3 hover:bg-muted/30">
        <div className="flex items-center gap-3 flex-1 min-w-0">
          <span className={`text-xs px-2 py-0.5 rounded-full border ${KIND_BADGE[contact.kind]}`}>{contact.kind}</span>
          <span className="font-medium text-sm">{contact.displayName}</span>
          {contact.isPrimary && <Star className="w-3.5 h-3.5 text-amber-500" aria-label="Primary" />}
          <span
            className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 font-mono"
            title={`workspace: ${contact.workspaceId}`}
          >
            ws: {workspaceLabel}
          </span>
          <div className="flex gap-1 flex-wrap">
            {(contact.tags ?? []).map((t) => (
              <span key={t} className="text-xs px-1.5 py-0.5 bg-slate-100 text-slate-700 rounded">{t}</span>
            ))}
          </div>
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span>{(contact.channels ?? []).length} channel{(contact.channels ?? []).length === 1 ? "" : "s"}</span>
          <button onClick={onToggleChannelEdit} className="px-2 py-1 rounded border hover:bg-muted">
            {isEditingChannels ? "Hide" : "Channels"}
          </button>
          <button onClick={() => setEditing(!editing)} className="px-2 py-1 rounded border hover:bg-muted">
            <Pencil className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={async () => {
              if (!confirm(`Delete contact '${contact.displayName}' and all their channels?`)) return;
              try {
                await gwCall(gw, "contacts.delete", { id: contact.id });
                onChanged();
              } catch (e) {
                alert((e as Error).message);
              }
            }}
            className="px-2 py-1 rounded border border-red-200 text-red-700 hover:bg-red-50"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {editing && <ContactEditor contact={contact} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); onChanged(); }} gw={gw} />}

      {isEditingChannels && (
        <div className="bg-muted/20 border-t border-border p-3 space-y-2">
          {(contact.channels ?? []).length === 0 && <div className="text-xs text-muted-foreground">No channels yet. Add one below.</div>}
          {(contact.channels ?? []).map((ch) => (
            <ChannelRow key={ch.id} channel={ch} onChanged={onChanged} gw={gw} />
          ))}
          <NewChannelForm contactId={contact.id} onSaved={onChanged} gw={gw} />
        </div>
      )}
    </div>
  );
}

function ContactEditor({ contact, onClose, onSaved, gw }: { contact: Contact; onClose: () => void; onSaved: () => void; gw: GwClient }) {
  const [displayName, setDisplayName] = useState(contact.displayName);
  const [kind, setKind] = useState<ContactKind>(contact.kind);
  const [tagsInput, setTagsInput] = useState((contact.tags ?? []).join(", "));
  const [isPrimary, setIsPrimary] = useState(contact.isPrimary);
  const [err, setErr] = useState<string | null>(null);

  return (
    <div className="bg-muted/30 border-t border-border p-3 grid gap-2 md:grid-cols-2">
      <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} className="px-2 py-1 rounded border border-border bg-background text-sm" />
      <select value={kind} onChange={(e) => setKind(e.target.value as ContactKind)} className="px-2 py-1 rounded border border-border bg-background text-sm">
        {KIND_OPTIONS.map((k) => <option key={k} value={k}>{k}</option>)}
      </select>
      <input placeholder="Tags (comma separated)" value={tagsInput} onChange={(e) => setTagsInput(e.target.value)} className="px-2 py-1 rounded border border-border bg-background text-sm md:col-span-2" />
      <label className="flex items-center gap-2 text-sm md:col-span-2">
        <input type="checkbox" checked={isPrimary} onChange={(e) => setIsPrimary(e.target.checked)} />
        Primary {kind} for this list
      </label>
      {err && <div className="text-xs text-red-600 md:col-span-2">{err}</div>}
      <div className="md:col-span-2 flex gap-2 justify-end">
        <button onClick={onClose} className="px-3 py-1.5 text-sm rounded-md border">Cancel</button>
        <button
          onClick={async () => {
            try {
              const tags = tagsInput.split(",").map((t) => t.trim()).filter(Boolean);
              await gwCall(gw, "contacts.update", { id: contact.id, displayName, kind, isPrimary, tags });
              onSaved();
            } catch (e) {
              setErr((e as Error).message);
            }
          }}
          className="px-3 py-1.5 text-sm rounded-md bg-primary text-primary-foreground"
        >Save</button>
      </div>
    </div>
  );
}

function ChannelRow({ channel, onChanged, gw }: { channel: ContactChannel; onChanged: () => void; gw: GwClient }) {
  const [editing, setEditing] = useState(false);
  const [address, setAddress] = useState(channel.address);
  const [priority, setPriority] = useState(channel.priority);
  const [urgencies, setUrgencies] = useState((channel.urgencies ?? []).join(", "));
  const [account, setAccount] = useState(channel.account ?? "");

  const save = async () => {
    try {
      const u = urgencies.split(",").map((s) => s.trim()).filter(Boolean);
      await gwCall(gw, "contacts.channels.update", {
        id: channel.id,
        address,
        priority: Number(priority),
        urgencies: u,
        account: account || null,
      });
      setEditing(false);
      onChanged();
    } catch (e) {
      alert((e as Error).message);
    }
  };

  if (!editing) {
    return (
      <div className="flex items-center justify-between gap-2 text-sm py-1">
        <div className="flex-1 min-w-0">
          <span className="font-mono text-xs px-1.5 py-0.5 bg-slate-100 rounded">{channel.channel}</span>
          <span className="ml-2">{channel.address}</span>
          {channel.account && <span className="text-xs text-muted-foreground ml-2">via {channel.account}</span>}
          <span className="text-xs text-muted-foreground ml-2">priority {channel.priority}</span>
          {(channel.urgencies ?? []).length > 0 && <span className="text-xs text-muted-foreground ml-2">[{(channel.urgencies ?? []).join(", ")}]</span>}
          {channel.verified && <Check className="inline w-3.5 h-3.5 text-emerald-600 ml-1" />}
        </div>
        <div className="flex gap-1">
          <button onClick={() => setEditing(true)} className="px-2 py-0.5 text-xs rounded border hover:bg-muted"><Pencil className="w-3 h-3" /></button>
          <button
            onClick={async () => {
              if (!confirm(`Remove ${channel.channel} ${channel.address}?`)) return;
              try {
                await gwCall(gw, "contacts.channels.delete", { id: channel.id });
                onChanged();
              } catch (e) {
                alert((e as Error).message);
              }
            }}
            className="px-2 py-0.5 text-xs rounded border border-red-200 text-red-700 hover:bg-red-50"
          ><Trash2 className="w-3 h-3" /></button>
        </div>
      </div>
    );
  }

  return (
    <div className="grid gap-1 md:grid-cols-5 items-center text-sm py-1">
      <span className="font-mono text-xs px-1.5 py-0.5 bg-slate-100 rounded text-center">{channel.channel}</span>
      <input value={address} onChange={(e) => setAddress(e.target.value)} className="px-2 py-1 rounded border bg-background text-sm md:col-span-2" />
      <input value={account} onChange={(e) => setAccount(e.target.value)} placeholder="account (optional)" className="px-2 py-1 rounded border bg-background text-sm" />
      <input type="number" value={priority} onChange={(e) => setPriority(Number(e.target.value))} placeholder="priority" className="px-2 py-1 rounded border bg-background text-sm" />
      <input value={urgencies} onChange={(e) => setUrgencies(e.target.value)} placeholder="urgencies (comma)" className="px-2 py-1 rounded border bg-background text-sm md:col-span-3" />
      <div className="md:col-span-2 flex gap-1 justify-end">
        <button onClick={() => setEditing(false)} className="px-2 py-0.5 rounded border text-xs"><X className="w-3 h-3" /></button>
        <button onClick={save} className="px-2 py-0.5 rounded bg-primary text-primary-foreground text-xs"><Check className="w-3 h-3" /></button>
      </div>
    </div>
  );
}

function NewChannelForm({ contactId, onSaved, gw }: { contactId: string; onSaved: () => void; gw: GwClient }) {
  const [channel, setChannel] = useState("email");
  const [address, setAddress] = useState("");
  const [account, setAccount] = useState("");
  const [priority, setPriority] = useState(5);
  const [urgencies, setUrgencies] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [suggestion, setSuggestion] = useState<{ providerName: string; accountId: string | null } | null>(null);

  // When the address+channel combo matches an existing provider,
  // suggest setting `account` to the provider's accountId. Hint
  // only — never auto-writes.
  useEffect(() => {
    const addr = address.trim();
    if (!addr || !channel) { setSuggestion(null); return; }
    const cancelToken = { cancelled: false };
    const t = setTimeout(async () => {
      try {
        const data = await gwCall<{ providers: Array<{ providerName: string; accountId: string | null }> }>(
          gw, "contacts.findProviderForAddress", { channel, address: addr },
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
  }, [gw, channel, address]);

  return (
    <div className="border border-dashed border-border rounded p-2 grid gap-1 md:grid-cols-6 items-center">
      <select value={channel} onChange={(e) => setChannel(e.target.value)} className="px-2 py-1 rounded border bg-background text-sm">
        {COMMON_CHANNELS.map((c) => <option key={c} value={c}>{c}</option>)}
      </select>
      <input placeholder="address (chat id, email, etc.)" value={address} onChange={(e) => setAddress(e.target.value)} className="px-2 py-1 rounded border bg-background text-sm md:col-span-2" />
      <input placeholder="account (optional)" value={account} onChange={(e) => setAccount(e.target.value)} className="px-2 py-1 rounded border bg-background text-sm" />
      <input type="number" placeholder="priority" value={priority} onChange={(e) => setPriority(Number(e.target.value))} className="px-2 py-1 rounded border bg-background text-sm" />
      <input placeholder="urgencies (comma)" value={urgencies} onChange={(e) => setUrgencies(e.target.value)} className="px-2 py-1 rounded border bg-background text-sm md:col-span-2" />
      <button
        disabled={busy || !address.trim()}
        onClick={async () => {
          setBusy(true); setErr(null);
          try {
            const u = urgencies.split(",").map((s) => s.trim()).filter(Boolean);
            await gwCall(gw, "contacts.channels.add", {
              contactId,
              channel,
              address: address.trim(),
              account: account.trim() || null,
              priority: Number(priority),
              urgencies: u,
            });
            setAddress(""); setAccount(""); setUrgencies(""); setPriority(5); setSuggestion(null);
            onSaved();
          } catch (e) {
            setErr((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
        className="px-3 py-1 rounded bg-primary text-primary-foreground text-sm disabled:opacity-50 md:col-span-2"
      >
        <Plus className="inline w-3.5 h-3.5 mr-1" />
        {busy ? "Adding…" : "Add channel"}
      </button>
      {suggestion && suggestion.accountId && account.trim() !== suggestion.accountId && (
        <div className="text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded px-2 py-1 md:col-span-6 flex items-center justify-between gap-2">
          <span>
            Provider <strong>{suggestion.providerName}</strong> already serves this address. Set <code>account</code> to <code>{suggestion.accountId}</code>?
          </span>
          <button
            type="button"
            onClick={() => suggestion.accountId && setAccount(suggestion.accountId)}
            className="px-2 py-0.5 rounded bg-blue-600 text-white text-xs"
          >Use it</button>
        </div>
      )}
      {err && <div className="text-xs text-red-600 md:col-span-6">{err}</div>}
    </div>
  );
}

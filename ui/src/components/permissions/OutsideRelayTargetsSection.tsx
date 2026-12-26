import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Plus, RotateCcw, TriangleAlert, X } from "lucide-react";
import { toast } from "sonner";
import { PagedPicker, type PagedPickerPage } from "@/components/PagedPicker";
import { SECTION_LIST_CLASS, SectionCount, SubsectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { GatewayContext } from "@/gateway/store";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { relativeTime } from "@/lib/relativeTime";
import { cn } from "@/lib/utils";
import type { AgentEntry } from "@/monitors/agents";
import { useAgentList } from "@/monitors/hooks";

const MUTED_WHEN_DISABLED = "disabled:opacity-100 disabled:text-muted-foreground";
const PICKER_PAGE_SIZE = 30;
const AVATAR_CLASS = "h-6 w-6 shrink-0 rounded-full bg-[hsl(var(--tile-chip))] object-cover [corner-shape:round]";

/**
 * Matches the runtime canon (`canon/outside-relay-targets.ts`):
 * canonical, well-formed `agent:<id>:subagent:<id>` key with no wildcards or whitespace.
 */
export function isCanonicalSubagentSessionKey(value: string): boolean {
  const folded = value.trim().toLowerCase();
  if (!folded || /\s/u.test(folded) || folded.includes("*")) {
    return false;
  }
  const parts = folded.split(":");
  if (parts.length < 4 || parts[0] !== "agent" || parts[2] !== "subagent") {
    return false;
  }
  return parts.every((segment) => segment.trim().length > 0);
}

function agentIdFromSessionKey(sessionKey: string): string {
  const parts = sessionKey.trim().toLowerCase().split(":");
  return parts.length >= 2 && parts[0] === "agent" && parts[1] ? parts[1] : "main";
}

function formatActiveLabel(iso: string | null | undefined): string {
  const rel = relativeTime(iso);
  return rel ? `Active ${rel}` : "";
}

type RelayTargetsPayload = {
  agentId: string;
  targets: string[] | null;
  defaults: string[];
};

type SessionSummaryRow = {
  sessionKey: string;
  agentId?: string;
  title?: string | null;
  updatedAt?: string | null;
  lastTextAt?: string | null;
};

type SessionListPayload = {
  sessions?: SessionSummaryRow[];
  deletedKeys?: string[];
};

type Props = {
  agentId: string;
  agentName: string;
};

/**
 * Operator-only editor for one agent's `outsideRelayTargets`:
 * canonical `agent:<id>:subagent:<id>` session keys that outside turns
 * (webhooks, email, and contacts) on this agent may message across
 * the outside team-chat fence. Backed by ADMIN-scoped
 * `agent.outsideRelayTargets.{get,set}`.
 */
export function OutsideRelayTargetsSection({ agentId, agentName }: Props) {
  const gw = useContext(GatewayContext);
  const agents = useAgentList();
  const [trackedAgentId, setTrackedAgentId] = useState(agentId);
  const [state, setState] = useState<RelayTargetsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Resolved metadata for saved target keys (own targets + site defaults).
  const [metaByKey, setMetaByKey] = useState<Record<string, SessionSummaryRow>>({});
  const [deletedKeys, setDeletedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [settledKeys, setSettledKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [metaLoading, setMetaLoading] = useState(false);
  const pickerCacheRef = useRef<Map<string, SessionSummaryRow>>(new Map());

  if (trackedAgentId !== agentId) {
    setTrackedAgentId(agentId);
    setState(null);
    setLoading(true);
    setUnavailable(false);
    setError(null);
    setMetaByKey({});
    setDeletedKeys(new Set());
    setSettledKeys(new Set());
    setMetaLoading(false);
  }

  const agentById = useMemo(() => {
    const map = new Map<string, AgentEntry>();
    for (const agent of agents) {
      map.set(agent.id.toLowerCase(), agent);
    }
    return map;
  }, [agents]);

  const describeAgent = useCallback(
    (rawAgentId: string) => {
      const normalized = rawAgentId.trim().toLowerCase() || "main";
      const entry = agentById.get(normalized);
      const displayName = entry?.name?.trim() || rawAgentId || "main";
      const avatarAgent = entry ?? { id: normalized, name: displayName };
      return { displayName, avatarAgent };
    },
    [agentById],
  );

  const load = useCallback(async () => {
    if (!gw) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    setUnavailable(false);
    try {
      const res = await gw.request("agent.outsideRelayTargets.get", { agentId });
      if (!res.ok) {
        if (res.error?.code === "UNKNOWN") {
          // Isolated unit-test gateway stub without this RPC registered.
          setUnavailable(true);
          return;
        }
        const message =
          (res.payload as { message?: string } | undefined)?.message ??
          res.error?.message ??
          "Could not load chats that outside messages can reach.";
        setError(message);
        return;
      }
      const payload = res.payload as RelayTargetsPayload | undefined;
      if (payload) {
        setState({
          agentId: payload.agentId ?? agentId,
          targets: Array.isArray(payload.targets) ? payload.targets : null,
          defaults: Array.isArray(payload.defaults) ? payload.defaults : [],
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [agentId, gw]);

  useEffect(() => {
    void load();
  }, [load]);

  const savedKeys = useMemo(() => {
    const all = [...(state?.targets ?? []), ...(state?.defaults ?? [])];
    return [...new Set(all)].sort();
  }, [state?.targets, state?.defaults]);
  const savedKeysSignature = savedKeys.join("\n");

  useEffect(() => {
    if (!gw || savedKeys.length === 0) {
      setMetaLoading(false);
      return;
    }
    let cancelled = false;
    setMetaLoading(true);
    gw.request("session_index.list", {
      sessionKeys: savedKeys,
      micro: true,
      includeTotal: false,
      checkDeletedKeys: true,
    })
      .then((res) => {
        if (cancelled) return;
        if (res.ok && res.payload) {
          const payload = res.payload as SessionListPayload;
          const rows = Array.isArray(payload.sessions) ? payload.sessions : [];
          const nextDeleted = new Set(Array.isArray(payload.deletedKeys) ? payload.deletedKeys : []);
          setMetaByKey((prev) => {
            const next = { ...prev };
            for (const key of nextDeleted) {
              delete next[key];
            }
            for (const row of rows) {
              if (row.sessionKey) {
                next[row.sessionKey] = row;
              }
            }
            return next;
          });
          setDeletedKeys(nextDeleted);
        }
        setSettledKeys((prev) => {
          const next = new Set(prev);
          for (const key of savedKeys) {
            next.add(key);
          }
          return next;
        });
        setMetaLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        // On a failed lookup, mark settled without adding to deletedKeys so rows show neutral "Chat not available".
        setSettledKeys((prev) => {
          const next = new Set(prev);
          for (const key of savedKeys) {
            next.add(key);
          }
          return next;
        });
        setMetaLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [gw, savedKeysSignature]); // eslint-disable-line react-hooks/exhaustive-deps -- savedKeysSignature tracks savedKeys

  const persist = async (nextTargets: string[] | null, successMessage: string): Promise<boolean> => {
    if (!gw || saving) return false;
    setSaving(true);
    try {
      const res = await gw.request("agent.outsideRelayTargets.set", {
        agentId,
        targets: nextTargets,
      });
      if (!res.ok) {
        const message =
          (res.payload as { message?: string } | undefined)?.message ??
          res.error?.message ??
          "Could not save changes.";
        toast.error(message);
        return false;
      }
      const payload = res.payload as RelayTargetsPayload | undefined;
      setState({
        agentId: payload?.agentId ?? agentId,
        targets: Array.isArray(payload?.targets) ? payload.targets : null,
        defaults: Array.isArray(payload?.defaults) ? payload.defaults : (state?.defaults ?? []),
      });
      toast.success(successMessage);
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const loadHelperChatPage = useCallback(
    async (query: string, cursor: string | undefined): Promise<PagedPickerPage> => {
      if (!gw) {
        return { items: [], nextCursor: null };
      }
      const offset = cursor ? Number.parseInt(cursor, 10) || 0 : 0;
      const res = await gw.request("session_index.list", {
        relayTargetsOnly: true,
        micro: true,
        includeTotal: false,
        limit: PICKER_PAGE_SIZE + 1,
        offset,
        ...(query ? { query } : {}),
      });
      if (!res.ok) {
        const message =
          (res.payload as { message?: string } | undefined)?.message ??
          res.error?.message ??
          "Could not load helper chats.";
        throw new Error(message);
      }
      const payload = (res.payload ?? {}) as SessionListPayload;
      const rawRows = Array.isArray(payload.sessions) ? payload.sessions : [];
      const hasMore = rawRows.length > PICKER_PAGE_SIZE;
      const pageRows = (hasMore ? rawRows.slice(0, PICKER_PAGE_SIZE) : rawRows).filter(
        (row) => typeof row.sessionKey === "string" && isCanonicalSubagentSessionKey(row.sessionKey),
      );
      const items = pageRows.map((row) => {
        pickerCacheRef.current.set(row.sessionKey, row);
        const rowAgentId = row.agentId || agentIdFromSessionKey(row.sessionKey);
        const { displayName, avatarAgent } = describeAgent(rowAgentId);
        const active = formatActiveLabel(row.lastTextAt || row.updatedAt);
        const subtitle = active ? `${displayName} · ${active}` : displayName;
        return {
          id: row.sessionKey,
          name: row.title?.trim() || "Untitled chat",
          subtitle,
          avatar: (
            <img
              src={getAgentAvatarUrl(avatarAgent)}
              onError={handleAvatarError(avatarAgent)}
              alt=""
              className={AVATAR_CLASS}
            />
          ),
        };
      });
      return {
        items,
        nextCursor: hasMore ? String(offset + PICKER_PAGE_SIZE) : null,
      };
    },
    [describeAgent, gw],
  );

  if (unavailable || !gw) {
    return null;
  }

  const handlePick = (sessionKey: string) => {
    const candidate = sessionKey.trim().toLowerCase();
    if (!isCanonicalSubagentSessionKey(candidate)) {
      return;
    }
    const cached = pickerCacheRef.current.get(candidate) ?? pickerCacheRef.current.get(sessionKey);
    if (cached) {
      setMetaByKey((prev) => ({ ...prev, [candidate]: cached }));
      setSettledKeys((prev) => new Set(prev).add(candidate));
    }
    const base = state?.targets ?? [];
    if (base.includes(candidate)) {
      return;
    }
    const next = [...base, candidate].sort();
    void persist(next, "Chat added");
  };

  const handleRemove = (target: string) => {
    if (!state?.targets) return;
    const next = state.targets.filter((item) => item !== target);
    // When no site defaults are set, removing the last entry clears the override cleanly.
    const nextValue = next.length === 0 && state.defaults.length === 0 ? null : next;
    void persist(nextValue, "Chat removed");
  };

  const handleClearOverride = () => {
    void persist(null, "Cleared per-agent list");
  };

  const handleBlockDefaults = () => {
    void persist([], "Blocked site default chats for this agent");
  };

  const ownTargets = state?.targets ?? null;
  const defaults = state?.defaults ?? [];
  const count = ownTargets !== null ? ownTargets.length : defaults.length;
  const note =
    loading && !state ? undefined : ownTargets === null ? (
      defaults.length > 0 ? (
        <span className="text-xs text-muted-foreground">
          Uses site default ({defaults.length})
        </span>
      ) : (
        <SectionCount value={0} label="chats" />
      )
    ) : (
      <SectionCount value={count} label={count === 1 ? "chat" : "chats"} />
    );

  const renderSavedRow = (target: string, removable: boolean) => {
    const meta = metaByKey[target];
    const rowAgentId = meta?.agentId || agentIdFromSessionKey(target);
    const { displayName, avatarAgent } = describeAgent(rowAgentId);

    let title: string;
    let subtitle: string;
    let mutedTitle = false;
    let removeLabel: string;

    if (meta) {
      title = meta.title?.trim() || "Untitled chat";
      const active = formatActiveLabel(meta.lastTextAt || meta.updatedAt);
      subtitle = active ? `${displayName} · ${active}` : displayName;
      removeLabel = `Remove ${title}`;
    } else if (deletedKeys.has(target)) {
      title = "Deleted chat";
      subtitle = displayName;
      mutedTitle = true;
      removeLabel = `Remove Deleted chat (${displayName})`;
    } else if (metaLoading && !settledKeys.has(target)) {
      title = "Loading chat…";
      subtitle = displayName;
      mutedTitle = true;
      removeLabel = `Remove chat (${displayName})`;
    } else {
      title = "Chat not available";
      subtitle = displayName;
      mutedTitle = true;
      removeLabel = `Remove Chat not available (${displayName})`;
    }

    return (
      <li key={target} className="flex min-h-10 items-center gap-2.5 px-4 py-1.5">
        <img
          src={getAgentAvatarUrl(avatarAgent)}
          onError={handleAvatarError(avatarAgent)}
          alt=""
          className={AVATAR_CLASS}
        />
        <span className="min-w-0 flex-1">
          <span className={cn("block truncate text-sm font-medium", mutedTitle ? "text-muted-foreground" : "text-foreground")}>
            {title}
          </span>
          <span className="block truncate text-xs text-muted-foreground">{subtitle}</span>
        </span>
        {removable ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={removeLabel}
            disabled={saving}
            onClick={() => handleRemove(target)}
            className={cn("h-8 w-8 shrink-0 text-muted-foreground hover:text-destructive", MUTED_WHEN_DISABLED)}
          >
            <X aria-hidden="true" />
          </Button>
        ) : null}
      </li>
    );
  };

  const addChatPicker = state ? (
    <PagedPicker
      label="Add helper chat"
      searchPlaceholder="Search helper chats…"
      emptyText="No helper chats found. Your own chats can't be added."
      onChange={handlePick}
      loadPage={loadHelperChatPage}
      excludeIds={ownTargets ?? []}
      popoverAlign="end"
      disabled={saving}
      trigger={
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={saving}
          className="h-8 gap-1 rounded-full border border-dashed border-border px-2.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground"
        >
          {saving ? (
            <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Plus aria-hidden="true" className="h-3.5 w-3.5" />
          )}
          Add chat
        </Button>
      }
    />
  ) : null;

  const headerActions = state ? (
    <div className="flex shrink-0 items-center gap-2 self-start sm:self-auto">
      {ownTargets !== null ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={saving}
          onClick={handleClearOverride}
          className="h-8 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground"
        >
          <RotateCcw aria-hidden="true" className="h-3.5 w-3.5" />
          {defaults.length > 0 ? "Use site default" : "Clear all"}
        </Button>
      ) : defaults.length > 0 ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={saving}
          onClick={handleBlockDefaults}
          className="h-8 text-xs"
        >
          Block site defaults
        </Button>
      ) : null}
      {addChatPicker}
    </div>
  ) : undefined;

  return (
    <section
      className="space-y-3"
      aria-labelledby="permissions-outside-relay-heading"
      data-testid="agent-outside-relay-targets"
    >
      <SubsectionHeader
        headingId="permissions-outside-relay-heading"
        title="Chats that outside messages can reach"
        note={note}
        description={`When ${agentName} is started by a webhook, an email, a contact, another person's phone call, another Arc instance, or a scheduled job that one of them set or whose maker isn't recorded, it can message its own helpers, the chat that manages it, and chats that wrote to it first. A contact's direct message can also reach a coding chat, with your approval if it can change things. To let it message another chat, add that chat here.`}
        action={headerActions}
      />

      {error ? (
        <Notice tone="danger" accent>
          <TriangleAlert aria-hidden="true" />
          <NoticeText>{error}</NoticeText>
          <NoticeEnd>
            <Button type="button" variant="outline" size="sm" className="h-8 text-xs" onClick={() => void load()}>
              Retry
            </Button>
          </NoticeEnd>
        </Notice>
      ) : loading && !state ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
          <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
          Loading allowed chats...
        </div>
      ) : ownTargets === null ? (
        defaults.length > 0 ? (
          <div className="space-y-1.5">
            <p className="text-xs text-muted-foreground">
              Using the site default list (adding a chat above sets {agentName}&apos;s own list instead):
            </p>
            <ul aria-label="Site default chats that outside messages can reach" className={SECTION_LIST_CLASS}>
              {defaults.map((target) => renderSavedRow(target, false))}
            </ul>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">None added.</p>
        )
      ) : ownTargets.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          None allowed for {agentName}
          {defaults.length > 0 ? " (ignores the site default list)" : ""}.
        </p>
      ) : (
        <ul aria-label="Chats that outside messages can reach" className={SECTION_LIST_CLASS}>
          {ownTargets.map((target) => renderSavedRow(target, true))}
        </ul>
      )}
    </section>
  );
}

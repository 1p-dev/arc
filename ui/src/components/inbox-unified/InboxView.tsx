import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import { toast } from "sonner";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { ShareRequestCard } from "@/components/sharing/ShareRequestCard";
import { requestCardFromView } from "@/components/sharing/share-request-data";
import type { OperatorRequest } from "@/gateway/jobsApi";
import { useIsMobile } from "@/hooks/use-mobile";
import type { InboxView as InboxTab } from "@/lib/inbox/useInboxList";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { cn } from "@/lib/utils";
import { ApprovalDetail } from "./ApprovalDetail";
import { backspaceGoesBack, scrollerOf } from "./inbox-back";
import { InboxControls, InboxList, InboxModeSwitch, InboxPickOne, InboxPlainList, InboxSoundSwitch, InboxTopBar } from "./InboxParts";
import { useInboxSources } from "./inbox-sources-context";
import type { InboxEntryForm, InboxEntryViewProps } from "./inbox-entry-seam";
import { entryAction, vaultRequestIdOf, type InboxListItem } from "./inbox-items";
import { approvalLocalReadKey, heldLocalReadKey, shareLocalReadKey } from "./inbox-read-local";

/**
 * The entry view, loaded when an entry first opens: it carries the chat's Thread and composer, which the Inbox's
 * always-mounted panel must not pull into the app's first load.
 */
const InboxEntryView = lazyWithRetry(() => import("./InboxEntryView").then((m) => ({ default: m.InboxEntryView })));

/**
 * Where an open entry is drawn: the entry view, under the Inbox's top bar.
 */
function renderEntry(props: InboxEntryViewProps): ReactNode {
  // Keyed by the entry: a new entry gets a fresh runtime, so nothing sent from one can land on another.
  return (
    <Suspense fallback={null}>
      <InboxEntryView key={props.entryId} {...props} />
    </Suspense>
  );
}

/** An item opened in place that is not an entry: the bell's own controls for it, under the Inbox's top bar. */
type Detail = { kind: "approval"; itemId: string } | { kind: "share"; itemId: string };

const HOLD_AFTER_MS = 400;
/** The entry states that wait for him: what settling one moves on to. */
const WAITS_FOR_HIM: ReadonlySet<string> = new Set(["waiting", "replied", "updated"]);

function typingOnPage(): boolean {
  const el = typeof document !== "undefined" ? document.activeElement : null;
  return !!el && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && !(el as HTMLInputElement).readOnly));
}

/**
 * The one Inbox, in every form: the panel (about 80% of the window), the phone's sheet and the page. It never reads
 * the router: the page maps `tab` and `entryId` to its path, the panel keeps them in its own state.
 */
export function InboxView({
  form,
  tab,
  onTab,
  entryId,
  entryFrom,
  markedId,
  onOpenEntry,
  onBack,
  onOpenPage,
  onClose,
  split = false,
  framed = split,
  frame,
}: {
  form: InboxEntryForm;
  tab: InboxTab;
  onTab: (tab: InboxTab) => void;
  /** The open entry, if any. */
  entryId: string | null;
  entryFrom?: InboxTab;
  /** The row `openInbox(id)` named, shown selected. */
  markedId?: string | null;
  /** Opens an entry. `replace` (the next entry after one settled) takes the open entry's place in history. */
  onOpenEntry: (entryId: string, from: InboxTab, opts?: { replace?: boolean }) => void;
  onBack: () => void;
  onOpenPage?: () => void;
  onClose?: () => void;
  /**
   * The wide page: the list stays on the left and the open entry (or an item opened in place, or a pick-one state)
   * is drawn beside it as `pane`, with no Back. Only the page asks for it; the panel and the phone stay one column.
   */
  split?: boolean;
  /** True when the split list sits in the page frame's list place beside the ribbon; false for an in-page split (Compact Sidebar). */
  framed?: boolean;
  /** The page's own frame around the list, in place of the top bar. With a `pane` the `tabs` carry the controls. */
  frame?: (parts: { controls: ReactNode; tabs: ReactNode; list: ReactNode; pane?: ReactNode }) => ReactNode;
}) {
  const sources = useInboxSources();
  const { list } = sources;
  const phone = useIsMobile() || form === "phone";
  const [detail, setDetail] = useState<Detail | null>(null);
  const [entryTitle, setEntryTitle] = useState("");
  // The list as it was left for an entry: its scroll, and the row opened, shown selected on the way back.
  const [lastOpenedId, setLastOpenedId] = useState<string | null>(null);
  // The entry that came in after a settled one: it alone arrives with motion.
  const [arrivedId, setArrivedId] = useState<string | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const savedScroll = useRef<number | null>(null);

  // The hook's tab follows the view's.
  const setListView = list.setView;
  useEffect(() => {
    setListView(tab);
  }, [setListView, tab]);

  // Keep an open notice's row in Updates (shown read) while he is on it, even across refreshes; drop it when he moves on.
  const [pinned, setPinned] = useState<{ entryId: string; item: InboxListItem; nextId: string | null } | null>(null);
  if (pinned && pinned.entryId !== entryId) setPinned(null);
  if (entryId && pinned?.entryId !== entryId) {
    const idx = sources.updates.findIndex((i) => i.source.type === "entry" && i.source.row.id === entryId);
    if (idx >= 0) {
      setPinned({
        entryId,
        item: { ...sources.updates[idx], unread: false },
        nextId: sources.updates[idx + 1]?.id ?? null,
      });
    }
  }
  const updatesWithPinned = useMemo(() => {
    if (!pinned || pinned.entryId !== entryId || sources.updates.some((i) => i.id === pinned.item.id)) {
      return sources.updates;
    }
    const at = pinned.nextId ? sources.updates.findIndex((i) => i.id === pinned.nextId) : -1;
    if (at < 0) return [...sources.updates, pinned.item];
    return [...sources.updates.slice(0, at), pinned.item, ...sources.updates.slice(at)];
  }, [entryId, pinned, sources.updates]);

  // --- Held rows: the screen never moves under the pointer, focus or typing (Frank, 23 Nov 2026) ---
  const live = useMemo(() => ({ needsYou: sources.needsYou, updates: updatesWithPinned }), [sources.needsYou, updatesWithPinned]);
  const [held, setHeld] = useState(live);
  const [busy, setBusy] = useState(false);
  const releaseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  // The phone's sheet scrolls the list itself, and the page's frame scrolls it there; the panel has its own scroller.
  const listScroller = () => (form === "phone" ? null : listScrollRef.current) ?? scrollerOf(boxRef.current);
  const holding = busy && (held.needsYou.length > 0 || held.updates.length > 0);
  if (!holding && held !== live) setHeld(live);
  // While held, nothing new comes in and nothing moves; but an entry settled or closed elsewhere leaves at once (Frank,
  // 17 Dec 2026), and a row that stays shows its latest words.
  const shown = useMemo(() => {
    if (!holding) return live;
    const latest = new Map([...live.needsYou, ...live.updates].map((item) => [item.id, item]));
    const keep = (items: readonly InboxListItem[]) =>
      items.flatMap((item) => {
        const now = latest.get(item.id);
        return now ? [now] : [];
      });
    return { needsYou: keep(held.needsYou), updates: keep(held.updates) };
  }, [held, holding, live]);
  const newCount = useMemo(() => {
    if (!holding) return 0;
    const seen = new Set([...held.needsYou, ...held.updates].map((i) => i.id));
    return [...live.needsYou, ...live.updates].filter((i) => !seen.has(i.id)).length;
  }, [held, holding, live]);
  const hold = useCallback(() => {
    if (releaseTimer.current) clearTimeout(releaseTimer.current);
    setBusy(true);
  }, []);
  const release = useCallback(() => {
    if (releaseTimer.current) clearTimeout(releaseTimer.current);
    const check = () => {
      const box = boxRef.current;
      const still = !!box && (box.matches(":hover") || box.contains(document.activeElement) || typingOnPage());
      if (still) releaseTimer.current = setTimeout(check, HOLD_AFTER_MS);
      else setBusy(false);
    };
    releaseTimer.current = setTimeout(check, HOLD_AFTER_MS);
  }, []);
  useEffect(() => () => {
    if (releaseTimer.current) clearTimeout(releaseTimer.current);
  }, []);

  const tabItems: InboxListItem[] = useMemo(
    () => (tab === "history" ? sources.historyItems : tab === "others" ? sources.othersItems : [...live.needsYou, ...live.updates]),
    [live, sources.historyItems, sources.othersItems, tab],
  );

  const open = useCallback(
    (id: string) => {
      const item = tabItems.find((i) => i.id === id);
      if (!item) return;
      const s = item.source;
      // Only a row that opens an entry is left for: one that runs its action or opens in place is not.
      const leaveFor = (entryId: string, from: InboxTab) => {
        setLastOpenedId(id);
        setArrivedId(null);
        setDetail(null);
        // Side by side the list stays where it is; one column keeps its scroll for the way back.
        if (!split) savedScroll.current = listScroller()?.scrollTop ?? null;
        onOpenEntry(entryId, from);
      };
      if (s.type === "entry") {
        const raw = s.row.raw as OperatorRequest | null | undefined;
        // Only a page-opening link runs directly from the row; actions that send a message or change settings open the
        // entry first so the person reads it in full and presses its button.
        if (raw && tab !== "others" && entryAction(raw)?.kind === "open_path") {
          if (item.unread || s.row.updatedMark) void sources.markEntryRead(raw);
          void sources.runAction(raw);
          return;
        }
        leaveFor(s.row.id, tab);
        return;
      }
      if (s.type === "history") {
        leaveFor(s.row.id, "history");
        return;
      }
      if (s.type === "approval") {
        if (item.unread) sources.markLocalRead(approvalLocalReadKey(s.approval.id, s.approval.createdAtMs));
        setDetail({ kind: "approval", itemId: id });
      } else if (s.type === "share") {
        if (item.unread) sources.markLocalRead(shareLocalReadKey(s.request.requestId, s.request.createdAt));
        setDetail({ kind: "share", itemId: id });
      } else if (s.type === "mail") void sources.openMail(s.message);
      else if (s.type === "reply") sources.openReply(s.alert);
      else if (s.type === "held") {
        if (item.unread) sources.markLocalRead(heldLocalReadKey(s.alert.sessionKey, s.alert.updatedAt));
        sources.openChat(s.alert.sessionKey, s.alert.projectId);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- listScroller reads refs only
    [onOpenEntry, sources, split, tab, tabItems],
  );

  // Back on the list: the scroll it was left at comes back before the first paint (the marked row's own
  // scrollIntoView runs earlier in the same commit, and "nearest" keeps a row already in view where it is).
  useLayoutEffect(() => {
    if (entryId || savedScroll.current === null) return;
    const scroller = listScroller();
    if (scroller) scroller.scrollTop = savedScroll.current;
    savedScroll.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- listScroller reads refs only
  }, [entryId]);

  // --- Settling an entry opens the next one that waits for him (Frank, 17 Dec 2026) ---
  // The next in the list's order after the settled one, then from the top, that waits for him; only an entry that opens
  // as an entry (not an action prompt, which would run, nor a Vault request). After the last, back to the list. Nothing
  // opens on arrival.
  // The list's order as it stood while the open entry was in it: the list re-reads as the entry settles, and the
  // settled row may be gone by the time the next is picked.
  const orderWithOpen = useRef<readonly InboxListItem[]>([]);
  if (entryId && live.needsYou.some((item) => item.source.type === "entry" && item.source.row.id === entryId)) {
    orderWithOpen.current = live.needsYou;
  }
  const openNext = useCallback(
    (settledId: string) => {
      const isSettled = (item: InboxListItem) => item.source.type === "entry" && item.source.row.id === settledId;
      const before = orderWithOpen.current.some(isSettled) ? orderWithOpen.current : live.needsYou;
      const at = before.findIndex(isSettled);
      const ids = (at >= 0 ? [...before.slice(at + 1), ...before.slice(0, at)] : before).map((item) => item.id);
      // Still waiting now, by the list's latest read.
      const current = new Map(live.needsYou.map((item) => [item.id, item]));
      const next = ids
        .map((id) => current.get(id))
        .find((item): item is InboxListItem => {
          // Waiting for him: his answer, a reply he hasn't read, or an edit; not one he has answered that the agent is on.
          if (!item || item.source.type !== "entry" || isSettled(item)) return false;
          if (!WAITS_FOR_HIM.has(item.source.row.state)) return false;
          const raw = item.source.row.raw as OperatorRequest | null | undefined;
          return !entryAction(raw) && !vaultRequestIdOf(raw);
        });
      if (next && next.source.type === "entry") {
        setLastOpenedId(next.id);
        setArrivedId(next.source.row.id);
        onOpenEntry(next.source.row.id, "waiting", { replace: true });
      } else {
        setArrivedId(null);
        onBack();
      }
    },
    [live.needsYou, onBack, onOpenEntry],
  );

  // Backspace from an open entry goes back to the list, as the back arrow does, unless text is being edited.
  const backRef = useRef(onBack);
  backRef.current = onBack;
  useEffect(() => {
    // Side by side the list is still there: Backspace stays the page's.
    if (!entryId || split) return;
    const onKey = (event: KeyboardEvent) => {
      if (!backspaceGoesBack(event, rootRef.current)) return;
      event.preventDefault();
      backRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [entryId, split]);
  const shownMarkedId = split ? (detail ? detail.itemId : entryId ? `entry:${entryId}` : null) : (markedId ?? lastOpenedId);

  const modeControls = {
    onMode: (modeId: string) => sources.switchMode(modeId),
    onOpenAlertSettings: () => sources.goTo("/admin/alerts"),
  };
  const controls = (
    <InboxControls sound={sources.sound} onSound={sources.setSound} mode={sources.mode} {...modeControls} compact={form === "phone"} />
  );

  const othersCount = list.counts.others;
  const othersTab = othersCount > 0 || tab === "others";
  // At the head of the narrow list beside an entry the mode always stands in the strip. The sound gives way before a tab
  // does: a third tab or the third mode button (Away) sends it into the mode's menu, since the strip by itself would fold
  // the tabs first.
  const soundInMenu = framed && sources.mode !== null && (othersTab || Boolean(sources.mode.away));
  const headActions = soundInMenu ? undefined : <InboxSoundSwitch sound={sources.sound} onSound={sources.setSound} wordless />;
  const headMode = sources.mode ? (
    <InboxModeSwitch
      mode={sources.mode}
      {...modeControls}
      {...(soundInMenu ? { sound: { on: sources.sound, onChange: sources.setSound } } : {})}
    />
  ) : undefined;
  const ownStrip = form === "page" && !framed;
  const tabs = (
    // On the panel, the sheet and at the head of the list beside an entry the tabs sit flat in the top bar, with no strip
    // of their own (no box in a box); on the page of one column (or an in-page split under Compact Sidebar) they are the page's own strip above its header.
    <ResponsiveTabHeader
      overflowLabel="More views"
      // In a flat strip the controls ride along, so tabs and controls that don't fit share its one
      // overflow menu; the strip is flat, with no fill of its own behind the overflow button.
      actions={ownStrip ? undefined : framed ? headActions : controls}
      persistentActions={framed ? headMode : undefined}
      className={ownStrip ? "pr-[var(--page-gutter)]" : "border-b-0 bg-transparent pl-0 pr-0 [&_.sticky]:bg-transparent"}
    >
      <ResponsiveTab active={tab === "waiting"} onClick={() => onTab("waiting")}>
        Inbox
      </ResponsiveTab>
      <ResponsiveTab active={tab === "history"} onClick={() => onTab("history")}>
        History
      </ResponsiveTab>
      {othersTab ? (
        <ResponsiveTab active={tab === "others"} onClick={() => onTab("others")} count={othersCount}>
          Waiting on others
        </ResponsiveTab>
      ) : null}
    </ResponsiveTabHeader>
  );

  const backFromDetail = () => {
    setDetail(null);
    list.refresh(false);
  };

  // --- An open entry, or an item opened in place ---
  const entryNode = (id: string) => {
    const found = list.findRow(id);
    const from = entryFrom ?? found?.from ?? "waiting";
    // The next entry after a settled one comes in with a short fade and slide from the side it comes from
    // (dev-skills/ui-motion: 200 ms, ease-out, transform and opacity only; opacity only under reduced motion). An entry
    // opened from the list appears at once. The same in one column and in the side-by-side page's right pane.
    return (
      <div
        key={id}
        data-inbox-entry-arrived={arrivedId === id ? "" : undefined}
        className={
          arrivedId === id
            ? "flex min-h-0 flex-1 flex-col animate-in fade-in-0 slide-in-from-right-4 duration-200 ease-out motion-reduce:slide-in-from-right-0"
            : "flex min-h-0 flex-1 flex-col"
        }
      >
        {renderEntry({
          entryId: id,
          allProjects: sources.scope.allProjects,
          from,
          row: found?.row ?? null,
          form,
          onBack,
          onChanged: () => list.refresh(false),
          onTitle: setEntryTitle,
          // Only from the waiting list: History and Waiting on others hold nothing to move on to.
          onSettled: from === "waiting" ? () => openNext(id) : undefined,
        })}
      </div>
    );
  };
  if (entryId && !split) {
    const found = list.findRow(entryId);
    return (
      <div ref={rootRef} className="flex h-full min-h-0 flex-1 flex-col">
        <InboxTopBar
          title={entryTitle || found?.row.subject || ""}
          onBack={onBack}
          controls={form === "phone" ? null : controls}
          wrapControls={form === "page"}
          onOpenPage={onOpenPage}
          onClose={onClose}
        />
        {entryNode(entryId)}
      </div>
    );
  }
  let detailNode: ReactNode = null;
  if (detail) {
    const item = tabItems.find((i) => i.id === detail.itemId) ?? null;
    let body: ReactNode = (
      <p className="mx-auto w-full max-w-[795px] px-4 py-4 text-sm text-muted-foreground">This is no longer waiting.</p>
    );
    let title = item?.title ?? "";
    if (item?.source.type === "approval") {
      const { approval, expired } = item.source;
      body = (
        <ApprovalDetail
          approval={approval}
          expired={expired}
          agentName={sources.agentNameOf(approval.request.agentId)}
          resolving={sources.approvals.resolvingId === approval.id}
          resolve={sources.approvals.resolve}
          onOpenChat={(key) => sources.openChat(key)}
        />
      );
    } else if (item?.source.type === "share") {
      const request = item.source.request;
      title = item.title;
      body = (
        <div className="mx-auto w-full max-w-[795px] space-y-2 px-4 py-4" data-inbox-share-request={request.requestId}>
          <ShareRequestCard card={requestCardFromView(request)} onAnswered={sources.refreshShares} />
          {request.sessionKey ? (
            <button
              type="button"
              onClick={() => sources.openChat(request.sessionKey as string)}
              className="inline-flex items-center gap-1 rounded-xl px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
              Open chat
            </button>
          ) : null}
        </div>
      );
    }
    detailNode = (
      <div className="flex min-h-0 flex-1 flex-col">
        <InboxTopBar
          title={title}
          onBack={backFromDetail}
          controls={form === "phone" || split ? null : controls}
          // The page's first row, so it ends clear of the status corner.
          wrapControls={form === "page"}
          onOpenPage={split ? undefined : onOpenPage}
          onClose={split ? undefined : onClose}
        />
        <div className="min-h-0 flex-1 overflow-y-auto">{body}</div>
      </div>
    );
    if (!split) return detailNode;
  }

  const dismissRow = async (id: string) => {
    const item = updatesWithPinned.find((i) => i.id === id);
    if (!item || item.source.type !== "entry") return;
    const row = item.source.row;
    const leaveOpen = () => {
      setPinned(null);
      list.refresh(false);
      onBack();
    };
    if (entryId === row.id && !sources.updates.some((i) => i.id === item.id)) {
      leaveOpen();
      return;
    }
    const res = await list.dismiss(row);
    if (!res?.ok) {
      if (entryId === row.id) leaveOpen();
      else toast.error(res?.message || "Could not dismiss this entry.");
      return;
    }
    if (entryId === row.id) leaveOpen();
    const told = row.agent.hasChat;
    toast(told ? `Dismissed · ${item.from} will be told in 10s` : "Dismissed", {
      action: {
        label: "Undo",
        onClick: () =>
          void list.undoDismiss(row.id).then((u) => {
            if (!u?.ok) toast.error(told ? "Dismissal already sent." : "Could not undo.");
          }),
      },
    });
  };

  // --- The list ---
  const failed = Boolean(list.error) && tabItems.length === 0;
  const loading = !list.loaded && !list.error;
  const listBody =
    tab === "waiting" ? (
      <InboxList
        needsYou={shown.needsYou}
        updates={shown.updates}
        onOpen={open}
        onDismiss={(id) => void dismissRow(id)}
        phone={phone}
        markedId={shownMarkedId}
        failed={failed}
        onRetry={() => list.refresh(true)}
        loading={loading}
        className="flex min-h-full flex-col"
      />
    ) : (
      <InboxPlainList
        title={tab === "history" ? "History" : "Waiting on others"}
        items={tabItems}
        onOpen={open}
        markedId={shownMarkedId}
        emptyText={tab === "history" ? "Nothing settled yet." : "Nothing is waiting on anyone else."}
        failed={failed}
        onRetry={() => list.refresh(true)}
        loading={list.loading}
        hasMore={list.hasMore}
        onLoadMore={() => void list.loadMore()}
      />
    );

  const scroller = (
    <div
      ref={boxRef}
      className={form === "phone" ? "relative" : "relative flex min-h-0 flex-1 flex-col"}
      onPointerEnter={hold}
      onPointerLeave={release}
      onFocus={hold}
      onBlur={release}
    >
      {newCount > 0 ? (
        <button
          type="button"
          onClick={() => setHeld(live)}
          className="absolute left-1/2 top-2 z-10 -translate-x-1/2 rounded-full bg-foreground px-3 py-1 text-xs font-medium text-background shadow-floating"
        >
          {newCount} new
        </button>
      ) : null}
      {/* On the phone the sheet scrolls the list with its readouts below, so the list has no scroller of its own. */}
      <div ref={listScrollRef} data-inbox-list-scroller="" className={form === "phone" ? "px-2" : "min-h-0 flex-1 overflow-y-auto px-2 scrollbar-none"}>
        {listBody}
      </div>
      {/* Rows pass under the top bar through a quiet fade, never a hard cut (ui-surfaces, Edges and dividers), in the
          tone they stand on: beside an entry the list has the sidebar's. */}
      <div
        aria-hidden="true"
        className={cn("pointer-events-none absolute inset-x-0 top-0 h-6 bg-gradient-to-b to-transparent", framed ? "from-sidebar" : "from-background")}
      />
    </div>
  );

  if (split && frame) {
    // Nothing opens by itself: opening an entry reads it, and he hasn't looked at it yet.
    const pane = detailNode ?? (entryId ? (
      <div className="flex h-full min-h-0 flex-col" data-inbox-pane="entry">
        {entryNode(entryId)}
      </div>
    ) : (
      <InboxPickOne items={tab === "waiting" ? live.needsYou : []} onOpen={open} />
    ));
    return frame({ controls, tabs, list: scroller, pane });
  }

  if (frame) {
    return frame({
      controls,
      tabs,
      list: (
        <div ref={boxRef} onPointerEnter={hold} onPointerLeave={release} onFocus={hold} onBlur={release} className="relative">
          {newCount > 0 ? (
            <button
              type="button"
              onClick={() => setHeld(live)}
              className="mb-2 rounded-full bg-foreground px-3 py-1 text-xs font-medium text-background"
            >
              {newCount} new
            </button>
          ) : null}
          {listBody}
        </div>
      ),
    });
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {form === "phone" ? (
        // The sheet scrolls the list: the top bar stays at its top, as on the panel, and rows thin out under it through
        // the scroll-edge fade (ui-surfaces, Edges and dividers).
        <div className="sticky top-0 z-20 bg-background" data-inbox-top-bar="">
          <InboxTopBar tabs={tabs} onOpenPage={onOpenPage} onClose={onClose} />
          <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-full h-6 bg-gradient-to-b from-background to-transparent" />
        </div>
      ) : (
        <InboxTopBar tabs={tabs} onOpenPage={onOpenPage} onClose={onClose} />
      )}
      {scroller}
    </div>
  );
}

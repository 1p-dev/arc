/**
 * The Inbox's forms, all drawing the one `InboxView`:
 * - the panel: 760px × fit-content (max 88vh) for the list and 816px × 88vh with an entry open, a dialog on the floating tier over the page column, opened by `openInbox()`;
 * - the phone's sheet: the corner's sheet (`BellSheet`), the Inbox above the corner's readouts;
 * - the page, from the app rail (`/inbox`, `/inbox/history`, `/inbox/others`, `/inbox/<entry>`).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode, type UIEvent } from "react";
import { useLocation, useNavigate, useNavigationType } from "react-router-dom";
import { useIsMobile } from "@/hooks/use-mobile";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Inbox as InboxIcon } from "lucide-react";
import { Dialog, DialogDescription, DialogPortal, DialogTitle } from "@/components/ui/dialog";
import { ModalPortalLayer } from "@/components/ui/modal-portal-layer";
import { isToastPress } from "@/components/ui/sonner";
import PageShell from "@/components/PageShell";
import { PageHeader } from "@/components/PageHeader";
import { RAIL_STRIP_PX } from "@/components/app-rail/app-rail-measures";
import { usePageWithListAtLeast, useShellList } from "@/components/shell/shell-list";
import { useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { useSidebarLayoutValue } from "@/hooks/useSidebarLayoutValue";
import { BellSheet, type BellStatus } from "@/mobile/BellSheet";
import { cn } from "@/lib/utils";
import { closeInbox, openInbox, useInboxPanelState } from "@/lib/inbox/inbox-open";
import type { InboxView as InboxTab } from "@/lib/inbox/useInboxList";
import { inboxPathFor } from "./inbox-entry-seam";
import {
  newPanelStepMark,
  PAGE_ENTRY_FROM_KEY,
  PANEL_ENTRY_KEY,
  pageEntryFromOf,
  panelStepOf,
  useInboxPageToList,
  type PanelEntryStep,
} from "./inbox-back";
import { InboxTopBar } from "./InboxParts";
import { InboxView } from "./InboxView";

/**
 * The panel's own place in the Inbox: its tab in its state, and its open entry as a history step of its own (the same
 * URL, the entry in `location.state`), so the browser's Back closes the entry, not the panel and not the page under it.
 */
function usePanelPlace() {
  const panel = useInboxPanelState();
  const navigate = useNavigate();
  const location = useLocation();
  const navigationType = useNavigationType();
  const [tab, setTab] = useState<InboxTab>("waiting");
  const [entry, setEntry] = useState<PanelEntryStep | null>(null);
  const step = panelStepOf(location.state);
  // The entry is shown only while its own step is the current one: Back (or any move off it) closes it.
  const onOwnStep = Boolean(entry && step && step.mark === entry.mark);
  const shownEntry = onOwnStep ? entry : null;

  const openEntry = useCallback(
    (id: string, from: InboxTab) => {
      const next: PanelEntryStep = { id, from, mark: newPanelStepMark() };
      const kept = location.state && typeof location.state === "object" ? (location.state as Record<string, unknown>) : {};
      setEntry(next);
      // One step per open entry: an entry opened over another replaces its step.
      navigate(
        { pathname: location.pathname, search: location.search, hash: location.hash },
        { state: { ...kept, [PANEL_ENTRY_KEY]: next }, replace: onOwnStep },
      );
    },
    [location, navigate, onOwnStep],
  );
  /** Back to the list: pops the entry's step, as the browser's Back does. */
  const toList = useCallback(() => {
    if (onOwnStep) navigate(-1);
    else setEntry(null);
  }, [navigate, onOwnStep]);
  /** Closes the panel, taking its entry step with it so Back never lands on an entry the panel no longer shows. */
  const close = useCallback(() => {
    if (onOwnStep) navigate(-1);
    closeInbox();
  }, [navigate, onOwnStep]);

  // Each openInbox() starts on the list; openInbox(id) opens that entry. A second openInbox() while an entry is open
  // (the tray icon, the pop-up's line) goes back to the list.
  const latest = useRef({ openEntry, toList });
  latest.current = { openEntry, toList };
  useEffect(() => {
    if (!panel.open) return;
    setTab("waiting");
    if (panel.entryId) latest.current.openEntry(panel.entryId, "waiting");
    else latest.current.toList();
  }, [panel.open, panel.seq, panel.entryId]);

  // The browser's Back from the list closes the panel, and a move to another page (the sidebar's rows) closes it too.
  const lastPath = useRef(location.pathname);
  useEffect(() => {
    const moved = lastPath.current !== location.pathname;
    lastPath.current = location.pathname;
    if (entry && !onOwnStep) {
      setEntry(null);
      if (moved && navigationType !== "POP") closeInbox();
      return;
    }
    if (!panel.open || onOwnStep) return;
    if (navigationType === "POP" || moved) closeInbox();
    // Runs once per history move; the panel's own state is read as it is then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key]);

  const markedId = null;
  return { panel, tab, setTab, entry: shownEntry, openEntry, toList, close, onOwnStep, markedId };
}

/** The desktop panel, mounted once by the layout. */
export function InboxPanelHost() {
  // A phone opens the corner's sheet instead (InboxPhoneSheet).
  const phone = useIsMobile();
  return phone ? null : <InboxPanel />;
}

function InboxPanel() {
  const navigate = useNavigate();
  const contentRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const { panel, tab, setTab, entry, openEntry, toList, close, onOwnStep, markedId } = usePanelPlace();
  return (
    <Dialog open={panel.open} onOpenChange={(next) => (next ? openInbox() : close())}>
      <DialogPortal>
        <ModalPortalLayer>
          {/* Over the whole viewport, the sidebar and any tab beside the chat included, whether the sidebar is open or
              not (Frank, 17 Dec 2026: "it should be over the whole viewport"). */}
          <div aria-hidden="true" data-inbox-panel-dim="" className="pointer-events-auto fixed inset-0 bg-black/25 dark:bg-black/50" onClick={close} />
          <DialogPrimitive.Content
            ref={contentRef}
            data-inbox-panel=""
            data-inbox-panel-mode={entry ? "entry" : "list"}
            aria-describedby={undefined}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              // Remember who held focus before opening (including an app iframe like Live arc, since this dialog has
              // no DialogTrigger for Radix to return focus to) and pull focus onto the panel surface itself so Escape
              // reaches Radix's DismissableLayer without painting a focus ring on a child button.
              const prev = document.activeElement;
              returnFocusRef.current = prev instanceof HTMLElement && prev !== document.body ? prev : null;
              contentRef.current?.focus({ preventScroll: true });
            }}
            onCloseAutoFocus={(event) => {
              const target = returnFocusRef.current;
              returnFocusRef.current = null;
              if (target && target.isConnected) {
                event.preventDefault();
                target.focus({ preventScroll: true });
              }
            }}
            // A toast's press (Dismiss's Undo) is not a press outside the panel: the panel stays open under it.
            onPointerDownOutside={(event) => {
              if (isToastPress(event.target)) event.preventDefault();
            }}
            className={cn(
              "pointer-events-auto fixed left-1/2 top-1/2 flex max-h-[88vh] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[24px] bg-background shadow-floating outline-none",
              entry ? "h-[88vh]" : "h-fit",
            )}
            // Sized to its mode: 760 × fit-content (max 88vh) for the list; 816 (720 reading column + 48 each side) × 88vh with an entry open.
            style={{
              width: entry ? INBOX_PANEL_ENTRY_WIDTH : INBOX_PANEL_LIST_WIDTH,
              height: entry ? INBOX_PANEL_ENTRY_HEIGHT : INBOX_PANEL_LIST_HEIGHT,
              maxHeight: INBOX_PANEL_MAX_HEIGHT,
            }}
          >
            <DialogTitle className="sr-only">Inbox</DialogTitle>
            <DialogDescription className="sr-only">What needs you, and what happened.</DialogDescription>
            <InboxView
              form="panel"
              tab={tab}
              onTab={setTab}
              entryId={entry?.id ?? null}
              entryFrom={entry?.from}
              markedId={markedId}
              onOpenEntry={openEntry}
              onBack={toList}
              onOpenPage={() => {
                returnFocusRef.current = null;
                closeInbox();
                // The page takes the entry's place in history rather than stacking on it.
                navigate(entry ? inboxPathFor({ entryId: entry.id }) : inboxPathFor({ tab }), { replace: onOwnStep });
              }}
              onClose={close}
            />
          </DialogPrimitive.Content>
        </ModalPortalLayer>
      </DialogPortal>
    </Dialog>
  );
}

/** The phone's sheet: the corner's tray icon is its trigger, and the corner's readouts stay at its foot on the list. */
export function InboxPhoneSheet({ trigger, status }: { trigger: ReactElement; status?: BellStatus }) {
  const { panel, tab, setTab, entry, openEntry, toList, close, markedId } = usePanelPlace();
  return (
    <BellSheet
      open={panel.open}
      onOpenChange={(next) => (next ? openInbox() : close())}
      trigger={trigger}
      title="Inbox"
      head={null}
      readouts={status?.readouts ?? []}
      onSheetOpenChange={status?.onSheetOpenChange}
      bounded={Boolean(entry)}
    >
      <div className={cn("flex flex-col", entry && "min-h-0 flex-1")}>
        <InboxView
          form="phone"
          tab={tab}
          onTab={setTab}
          entryId={entry?.id ?? null}
          entryFrom={entry?.from}
          markedId={markedId}
          onOpenEntry={openEntry}
          onBack={toList}
          onClose={close}
        />
      </div>
    </BellSheet>
  );
}

/** The panel's size over the page: content-sized for the list, reading-column wide for an open entry. */
export const INBOX_PANEL_LIST_WIDTH = "min(760px, calc(100vw - 64px))";
export const INBOX_PANEL_LIST_HEIGHT = "fit-content";
export const INBOX_PANEL_ENTRY_WIDTH = "min(816px, calc(100vw - 64px))";
export const INBOX_PANEL_ENTRY_HEIGHT = "88vh";
export const INBOX_PANEL_MAX_HEIGHT = "88vh";

/**
 * From this width of the page and its list together the two sit side by side: the wider list column
 * (`clamp(400px, 36%, 560px)`) still leaves the entry its 720px reading column with margins. Below it, and on a
 * phone, the page is the list, then the entry.
 */
export const INBOX_SPLIT_MIN_PX = 1160;
/** The list's width beside an open entry: a share of the page and the list together. */
export const INBOX_SPLIT_LIST_PX = "clamp(400px, 36%, 560px)";
/** The same width in the page frame's list place, which counts a share from the shell row and so from under the rail. */
export const INBOX_FRAME_LIST_PX = `clamp(400px, calc((100% - ${RAIL_STRIP_PX.desktop}px) * 0.36), 560px)`;

/** The rows' own scroller in the list (`InboxView`). */
const INBOX_LIST_SCROLLER = "[data-inbox-list-scroller]";

/**
 * The list beside an entry, with the tabs and the controls at its head. It stands in the page frame's list place, where
 * the one icon hides and floats it as it does the chat list. It stands in the page with no frame (offline reading), and
 * while the side chat holds that place: the side chat takes the chat list's room, never the Inbox's own list. A list the
 * person hid stays hidden there too.
 */
function InboxListColumn({ tabs, children }: { tabs: ReactNode; children: ReactNode }) {
  const { hidden, overrideHidden } = useSidebarCollapse();
  const paneRef = useRef<HTMLDivElement | null>(null);
  const scrolledTo = useRef<number | null>(null);
  const keepScroll = (event: UIEvent<HTMLElement>) => {
    if (event.target instanceof HTMLElement && event.target.matches(INBOX_LIST_SCROLLER)) scrolledTo.current = event.target.scrollTop;
  };
  const inShellFrame = !(overrideHidden && !hidden);
  const column = (
    <div ref={paneRef} data-inbox-list-pane="" onScrollCapture={keepScroll} className="flex min-h-0 flex-1 flex-col bg-sidebar text-sidebar-foreground">
      <InboxTopBar tabs={tabs} clearsSidebarIcon={inShellFrame} />
      {children}
    </div>
  );
  const inFrame = useShellList(inShellFrame ? { width: INBOX_FRAME_LIST_PX, content: column } : undefined);
  // Moving between the two places draws the list anew: it comes back at the row it was left at, before the paint.
  const framed = inFrame !== null;
  useLayoutEffect(() => {
    const scroller = paneRef.current?.querySelector(INBOX_LIST_SCROLLER);
    if (scroller && scrolledTo.current !== null) scroller.scrollTop = scrolledTo.current;
  }, [framed]);
  return inFrame ?? (
    <div className="flex h-full shrink-0 flex-col border-r border-sidebar-border" style={{ width: INBOX_SPLIT_LIST_PX }}>
      {column}
    </div>
  );
}

/**
 * The page, from the app rail's Inbox: the tabs above the page header, which carries the controls. One InboxView
 * stays mounted from the list to an entry and back, so the list returns as it was left. On a wide page the list and
 * the open entry sit side by side: the list beside the rail with the tabs and the controls at its
 * head, and the entry alone on the page. The address is still `/inbox/<entry>`.
 */
export function InboxPage({ tab, entryId }: { tab: InboxTab; entryId: string | null }) {
  const navigate = useNavigate();
  const location = useLocation();
  const toList = useInboxPageToList();
  const phone = useIsMobile();
  const compact = useSidebarLayoutValue() === "compact";
  const { hidden } = useSidebarCollapse();
  const boxRef = useRef<HTMLDivElement | null>(null);
  const split = usePageWithListAtLeast(boxRef, INBOX_SPLIT_MIN_PX) && !phone;
  const framed = split && !compact;
  const entryClearsSidebarIcon = framed && hidden;
  // An entry keeps the tab its list was on, so the list under it is not swapped for another while it is open.
  const listTab = entryId ? pageEntryFromOf(location.state) ?? "waiting" : tab;
  return (
    <div
      ref={boxRef}
      className={cn("flex h-full min-h-0 flex-col", !framed && "md:pt-14")}
      data-inbox-page={split ? "split" : "single"}
    >
      <InboxView
        form="page"
        split={split}
        framed={framed}
        tab={listTab}
        onTab={(next) => navigate(inboxPathFor({ tab: next }))}
        entryId={entryId}
        entryFrom={entryId ? listTab : undefined}
        // Side by side, picking another row replaces the open one, so Back leaves the entries rather than walking them;
        // so does the next entry after a settled one, in either form.
        onOpenEntry={(id, from, opts) =>
          navigate(inboxPathFor({ entryId: id }), {
            state: { [PAGE_ENTRY_FROM_KEY]: from },
            replace: Boolean(entryId) && (split || Boolean(opts?.replace)),
          })
        }
        onBack={() => (split ? navigate(inboxPathFor({ tab: listTab })) : toList ? toList() : navigate(inboxPathFor({ tab: listTab })))}
        frame={({ controls, tabs, list, pane }) =>
          pane !== undefined && framed ? (
            <div className="flex h-full min-h-0">
              {/* The rail names the page on screen. */}
              <h1 className="sr-only">Inbox</h1>
              <InboxListColumn tabs={tabs}>{list}</InboxListColumn>
              <div
                data-inbox-entry-pane=""
                data-clears-sidebar-icon={entryClearsSidebarIcon ? "" : undefined}
                className="relative h-full min-w-0 flex-1"
              >
                <PageShell fillBody>
                  {/* With the entry's own margins (32px) this starts it 56px down, clear of the full status corner row
                      which ends at 42px. When the Inbox list is hidden, indent so the entry clears the top-left
                      sidebar toggle icon. */}
                  <div className={cn("flex min-h-0 flex-1 flex-col pt-6", entryClearsSidebarIcon && "pl-4")}>{pane}</div>
                </PageShell>
              </div>
            </div>
          ) : (
            <PageShell
              stickyHeader={tabs}
              fullBleedHeader
              fillBody={pane !== undefined}
              pageHeader={<PageHeader icon={InboxIcon} title="Inbox" description="What needs you, and what happened." actions={controls} />}
            >
              {pane !== undefined ? (
                <div className="mt-6 flex min-h-0 flex-1 border-t border-border">
                  <div data-inbox-list-pane="" className="flex h-full shrink-0 flex-col border-r border-border" style={{ width: INBOX_SPLIT_LIST_PX }}>
                    {list}
                  </div>
                  <div data-inbox-entry-pane="" className="relative h-full min-w-0 flex-1">
                    {pane}
                  </div>
                </div>
              ) : (
                <div className="-mx-3 max-w-[880px]">{list}</div>
              )}
            </PageShell>
          )
        }
      />
    </div>
  );
}

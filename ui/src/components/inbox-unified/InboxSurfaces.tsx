/**
 * The Inbox's forms, all drawing the one `InboxView`:
 * - the panel: about 80% of the window, a dialog on the floating tier over the page column, opened by `openInbox()`;
 * - the phone's sheet: the corner's sheet (`BellSheet`), the Inbox above the corner's readouts;
 * - the page, from its sidebar row (`/inbox`, `/inbox/history`, `/inbox/others`, `/inbox/<entry>`).
 */
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { useLocation, useNavigate, useNavigationType } from "react-router-dom";
import { useIsMobile } from "@/hooks/use-mobile";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Inbox as InboxIcon } from "lucide-react";
import { Dialog, DialogDescription, DialogPortal, DialogTitle } from "@/components/ui/dialog";
import { ModalPortalLayer } from "@/components/ui/modal-portal-layer";
import PageShell from "@/components/PageShell";
import { PageHeader } from "@/components/PageHeader";
import { useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { BellSheet, type BellStatus } from "@/mobile/BellSheet";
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
  const { panel, tab, setTab, entry, openEntry, toList, close, onOwnStep, markedId } = usePanelPlace();
  const sidebar = useSidebarCollapse();
  // The dim starts at the sidebar's edge, so the sidebar and its Inbox count stay as they were (as the account panel).
  const inset = sidebar.hidden ? 0 : sidebar.sidebarWidth;
  const column = `(100vw - ${inset}px)`;
  return (
    <Dialog open={panel.open} onOpenChange={(next) => (next ? openInbox() : close())}>
      <DialogPortal>
        <ModalPortalLayer>
          <div aria-hidden="true" className="pointer-events-auto fixed inset-y-0 right-0 bg-black/25 dark:bg-black/50" style={{ left: inset }} onClick={close} />
          <DialogPrimitive.Content
            data-inbox-panel=""
            aria-describedby={undefined}
            onOpenAutoFocus={(event) => event.preventDefault()}
            className="pointer-events-auto fixed top-1/2 flex -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[24px] bg-background shadow-floating outline-none"
            style={{ left: `calc(${inset}px + ${column} / 2)`, width: `min(80vw, ${column} - 64px)`, height: "80vh" }}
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

/** The phone's sheet: the corner's tray icon is its trigger, and the corner's readouts stay at its foot. */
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
    >
      <div className="flex flex-col">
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

/**
 * The page, from the sidebar's Inbox row: the tabs above the page header, which carries the controls. One InboxView
 * stays mounted from the list to an entry and back, so the list returns as it was left.
 */
export function InboxPage({ tab, entryId }: { tab: InboxTab; entryId: string | null }) {
  const navigate = useNavigate();
  const location = useLocation();
  const toList = useInboxPageToList();
  // An entry keeps the tab its list was on, so the list under it is not swapped for another while it is open.
  const listTab = entryId ? pageEntryFromOf(location.state) ?? "waiting" : tab;
  return (
    <InboxView
      form="page"
      tab={listTab}
      onTab={(next) => navigate(inboxPathFor({ tab: next }))}
      entryId={entryId}
      entryFrom={entryId ? listTab : undefined}
      onOpenEntry={(id, from) => navigate(inboxPathFor({ entryId: id }), { state: { [PAGE_ENTRY_FROM_KEY]: from } })}
      onBack={() => (toList ? toList() : navigate(inboxPathFor({ tab: listTab })))}
      frame={({ controls, tabs, list }) => (
        <PageShell
          stickyHeader={tabs}
          fullBleedHeader
          pageHeader={<PageHeader icon={InboxIcon} title="Inbox" description="What needs you, and what happened." actions={controls} />}
        >
          <div className="-mx-3 max-w-[880px]">{list}</div>
        </PageShell>
      )}
    />
  );
}

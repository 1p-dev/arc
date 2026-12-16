/**
 * The Inbox's forms, all drawing the one `InboxView`:
 * - the panel: about 80% of the window, a dialog on the floating tier over the page column, opened by `openInbox()`;
 * - the phone's sheet: the corner's sheet (`BellSheet`), the Inbox above the corner's readouts;
 * - the page, from its sidebar row (`/inbox`, `/inbox/history`, `/inbox/others`, `/inbox/<entry>`).
 */
import { useEffect, useState, type ReactElement } from "react";
import { useNavigate } from "react-router-dom";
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
import { InboxView } from "./InboxView";

/** The panel's own place in the Inbox: its tab and open entry, kept in its state, never in the path. */
function usePanelPlace() {
  const panel = useInboxPanelState();
  const [tab, setTab] = useState<InboxTab>("waiting");
  const [entry, setEntry] = useState<{ id: string; from: InboxTab } | null>(null);
  // Each openInbox() starts on the list; openInbox(id) opens that entry.
  useEffect(() => {
    if (!panel.open) return;
    setTab("waiting");
    setEntry(panel.entryId ? { id: panel.entryId, from: "waiting" } : null);
  }, [panel.open, panel.seq, panel.entryId]);
  const markedId = null;
  return { panel, tab, setTab, entry, setEntry, markedId };
}

/** The desktop panel, mounted once by the layout. */
export function InboxPanelHost() {
  // A phone opens the corner's sheet instead (InboxPhoneSheet).
  const phone = useIsMobile();
  return phone ? null : <InboxPanel />;
}

function InboxPanel() {
  const navigate = useNavigate();
  const { panel, tab, setTab, entry, setEntry, markedId } = usePanelPlace();
  const sidebar = useSidebarCollapse();
  // The dim starts at the sidebar's edge, so the sidebar and its Inbox count stay as they were (as the account panel).
  const inset = sidebar.hidden ? 0 : sidebar.sidebarWidth;
  const column = `(100vw - ${inset}px)`;
  return (
    <Dialog open={panel.open} onOpenChange={(next) => (next ? openInbox() : closeInbox())}>
      <DialogPortal>
        <ModalPortalLayer>
          <div aria-hidden="true" className="pointer-events-auto fixed inset-y-0 right-0 bg-black/25 dark:bg-black/50" style={{ left: inset }} onClick={closeInbox} />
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
              onOpenEntry={(id, from) => setEntry({ id, from })}
              onBack={() => setEntry(null)}
              onOpenPage={() => {
                closeInbox();
                navigate(entry ? inboxPathFor({ entryId: entry.id }) : inboxPathFor({ tab }));
              }}
              onClose={closeInbox}
            />
          </DialogPrimitive.Content>
        </ModalPortalLayer>
      </DialogPortal>
    </Dialog>
  );
}

/** The phone's sheet: the corner's tray icon is its trigger, and the corner's readouts stay at its foot. */
export function InboxPhoneSheet({ trigger, status }: { trigger: ReactElement; status?: BellStatus }) {
  const { panel, tab, setTab, entry, setEntry, markedId } = usePanelPlace();
  return (
    <BellSheet
      open={panel.open}
      onOpenChange={(next) => (next ? openInbox() : closeInbox())}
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
          onOpenEntry={(id, from) => setEntry({ id, from })}
          onBack={() => setEntry(null)}
          onClose={closeInbox}
        />
      </div>
    </BellSheet>
  );
}

/** The page, from the sidebar's Inbox row: the tabs above the page header, which carries the controls. */
export function InboxPage({ tab, entryId }: { tab: InboxTab; entryId: string | null }) {
  const navigate = useNavigate();
  if (entryId) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <InboxView
          form="page"
          tab={tab}
          onTab={(next) => navigate(inboxPathFor({ tab: next }))}
          entryId={entryId}
          onOpenEntry={(id) => navigate(inboxPathFor({ entryId: id }))}
          onBack={() => navigate(inboxPathFor({ tab }))}
        />
      </div>
    );
  }
  return (
    <InboxView
      form="page"
      tab={tab}
      onTab={(next) => navigate(inboxPathFor({ tab: next }))}
      entryId={null}
      onOpenEntry={(id) => navigate(inboxPathFor({ entryId: id }))}
      onBack={() => navigate(inboxPathFor({ tab }))}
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

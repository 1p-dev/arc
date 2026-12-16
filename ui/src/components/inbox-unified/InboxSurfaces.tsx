/**
 * The unified Inbox's two forms, mockup only: the panel (about 80% of the window, a
 * dialog on the floating tier over the page) and the page (PageShell from its sidebar row). Both draw the same parts
 * (InboxParts.tsx); on a phone the panel's body is the full-height sheet's.
 */
import type { ReactNode } from "react";
import { Inbox as InboxIcon } from "lucide-react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Dialog, DialogDescription, DialogPortal, DialogTitle } from "@/components/ui/dialog";
import { ModalPortalLayer } from "@/components/ui/modal-portal-layer";
import PageShell from "@/components/PageShell";
import { PageHeader } from "@/components/PageHeader";
import { InboxControls, InboxList, InboxTopBar, type InboxItem, type InboxMode } from "./InboxParts";

export type InboxPanelView =
  | { kind: "list"; needsYou: readonly InboxItem[]; updates: readonly InboxItem[]; failed?: boolean }
  | { kind: "entry"; title: string; body: ReactNode };

/** The panel's body, shared by the desktop's dialog and the phone's sheet. */
export function InboxPanelBody({
  view,
  sound,
  mode,
  compact = false,
}: {
  view: InboxPanelView;
  sound: boolean;
  mode: InboxMode;
  compact?: boolean;
}) {
  const controls = <InboxControls sound={sound} mode={mode} compact={compact} />;
  return (
    <div className="flex h-full min-h-0 flex-col">
      {view.kind === "list" ? (
        <InboxTopBar title="Inbox" count={undefined} controls={controls} page={!compact} />
      ) : (
        <InboxTopBar title={view.title} back controls={compact ? null : controls} page={!compact} />
      )}
      {view.kind === "list" ? (
        <div className="relative min-h-0 flex-1">
          <div className="h-full overflow-y-auto px-2 scrollbar-none">
            <InboxList needsYou={view.needsYou} updates={view.updates} failed={view.failed} className="flex min-h-full flex-col" />
          </div>
          {/* Rows pass under the top bar through a quiet fade, never a hard cut (ui-surfaces, Edges and dividers). */}
          <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-6 bg-gradient-to-b from-background to-transparent" />
        </div>
      ) : (
        <div className="relative min-h-0 flex-1">
          {view.body}
          {/* The thread scrolls under the top bar through a quiet fade, never a hard cut (ui-surfaces, Edges and dividers). */}
          <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-6 bg-gradient-to-b from-background to-transparent" />
        </div>
      )}
    </div>
  );
}

/**
 * The panel over the page: about 80% of the window, 24px corners, the floating tier, no border ring, on the page tone
 * as the account panel is, so the chat inside it stays flat on its own ground (ui-surfaces, Three tones and three
 * tiers; Popups). Like the account panel it stands over the page column and its dim starts at the sidebar's edge, so
 * the sidebar, with the Inbox row's count, stays as it was. `inset` is the sidebar's width (0 when it is hidden).
 */
export function InboxPanel({ view, sound, mode, inset = 0 }: { view: InboxPanelView; sound: boolean; mode: InboxMode; inset?: number }) {
  const column = `(100vw - ${inset}px)`;
  return (
    <Dialog open modal>
      <DialogPortal>
        <ModalPortalLayer>
          <div aria-hidden="true" className="pointer-events-auto fixed inset-y-0 right-0 bg-black/25 dark:bg-black/50" style={{ left: inset }} />
          <DialogPrimitive.Content
            aria-describedby={undefined}
            onOpenAutoFocus={(event) => event.preventDefault()}
            className="pointer-events-auto fixed top-1/2 flex -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[24px] bg-background shadow-floating outline-none"
            style={{ left: `calc(${inset}px + ${column} / 2)`, width: `min(80vw, ${column} - 64px)`, height: "80vh" }}
          >
            <DialogTitle className="sr-only">Inbox</DialogTitle>
            <DialogDescription className="sr-only">What needs you, and what happened.</DialogDescription>
            <InboxPanelBody view={view} sound={sound} mode={mode} />
          </DialogPrimitive.Content>
        </ModalPortalLayer>
      </DialogPortal>
    </Dialog>
  );
}

/** The page, from the sidebar's Inbox row: the page header with the same controls, then the same list. */
export function InboxPage({
  needsYou,
  updates,
  sound,
  mode,
}: {
  needsYou: readonly InboxItem[];
  updates: readonly InboxItem[];
  sound: boolean;
  mode: InboxMode;
}) {
  return (
    <PageShell
      pageHeader={
        <PageHeader
          icon={InboxIcon}
          title="Inbox"
          description="What needs you, and what happened."
          actions={<InboxControls sound={sound} mode={mode} />}
        />
      }
    >
      <InboxList needsYou={needsYou} updates={updates} className="-mx-3 max-w-[880px]" />
    </PageShell>
  );
}

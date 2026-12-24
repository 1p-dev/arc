/** @vitest-environment jsdom */
// A picture inside the Inbox panel (a Radix modal dialog) and the phone's tray sheet (a vaul drawer, also a modal)
// opens the shared viewer, as on the page (D-d8de23b19fd6). Before, pictures in a modal stayed plain on purpose: the
// dialog takes the page's pointer events, its focus and its outside clicks, so a viewer beside it got nothing. With the
// Inbox's capped pictures that left a picture stuck small. The viewer now joins the dialog's own layer: it takes focus,
// its Esc and its presses close only itself, and the dialog under it stays open (cf. the toast press, #1589).
//
// The dialog here is built as the panel builds it (InboxSurfaces: Dialog, ModalPortalLayer, the Content with the toast
// guard), and the drawer is the shared one the phone sheet uses; inside each, the real entry card.

import { useState, type ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Dialog, DialogDescription, DialogPortal, DialogTitle } from "@/components/ui/dialog";
import { Drawer, DrawerContent, DrawerTitle } from "@/components/ui/drawer";
import { ModalPortalLayer } from "@/components/ui/modal-portal-layer";
import { isToastPress } from "@/components/ui/sonner";
import { InboxEntryCard } from "@/components/inbox-unified/InboxEntryCard";
import type { EntryCard } from "@/lib/inbox/inbox-entry-thread";

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ httpBaseUrl: "https://gateway.example.test", token: "t", signedUrl: async (url: string) => url }),
}));

const OPEN = { timeout: 10_000 };
beforeAll(() => import("@/components/ui-cards/lightbox-chunk"));

const NAME = "The list at phone width";
const CARD: EntryCard = {
  question: "Which phone layout?",
  oneLiner: "",
  description: "",
  body: { markdown: `The list:\n\n![${NAME}](https://example.test/phone-list.png)`, uiIds: [] },
  askedMs: null,
  updated: null,
  options: [],
  recommendation: "",
};

function Card() {
  return (
    <InboxEntryCard
      card={CARD}
      who={{ name: "Mai", avatar: { id: "main", name: "Mai", identity: { avatarUrl: "https://example.test/mai.png" } }, project: "" }}
      marks={{}}
      times={{ asked: "" }}
      canDismiss={false}
      canMarkUnread={false}
      onDismiss={() => {}}
      onMarkUnread={() => {}}
    />
  );
}

/** The panel's dialog, as InboxSurfaces draws it. */
function Panel({ onOpenChange, children }: { onOpenChange: (open: boolean) => void; children: ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        setOpen(next);
      }}
    >
      <DialogPortal>
        <ModalPortalLayer>
          <DialogPrimitive.Content
            data-inbox-panel=""
            aria-describedby={undefined}
            onOpenAutoFocus={(event) => event.preventDefault()}
            onPointerDownOutside={(event) => {
              if (isToastPress(event.target)) event.preventDefault();
            }}
          >
            <DialogTitle>Inbox</DialogTitle>
            <DialogDescription className="sr-only">What needs you.</DialogDescription>
            {children}
          </DialogPrimitive.Content>
        </ModalPortalLayer>
      </DialogPortal>
    </Dialog>
  );
}

/** The phone's tray sheet: the shared drawer. */
function Sheet({ onOpenChange, children }: { onOpenChange: (open: boolean) => void; children: ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <Drawer
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        setOpen(next);
      }}
    >
      <DrawerContent aria-describedby={undefined}>
        <DrawerTitle>Inbox</DrawerTitle>
        {children}
      </DrawerContent>
    </Drawer>
  );
}

let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  errors.mockRestore();
  cleanup();
});

const LAYERS = [
  { name: "the Inbox panel", Layer: Panel, layer: () => document.querySelector("[data-inbox-panel]") },
  { name: "the phone's tray sheet", Layer: Sheet, layer: () => document.querySelector("[data-vaul-drawer]") },
] as const;

for (const { name, Layer, layer } of LAYERS) {
  describe(`a picture in an Inbox entry, inside ${name}`, () => {
    it("opens the shared viewer, which takes focus; Esc closes the viewer only, and the layer under it stays open", async () => {
      const onOpenChange = vi.fn();
      render(
        <Layer onOpenChange={onOpenChange}>
          <Card />
        </Layer>,
      );

      const picture = await screen.findByRole("button", { name: `Open ${NAME}` }, OPEN);
      picture.focus();
      fireEvent.click(picture);

      const viewer = await screen.findByRole("dialog", { name: NAME }, OPEN);
      expect(viewer).toHaveAttribute("aria-modal", "true");
      // The viewer holds focus: the dialog's own focus trap does not pull it back to the picture.
      await waitFor(() => expect(viewer.contains(document.activeElement)).toBe(true), OPEN);
      expect(within(viewer).getByRole("button", { name: "Close" })).toBe(document.activeElement);

      fireEvent.keyDown(document.activeElement ?? viewer, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: NAME })).toBeNull(), OPEN);
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(layer()).not.toBeNull();
      // Focus goes back to the picture, inside the layer.
      await waitFor(() => expect(document.activeElement).toBe(picture), OPEN);
    });

    it("a press on the viewer's ground or its Close closes the viewer only: neither is a press outside the layer", async () => {
      const onOpenChange = vi.fn();
      render(
        <Layer onOpenChange={onOpenChange}>
          <Card />
        </Layer>,
      );

      const picture = await screen.findByRole("button", { name: `Open ${NAME}` }, OPEN);
      fireEvent.click(picture);
      let viewer = await screen.findByRole("dialog", { name: NAME }, OPEN);
      const scrim = viewer.querySelector(".uc-lightbox-scrim");
      expect(scrim).not.toBeNull();
      fireEvent.pointerDown(scrim as Element);
      fireEvent.pointerUp(scrim as Element);
      fireEvent.click(scrim as Element);
      await waitFor(() => expect(screen.queryByRole("dialog", { name: NAME })).toBeNull(), OPEN);
      expect(onOpenChange).not.toHaveBeenCalled();

      fireEvent.click(picture);
      viewer = await screen.findByRole("dialog", { name: NAME }, OPEN);
      const close = within(viewer).getByRole("button", { name: "Close" });
      fireEvent.pointerDown(close);
      fireEvent.click(close);
      await waitFor(() => expect(screen.queryByRole("dialog", { name: NAME })).toBeNull(), OPEN);
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(layer()).not.toBeNull();
    });
  });
}

describe("the control: a picture in a modal dialog outside the Inbox", () => {
  it("stays plain, as before", async () => {
    const { MarkdownText } = await import("@/components/assistant-ui/thread/markdown");
    render(
      <Panel onOpenChange={() => {}}>
        <MarkdownText text={`![${NAME}](https://example.test/phone-list.png)`} />
      </Panel>,
    );
    const picture = await screen.findByRole("img", { name: NAME }, OPEN);
    expect(screen.queryByRole("button", { name: `Open ${NAME}` })).toBeNull();
    fireEvent.click(picture);
    expect(screen.queryByRole("dialog", { name: NAME })).toBeNull();
  });
});

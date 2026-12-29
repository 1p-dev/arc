/**
 * The windows that scroll as a whole, each open over an empty page and longer than it: `?window=` dialog and sheet
 * (`scrolls` on the shared primitives), storage (a storage's connect form, on the card tone) and reset (a harness's
 * reset, with a scroller of its own). `&theme=dark` for dark. `ui/e2e/dialog-scrollers.spec.ts` drives it. Nothing here
 * ships; `vite` serves it from `ui/` at `/dev-cards/gallery-scrolling-window.html`.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, createRef } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../src/components/ui/dialog";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "../src/components/ui/sheet";
import FormConnectModal from "../src/components/workspace/FormConnectModal";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import { HarnessResetDialog } from "../src/pages/admin/harnesses/HarnessResetDialog";

const params = new URLSearchParams(window.location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");

const LINES = Array.from({ length: 40 }, (_, index) => `Bed ${index + 1}: beans, borage and clover`);
const rows = LINES.map((line) => <p key={line} className="rounded-lg border border-border bg-card p-3 text-sm shadow-sm">{line}</p>);
const nothing = () => {};
const gateway = { request: async () => ({ ok: false }) } as unknown as GatewayClient;

const WINDOWS = {
  dialog: () => (
    <Dialog open>
      <DialogContent scrolls className="max-h-[85dvh]">
        <DialogTitle>Garden beds</DialogTitle>
        <DialogDescription>What grows where.</DialogDescription>
        {rows}
      </DialogContent>
    </Dialog>
  ),
  sheet: () => (
    <Sheet open>
      <SheetContent scrolls className="w-full sm:max-w-md" bodyClassName="space-y-3">
        <SheetTitle>Garden beds</SheetTitle>
        <SheetDescription>What grows where.</SheetDescription>
        {rows}
      </SheetContent>
    </Sheet>
  ),
  storage: () => (
    <FormConnectModal
      provider="webdav"
      fields={LINES.slice(0, 14).map((label, index) => ({ name: `bed-${index}`, label, type: "text", required: false }))}
      onClose={nothing}
      onConnected={nothing}
    />
  ),
  reset: () => (
    <HarnessResetDialog
      name="Claude"
      ask={{ resetKeeps: "nothing", pool: { id: "garden", name: "Garden pool" }, lost: LINES }}
      busy={false}
      error={null}
      returnFocusTo={createRef<HTMLButtonElement>()}
      onCancel={nothing}
      onConfirm={nothing}
    />
  ),
};
const Window = WINDOWS[(params.get("window") ?? "dialog") as keyof typeof WINDOWS] ?? WINDOWS.dialog;

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <div className="min-h-screen bg-background" />
      <Window />
    </GatewayContext.Provider>
  </StrictMode>,
);
void document.fonts.ready.then(() => requestAnimationFrame(() => document.body.setAttribute("data-gallery-ready", "true")));

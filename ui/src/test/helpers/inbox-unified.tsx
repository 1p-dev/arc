/* eslint-disable react-refresh/only-export-components -- a test helper, never hot-reloaded */
/**
 * The unified Inbox's test harness: a fake `useInboxList` whose Waiting rows a test sets (built by the real
 * `waitingRowOf`), and one render of the app's Inbox as the layout mounts it: `InboxSourcesProvider` around the
 * corner's tray icon (`OperatorInbox`) and the desktop panel (`InboxPanelHost`), with the router's path shown.
 *
 * Each test file still declares its own `vi.mock`s; for the list it points `useInboxList` at `inbox-fake-list.ts`.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import OperatorInbox from "@/components/OperatorInbox";
import { InboxSourcesProvider } from "@/components/inbox-unified/InboxSources";
import { InboxPanelHost } from "@/components/inbox-unified/InboxSurfaces";
import { resetInboxPanelForTests } from "@/lib/inbox/inbox-open";
export { resetFakeInboxList, setInboxEntries, setInboxNotRead, setInboxOthers } from "./inbox-fake-list";

function WhereAmI() {
  const location = useLocation();
  return <p data-testid="location">{`${location.pathname}${location.search}`}</p>;
}

/** The layout's Inbox: the provider, the corner's tray icon, the panel, and where the router is. */
function InboxApp({ path = "/" }: { path?: string } = {}) {
  return (
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="*"
          element={
            <InboxSourcesProvider>
              <OperatorInbox />
              <InboxPanelHost />
              <WhereAmI />
            </InboxSourcesProvider>
          }
        />
      </Routes>
    </MemoryRouter>
  );
}

export function renderInboxApp(path = "/") {
  resetInboxPanelForTests();
  return render(<InboxApp path={path} />);
}

/** The corner's tray icon, whatever its count. */
export function tray(): HTMLElement {
  return document.querySelector<HTMLElement>("[data-inbox-tray]")!;
}

/** Opens the panel from the tray icon, as the operator does. */
export function openPanel(): void {
  act(() => {
    fireEvent.click(tray());
  });
}

/** The row for an Inbox item id ("approval:<id>", "entry:<id>", ...), and its one button. */
export function row(itemId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-inbox-row="${CSS.escape(itemId)}"]`);
}

export function openRow(itemId: string): void {
  const found = row(itemId);
  if (!found) throw new Error(`No Inbox row ${itemId}`);
  act(() => {
    fireEvent.click(found.querySelector("button")!);
  });
}

export function section(name: "Needs you" | "Updates"): HTMLElement {
  return screen.getByRole("region", { name });
}

export function location(): string {
  return screen.getByTestId("location").textContent ?? "";
}

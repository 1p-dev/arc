import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Cpu, Briefcase, Plug } from "lucide-react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The phone's status corner is the bell alone (private-repo/1p/plans/mobile-shell/, section 04; Frank, 2026-11-15):
 * the bell opens the one sheet, holding the notifications and then the corner's readouts as rows, one press away. A
 * readout with a panel opens it in the sheet's place with a way back, one with a page closes the sheet and goes there,
 * and a readout's alert turns the bell red when nothing is unread. Since the unified Inbox the bell is the
 * Inbox's tray icon and the sheet holds the Inbox above the readouts; on the desktop the icon opens the Inbox panel.
 */
const mocks = vi.hoisted(() => ({ phone: true }));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mocks.phone }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ id: "gateway" }) }));
vi.mock("@/gateway/execApprovals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/execApprovals")>()),
  useExecApprovals: () => ({ approvals: [], overdue: [], expired: [], resolvingId: null, resolve: vi.fn(async () => true) }),
}));
vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useJobsApi: () => ({ getJob: vi.fn() }),
  useOperatorInbox: () => ({ messages: [], markRead: vi.fn(async () => true) }),
}));
vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentsMonitor: () => ({ data: { agents: [] }, loading: false, error: null }),
}));
vi.mock("@/gateway/notificationsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/notificationsApi")>()),
  useActiveContactMode: () => ({ active: null, modes: [], refresh: vi.fn(async () => undefined) }),
}));
vi.mock("@/components/sharing/useChatShares", () => ({
  useShareJoinRequests: () => ({ loaded: true, requests: [] }),
  useRefreshShares: () => vi.fn(),
}));
vi.mock("@/hooks/useOperatorActionRunner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useOperatorActionRunner")>()),
  useOperatorActionRunner: () => ({ runAction: vi.fn(), openingRequestId: null }),
}));
vi.mock("@/hooks/useProjectAwareNavigate", () => ({
  useProjectAwareNavigate: () => vi.fn(),
  useSelectProjectForNavigation: () => vi.fn(),
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: false, ready: true, allProjects: false, scopeProjectId: undefined, lastProjectId: undefined }),
}));
vi.mock("@/lib/inbox/useInboxList", async () => ({
  useInboxList: (await import("./helpers/inbox-fake-list")).useFakeInboxList,
}));
vi.mock("@/components/inbox-unified/InboxEntryView", () => ({
  InboxEntryView: ({ entryId }: { entryId: string }) => <div data-testid="inbox-entry-view" data-entry-id={entryId} />,
}));

import OperatorInbox from "@/components/OperatorInbox";
import { InboxSourcesProvider } from "@/components/inbox-unified/InboxSources";
import { InboxPanelHost } from "@/components/inbox-unified/InboxSurfaces";
import { openInbox, resetInboxPanelForTests } from "@/lib/inbox/inbox-open";
import { resetFakeInboxList, setInboxEntries } from "./helpers/inbox-fake-list";
import type { BellStatus } from "@/mobile/BellSheet";

let path = "";
function LocationProbe() {
  path = useLocation().pathname;
  return null;
}

// As `operator.inboxList` sends a waiting ask (`toRequest` plus the list's fields).
function waitingAsk(id: string, question: string) {
  const at = new Date(Date.now() - 30 * 60_000).toISOString();
  return {
    id,
    token: `req-${id}`, // secret-scan-ok: synthetic test fixture token
    question,
    source: { kind: "agent", agentId: "main", displayName: "Mai" },
    urgency: "normal",
    channels: ["in-app"],
    status: "pending",
    expectReply: true,
    tags: ["source:agent", "kind:question", "recipient:operator"],
    createdAt: at,
    updatedAt: at,
    revision: 1,
  };
}

const providerPanel = vi.fn();
function status(overrides: Partial<BellStatus> = {}): BellStatus {
  return {
    alarms: 0,
    attentionKey: "",
    animate: false,
    readouts: [
      {
        key: "providers",
        label: "Provider status",
        icon: Plug,
        value: "3 ok",
        alarm: false,
        open: { kind: "panel", render: () => <div data-testid="provider-panel">tiles</div>, onOpenChange: providerPanel },
      },
      { key: "resources", label: "Resources", icon: Cpu, value: "2.1 GB · 34%", alarm: false, open: { kind: "panel", render: () => null } },
      { key: "jobs", label: "Jobs", icon: Briefcase, value: "2 active", alarm: false, open: { kind: "page", to: "/jobs/view/active" } },
    ],
    ...overrides,
  };
}

// As the layout mounts it: inside the Inbox's provider, with the desktop panel only off a phone.
function tree(bellStatus: BellStatus) {
  return (
    <MemoryRouter initialEntries={["/"]}>
      <InboxSourcesProvider>
        <OperatorInbox status={bellStatus} />
        {mocks.phone ? null : <InboxPanelHost />}
        <LocationProbe />
      </InboxSourcesProvider>
    </MemoryRouter>
  );
}

function renderBell(bellStatus: BellStatus = status()) {
  return render(tree(bellStatus));
}

const bell = () => document.querySelector<HTMLButtonElement>("[data-shell-bell]")!;
const sheet = () => document.querySelector<HTMLElement>("[data-bell-sheet]");
const row = (key: string) => document.querySelector<HTMLButtonElement>(`[data-bell-readout='${key}']`)!;
const originalScrollIntoView = Element.prototype.scrollIntoView;

beforeEach(() => {
  mocks.phone = true;
  resetInboxPanelForTests();
  resetFakeInboxList();
  providerPanel.mockClear();
  // jsdom has no scrollIntoView; returning to the list marks the opened row and scrolls it into view.
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  if (originalScrollIntoView) Element.prototype.scrollIntoView = originalScrollIntoView;
  else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

describe("the bell on a phone", () => {
  it("opens the one sheet: the notifications, then the readouts as rows under them", async () => {
    renderBell();
    expect(sheet()).toBeNull();
    fireEvent.click(bell());
    await waitFor(() => expect(sheet()).not.toBeNull());
    const rows = [...sheet()!.querySelectorAll<HTMLElement>("[data-bell-readout]")].map((el) => el.dataset.bellReadout);
    expect(rows).toEqual(["providers", "resources", "jobs"]);
    const statusSection = sheet()!.querySelector("[data-bell-sheet-status]")!;
    // Under the Inbox, with the figure beside each name.
    const list = screen.getByRole("switch", { name: "Sound" });
    expect(list.compareDocumentPosition(statusSection) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row("providers")).toHaveTextContent("Provider status3 ok");
    expect(row("jobs")).toHaveTextContent("Jobs2 active");
  });

  it("opens a readout's own panel in the sheet's place, with a way back to the notifications", async () => {
    renderBell();
    fireEvent.click(bell());
    await waitFor(() => expect(sheet()).not.toBeNull());
    fireEvent.click(row("providers"));
    expect(screen.getByTestId("provider-panel")).toBeInTheDocument();
    expect(sheet()!.dataset.bellSheet).toBe("providers");
    expect(document.querySelector("[data-bell-sheet-status]")).toBeNull();
    expect(providerPanel).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByRole("button", { name: "Back to the notifications" }));
    expect(screen.queryByTestId("provider-panel")).toBeNull();
    expect(row("providers")).toBeInTheDocument();
    expect(providerPanel).toHaveBeenLastCalledWith(false);
  });

  it("tells the panel it has gone when the sheet closes from inside it, and opens on the list next time", async () => {
    renderBell();
    fireEvent.click(bell());
    await waitFor(() => expect(sheet()).not.toBeNull());
    fireEvent.click(row("providers"));
    expect(providerPanel).toHaveBeenLastCalledWith(true);
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(bell()).toHaveAttribute("aria-expanded", "false"));
    expect(providerPanel).toHaveBeenLastCalledWith(false);
    fireEvent.click(bell());
    await waitFor(() => expect(row("providers")).toBeInTheDocument());
    expect(screen.queryByTestId("provider-panel")).toBeNull();
  });

  it("goes back to the list, telling the panel, when its readout drops out while it shows", async () => {
    const view = renderBell();
    fireEvent.click(bell());
    await waitFor(() => expect(sheet()).not.toBeNull());
    fireEvent.click(row("providers"));
    const without = status();
    without.readouts = without.readouts.filter((readout) => readout.key !== "providers");
    view.rerender(tree(without));
    await waitFor(() => expect(providerPanel).toHaveBeenLastCalledWith(false));
    expect(screen.queryByTestId("provider-panel")).toBeNull();
    expect(row("jobs")).toBeInTheDocument();
  });

  it("closes the sheet and goes to the page a readout without a panel comes from", async () => {
    renderBell();
    fireEvent.click(bell());
    await waitFor(() => expect(sheet()).not.toBeNull());
    fireEvent.click(row("jobs"));
    expect(path).toBe("/jobs/view/active");
    await waitFor(() => expect(bell()).toHaveAttribute("aria-expanded", "false"));
  });

  it("shows a readout's alert as a red dot with no number, with nothing waiting, and its row red", async () => {
    const alarmed = status();
    alarmed.readouts = alarmed.readouts.map((readout) =>
      readout.key === "providers" ? { ...readout, value: "2 alerts", alarm: true } : readout,
    );
    renderBell({ ...alarmed, alarms: 2, animate: true, attentionKey: "anthropic:auth" });
    // The number counts Needs you only: the alerts are the dot, never a count.
    expect(bell()).toHaveAccessibleName("Inbox, status alert");
    expect(bell().querySelector("[data-inbox-badge]")).toBeNull();
    expect(bell().querySelector("[data-inbox-status-alert]")).not.toBeNull();
    // A new alert shakes and rings the bell, as the readout's own control did.
    expect(bell().querySelector(".alert-bell-icon-flash")).not.toBeNull();
    expect(bell().querySelector("[data-alert-ripple]")).not.toBeNull();
    fireEvent.click(bell());
    await waitFor(() => expect(sheet()).not.toBeNull());
    expect(row("providers")).toHaveAttribute("data-bell-readout-alarm");
    expect(row("providers").querySelector("[data-bell-readout-value]")).toHaveClass("text-destructive");
    expect(row("providers")).toHaveTextContent("2 alerts, needs a look");
  });

  it("counts Needs you only, as the desktop does, with the alerts as a dot beside the number (Roll 159: 7 against 2)", async () => {
    setInboxEntries([waitingAsk("a1", "Keep the old build?"), waitingAsk("a2", "Send the partner a word?")]);
    renderBell(status({ alarms: 5 }));
    await waitFor(() => expect(bell()).toHaveAccessibleName("Inbox, 2 unread, 2 waiting for you, status alert"));
    expect(bell().querySelector("[data-inbox-badge]")).toHaveTextContent(/^2$/);
    expect(bell().querySelector("[data-inbox-status-alert]")).not.toBeNull();
  });

  it("shows the dot and no number with nothing waiting and one alert", () => {
    renderBell(status({ alarms: 1 }));
    expect(bell()).toHaveAccessibleName("Inbox, status alert");
    expect(bell().querySelector("[data-inbox-badge]")).toBeNull();
    expect(bell().querySelector("[data-inbox-status-alert]")).not.toBeNull();
  });

  it("shows no dot with no alert", async () => {
    setInboxEntries([waitingAsk("a1", "Keep the old build?")]);
    renderBell(status({ alarms: 0 }));
    await waitFor(() => expect(bell()).toHaveAccessibleName("Inbox, 1 unread, 1 waiting for you"));
    expect(bell().querySelector("[data-inbox-badge]")).toHaveTextContent(/^1$/);
    expect(bell().querySelector("[data-inbox-status-alert]")).toBeNull();
  });

  it("bounds the sheet and hides the Status rows while an entry is open, and restores both on Back", async () => {
    setInboxEntries([waitingAsk("a1", "Keep the old build?")]);
    renderBell();
    fireEvent.click(bell());
    await waitFor(() => expect(sheet()).not.toBeNull());

    const body = () => sheet()!.querySelector<HTMLElement>("[data-bell-sheet-body]")!;
    expect(sheet()).toHaveClass("h-auto", "max-h-[85%]");
    expect(sheet()).not.toHaveClass("h-[85%]");
    expect(body()).toHaveAttribute("data-bell-sheet-body", "scroll");
    expect(body()).toHaveClass("overflow-y-auto");
    expect(sheet()!.querySelector("[data-bell-sheet-status]")).not.toBeNull();

    const entryRow = sheet()!.querySelector<HTMLButtonElement>('[data-inbox-row="entry:a1"] button')!;
    fireEvent.click(entryRow);
    const entryView = await screen.findByTestId("inbox-entry-view");
    expect(entryView).toHaveAttribute("data-entry-id", "a1");

    expect(sheet()).toHaveClass("h-[85%]", "max-h-[85%]");
    expect(sheet()).not.toHaveClass("h-auto");
    expect(body()).toHaveAttribute("data-bell-sheet-body", "bounded");
    expect(body()).toHaveClass("flex", "min-h-0", "flex-1", "flex-col");
    expect(body()).not.toHaveClass("overflow-y-auto");
    expect(body()).not.toHaveClass("h-full");
    expect(body().firstElementChild).toHaveClass("flex", "flex-col", "min-h-0", "flex-1");
    expect(sheet()!.querySelector("[data-bell-sheet-status]")).toBeNull();
    expect(sheet()!.lastElementChild).toHaveAttribute("data-sheet-foot");
    expect(screen.getByRole("button", { name: "Back to the Inbox" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Back to the Inbox" }));
    await waitFor(() => expect(screen.queryByTestId("inbox-entry-view")).toBeNull());
    expect(sheet()).toHaveClass("h-auto", "max-h-[85%]");
    expect(sheet()).not.toHaveClass("h-[85%]");
    expect(body()).toHaveAttribute("data-bell-sheet-body", "scroll");
    expect(body()).toHaveClass("overflow-y-auto");
    expect(sheet()!.querySelector("[data-bell-sheet-status]")).not.toBeNull();
    expect(row("providers")).toBeInTheDocument();
    expect(row("jobs")).toBeInTheDocument();
  });

  it("leaves an open readout panel and bounds the sheet when openInbox opens an entry directly", async () => {
    setInboxEntries([waitingAsk("a1", "Keep the old build?")]);
    renderBell();
    fireEvent.click(bell());
    await waitFor(() => expect(sheet()).not.toBeNull());
    fireEvent.click(row("providers"));
    expect(screen.getByTestId("provider-panel")).toBeInTheDocument();
    expect(providerPanel).toHaveBeenLastCalledWith(true);

    act(() => openInbox("a1"));
    expect(await screen.findByTestId("inbox-entry-view")).toHaveAttribute("data-entry-id", "a1");
    await waitFor(() => expect(providerPanel).toHaveBeenLastCalledWith(false));
    expect(screen.queryByTestId("provider-panel")).toBeNull();
    expect(sheet()).toHaveClass("h-[85%]");
    expect(sheet()!.querySelector("[data-bell-sheet-status]")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(bell()).toHaveAttribute("aria-expanded", "false"));
  });

  it("on the desktop opens the Inbox panel, with no readouts counted", () => {
    mocks.phone = false;
    renderBell(status({ alarms: 2 }));
    expect(bell()).toHaveAccessibleName("Inbox");
    fireEvent.click(bell());
    expect(document.querySelector("[data-inbox-panel]")).not.toBeNull();
    expect(sheet()).toBeNull();
    expect(document.querySelector("[data-bell-readout]")).toBeNull();
  });
});

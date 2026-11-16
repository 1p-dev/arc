import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Cpu, Briefcase, Plug } from "lucide-react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The phone's status corner is the bell alone (private-repo/1p/plans/mobile-shell/, section 04; Frank, 2026-11-15):
 * the bell opens the one sheet, holding the notifications and then the corner's readouts as rows, one press away. A
 * readout with a panel opens it in the sheet's place with a way back, one with a page closes the sheet and goes there,
 * and a readout's alert turns the bell red when nothing is unread. The desktop's bell is unchanged.
 */
const mocks = vi.hoisted(() => ({ phone: true }));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mocks.phone }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ id: "gateway" }) }));
vi.mock("@/gateway/execApprovals", () => ({
  useExecApprovals: () => ({ approvals: [], overdue: [], expired: [], resolvingId: null, resolve: vi.fn(async () => true) }),
}));
vi.mock("@/gateway/jobsApi", () => ({
  useJobsApi: () => ({ getJob: vi.fn(), startRun: vi.fn() }),
  useOperatorInbox: () => ({ messages: [], markRead: vi.fn(async () => true), markAllRead: vi.fn(async () => true) }),
  useOperatorRequests: () => ({
    requests: [],
    notices: [],
    respond: vi.fn(async () => true),
    cancel: vi.fn(async () => true),
    markNoticesRead: vi.fn(async () => true),
    claimAction: vi.fn(),
    finaliseAction: vi.fn(),
    releaseAction: vi.fn(),
  }),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useSiteAssist: () => ({ openWithPrompt: vi.fn() }) }));
vi.mock("@/hooks/useProjectAwareNavigate", () => ({
  useProjectAwareNavigate: () => vi.fn(),
  useSelectProjectForNavigation: () => vi.fn(),
}));
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => ({ projects: [], selectedProjectId: undefined }) }));
vi.mock("@/components/ui/switch", () => ({
  Switch: () => <input type="checkbox" aria-label="Toggle alert sound" />,
}));

import OperatorInbox from "@/components/OperatorInbox";
import type { BellStatus } from "@/mobile/BellSheet";

let path = "";
function LocationProbe() {
  path = useLocation().pathname;
  return null;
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

function renderBell(bellStatus: BellStatus = status()) {
  return render(
    <MemoryRouter initialEntries={["/"]}>
      <OperatorInbox status={bellStatus} />
      <LocationProbe />
    </MemoryRouter>,
  );
}

const bell = () => document.querySelector<HTMLButtonElement>("[data-shell-bell]")!;
const sheet = () => document.querySelector<HTMLElement>("[data-bell-sheet]");
const row = (key: string) => document.querySelector<HTMLButtonElement>(`[data-bell-readout='${key}']`)!;

beforeEach(() => {
  mocks.phone = true;
  providerPanel.mockClear();
});

afterEach(() => {
  cleanup();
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
    // Under the notifications, with the figure beside each name.
    const list = screen.getByLabelText("Toggle alert sound");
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
    view.rerender(
      <MemoryRouter initialEntries={["/"]}>
        <OperatorInbox status={without} />
        <LocationProbe />
      </MemoryRouter>,
    );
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

  it("is red with nothing unread while a readout has an alert, its count on the badge and the row red", async () => {
    const alarmed = status();
    alarmed.readouts = alarmed.readouts.map((readout) =>
      readout.key === "providers" ? { ...readout, value: "2 alerts", alarm: true } : readout,
    );
    renderBell({ ...alarmed, alarms: 2, animate: true, attentionKey: "anthropic:auth" });
    expect(bell()).toHaveAccessibleName("Needs attention (2 alerts)");
    const badge = bell().querySelector("span.bg-destructive");
    expect(badge).toHaveTextContent("2");
    // A new alert shakes and rings the bell, as the readout's own control did.
    expect(bell().querySelector(".alert-bell-icon-flash")).not.toBeNull();
    expect(bell().querySelector("[data-alert-ripple]")).not.toBeNull();
    fireEvent.click(bell());
    await waitFor(() => expect(sheet()).not.toBeNull());
    expect(row("providers")).toHaveAttribute("data-bell-readout-alarm");
    expect(row("providers").querySelector("[data-bell-readout-value]")).toHaveClass("text-destructive");
    expect(row("providers")).toHaveTextContent("2 alerts, needs a look");
  });

  it("keeps the desktop's bell as it was: a popover, with no readouts counted", () => {
    mocks.phone = false;
    renderBell(status({ alarms: 2 }));
    expect(bell()).toHaveAccessibleName("Operator alerts");
    fireEvent.click(bell());
    expect(screen.getByText("Operator Alerts")).toBeVisible();
    expect(bell()).toHaveAttribute("aria-expanded", "true");
    expect(sheet()).toBeNull();
    expect(document.querySelector("[data-bell-readout]")).toBeNull();
  });
});

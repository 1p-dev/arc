import { act, render, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The corner's tray icon and what an arrival does (moved from the bell): the badge counts Needs you only, as the
 * mock's 16px pill at -3px; each new Needs you item rings the circle and shakes the icon once (B50), and opening the
 * Inbox ends it; every arrival rings, falling for something to act on or an urgent notice, rising otherwise. Notices
 * are Updates rows and never counted (#880).
 */
const mocks = vi.hoisted(() => ({
  play: vi.fn(async (_tone?: string) => undefined),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ id: "gateway", request: vi.fn(async () => ({ ok: true })) }),
}));

vi.mock("@/gateway/execApprovals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/execApprovals")>()),
  useExecApprovals: () => ({ approvals: [], overdue: [], expired: [], resolvingId: null, resolve: vi.fn() }),
}));

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentsMonitor: () => ({ data: { agents: [{ id: "main", name: "Mai" }] }, loading: false, error: null }),
}));

vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useJobsApi: () => ({ getJob: vi.fn() }),
  useOperatorInbox: () => ({ messages: [], markRead: vi.fn(async () => true) }),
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

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

vi.mock("@/components/inbox-unified/inbox-sound", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/inbox-unified/inbox-sound")>()),
  playAlertSound: mocks.play,
}));

vi.mock("@/lib/inbox/useInboxList", async () => ({
  useInboxList: (await import("./helpers/inbox-fake-list")).useFakeInboxList,
}));

import OperatorInbox from "@/components/OperatorInbox";
import { openPanel, renderInboxApp, resetFakeInboxList, row, section, setInboxEntries, setInboxNotRead, tray } from "./helpers/inbox-unified";

const created = new Date(Date.now() - 60_000).toISOString();

function question(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    token: `token-${id}`,
    question: `Ship release ${id}?`,
    source: { kind: "agent", agentId: "main" },
    urgency: "normal",
    channels: ["in-app"],
    status: "pending",
    expectReply: true,
    createdAt: created,
    ...extra,
  };
}

function notice(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    token: `token-${id}`,
    question: "The nightly build is green.",
    source: { kind: "agent", agentId: "main", sessionKey: "agent:main:aa:1" },
    urgency: "normal",
    channels: ["in-app"],
    status: "cancelled",
    cancelReason: "notify_only",
    expectReply: false,
    unread: true,
    createdAt: created,
    ...extra,
  };
}

const ripple = () => document.querySelector<HTMLElement>("[data-alert-ripple]");
const shake = () => document.querySelector<HTMLElement>(".alert-bell-icon-flash");

function arrive(entries: Array<Record<string, unknown> & { id: string }>) {
  act(() => setInboxEntries(entries));
}

beforeEach(() => {
  resetFakeInboxList();
  mocks.play.mockClear();
  window.localStorage.removeItem("player-one:operator-inbox-sound");
});

describe("The corner's tray icon", () => {
  it("is the mock's round icon with the 16px badge at -3px top and right, counting Needs you (B16, B32)", () => {
    setInboxEntries([question("q-1")]);
    renderInboxApp();

    const button = tray();
    expect(button).toHaveAccessibleName("Inbox, 1 unread, 1 waiting for you");
    expect(button).toHaveAttribute("title", "Inbox");
    expect(button).toHaveAttribute("data-shell-bell");
    for (const cls of ["shell-float", "w-8", "text-foreground"]) expect(button.className, cls).toContain(cls);
    const count = within(button).getByText("1");
    for (const cls of ["-top-[3px]", "-right-[3px]", "h-4", "min-w-4", "text-[10px]", "font-semibold", "leading-4", "rounded-full", "bg-destructive", "text-destructive-foreground", "[corner-shape:round]"]) {
      expect(count.className, cls).toContain(cls);
    }
    expect(button.querySelector("svg")?.getAttribute("stroke-width")).toBe("1.75");
    const reach = button.querySelector("[data-shell-touch-reach]");
    expect(reach?.className).toContain("-inset-1.5");
  });

  it("says 9+ past nine, and shows no badge with nothing waiting", () => {
    setInboxEntries(Array.from({ length: 11 }, (_, i) => question(`q-${i}`)));
    const { unmount } = renderInboxApp();
    expect(tray()).toHaveAccessibleName("Inbox, 11 unread, 11 waiting for you");
    expect(within(tray()).getByText("9+")).toBeInTheDocument();
    unmount();

    resetFakeInboxList();
    renderInboxApp();
    expect(tray()).toHaveAccessibleName("Inbox");
    expect(tray().querySelector(".bg-destructive")).toBeNull();
  });

  it("draws without the provider, with no count, as a gallery shows it", () => {
    render(
      <MemoryRouter>
        <OperatorInbox />
      </MemoryRouter>,
    );
    expect(tray()).toHaveAccessibleName("Inbox");
  });

  it("opens the Inbox panel", () => {
    renderInboxApp();
    expect(document.querySelector("[data-inbox-panel]")).toBeNull();
    openPanel();
    expect(document.querySelector("[data-inbox-panel]")).not.toBeNull();
  });
});

describe("Arrivals", () => {
  it("neither shakes nor rings for what was there when the app opened", () => {
    setInboxEntries([question("q-1")]);
    renderInboxApp();
    expect(ripple()).toBeNull();
    expect(shake()).toBeNull();
    expect(mocks.play).not.toHaveBeenCalled();
  });

  it("neither shakes nor rings when initial page load resolves with already-read waiting entries", () => {
    setInboxNotRead();
    renderInboxApp();
    expect(ripple()).toBeNull();
    expect(shake()).toBeNull();

    arrive(Array.from({ length: 10 }, (_, i) => question(`r-${i}`, { unread: false })));
    expect(tray()).toHaveAccessibleName("Inbox, 10 waiting for you");
    expect(tray().querySelector("[data-inbox-badge]")?.getAttribute("data-inbox-badge")).toBe("waiting");
    expect(within(tray()).getByText("9+")).toBeInTheDocument();
    expect(ripple()).toBeNull();
    expect(shake()).toBeNull();
    expect(mocks.play).not.toHaveBeenCalled();
  });

  it("neither shakes nor rings when initial load resolves with unread entries, then shakes and rings for a later arrival", () => {
    setInboxNotRead();
    renderInboxApp();

    const initial = [question("u-1", { unread: true }), question("u-2", { unread: true })];
    arrive(initial);
    expect(tray()).toHaveAccessibleName("Inbox, 2 unread, 2 waiting for you");
    expect(tray().querySelector("[data-inbox-badge]")?.getAttribute("data-inbox-badge")).toBe("unread");
    expect(ripple()).toBeNull();
    expect(shake()).toBeNull();
    expect(mocks.play).not.toHaveBeenCalled();

    arrive([...initial, question("u-3", { unread: true })]);
    expect(tray()).toHaveAccessibleName("Inbox, 3 unread, 3 waiting for you");
    expect(ripple()).not.toBeNull();
    expect(shake()).not.toBeNull();
    expect(mocks.play).toHaveBeenCalledTimes(1);
    expect(mocks.play).toHaveBeenLastCalledWith("negative");
  });

  it("neither shakes nor rings when an already-read entry enters the list after load", () => {
    setInboxNotRead();
    renderInboxApp();

    arrive([question("r-1", { unread: false })]);
    arrive([question("r-1", { unread: false }), question("r-2", { unread: false })]);
    expect(ripple()).toBeNull();
    expect(shake()).toBeNull();
    expect(mocks.play).not.toHaveBeenCalled();
  });

  it("re-baselines across a scope reload without shaking or ringing for the new scope's existing entries", () => {
    setInboxEntries([question("a-1", { unread: false })]);
    renderInboxApp();

    act(() => setInboxNotRead());
    arrive([question("b-1", { unread: true }), question("b-2", { unread: false })]);
    expect(ripple()).toBeNull();
    expect(shake()).toBeNull();
    expect(mocks.play).not.toHaveBeenCalled();

    arrive([question("b-1", { unread: true }), question("b-2", { unread: false }), question("b-3", { unread: true })]);
    expect(ripple()).not.toBeNull();
    expect(shake()).not.toBeNull();
    expect(mocks.play).toHaveBeenCalledTimes(1);
  });

  it("rings and shakes the tray once for each arrival, then opening the Inbox ends it (B50)", () => {
    renderInboxApp();
    expect(ripple()).toBeNull();

    arrive([question("q-1")]);
    expect(tray()).toHaveAccessibleName("Inbox, 1 unread, 1 waiting for you");
    expect(ripple()).not.toBeNull();
    expect(ripple()!.className).toBe("alert-bell-ripple");
    expect(tray().contains(ripple())).toBe(true);
    // The shake moves a wrapper span, never the svg.
    expect(shake()?.tagName).toBe("SPAN");
    const firstRipple = ripple();
    const firstShake = shake();
    expect(mocks.play).toHaveBeenCalledTimes(1);

    arrive([question("q-1"), question("q-2")]);
    expect(ripple()).not.toBeNull();
    expect(ripple()).not.toBe(firstRipple);
    expect(shake()).not.toBe(firstShake);
    expect(mocks.play).toHaveBeenCalledTimes(2);

    openPanel();
    expect(ripple()).toBeNull();
    expect(shake()).toBeNull();
  });

  it("does not shake while the Inbox is open, but still rings", () => {
    renderInboxApp();
    openPanel();
    arrive([question("q-1")]);
    expect(ripple()).toBeNull();
    expect(mocks.play).toHaveBeenCalledWith("negative");
  });

  it("rings the falling cue for a question and the rising one for an open-chat nudge", () => {
    renderInboxApp();
    arrive([question("q-1")]);
    expect(mocks.play).toHaveBeenLastCalledWith("negative");

    arrive([
      question("q-1"),
      question("nudge-1", { action: { kind: "open_chat", agentId: "main", prompt: "Hello", label: "Open" } }),
    ]);
    expect(mocks.play).toHaveBeenLastCalledWith("positive");
  });

  it("rings nothing with the sound off", () => {
    window.localStorage.setItem("player-one:operator-inbox-sound", "0");
    renderInboxApp();
    arrive([question("q-1")]);
    expect(ripple()).not.toBeNull();
    expect(mocks.play).not.toHaveBeenCalled();
  });
});

describe("Notices (#880)", () => {
  it("lists an unread notice as an Updates row, read only, and does not count it", () => {
    setInboxEntries([question("q-1"), notice("notice-1")]);
    renderInboxApp();
    expect(tray()).toHaveAccessibleName("Inbox, 1 unread, 1 waiting for you");
    openPanel();

    expect(within(section("Updates")).getByText("The nightly build is green.")).toBeInTheDocument();
    expect(within(section("Needs you")).queryByText("The nightly build is green.")).toBeNull();
    expect(row("entry:notice-1")).not.toBeNull();
    expect(within(section("Needs you")).getByText("Ship release q-1?")).toBeInTheDocument();
  });

  it("a notice alone counts nothing and does not shake the tray, but rings the rising cue", () => {
    renderInboxApp();
    arrive([notice("notice-1")]);
    expect(tray()).toHaveAccessibleName("Inbox");
    expect(ripple()).toBeNull();
    expect(mocks.play).toHaveBeenCalledWith("positive");
  });

  it("a critical notice rings the falling cue", () => {
    renderInboxApp();
    arrive([notice("notice-1", { urgency: "critical", reason: "Production disk is full." })]);
    expect(mocks.play).toHaveBeenCalledWith("negative");
    expect(tray()).toHaveAccessibleName("Inbox");
  });
});

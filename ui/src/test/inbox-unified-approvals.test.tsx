import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Command approvals and take-on cards in the unified Inbox (moved from the bell, PR 1 of the Inbox): a card the chat
 * left unanswered for two minutes is a Needs you row; opening it gives the bell's answers (Once, Always, No) through
 * `useExecApprovals`'s resolve, and the bell's failure texts. An expired one is listed, marked, without answers and
 * not counted.
 */
const mocks = vi.hoisted(() => ({
  resolve: vi.fn(async () => ({ ok: true }) as { ok: boolean; expiredAtMs?: number }),
  toastError: vi.fn(),
  approval: {
    id: "approval-1",
    createdAtMs: Date.now() - 3 * 60 * 1000,
    expiresAtMs: Date.now() + 27 * 60 * 1000,
    request: {
      command: "python3 scripts/report.py",
      agentId: "nova",
      sessionKey: "agent:nova:main",
      resolvedPath: "/usr/bin/python3",
      programs: ["python3"] as string[] | undefined,
      recursiveForceDelete: undefined as boolean | undefined,
      deleteTargets: undefined as string[] | undefined,
      alwaysAllowPersists: undefined as boolean | undefined,
      openCommand: undefined as boolean | undefined,
    },
  },
  expiredApproval: {
    id: "approval-0",
    createdAtMs: Date.now() - 40 * 60 * 1000,
    expiresAtMs: Date.now() - 10 * 60 * 1000,
    request: {
      command: "rsync -a src/ backup/",
      agentId: "bay",
      sessionKey: "agent:bay:bay",
      programs: ["rsync"],
    },
  },
  // Pending, but still inside its quiet two minutes: in its chat only.
  quiet: [] as unknown[],
  overdue: [] as unknown[],
  expired: [] as unknown[],
  navigateInProject: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ id: "gateway", request: vi.fn(async () => ({ ok: true })) }),
}));

vi.mock("@/gateway/execApprovals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/execApprovals")>()),
  useExecApprovals: () => ({
    approvals: [...mocks.quiet, ...mocks.overdue],
    overdue: mocks.overdue,
    expired: mocks.expired,
    resolvingId: null,
    resolve: mocks.resolve,
  }),
}));

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentsMonitor: () => ({
    data: { defaultId: "main", mainKey: "agent:main:main", agents: [{ id: "nova", name: "Nova", isDefault: false, sessions: { count: 0 } }] },
    loading: false,
    error: null,
  }),
}));

vi.mock("sonner", () => ({
  toast: { error: mocks.toastError, success: vi.fn(), message: vi.fn() },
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
  useProjectAwareNavigate: () => mocks.navigateInProject,
  useSelectProjectForNavigation: () => vi.fn(),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: false, ready: true, allProjects: false, scopeProjectId: undefined, lastProjectId: undefined }),
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

vi.mock("@/components/inbox-unified/inbox-sound", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/inbox-unified/inbox-sound")>()),
  playAlertSound: vi.fn(async () => undefined),
}));

vi.mock("@/lib/inbox/useInboxList", async () => ({
  useInboxList: (await import("./helpers/inbox-fake-list")).useFakeInboxList,
}));

import { expiredApprovalMessage } from "@/gateway/execApprovals";
import { openPanel, openRow, renderInboxApp, resetFakeInboxList, row, section, tray } from "./helpers/inbox-unified";

beforeEach(() => {
  resetFakeInboxList();
  mocks.quiet = [];
  mocks.overdue = [mocks.approval];
  mocks.expired = [];
  mocks.approval.request.command = "python3 scripts/report.py";
  mocks.approval.request.programs = ["python3"];
  mocks.approval.request.recursiveForceDelete = undefined;
  mocks.approval.request.deleteTargets = undefined;
  mocks.approval.request.alwaysAllowPersists = undefined;
  mocks.approval.request.openCommand = undefined;
  mocks.resolve.mockReset();
  mocks.resolve.mockResolvedValue({ ok: true });
  mocks.toastError.mockReset();
  mocks.navigateInProject.mockClear();
});

function openApproval(id = "approval-1") {
  renderInboxApp();
  openPanel();
  openRow(`approval:${id}`);
}

describe("Inbox command approvals", () => {
  it("leaves a card younger than two minutes to its chat", () => {
    mocks.quiet = [mocks.approval];
    mocks.overdue = [];
    renderInboxApp();
    expect(tray()).toHaveAccessibleName("Inbox");
    openPanel();
    expect(row("approval:approval-1")).toBeNull();
  });

  it("lists a card unanswered for two minutes under Needs you and counts it on the tray", () => {
    renderInboxApp();
    expect(tray()).toHaveAccessibleName("Inbox, 1 unread, 1 waiting for you");
    openPanel();
    const listed = within(section("Needs you")).getByText("Can Nova use Python?");
    expect(listed.closest("[data-inbox-row]")?.getAttribute("data-inbox-row")).toBe("approval:approval-1");
  });

  it("names a known agent by its own name and draws its face, never its raw id", () => {
    renderInboxApp();
    openPanel();
    const listed = row("approval:approval-1") as HTMLElement;
    expect(within(listed).getByText("Nova")).toBeInTheDocument();
    expect(within(listed).queryByText("nova")).toBeNull();
    // The app's own face for the agent (its picture, or the face this instance generates), not a letter.
    expect(listed.querySelector("img")?.getAttribute("src")).toBeTruthy();
  });

  it("opens with the card's question, command and answers; Once answers allow-once", async () => {
    openApproval();
    const detail = document.querySelector<HTMLElement>('[data-inbox-approval="approval-1"]')!;
    expect(detail).not.toBeNull();
    expect(within(detail).getByText("Can Nova use Python?")).toBeInTheDocument();
    expect(within(detail).getByText("python3 scripts/report.py")).toBeInTheDocument();

    fireEvent.click(within(detail).getByRole("button", { name: /Once/ }));
    await waitFor(() => expect(mocks.resolve).toHaveBeenCalledWith("approval-1", "allow-once"));
  });

  it("Always and No give the same answers as the card", async () => {
    openApproval();
    fireEvent.click(screen.getByRole("button", { name: /Always/ }));
    fireEvent.click(screen.getByRole("button", { name: /^No$/ }));
    await waitFor(() => {
      expect(mocks.resolve).toHaveBeenCalledWith("approval-1", "allow-always");
      expect(mocks.resolve).toHaveBeenCalledWith("approval-1", "deny");
    });
  });

  it("asks about a confirmed forced delete as a delete, with Always like any other command", () => {
    mocks.approval.request.command = "rm -rf build/";
    mocks.approval.request.programs = ["rm"];
    mocks.approval.request.recursiveForceDelete = true;
    mocks.approval.request.deleteTargets = ["build/"];
    mocks.approval.request.alwaysAllowPersists = true;
    openApproval();

    expect(screen.getAllByText("Can Nova delete build/?").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /Once/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Always allow rm/ })).toBeInTheDocument();
    expect(
      screen.getByText(
        "Always lets Nova run rm in any form from now on without asking you. A recursive forced delete still needs Nova's own confirmation, and the protected places can never be deleted.",
      ),
    ).toBeInTheDocument();
  });

  it("tells the operator when it expired instead of \"could not be saved\"", async () => {
    const expiredAtMs = Date.now() - 29 * 60 * 1000;
    mocks.resolve.mockResolvedValue({ ok: false, expiredAtMs });
    openApproval();

    fireEvent.click(screen.getByRole("button", { name: /Once/ }));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(expiredApprovalMessage(expiredAtMs)));
  });

  it("keeps a plain failure generic", async () => {
    mocks.resolve.mockResolvedValue({ ok: false });
    openApproval();

    fireEvent.click(screen.getByRole("button", { name: /^No$/ }));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("This command approval could not be saved."));
  });

  it("opens the chat that asked from the card", () => {
    openApproval();
    fireEvent.click(screen.getByRole("button", { name: /Open chat/ }));
    expect(mocks.navigateInProject).toHaveBeenCalledWith("/chat/agent/nova/main", undefined);
  });

  it("scrolls a long command instead of clipping it", () => {
    mocks.approval.request.command = ["ssh build-host 'set -euo pipefail;", "  curl -sS https://example.internal/healthz'"].join("\n");
    openApproval();
    const block = document.querySelector('[data-exec-approval-command="approval-1"]');
    expect(block).toHaveClass("overflow-auto", "overscroll-contain", "whitespace-pre-wrap");
    expect(block?.className).not.toContain("overflow-hidden");
  });
});

describe("Inbox expired command approvals", () => {
  it("lists an expired approval under Updates, marked Expired, without counting it", () => {
    mocks.overdue = [];
    mocks.expired = [mocks.expiredApproval];
    renderInboxApp();
    expect(tray()).toHaveAccessibleName("Inbox");
    openPanel();

    const expired = row("approval:approval-0")!;
    expect(within(section("Updates")).getByText("Can bay use rsync?")).toBeInTheDocument();
    expect(expired).toHaveTextContent("Expired");
    expect(within(section("Needs you")).queryByText("Can bay use rsync?")).toBeNull();
  });

  it("opens with its command and when it lapsed, and no answers", () => {
    mocks.expired = [mocks.expiredApproval];
    openApproval("approval-0");

    expect(screen.getByText("rsync -a src/ backup/")).toBeInTheDocument();
    expect(screen.getByText(expiredApprovalMessage(mocks.expiredApproval.expiresAtMs))).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Once/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^No$/ })).toBeNull();
  });

  it("names the gateway's expiry instant when the snapshot carried one", () => {
    const expiredAtMs = mocks.expiredApproval.expiresAtMs - 7 * 60 * 1000;
    mocks.expired = [{ ...mocks.expiredApproval, expiredAtMs }];
    openApproval("approval-0");

    expect(screen.getByText(expiredApprovalMessage(expiredAtMs))).toBeInTheDocument();
    expect(screen.queryByText(expiredApprovalMessage(mocks.expiredApproval.expiresAtMs))).not.toBeInTheDocument();
  });
});

/** A take-on card (A-1127-14): Once waits until the text has been seen; No answers at once. */
describe("Inbox take-on cards", () => {
  const takeOn = () => {
    mocks.approval.request.command = "Mai asks to send this work from a contact's direct message to Coder:\nFix it.\nReason: ours";
    mocks.approval.request.programs = undefined;
    mocks.approval.request.alwaysAllowPersists = false;
    mocks.approval.request.openCommand = true;
  };

  it("is listed as Take on under Needs you", () => {
    takeOn();
    renderInboxApp();
    openPanel();
    expect(within(section("Needs you")).getByText("Take on")).toBeInTheDocument();
  });

  it("holds Once until the text has been open a moment, while No answers at once", async () => {
    takeOn();
    openApproval();
    vi.useFakeTimers();
    try {
      // A fresh gate under fake timers: back to the list and in again.
      fireEvent.click(screen.getByRole("button", { name: "Back to the Inbox" }));
      openRow("approval:approval-1");
      const once = screen.getByRole("button", { name: /Once/ });
      expect(once).toBeDisabled();
      expect(screen.getByRole("button", { name: /^No$/ })).toBeEnabled();
      await act(async () => {
        vi.advanceTimersByTime(1_499);
      });
      expect(once).toBeDisabled();
      await act(async () => {
        vi.advanceTimersByTime(1);
      });
      expect(once).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds Once until a box that scrolls has been scrolled to its end", async () => {
    takeOn();
    vi.useFakeTimers();
    try {
      openApproval();
      const box = document.querySelector<HTMLElement>('[data-exec-approval-command="approval-1"]')!;
      Object.defineProperty(box, "scrollHeight", { configurable: true, value: 300 });
      Object.defineProperty(box, "clientHeight", { configurable: true, value: 96 });
      await act(async () => {
        vi.advanceTimersByTime(2_000);
      });
      const once = screen.getByRole("button", { name: /Once/ });
      expect(once).toBeDisabled();
      box.scrollTop = 204;
      fireEvent.scroll(box);
      expect(once).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves an ordinary command's Once as it was", () => {
    openApproval();
    expect(screen.getByRole("button", { name: /Once/ })).toBeEnabled();
  });

  it("draws a take-on card's text as the chat's card does: proportional, its escapes muted", () => {
    takeOn();
    mocks.approval.request.command = "Mai asks to send this work:\nFix it.\\nThen push.\nReason: ours";
    openApproval();

    const box = document.querySelector<HTMLElement>('[data-exec-approval-command="approval-1"]')!;
    expect(box.className).not.toContain("font-mono");
    expect(box.textContent).toBe("Mai asks to send this work:\nFix it.\\nThen push.\nReason: ours");
    const escapes = [...box.querySelectorAll("[data-exec-approval-escape]")];
    expect(escapes.map((escape) => escape.textContent)).toEqual(["\\n"]);
    expect(escapes[0].className).toContain("text-muted-foreground");
  });

  it("draws a command's text in mono, with no escapes marked", () => {
    openApproval();
    const box = document.querySelector<HTMLElement>('[data-exec-approval-command="approval-1"]')!;
    expect(box.className).toContain("font-mono");
    expect(box.querySelector("[data-exec-approval-escape]")).toBeNull();
  });
});

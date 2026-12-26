/** @vitest-environment jsdom */

/** An agent's ask to use a limit reset, on the take-on card in the chat and in the Inbox. The gateway is a stand-in. */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const request = vi.hoisted(() => vi.fn());
vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ status: "connected", request }) }));
vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentList: () => [{ id: "books", name: "Bookkeeping", isDefault: false, sessions: { count: 0 } }],
}));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));

import { ExecApprovalCard } from "@/components/chat/ExecApprovalCard";
import { cardDataOf } from "@/components/chat/WaitingApprovalCards";
import { ApprovalDetail } from "@/components/inbox-unified/ApprovalDetail";
import { itemFromApproval } from "@/components/inbox-unified/inbox-items";
import type { PendingExecApproval } from "@/gateway/execApprovals";

const DAY = 86_400_000;
const TITLE = "Bookkeeping asks to use a limit reset on Studio";
const SENTENCE = "Use a limit reset on Studio? This can't be undone.";

const facts = (extra: Record<string, unknown> = {}) => ({
  provider: "northwind",
  account: "Studio",
  plan: "Northwind Team",
  reset: "One-time reset",
  left: 1,
  count: 1,
  windows: [
    { label: "5h", usedPercent: 62, resetAt: Date.now() + DAY / 12 },
    { label: "Week", usedPercent: 100, resetAt: Date.now() + 4 * DAY },
  ],
  expiresAt: Date.now() + 19 * DAY,
  behindRouter: false,
  reason: "The reconciliation is half done",
  ...extra,
});

const approval = (limitReset: unknown): PendingExecApproval => ({
  id: "ask-1",
  createdAtMs: Date.now(),
  expiresAtMs: Date.now() + DAY,
  request: {
    command: SENTENCE,
    agentId: "books",
    sessionKey: "agent:books:main",
    openCommand: true,
    alwaysAllowPersists: true,
    limitReset,
  },
});

const draw = (data: Record<string, unknown>) =>
  render(
    <MemoryRouter>
      <ExecApprovalCard data={data} />
    </MemoryRouter>,
  );
const drawAsk = (limitReset: unknown) => {
  draw(cardDataOf(approval(limitReset)));
  return screen.getByRole("group");
};
const seen = () => act(async () => void (await vi.advanceTimersByTimeAsync(1_600)));

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 5, 10, 12, 0) });
  request.mockReset();
  request.mockResolvedValue({ ok: true });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the card in the chat", () => {
  it("shows the account, the reset, what it refills, the reason and what the yes covers", () => {
    const card = drawAsk(facts());
    expect(card).toHaveAccessibleName(TITLE);
    for (const words of [
      "The reconciliation is half done",
      "Studio (Northwind Team)",
      "One-time reset, the only one left",
      "5-hour (62% used) and week (100%)",
      "This can't be undone. Your yes covers this one reset. An agent asks again every time.",
    ]) {
      expect(card).toHaveTextContent(words);
    }
    expect(card).toHaveTextContent(/The week refills by itself on .*, in 4 days/);
    expect(card).not.toHaveTextContent("take on this work");
    expect(card).not.toHaveTextContent("router");
    expect(screen.queryByRole("button", { name: /Always|Once/ })).toBeNull();
  });

  it("says so when the account's router may be touched", () => {
    expect(drawAsk(facts({ behindRouter: true }))).toHaveTextContent(
      "If the router has paused this account, it is switched off and on there for a moment, also for anyone else who uses that router.",
    );
  });

  it("holds Use reset until the card has been seen, then answers once for a double click", async () => {
    drawAsk(facts());
    const yes = screen.getByRole("button", { name: "Use reset" });
    expect(yes).toBeDisabled();
    expect(screen.getByRole("button", { name: "Not now" })).toBeEnabled();
    await seen();
    fireEvent.click(yes);
    fireEvent.click(yes);
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(request).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status")).toHaveTextContent("Approved: a limit reset on Studio");
  });

  it.each([
    ["no provider", { provider: undefined }],
    ["no count of the account's resets", { count: undefined }],
    ["a count of 0", { count: 0 }],
    ["no windows", { windows: undefined }],
    ["no word on a router", { behindRouter: undefined }],
    ["a window it can't read", { windows: [{ usedPercent: 3 }] }],
    ["an expiry it can't read", { expiresAt: "soon" }],
  ])("keeps the runtime's own sentence with %s", (_name, odd) => {
    const card = drawAsk(facts(odd));
    expect(card).toHaveTextContent(SENTENCE);
    expect(screen.queryByRole("button", { name: "Use reset" })).toBeNull();
    expect(screen.getByRole("button", { name: "No" })).toBeEnabled();
  });

  it("says so when the provider doesn't say what the reset refills, and names no limit", () => {
    const card = drawAsk(facts({ windows: [] }));
    expect(card).toHaveTextContent("The provider doesn't say which limits it refills");
    expect(card).not.toHaveTextContent("Without it");
    expect(screen.getByRole("button", { name: "Use reset" })).toBeInTheDocument();
  });

  it("says plainly when there is no expiry, name or refill time", () => {
    const windows = [{ label: "Week", usedPercent: 100 }];
    const card = drawAsk(facts({ count: 3, reset: undefined, expiresAt: undefined, windows }));
    expect(card).toHaveTextContent("Limit reset, one of 3 left");
    expect(card).toHaveTextContent("No expiry date");
    expect(card).not.toHaveTextContent("Without it");
  });
});

describe("the card once answered", () => {
  const after = (data: Record<string, unknown>) => {
    draw({ approvalId: "ask-1", agentId: "books", command: SENTENCE, limitReset: facts(), ...data });
    return screen.getByRole("status");
  };

  it.each([
    [{ event: "completed", limitResetOutcome: "used" }, "Used: a limit reset on Studio"],
    [{ event: "denied", limitResetOutcome: "not_used" }, "Not used: a limit reset on Studio. It couldn't be used"],
    [
      { event: "denied", limitResetOutcome: "unknown" },
      "Not confirmed: a limit reset on Studio. It may have been used",
    ],
    [{ event: "denied", limitResetOutcome: "declined" }, "Not now: a limit reset on Studio"],
    [{ event: "resolved", decision: "deny" }, "Not now: a limit reset on Studio"],
    [{ event: "resolved", decision: "allow-once" }, "Approved: a limit reset on Studio"],
    // A bare "denied" doesn't say who turned it down, or whether one was used.
    [{ event: "denied" }, "Answered: a limit reset on Studio"],
  ])("reads %j as its own line", (data, words) => {
    expect(after(data)).toHaveTextContent(words);
  });

  it.each([
    ["the outcome alone", { event: "completed", limitResetOutcome: "used" }, "Used: a limit reset"],
    ["a refusal after a yes", { event: "denied", limitResetOutcome: "not_used" }, "Not used: a limit reset"],
    [
      "a restart after a yes",
      { event: "expired", limitResetOutcome: "unknown" },
      "Not confirmed: a limit reset. It may have been used",
    ],
  ])("reads the entry that follows the card, which carries no facts: %s", (_name, data, words) => {
    expect(after({ limitReset: undefined, ...data })).toHaveTextContent(words);
  });

  it("says a card nobody answered expired", () => {
    expect(after({ event: "denied", limitResetOutcome: "expired" })).toHaveTextContent(TITLE);
  });
});

describe("the same ask in the Inbox", () => {
  const resolve = vi.fn(async () => ({ ok: true }));
  const open = (limitReset: unknown) =>
    render(
      <ApprovalDetail
        approval={approval(limitReset)}
        expired={false}
        agentName="Bookkeeping"
        resolving={false}
        resolve={resolve}
        onOpenChat={() => {}}
      />,
    );

  it("names the ask in its row and shows the same facts, with the same wait", async () => {
    expect(itemFromApproval(approval(facts()), false, () => "Bookkeeping", Date.now()).title).toBe(TITLE);
    open(facts());
    expect(document.body).toHaveTextContent(TITLE);
    expect(document.body).toHaveTextContent("One-time reset, the only one left");
    expect(screen.queryByRole("button", { name: /Always/ })).toBeNull();
    const yes = screen.getByRole("button", { name: "Use reset" });
    expect(yes).toBeDisabled();
    await seen();
    fireEvent.click(yes);
    expect(resolve).toHaveBeenCalledWith("ask-1", "allow-once");
  });

  it("keeps the runtime's own sentence when the facts can't be read", () => {
    open(facts({ count: undefined }));
    expect(document.body).toHaveTextContent(SENTENCE);
    expect(screen.queryByRole("button", { name: "Use reset" })).toBeNull();
  });
});

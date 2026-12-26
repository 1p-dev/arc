/** @vitest-environment jsdom */

/** Arc's question whether to turn a switched-off provider or account back on, in the chat and in the Inbox. */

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
const TITLE = "Turn Northwind back on?";
const SENTENCE = 'Turn provider "Northwind" back on? The runtime says all of it here.';
const BODY = "The new key for Work was saved, and Northwind stayed off. Once on, it stays on until you turn it off.";

const facts = (extra: Record<string, unknown> = {}) => ({
  target: "provider",
  provider: "northwind",
  providerName: "Northwind",
  account: "Work",
  saved: "key",
  body: BODY,
  bills: [
    { account: "Spare", how: "Arc uses it by itself for Chat" },
    { account: "Work", how: "only when you pick it" },
  ],
  ...extra,
});

const approval = (turnOn: unknown): PendingExecApproval => ({
  id: "ask-1",
  createdAtMs: Date.now(),
  expiresAtMs: Date.now() + DAY,
  request: {
    command: SENTENCE,
    agentId: "books",
    sessionKey: "agent:books:main",
    openCommand: true,
    alwaysAllowPersists: true,
    turnOn,
  },
});

const draw = (data: Record<string, unknown>) =>
  render(
    <MemoryRouter>
      <ExecApprovalCard data={data} />
    </MemoryRouter>,
  );
const drawAsk = (turnOn: unknown) => {
  draw(cardDataOf(approval(turnOn)));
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
  it("asks the question itself, and lists who can add to a bill, one account per line", () => {
    const card = drawAsk(facts());
    expect(card).toHaveAccessibleName(TITLE);
    expect(card).toHaveTextContent(BODY);
    expect(card).toHaveTextContent("These can add to your bill:");
    expect(screen.getAllByRole("listitem").map((line) => line.textContent)).toEqual([
      "Spare: Arc uses it by itself for Chat",
      "Work: only when you pick it",
    ]);
    expect(card).not.toHaveTextContent("take on this work");
    expect(screen.queryByRole("button", { name: /Always|Once|^No$/ })).toBeNull();
  });

  it("has one heading for one account, and no list when nothing can bill", () => {
    const { unmount } = draw(cardDataOf(approval(facts({ bills: [{ account: "Work", how: "only with a-pro" }] }))));
    expect(screen.getByRole("group")).toHaveTextContent("This can add to your bill:Work: only with a-pro");
    unmount();
    drawAsk(facts({ body: "No account here can bill per use.", bills: [] }));
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.getByRole("group")).not.toHaveTextContent("add to your bill");
  });

  it.each([
    ["account", "Turn the account Work back on?"],
    ["both", "Turn Northwind and the account Work back on?"],
  ])("names what is off: %s", (target, title) => {
    expect(drawAsk(facts({ target }))).toHaveAccessibleName(title);
  });

  it("holds Turn back on until the card has been seen, then answers once for a double click", async () => {
    drawAsk(facts());
    const yes = screen.getByRole("button", { name: "Turn back on" });
    expect(yes).toBeDisabled();
    expect(screen.getByRole("button", { name: "Keep off" })).toBeEnabled();
    await seen();
    fireEvent.click(yes);
    fireEvent.click(yes);
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("exec.approval.resolve", { id: "ask-1", decision: "allow-once" });
    // Answered isn't yet on: the entry that follows says what came of it.
    expect(screen.getByRole("status")).toHaveTextContent("Answered: turn Northwind back on");
  });

  it("says after Keep off only what was answered, until Arc has checked", async () => {
    drawAsk(facts());
    fireEvent.click(screen.getByRole("button", { name: "Keep off" }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(request).toHaveBeenCalledWith("exec.approval.resolve", { id: "ask-1", decision: "deny" });
    expect(screen.getByRole("status")).toHaveTextContent("Answered: keep Northwind off");
  });

  it.each([
    ["no list of who can bill", { bills: undefined }],
    ["a line of it that can't be read", { bills: [{ account: "Work" }] }],
    ["no text", { body: "" }],
    ["no provider", { provider: undefined }],
    ["a target it doesn't know", { target: "router" }],
  ])("keeps today's card and the runtime's own sentence with %s", (_name, odd) => {
    const card = drawAsk(facts(odd));
    expect(card).toHaveTextContent(SENTENCE);
    expect(card).toHaveAccessibleName("Can Bookkeeping take on this work?");
    expect(screen.queryByRole("button", { name: "Turn back on" })).toBeNull();
    expect(screen.getByRole("button", { name: "No" })).toBeEnabled();
  });
});

describe("the card once answered", () => {
  const after = (data: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    draw({ approvalId: "ask-1", agentId: "books", command: SENTENCE, turnOn: facts(extra), ...data });
    return screen.getByRole("status").textContent?.trim();
  };
  const refused = (turnOnReason: string) => ({ event: "failed", turnOnOutcome: "not_turned_on", turnOnReason });

  it.each([
    [{ event: "completed", turnOnOutcome: "turned_on" }, "Northwind is back on."],
    [
      { event: "denied", turnOnOutcome: "already_on" },
      "Northwind is on. It was turned on while this question waited.",
    ],
    [
      { event: "completed", turnOnOutcome: "on_account_still_off" },
      "Northwind is back on, but the account Work is still off under Use in Arc.",
    ],
    [{ event: "denied", turnOnOutcome: "kept_off" }, "Northwind stays off. The new key was saved."],
    [
      refused("billing_changed"),
      "Northwind stays off. What can bill there changed after the question, so nothing was turned on. " +
        "The new key was saved.",
    ],
    [
      refused("changed"),
      "Northwind stays off. Its settings changed after the question, so nothing was turned on. The new key was saved.",
    ],
    [refused("missing"), "Nothing was turned on. Northwind is no longer connected."],
    [refused("failed"), "Northwind stays off. It couldn't be turned on. The new key was saved."],
    [
      { event: "failed", turnOnOutcome: "unknown" },
      "Northwind may be back on. Arc couldn't confirm it: check Accounts & Pools.",
    ],
    [
      { event: "expired", turnOnOutcome: "expired" },
      "Nobody answered in time, so nothing was turned on. The new key was saved.",
    ],
    [
      { event: "expired", reason: "restarted", turnOnOutcome: "restarted" },
      "Arc restarted before you answered, so nothing was turned on. The new key was saved.",
    ],
    // A restart after the yes: the entry reads "expired", and it may have been turned on.
    [
      { event: "expired", turnOnOutcome: "unknown" },
      "Northwind may be back on. Arc couldn't confirm it: check Accounts & Pools.",
    ],
    [{ event: "resolved", decision: "allow-once" }, "Answered: turn Northwind back on"],
    [{ event: "resolved", decision: "deny" }, "Answered: keep Northwind off"],
  ])("reads %j as what happened", (data, words) => {
    expect(after(data)).toBe(words);
  });

  it.each([
    [{ target: "both" }, "turned_on", "Northwind and the account Work are back on."],
    [
      { target: "both" },
      "already_on",
      "Northwind and the account Work are on. They were turned on while this question waited.",
    ],
    [
      { saved: "sign_in" },
      "expired",
      "Nobody answered in time, so nothing was turned on. The new sign-in was saved.",
    ],
    [{ target: "both" }, "kept_off", "Northwind and the account Work stay off. The new key was saved."],
    [{ target: "account", saved: "sign_in" }, "kept_off", "The account Work stays off. The new sign-in was saved."],
    [
      { target: "account" },
      "on_account_still_off",
      "The account Work is no longer turned off, but it is still off under Use in Arc.",
    ],
  ])("names what the question was about: %j, %s", (extra, turnOnOutcome, words) => {
    expect(after({ event: "completed", turnOnOutcome }, extra)).toBe(words);
  });
});

describe("the same question in the Inbox", () => {
  const resolve = vi.fn(async () => ({ ok: true }));
  const open = (turnOn: unknown, expired = false) =>
    render(
      <ApprovalDetail
        approval={approval(turnOn)}
        expired={expired}
        agentName="Bookkeeping"
        resolving={false}
        resolve={resolve}
        onOpenChat={() => {}}
      />,
    );

  it("names it in its row and shows the same list and buttons, with the same wait", async () => {
    expect(itemFromApproval(approval(facts()), false, () => "Bookkeeping", Date.now()).title).toBe(TITLE);
    open(facts());
    expect(document.body).toHaveTextContent(TITLE);
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /Always|Once/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Keep off" })).toBeEnabled();
    const yes = screen.getByRole("button", { name: "Turn back on" });
    expect(yes).toBeDisabled();
    await seen();
    fireEvent.click(yes);
    expect(resolve).toHaveBeenCalledWith("ask-1", "allow-once");
  });

  it("speaks of no command once it has expired", () => {
    open(facts(), true);
    expect(document.body).toHaveTextContent("Nobody answered in time, so nothing was turned on.");
    expect(document.body).not.toHaveTextContent("the command was not run");
  });
});

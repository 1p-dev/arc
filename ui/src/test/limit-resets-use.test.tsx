/** @vitest-environment jsdom */

/**
 * Using a limit reset from the account window, through the real window, confirm and usage store. The gateway is a
 * stand-in that answers by hand; nothing here can reach a provider.
 */

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));

import { ProviderDetailModal } from "@/components/ProviderDetailModal";
import type { GatewayClient } from "@/gateway/client";
import { resetLimitResetAttemptsForTests } from "@/gateway/limitResetAttempts";
import { GatewayRequestError } from "@/gateway/requestError";
import { GatewayContext } from "@/gateway/store";

const PROFILE = "northwind:studio";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Reply = { resolve: (frame: unknown) => void; reject: (error: Error) => void };

const reset = (extra: Record<string, unknown> = {}) => ({
  id: "r1",
  label: "One-time reset",
  left: 1,
  refills: ["5h", "Week"],
  usableNow: true,
  expiresAt: Date.now() + 19 * DAY,
  ...extra,
});
const arc = (resets: unknown[] = [reset()], extra: Record<string, unknown> = {}) => ({
  count: resets.length,
  use: "arc",
  resets,
  readAt: Date.now(),
  ...extra,
});
const snapshot = (limitResets: unknown, week = 100, extra: Record<string, unknown> = {}) => ({
  provider: "northwind",
  displayName: "Northwind",
  profileId: PROFILE,
  lastSuccessAt: Date.now(),
  windows: [
    { label: "5h", usedPercent: 62, resetAt: Date.now() + 2 * 60 * MINUTE },
    { label: "Week", usedPercent: week, resetAt: Date.now() + 4 * DAY },
  ],
  limitResets,
  ...extra,
});

/** What `usage.status` answers now, and the reset requests sent, each waiting for its answer. */
let usage: Record<string, unknown>;
let sent: Array<Record<string, unknown>>;
let replies: Reply[];
let gateway: GatewayClient;

const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));
const answer = async (payload: unknown, index = replies.length - 1) => {
  replies[index]!.resolve({ type: "res", id: "r", ok: true, payload });
  await settle();
};

async function open(viaLabel?: string, planTier = "Team") {
  const view = render(
    <GatewayContext.Provider value={gateway}>
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="northwind"
        profileId={PROFILE}
        viaLabel={viaLabel}
        title="Northwind"
        customName="Studio"
        planTier={planTier}
        account={{
          provider: "northwind",
          profileId: PROFILE,
          profileSource: "oauth",
          email: "studio@example.com",
          fetchedAt: 1,
        }}
      />
    </GatewayContext.Provider>,
  );
  await settle();
  return view;
}

const windowButton = () => screen.queryByRole("button", { name: "Use reset", hidden: true });
const confirm = () => screen.getByRole("alertdialog");
const phase = () => document.querySelector("[data-limit-reset-attempt]")?.getAttribute("data-limit-reset-attempt");

async function press() {
  fireEvent.click(screen.getByRole("button", { name: "Use reset" }));
  await settle();
  const button = within(confirm()).getByRole("button", { name: "Use reset" });
  fireEvent.click(button);
  return button;
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 5, 10, 12, 0) });
  resetLimitResetAttemptsForTests();
  sent = [];
  replies = [];
  usage = snapshot(arc());
  gateway = {
    status: "connected",
    error: null,
    on: () => () => {},
    onStatus: () => () => {},
    request: vi.fn((method: string, params: Record<string, unknown>) => {
      if (method === "usage.status") {
        return Promise.resolve({
          type: "res",
          id: "u",
          ok: true,
          payload: { updatedAt: Date.now(), providers: [usage] },
        });
      }
      if (method === "providers.useLimitReset") {
        sent.push(params);
        return new Promise((resolve, reject) => replies.push({ resolve, reject }));
      }
      return Promise.resolve({ type: "res", id: "x", ok: true, payload: {} });
    }),
  } as unknown as GatewayClient;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the confirm", () => {
  it("says what the reset is and does, and sends nothing until its own button is pressed", async () => {
    usage = snapshot(arc([reset({ keepsRefillDate: true })]));
    await open();
    fireEvent.click(windowButton()!);
    await settle();
    const dialog = confirm();
    expect(dialog).toHaveTextContent("Use this reset on Studio?");
    expect(dialog).toHaveTextContent("Studio (Northwind Team)");
    expect(dialog).toHaveTextContent("One-time reset, the only one left");
    expect(dialog).toHaveTextContent("5-hour (62% used) and week (100%)");
    expect(dialog).toHaveTextContent(/The week refills by itself on .*, in 4 days/);
    expect(dialog).toHaveTextContent("This can't be undone. The usual weekly refill stays on Sundays.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await settle();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(sent).toEqual([]);
  });

  it.each([
    ["already starts with the service's name", "Northwind Max", "Studio (Northwind Max)"],
    ["is only a tier", "Max 20x", "Studio (Northwind Max 20x)"],
  ])("names the service once when the plan %s", async (_name, planTier, account) => {
    await open(undefined, planTier);
    expect(document.querySelector("[data-plan-tag]")).toHaveTextContent(planTier);
    fireEvent.click(windowButton()!);
    await settle();
    expect(within(confirm()).getByText(account)).toBeInTheDocument();
  });

  it("says so when the provider doesn't say what the reset refills", async () => {
    usage = snapshot(arc([reset({ refills: [] })]));
    await open();
    fireEvent.click(windowButton()!);
    await settle();
    expect(confirm()).toHaveTextContent("The provider doesn't say which limits it refills");
    expect(confirm()).not.toHaveTextContent("Without it");
  });

  it("leaves out the refill day unless the provider's answer says it stays", async () => {
    await open();
    fireEvent.click(windowButton()!);
    await settle();
    expect(confirm()).not.toHaveTextContent("usual weekly refill");
  });

  it.each([
    ["behind a router", "Shared router", {}, true],
    ["whose reading came through a router with no name", undefined, { viaRef: "ref-1" }, true],
    ["with no router", undefined, {}, false],
  ])("says what happens in the router only for an account %s", async (_name, viaLabel, reading, said) => {
    usage = snapshot(arc(), 100, reading);
    await open(viaLabel);
    fireEvent.click(windowButton()!);
    await settle();
    const words =
      "This can't be undone. If the router has paused this account, it is switched off and on there for a moment, also for anyone else who uses that router.";
    expect(confirm().textContent?.includes(words)).toBe(said);
    expect(/router/i.test(confirm().textContent ?? "")).toBe(said);
  });

  it("sends one request for a double click, with one new id", async () => {
    await open();
    const button = await press();
    fireEvent.click(button);
    await settle();
    fireEvent.click(within(confirm()).getByRole("button", { name: "Using reset…" }));
    await settle();
    expect(sent).toEqual([{ profileId: PROFILE, resetId: "r1", attemptId: expect.stringMatching(UUID) }]);
    expect(gateway.request).toHaveBeenCalledWith("providers.useLimitReset", sent[0], { timeoutMs: 90_000 });
    expect(within(confirm()).getByRole("button", { name: "Using reset…" })).toBeDisabled();
    expect(phase()).toBe("running");
  });

  it("gives only the first to expire a button, and none where it can't be used", async () => {
    usage = snapshot(arc([reset({ id: "late", expiresAt: Date.now() + 40 * DAY }), reset()]));
    const view = await open();
    const rows = Array.from(document.querySelectorAll("[data-limit-reset]"));
    expect(rows.map((row) => [row.getAttribute("data-limit-reset"), row.querySelectorAll("button").length])).toEqual([
      ["r1", 1],
      ["late", 0],
    ]);
    expect(screen.getByText(/^The one that expires first is used first\. Without it, /)).toBeInTheDocument();
    view.unmount();

    usage = snapshot({ ...arc(), use: "link" });
    await open();
    await act(async () => void (await vi.advanceTimersByTimeAsync(10 * MINUTE)));
    expect(windowButton()).toBeNull();
  });

  it("says it takes a while, and lets no other attempt start for as long as it runs", async () => {
    const view = await open();
    await press();
    await settle();
    expect(confirm()).toHaveTextContent("Using it can take about a minute.");
    fireEvent.click(within(confirm()).getByRole("button", { name: "Close" }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(80_000)));
    expect(screen.getByRole("status")).toHaveTextContent(
      "Using a reset on this account… This can take about a minute.",
    );
    expect(windowButton()).toBeDisabled();
    view.unmount();
    await open();
    expect(phase()).toBe("running");
    fireEvent.click(windowButton()!);
    await settle();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it("has its button off for a reset that can't be used yet", async () => {
    usage = snapshot(arc([reset({ usableNow: false, reason: "not_at_limit" })]));
    await open();
    expect(windowButton()).toBeDisabled();
  });
});

describe("a clear answer", () => {
  it("shows the figures read back, and says Arc can use the account only when it can", async () => {
    await open();
    await press();
    usage = snapshot(undefined, 0);
    await answer({ outcome: "used", usage, cooldownCleared: true, stillBlocked: false });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Reset used. The limits below were just read again, and Arc can use this account again.",
    );
    expect(screen.getByRole("meter", { name: /^Week: 0% used/ })).toBeInTheDocument();
    // The last one is gone, and the outcome still stands.
    expect(screen.queryByText("Limit resets")).toBeNull();
  });

  it.each([{ cooldownCleared: true, stillBlocked: true }, { cooldownCleared: false, stillBlocked: false }, {}])(
    "doesn't say Arc can use it for %j",
    async (rest) => {
      await open();
      await press();
      await answer({ outcome: "already_used", usage: snapshot(undefined, 100), ...rest });
      expect(phase()).toBe("used");
      expect(document.body).not.toHaveTextContent("Arc can use this account again");
    },
  );

  it.each([
    ["a pause that stays", { stillBlocked: false, cooldownCleared: false }, "a pause on the account isn't lifted yet"],
    ["a limit still full", { stillBlocked: true, cooldownCleared: false }, "still reads full"],
  ])("names %s", async (_name, rest, words) => {
    await open();
    await press();
    await answer({ outcome: "used", usage: snapshot(undefined, 50), ...rest });
    expect(screen.getByRole("status")).toHaveTextContent(words);
  });

  it.each([
    ["missing", undefined],
    ["failed", { error: "timed out" }],
    ["an older one, its refresh failed", { refreshIssue: { message: "timed out", observedAt: 1 } }],
    ["stale", { stale: true }],
  ])("never says there is room when the usage read back is %s", async (_name, fault) => {
    await open();
    await press();
    const read = fault && snapshot(undefined, 0, fault);
    await answer({ outcome: "used", cooldownCleared: true, stillBlocked: false, ...(read ? { usage: read } : {}) });
    expect(screen.getByRole("status")).toHaveTextContent("Arc couldn't read the limits again yet");
    expect(document.body).not.toHaveTextContent("Arc can use this account again");
    expect(screen.getByRole("meter", { name: /^Week: 100% used/ })).toBeInTheDocument();
  });

  it("keeps the button off after a use until the resets themselves are read again", async () => {
    const readAt = Date.now() - 5 * MINUTE;
    const before = arc([reset({ left: 2 })], { count: 2, readAt });
    usage = snapshot(before);
    await open();
    await press();
    // The figures are new, but the list beside them is the one the reset was picked from.
    usage = snapshot(before, 0);
    await answer({ outcome: "used", usage, cooldownCleared: true, stillBlocked: false });
    expect(screen.getByRole("status")).toHaveTextContent("Arc can use this account again");
    expect(windowButton()).toBeDisabled();
    usage = snapshot(arc(), 0);
    await act(async () => void (await vi.advanceTimersByTimeAsync(3 * MINUTE)));
    expect(windowButton()).toBeEnabled();
  });

  it.each([
    ["nothing_to_reset", "The reset wasn't used: Northwind says there is nothing to refill on this account."],
    ["none_left", "The reset wasn't used: Northwind says no reset is left on this account."],
    ["not_usable", "The reset wasn't used: Northwind says it can't be used right now."],
  ])("says no reset was used for %s", async (outcome, words) => {
    await open();
    await press();
    await answer({ outcome });
    expect(screen.getByRole("alert")).toHaveTextContent(words);
  });

  it("says a request Arc refused, or that never left the page, used nothing", async () => {
    await open();
    await press();
    replies[0]!.resolve({
      type: "res",
      id: "r",
      ok: false,
      error: { code: "INVALID_REQUEST", message: "Unknown account." },
    });
    await settle();
    expect(screen.getByRole("alert")).toHaveTextContent("The reset wasn't used. Unknown account.");
    await press();
    replies[1]!.reject(new GatewayRequestError("Not connected", "not_connected"));
    await settle();
    expect(screen.getByRole("alert")).toHaveTextContent("The reset wasn't used: this page isn't connected to Arc.");
    expect(sent[1]!.attemptId).not.toBe(sent[0]!.attemptId);
  });
});

describe("a refusal from Arc", () => {
  const refuse = async (code: string, message: string) => {
    const kind = code === "not_saved" ? "UNAVAILABLE" : "INVALID_REQUEST";
    replies.at(-1)!.resolve({ type: "res", id: "r", ok: false, error: { code: kind, message, details: { code } } });
    await settle();
  };

  it.each(["not_available", "too_late", "not_saved"])(
    "says nothing was used for %s, with its sentence",
    async (code) => {
      await open();
      await press();
      await refuse(code, "The runtime's sentence.");
      expect(phase()).toBe("refused");
      expect(screen.getByRole("alert")).toHaveTextContent("The reset wasn't used. The runtime's sentence.");
    },
  );

  it.each(["busy", "unconfirmed_attempt"])(
    "doesn't claim nothing was used for %s: another attempt may use one",
    async (code) => {
      await open();
      await press();
      await refuse(code, "The runtime's sentence.");
      expect(screen.getByRole("alert")).toHaveTextContent("The runtime's sentence.");
      expect(screen.getByRole("alert")).not.toHaveTextContent("wasn't used");
    },
  );

  it.each([
    ["too_late", false],
    ["unconfirmed_attempt", false],
    ["busy", true],
    ["not_available", true],
    ["not_saved", true],
  ])("leaves a repeat refused as %s unconfirmed (Try again still offered: %s)", async (code, again) => {
    await open();
    await press();
    await answer({ outcome: "unknown", retryUntil: Date.now() + 8 * MINUTE });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await refuse(code, "The runtime's sentence.");
    // The page's clock moves on by itself each minute.
    await act(async () => void (await vi.advanceTimersByTimeAsync(MINUTE)));
    expect(phase()).toBe("unconfirmed");
    expect(screen.getByRole("alert")).toHaveTextContent("The runtime's sentence.");
    expect(screen.queryByRole("button", { name: "Try again" }) !== null).toBe(again);
    expect(screen.getByRole("button", { name: "Check usage" })).toBeInTheDocument();
  });
});

describe("no clear answer", () => {
  const unclear: Array<[string, (reply: Reply) => void]> = [
    ["unknown", (r) => r.resolve({ ok: true, payload: { outcome: "unknown", retryUntil: Date.now() + 8 * MINUTE } })],
    ["an outcome it doesn't know", (r) => r.resolve({ ok: true, payload: { outcome: "maybe" } })],
    ["an empty answer", (r) => r.resolve({ ok: true })],
    ["a runtime fault", (r) => r.resolve({ ok: false, error: { code: "UNAVAILABLE", message: "x" } })],
    ["a timeout", (r) => r.reject(new GatewayRequestError("timed out", "timeout"))],
    ["a dropped connection", (r) => r.reject(new GatewayRequestError("lost", "connection_lost"))],
  ];

  it.each(unclear)("leaves %s unconfirmed, and Try again repeats the same id", async (_name, reply) => {
    await open();
    await press();
    reply(replies[0]!);
    await settle();
    expect(screen.getByText("Arc couldn't confirm that the reset went through")).toBeInTheDocument();
    expect(screen.getByText("Not confirmed")).toBeInTheDocument();
    // No way to a second attempt while this one stands.
    expect(windowButton()).toBeNull();

    const again = screen.getByRole("button", { name: "Try again" });
    fireEvent.click(again);
    fireEvent.click(again);
    await settle();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
  });

  it("keeps the confirm closed while Try again runs, and shows the repeat where the outcome shows", async () => {
    await open();
    await press();
    await answer({ outcome: "unknown", retryUntil: Date.now() + 8 * MINUTE });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(sent).toHaveLength(2);
    expect(phase()).toBe("running");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Using a reset on this account…");
    await answer({
      outcome: "already_used",
      usage: snapshot(undefined, 0),
      cooldownCleared: true,
      stillBlocked: false,
    });
    expect(phase()).toBe("used");
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("offers only Check usage once the time to repeat is over, and checking sends no reset", async () => {
    await open();
    await press();
    usage = snapshot(
      arc([reset()], {
        unconfirmed: { resetId: "r1", attemptId: sent[0]!.attemptId, retryUntil: Date.now() + 2 * MINUTE },
      }),
    );
    await answer({ outcome: "unknown", retryUntil: Date.now() + 2 * MINUTE });
    await act(async () => void (await vi.advanceTimersByTimeAsync(4 * MINUTE)));
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check usage" }));
    await settle();
    expect(gateway.request).toHaveBeenCalledWith("usage.status", { force: true });
    expect(sent).toHaveLength(1);
  });

  it("ends once a reading taken after that has nothing unconfirmed", async () => {
    await open();
    await press();
    await answer({ outcome: "unknown", retryUntil: Date.now() + 2 * MINUTE });
    await act(async () => void (await vi.advanceTimersByTimeAsync(4 * MINUTE)));
    usage = snapshot(arc());
    fireEvent.click(screen.getByRole("button", { name: "Check usage" }));
    await settle();
    expect(phase()).toBeUndefined();
    expect(windowButton()).toBeEnabled();
  });

  it("isn't ended by new figures beside a list of resets from before", async () => {
    await open();
    await press();
    await answer({ outcome: "unknown", retryUntil: Date.now() + 2 * MINUTE });
    const readAt = Date.now();
    await act(async () => void (await vi.advanceTimersByTimeAsync(4 * MINUTE)));
    usage = snapshot(arc([reset()], { readAt }));
    fireEvent.click(screen.getByRole("button", { name: "Check usage" }));
    await settle();
    expect(phase()).toBe("unconfirmed");
    expect(windowButton()).toBeNull();
  });

  it("doesn't claim nothing was used when a repeat is told none is left", async () => {
    await open();
    await press();
    await answer({ outcome: "unknown", retryUntil: Date.now() + 8 * MINUTE });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await answer({ outcome: "none_left" });
    expect(phase()).toBe("unconfirmed");
    expect(screen.getByRole("alert")).not.toHaveTextContent("wasn't used");
  });
});

describe("the window closed or reloaded meanwhile", () => {
  it("shows how an attempt ended after the window was closed while it was out", async () => {
    const view = await open();
    await press();
    view.unmount();
    await answer({ outcome: "unknown", retryUntil: Date.now() + 8 * MINUTE });
    await open();
    expect(phase()).toBe("unconfirmed");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(sent[1]).toEqual(sent[0]);
  });

  it("offers the runtime's unconfirmed attempt after a reload, even with no reset left to show", async () => {
    const unconfirmed = { resetId: "r1", attemptId: "attempt-before-reload", retryUntil: Date.now() + 8 * MINUTE };
    usage = snapshot({ count: 0, use: "arc", resets: [], unconfirmed });
    await open();
    expect(phase()).toBe("unconfirmed");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(sent).toEqual([{ profileId: PROFILE, resetId: "r1", attemptId: "attempt-before-reload" }]);
  });
});

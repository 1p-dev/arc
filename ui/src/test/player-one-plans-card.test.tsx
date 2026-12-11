/** @vitest-environment jsdom */

import { StrictMode } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cardOf, hasCard, renderAddAccount } from "@/test/helpers/add-account";
import { PlayerOnePlansCard } from "@/components/add-account/PlayerOnePlansCard";
import { planUsageLine, plansStateOf } from "@/components/add-account/playerOnePlans";

/**
 * Player One Provider in Add an account (A-1201-11, plan "The Add an account card"): its chooser entry says it is
 * included with the Player One plan, and its card asks the runtime for the install's AI plans on open and on Check
 * again (`providers.plans.check`), showing checking, the plans found, none, can't reach, or not on Player One Cloud
 * (the key form instead). "Use this plan" brings back a plan the operator removed (`providers.plans.use`).
 */

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  usage: { data: null as unknown, loading: false, refreshing: false, error: null, refetch: () => {} },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request, httpBaseUrl: "https://gateway.invalid", token: "test-token" }),
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useProviderUsage: () => mocks.usage,
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    ready: true,
    allProjects: false,
    scope: { kind: "project", projectId: "test-project" },
    scopeProjectId: "test-project",
    requireProjectId: () => "test-project",
    lastProjectId: "test-project",
    selectedProjectId: "test-project",
  }),
}));

/** `providers.available` as the runtime answers it for Player One Provider (its card from known-providers.ts). */
const ROWS = [
  {
    id: "player-one-provider",
    label: "Player One Provider",
    baseUrl: "https://providers.1p.dev",
    authKinds: ["api_key"],
    card: {
      auth: "api_key",
      description: "AI that comes with your Player One plan.",
      keyPlaceholder: "Player One Provider client key",
      keyHelp: {
        url: "https://providers.1p.dev/v0/resource/plugins/cpa-key-billing/ui#account",
        linkText: "Open your Player One Provider account",
      },
    },
    newAccount: { key: { serves: ["chat"], phrase: "pay_per_use" } },
  },
  { id: "openai", label: "OpenAI", newAccount: { key: { serves: ["chat"], phrase: "pay_per_use" } } },
];

const plan = (id: string, name: string, account: string, status = "active") => ({
  id,
  name,
  displayName: "Player One AI",
  status,
  profileId: `player-one-provider:plan-${id}`,
  account,
});

const FOUND = {
  status: "ok",
  plans: [plan("trial", "Free trial", "connected"), plan("pro", "Pro", "removed")],
  added: [],
  removed: [],
  rotated: [],
};

// A week from whenever the test runs: a fixed date goes stale once it passes (main went red at 7 Dec 09:00 UTC).
const RESET_AT = Date.now() + 7 * 24 * 60 * 60 * 1000;

type Answer = { ok: boolean; payload?: unknown; error?: unknown } | Promise<never>;
let checkAnswers: Array<() => Answer>;
let useAnswer: () => Answer;

beforeEach(() => {
  mocks.usage = { data: null, loading: false, refreshing: false, error: null, refetch: () => {} };
  checkAnswers = [];
  useAnswer = () => ({ ok: true, payload: FOUND });
  mocks.request.mockReset();
  mocks.request.mockImplementation(async (method: string) => {
    switch (method) {
      case "providers.available":
        return { ok: true, payload: { providers: ROWS } };
      case "onboard.status":
        return { ok: true, payload: { providers: [] } };
      case "providers.plans.check":
        return await (checkAnswers.shift() ?? (() => ({ ok: true, payload: FOUND })))();
      case "providers.plans.use":
        return await useAnswer();
      default:
        return { ok: true, payload: {} };
    }
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const checks = () => mocks.request.mock.calls.filter(([method]) => method === "providers.plans.check").length;
const cardState = () => document.querySelector("[data-player-one-plans]")?.getAttribute("data-player-one-plans");
const footer = () => document.querySelector("[data-player-one-plans] > :last-child") as HTMLElement;

async function openCard() {
  renderAddAccount();
  await waitFor(() => expect(hasCard("player-one-provider")).toBe(true));
  fireEvent.click(cardOf("player-one-provider"));
  await waitFor(() => expect(cardState()).toBeDefined());
}

describe("the chooser entry", () => {
  it("is Player One Provider with its logo, included with the plan, and no billing chip", async () => {
    renderAddAccount();
    await waitFor(() => expect(hasCard("player-one-provider")).toBe(true));
    const card = cardOf("player-one-provider");
    expect(within(card).getByText("Player One Provider")).toBeInTheDocument();
    expect(within(card).getByText("AI that comes with your Player One plan.")).toBeInTheDocument();
    expect(within(card).getByText("Included")).toBeInTheDocument();
    expect(card).not.toHaveTextContent("API key");
    expect(card.querySelector("[data-billing]")).toBeNull();
    expect(card.querySelector("img")?.getAttribute("src")).toBe("/icon-192.png");
  });
});

describe("the Player One Provider card", () => {
  it("checks on open: a spinner and its line, Check again waiting, Done", async () => {
    checkAnswers = [() => new Promise<never>(() => {})];
    await openCard();
    // The connect step's header names the provider and says the line once; the card has no title of its own.
    expect(screen.getByRole("heading", { name: "Connect Player One Provider" })).toBeInTheDocument();
    expect(screen.getAllByText("AI that comes with your Player One plan.")).toHaveLength(1);
    const section = document.querySelector("[data-player-one-plans] section") as HTMLElement;
    expect(within(section).queryByRole("heading")).toBeNull();
    expect(section.textContent).toBe("Checking your Player One plans…");
    expect(cardState()).toBe("checking");
    expect(screen.getByRole("status")).toHaveTextContent("Checking your Player One plans…");
    expect(within(footer()).getByRole("button", { name: "Check again" })).toBeDisabled();
    expect(within(footer()).getByRole("button", { name: "Done" })).toBeEnabled();
    expect(checks()).toBe(1);
  });

  it("lists the plans found: name, Player One AI, its pill, the in-use plan's usage line and its button", async () => {
    mocks.usage = {
      ...mocks.usage,
      data: {
        updatedAt: 1,
        providers: [
          {
            provider: "player-one-provider",
            displayName: "Player One",
            profileId: "player-one-provider:plan-trial",
            windows: [
              { label: "Daily", usedPercent: 12, resetAt: RESET_AT },
              { label: "Weekly", usedPercent: 37.4, resetAt: RESET_AT },
            ],
          },
        ],
      },
    };
    checkAnswers = [
      () => ({
        ok: true,
        payload: { ...FOUND, plans: [...FOUND.plans, plan("team", "Team", "connected", "exhausted"), plan("gift", "Gift", "no-key")] },
      }),
    ];
    await openCard();
    await waitFor(() => expect(cardState()).toBe("found"));
    expect(screen.getByText("Your Player One account includes:")).toBeInTheDocument();
    const row = (id: string) => document.querySelector(`[data-plan-row="${id}"]`) as HTMLElement;

    const trial = row("trial");
    expect(within(trial).getByText("Free trial")).toHaveClass("font-semibold");
    expect(within(trial).getByText("Player One AI")).toHaveClass("text-muted-foreground");
    expect(trial.querySelector("[data-plan-pill]")).toHaveTextContent("In use");
    expect(trial).toHaveTextContent(/37% of this week used · resets \S+/);
    expect(within(trial).getByRole("button", { name: "In use" })).toBeDisabled();

    const pro = row("pro");
    expect(pro.querySelector("[data-plan-pill]")).toHaveTextContent("Available");
    expect(pro).not.toHaveTextContent("% of");
    expect(within(pro).getByRole("button", { name: "Use this plan" })).toBeEnabled();

    // Used up, still its account: no usage snapshot at hand, so no usage line.
    expect(row("team").querySelector("[data-plan-pill]")).toHaveTextContent("Used up");
    expect(row("team")).not.toHaveTextContent("% of");
    expect(within(row("team")).getByRole("button", { name: "In use" })).toBeDisabled();
    // Listed without a key: nothing to press.
    expect(within(row("gift")).queryByRole("button")).toBeNull();

    expect(within(footer()).getByRole("button", { name: "Check again" })).toBeEnabled();
  });

  it("says when no plan comes with the install, with See plans and its own Check again", async () => {
    checkAnswers = [() => ({ ok: true, payload: { status: "none", plansUrl: "https://1p.dev/plans", plans: [], added: [], removed: [], rotated: [] } })];
    await openCard();
    await waitFor(() => expect(cardState()).toBe("none"));
    expect(screen.getByText("No AI plan comes with this install yet.")).toBeInTheDocument();
    const seePlans = screen.getByRole("link", { name: "See plans" });
    expect(seePlans).toHaveAttribute("href", "https://1p.dev/plans");
    expect(seePlans).toHaveAttribute("target", "_blank");
    expect(seePlans).toHaveAttribute("rel", "noopener noreferrer");
    expect(within(footer()).queryByRole("button", { name: "Check again" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Check again" })).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(cardState()).toBe("found"));
    expect(checks()).toBe(2);
  });

  it("offers no See plans for a plans address that is not https", async () => {
    checkAnswers = [() => ({ ok: true, payload: { status: "none", plansUrl: "http://1p.dev/plans", plans: [] } })];
    await openCard();
    await waitFor(() => expect(cardState()).toBe("none"));
    expect(screen.queryByRole("link", { name: "See plans" })).toBeNull();
    expect(screen.getByRole("button", { name: "Check again" })).toBeInTheDocument();
  });

  it.each([
    ["the platform cannot be reached", () => ({ ok: true, payload: { status: "unreachable", plans: [] } })],
    ["the call fails", () => ({ ok: false, error: { message: "UNAVAILABLE" } })],
    ["the connection drops", () => Promise.reject(new Error("closed")) as Promise<never>],
  ])("says it couldn't reach Player One when %s, and asks again only on Check again", async (_why, answer) => {
    checkAnswers = [answer];
    await openCard();
    await waitFor(() => expect(cardState()).toBe("unreachable"));
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't reach Player One just now. Nothing else is affected.");
    expect(within(footer()).queryByRole("button", { name: "Check again" })).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(checks()).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(cardState()).toBe("found"));
    expect(checks()).toBe(2);
  });

  it("checks again from the footer, showing the spinner until the answer", async () => {
    await openCard();
    await waitFor(() => expect(cardState()).toBe("found"));
    let answer: (value: unknown) => void = () => {};
    checkAnswers = [() => new Promise<never>((resolve) => (answer = resolve as (value: unknown) => void))];
    fireEvent.click(within(footer()).getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(cardState()).toBe("checking"));
    answer({ ok: true, payload: { status: "none", plans: [] } });
    await waitFor(() => expect(cardState()).toBe("none"));
    expect(checks()).toBe(2);
  });

  it("Use this plan brings the removed plan back and shows the check's answer", async () => {
    useAnswer = () => ({
      ok: true,
      payload: { ...FOUND, plans: [plan("trial", "Free trial", "connected"), plan("pro", "Pro", "connected")], added: ["pro"] },
    });
    await openCard();
    await waitFor(() => expect(cardState()).toBe("found"));
    const pro = () => document.querySelector('[data-plan-row="pro"]') as HTMLElement;
    fireEvent.click(within(pro()).getByRole("button", { name: "Use this plan" }));
    expect(mocks.request).toHaveBeenCalledWith("providers.plans.use", { planId: "pro" });
    await waitFor(() => expect(pro().querySelector("[data-plan-pill]")).toHaveTextContent("In use"));
    expect(within(pro()).getByRole("button", { name: "In use" })).toBeDisabled();
    expect(checks()).toBe(1);
  });

  it("off Player One Cloud offers the key form, and checks nothing more", async () => {
    checkAnswers = [() => ({ ok: true, payload: { status: "no-source" } })];
    await openCard();
    await waitFor(() => expect(cardState()).toBe("no-source"));
    expect(screen.getByText("Player One Provider comes with Player One Cloud. Have a Player One key?")).toBeInTheDocument();
    expect(within(footer()).queryByRole("button", { name: "Check again" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Connect with a key" }));
    expect(await screen.findByLabelText("API key")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open your Player One Provider account/ })).toBeInTheDocument();
    expect(cardState()).toBeUndefined();
    expect(checks()).toBe(1);
  });

  it("Done closes the dialog", async () => {
    const onClose = vi.fn();
    renderAddAccount({ step: "choose" }, { onClose });
    await waitFor(() => expect(hasCard("player-one-provider")).toBe(true));
    fireEvent.click(cardOf("player-one-provider"));
    await waitFor(() => expect(cardState()).toBe("found"));
    fireEvent.click(within(footer()).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("a reconnect of a Player One key account opens the key form, not the plans", async () => {
    renderAddAccount({ step: "connect", providerId: "player-one-provider", profileId: "player-one-provider:default" });
    expect(await screen.findByLabelText("API key")).toBeInTheDocument();
    expect(cardState()).toBeUndefined();
    expect(checks()).toBe(0);
  });

  it("offers Use this plan for an available plan, and hides it for exhausted or suspended plans", async () => {
    checkAnswers = [
      () => ({
        ok: true,
        payload: {
          status: "ok",
          plans: [
            plan("avail", "Starter", "available", "active"),
            plan("gone", "Trial", "removed", "exhausted"),
            plan("held", "Pro", "available", "suspended"),
          ],
          added: [],
          removed: [],
          rotated: [],
        },
      }),
    ];
    useAnswer = () => ({
      ok: true,
      payload: {
        status: "ok",
        plans: [
          plan("avail", "Starter", "connected", "active"),
          plan("gone", "Trial", "removed", "exhausted"),
          plan("held", "Pro", "available", "suspended"),
        ],
        added: ["avail"],
        removed: [],
        rotated: [],
      },
    });
    await openCard();
    await waitFor(() => expect(cardState()).toBe("found"));
    const row = (id: string) => document.querySelector(`[data-plan-row="${id}"]`) as HTMLElement;

    expect(row("avail").querySelector("[data-plan-pill]")).toHaveTextContent("Available");
    expect(within(row("avail")).getByRole("button", { name: "Use this plan" })).toBeEnabled();

    expect(row("gone").querySelector("[data-plan-pill]")).toHaveTextContent("Used up");
    expect(within(row("gone")).queryByRole("button", { name: "Use this plan" })).toBeNull();

    expect(row("held").querySelector("[data-plan-pill]")).toHaveTextContent("Used up");
    expect(within(row("held")).queryByRole("button", { name: "Use this plan" })).toBeNull();

    fireEvent.click(within(row("avail")).getByRole("button", { name: "Use this plan" }));
    expect(mocks.request).toHaveBeenCalledWith("providers.plans.use", { planId: "avail" });
    await waitFor(() => expect(row("avail").querySelector("[data-plan-pill]")).toHaveTextContent("In use"));
  });

  it("ignores a stale response that settles after a newer request", async () => {
    let settleStale: (value: Answer) => void = () => {};
    checkAnswers = [
      () => new Promise<never>((resolve) => (settleStale = resolve as (value: Answer) => void)),
      () => ({ ok: true, payload: FOUND }),
    ];
    render(
      <StrictMode>
        <PlayerOnePlansCard onDone={() => {}} onUseKey={() => {}} />
      </StrictMode>,
    );
    await waitFor(() => expect(cardState()).toBe("found"));
    expect(checks()).toBe(2);

    // Stale first response settles late with unreachable: must NOT overwrite the newer "found" state.
    settleStale({ ok: false, error: { message: "late" } });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(cardState()).toBe("found");
  });
});

describe("reading the answers", () => {
  it("drops plans it cannot read and treats an unknown answer as can't reach", () => {
    expect(plansStateOf({ status: "ok", plans: [{ id: "x" }, null] })).toEqual({ kind: "none" });
    expect(plansStateOf({ status: "later" })).toEqual({ kind: "unreachable" });
    expect(plansStateOf(undefined)).toEqual({ kind: "unreachable" });
    expect(plansStateOf({ status: "ok", plans: [plan("s", "S", "connected", "suspended")] })).toMatchObject({
      kind: "found",
      plans: [{ id: "s", pill: "used-up" }],
    });
  });

  it("writes the usage line from the tightest account-wide window, without a reset when none is reported", () => {
    const at = new Date(2026, 11, 7, 9, 0).getTime(); // Mon 09:00, read a day before it, so it never goes stale
    expect(
      planUsageLine(
        {
          provider: "player-one-provider",
          displayName: "Player One",
          windows: [
            { label: "Weekly", usedPercent: 37, resetAt: at },
            { label: "Model", usedPercent: 90, accountWide: false },
          ],
        },
        "en-GB",
        at - 24 * 60 * 60 * 1000,
      ),
    ).toBe("37% of this week used · resets Mon 09:00");
    expect(planUsageLine({ provider: "p", displayName: "p", windows: [{ label: "5h", usedPercent: 4 }] })).toBe(
      "4% of the 5h allowance used",
    );
    // Labels that already end in "allowance" (e.g. cpa-key-billing's "Trial allowance") never duplicate the word.
    expect(
      planUsageLine({
        provider: "player-one-provider",
        displayName: "Player One",
        windows: [{ label: "Trial allowance", usedPercent: 0 }],
      }),
    ).toBe("0% of the Trial allowance used");
    expect(planUsageLine({ provider: "p", displayName: "p", windows: [] })).toBeUndefined();
    expect(planUsageLine(undefined)).toBeUndefined();
    // P3-1: skips windows whose resetAt is in the past.
    const now = Date.UTC(2026, 11, 2, 12, 0);
    expect(
      planUsageLine(
        {
          provider: "player-one-provider",
          displayName: "Player One",
          windows: [
            { label: "Daily", usedPercent: 95, resetAt: now - 60_000 },
            { label: "Weekly", usedPercent: 20, resetAt: now + 3_600_000 },
          ],
        },
        "en-GB",
        now,
      ),
    ).toMatch(/^20% of this week used · resets /);
    expect(
      planUsageLine(
        {
          provider: "player-one-provider",
          displayName: "Player One",
          windows: [{ label: "Daily", usedPercent: 95, resetAt: now }],
        },
        "en-GB",
        now,
      ),
    ).toBeUndefined();
  });
});

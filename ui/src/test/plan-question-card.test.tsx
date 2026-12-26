/** @vitest-environment jsdom */

/**
 * The chat card that asks whether an account is on a plan before Arc uses it by
 * itself: what either answer switches on and bills, what each button sends, and
 * the line that stays once it is answered.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { gateway } = vi.hoisted(() => ({ gateway: { status: "connected", request: vi.fn() } }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway }));

import { PermissionRequestNoticeCard } from "@/components/permissions/PermissionRequestCard";
import { invalidateProviderAccounts } from "@/gateway/providerAccounts";

const KINDS = ["chat", "image-description", "pdf-reading"];
const COVERED = Object.fromEntries(KINDS.map((kind) => [kind, ["anthropic:max"]]));
const WORDS = {
  label: "This account has a fixture plan",
  on: "The plan pays first.",
  off: "Each use is charged.",
  fact: "Fixture plan",
  answeredOn: "on a fixture plan",
  answeredOff: "no fixture plan",
};

/** The card's change; `null` for one that asks nothing about a plan. */
const change = (question: Record<string, unknown> | null = {}) => ({
  kind: "account-place",
  routingKind: "chat",
  routingKinds: KINDS,
  profileId: "cloud-ollama:default",
  provider: "cloud-ollama",
  label: "Ollama Cloud",
  costs: ["DeepSeek V4 Pro: $1.32 in, $3.96 out per 1M tokens"],
  ...(question
    ? { planQuestion: { on: "in_your_plan", off: "pay_per_use", onKinds: KINDS, offKinds: KINDS, words: WORDS, ...question } }
    : { phrase: "pay_per_use" }),
});

const QUESTION = "Nova asks how Arc may use the account Ollama Cloud";

function card(data: Record<string, unknown> = {}) {
  return render(
    <MemoryRouter>
      <PermissionRequestNoticeCard
        system={{
          data: {
            event: "requested",
            requestId: "req-1",
            requesterName: "Nova",
            question: QUESTION,
            asked: "let Arc use the account Ollama Cloud by itself",
            expiresAtMs: Date.now() + 30 * 60 * 1000,
            change: change(),
            ...data,
          },
        }}
      />
    </MemoryRouter>,
  );
}

const resolved = () => gateway.request.mock.calls.filter(([method]) => method === "permission.request.resolve").map(([, params]) => params);
const planSwitch = () => screen.getByRole("switch", { name: WORDS.label });
const row = (kind: string) => document.querySelector(`[data-account-place-kind="${kind}"]`) as HTMLElement;
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
/** What a person sees of two texts that share one place: the other is hidden from everyone. */
const seen = (selector: string) =>
  [...document.querySelectorAll(`${selector} > p > span:not([aria-hidden])`)].map((span) => span.textContent).join(" ");

beforeEach(() => {
  invalidateProviderAccounts();
  gateway.request.mockReset();
  gateway.request.mockImplementation(async (method: string) =>
    method === "onboard.status"
      ? { ok: true, payload: { providers: [{ id: "anthropic:max", provider: "anthropic", source: "profile", type: "oauth", customName: "Family plan" }] } }
      : { ok: true, payload: { request: {} } },
  );
});
afterEach(cleanup);

describe("the card while it asks", () => {
  it("starts on a plan, with the uses, the bill and the price that go with it", () => {
    card();
    expect(screen.getByText(QUESTION)).toBeInTheDocument();
    expect(planSwitch()).toBeChecked();
    for (const kind of KINDS) {
      expect(row(kind)).toHaveTextContent("Used automatically.");
      expect(row(kind)).toHaveTextContent("In your plan");
    }
    expect(seen("[data-account-place-costs]")).toBe("Cost after the included credits: DeepSeek V4 Pro: $1.32 in, $3.96 out per 1M tokens");
    expect(screen.getByText(/Once you allow it, Arc may use it without asking/)).toBeInTheDocument();
  });

  it("follows the switch, and names the account that covers a use", async () => {
    card({ change: change({ offKinds: ["pdf-reading"], coveredBy: { chat: ["anthropic:max"], "image-description": ["anthropic:max"] } }) });
    fireEvent.click(planSwitch());
    expect(await screen.findByText("Only when you pick it. Family plan covers Chat automatically.")).toBeInTheDocument();
    expect(row("chat")).toHaveTextContent("Pay per use");
    expect(row("pdf-reading")).toHaveTextContent("Used automatically.");
    expect(seen("[data-account-place-costs]")).toBe("Typical cost: DeepSeek V4 Pro: $1.32 in, $3.96 out per 1M tokens");
    expect(screen.getByRole("button", { name: "Allow" })).toBeInTheDocument();
  });

  it("never shows an account's id when it cannot name it", async () => {
    gateway.request.mockImplementation(async () => ({ ok: false, error: { message: "no" } }));
    card({ change: change({ offKinds: [], coveredBy: COVERED }) });
    fireEvent.click(planSwitch());
    expect(await screen.findByText("Only when you pick it. A plan you have covers Chat automatically.")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("anthropic:max");
  });
});

describe("what the buttons send", () => {
  it("Allow sends yes, and the line says what Arc now does", async () => {
    card();
    press("Allow");
    await waitFor(() => expect(resolved()).toEqual([{ id: "req-1", decision: "approve", accountPlan: true }]));
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Approved, on a fixture plan: Arc uses the account Ollama Cloud by itself for chat, describing images and reading PDFs",
    );
  });

  it("Allow sends no, naming only the uses that go on", async () => {
    card({ change: change({ offKinds: ["pdf-reading"], coveredBy: { chat: ["anthropic:max"] } }) });
    fireEvent.click(planSwitch());
    press("Allow");
    await waitFor(() => expect(resolved()).toEqual([{ id: "req-1", decision: "approve", accountPlan: false }]));
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Approved, no fixture plan: Arc uses the account Ollama Cloud by itself for reading PDFs",
    );
  });

  it("says Save when no use would go on, and never claims Arc uses it", async () => {
    card({ change: change({ offKinds: [], coveredBy: COVERED }) });
    fireEvent.click(planSwitch());
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    expect(screen.getByText(/Arc won't use this account by itself/)).toBeInTheDocument();
    press("Save");
    await waitFor(() => expect(resolved()).toEqual([{ id: "req-1", decision: "approve", accountPlan: false }]));
    expect(await screen.findByRole("status")).toHaveTextContent("Saved, no fixture plan: Ollama Cloud is used only when you pick it");
  });

  it("Not now sends no answer about the plan", async () => {
    card();
    fireEvent.click(planSwitch());
    press("Not now");
    await waitFor(() => expect(resolved()).toEqual([{ id: "req-1", decision: "deny" }]));
    expect(await screen.findByRole("status")).toHaveTextContent("No: let Arc use the account Ollama Cloud by itself");
  });
});

describe("beside the free trial", () => {
  const ENDS = "Allowing this ends your Player One free trial.";

  it("says that allowing it ends the trial, only while Chat would go on", () => {
    card({ change: { ...change({ offKinds: ["pdf-reading"] }), endsTrial: true } });
    expect(screen.getByText(ENDS)).toBeInTheDocument();
    fireEvent.click(planSwitch());
    expect(screen.queryByText(ENDS)).toBeNull();
  });

  it("says it on a card that asks nothing about a plan too, and not where the runtime doesn't", () => {
    card({ change: { ...change(null), endsTrial: true } });
    expect(screen.getByText(ENDS)).toBeInTheDocument();
    cleanup();
    card({ change: change(null) });
    expect(screen.queryByText(ENDS)).toBeNull();
  });
});

describe("the settled card", () => {
  it("goes by the answer on the entry, in the page's words where the provider has none", () => {
    card({ event: "approved", accountPlan: false, change: change({ offKinds: ["pdf-reading"], words: undefined }) });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Approved, not on a plan: Arc uses the account Ollama Cloud by itself for reading PDFs",
    );
  });
});

describe("a card that does not ask", () => {
  it("draws no switch and sends no answer", async () => {
    card({ change: change(null) });
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getByText(/bills for this/)).toBeInTheDocument();
    press("Allow");
    await waitFor(() => expect(resolved()).toEqual([{ id: "req-1", decision: "approve" }]));
  });
});

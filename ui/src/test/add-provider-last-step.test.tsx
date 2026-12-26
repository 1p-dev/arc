/** @vitest-environment jsdom */

/**
 * The last step of adding a provider (routing experience, section 05, frame
 * 2). It shows what the account will be used for, each kind with its switch
 * set by the default the runtime proposes, and writes nothing until the
 * operator presses "Use automatically", which it always reads: the
 * runtime holds every use that can bill off until `providers.confirmPlaces`.
 */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { AddProviderLastStep } from "@/components/settings/used-for/AddProviderLastStep";
import { lastStepBillingLine, lastStepNothingOn } from "@/components/settings/used-for/usedForWords";
import type { UsedForRow } from "@/gateway/accountUsedFor";

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

type Row = Record<string, unknown>;

const held = (kind: string, proposed: "routable" | "not_routable"): Row => ({
  kind,
  place: "not_routable",
  routable: false,
  phrase: "pay_per_use",
  canBill: true,
  proposed,
  ...(proposed === "routable" ? { held: true } : {}),
});

// Frame 2: an OpenAI key added beside a Claude and a ChatGPT subscription.
const KEY_ROWS = [
  held("chat", "not_routable"),
  held("image-generation", "not_routable"),
  held("transcription", "not_routable"),
  held("spoken-replies", "routable"),
  held("embedding", "routable"),
];

const SIGN_IN_ROWS: Row[] = [
  { kind: "chat", place: "routable", routable: true, phrase: "in_your_plan", canBill: false },
  { kind: "image-description", place: "routable", routable: true, phrase: "in_your_plan", canBill: false },
];

function fakeGateway(rows: Row[], confirm: { ok: boolean } = { ok: true }, answer: Row = {}) {
  const request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "providers.usedFor") {
      return { ok: true, payload: { ok: true, profileId: params.profileId, stepOpen: rows.some((row) => row.held), rows, ...answer } };
    }
    if (method === "providers.confirmPlaces") {
      return confirm.ok
        ? { ok: true, payload: { ok: true, profileId: params.profileId, closed: true, rows: [] } }
        : { ok: false, error: { message: "The store is locked." } };
    }
    return { ok: false, error: { message: `unexpected ${method}` } };
  });
  return { request };
}

function renderStep(rows: Row[], name: string, confirm?: { ok: boolean }) {
  const gateway = fakeGateway(rows, confirm);
  const onFinished = vi.fn();
  render(
    <Dialog open>
      <DialogContent>
        <AddProviderLastStep gateway={gateway} profileId="openai:default" accountName={name} onFinished={onFinished} />
      </DialogContent>
    </Dialog>,
  );
  const writes = () => gateway.request.mock.calls.filter(([method]) => method !== "providers.usedFor");
  return { gateway, onFinished, writes };
}

const switchFor = (label: string) => screen.getByRole("switch", { name: new RegExp(`^${label}:`) });

describe("the last step for a key added beside two subscriptions", () => {
  it("shows a row for each kind it serves, with the default's switches, and says above the buttons how many will bill", async () => {
    const { writes } = renderStep(KEY_ROWS, "OpenAI API key");
    expect(await screen.findByText("OpenAI API key is connected")).toBeInTheDocument();
    expect([...document.querySelectorAll("[data-used-for-kind]")].map((row) => row.getAttribute("data-used-for-kind"))).toEqual([
      "chat",
      "image-generation",
      "transcription",
      "spoken-replies",
      "embedding",
    ]);
    expect(switchFor("Spoken replies")).toHaveAttribute("aria-checked", "true");
    expect(switchFor("Memory search")).toHaveAttribute("aria-checked", "true");
    expect(switchFor("Chat")).toHaveAttribute("aria-checked", "false");
    expect(screen.getAllByText("Pay per use")).toHaveLength(5);
    // The primary button says what it does; the count it used to carry is the line above the buttons.
    expect(screen.getByRole("button", { name: "Use automatically" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /will bill/ })).toBeNull();
    expect(screen.getByText("2 uses bill per use.")).toBeInTheDocument();
    // Nothing is written while the person decides.
    fireEvent.click(switchFor("Chat"));
    expect(screen.getByRole("button", { name: "Use automatically" })).toBeInTheDocument();
    expect(screen.getByText("3 uses bill per use.")).toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(writes()).toEqual([]);
  });

  it("Use automatically writes each kind where its switch stands, and closes the step", async () => {
    const { gateway, onFinished } = renderStep(KEY_ROWS, "OpenAI API key");
    fireEvent.click(await screen.findByRole("button", { name: "Use automatically" }));
    await waitFor(() => expect(onFinished).toHaveBeenCalled());
    expect(gateway.request).toHaveBeenCalledWith("providers.confirmPlaces", {
      profileId: "openai:default",
      places: [
        { kind: "chat", place: "not_routable" },
        { kind: "image-generation", place: "not_routable" },
        { kind: "transcription", place: "not_routable" },
        { kind: "spoken-replies", place: "routable" },
        { kind: "embedding", place: "routable" },
      ],
    });
  });

  it("the second button keeps every use that can bill for when it is picked", async () => {
    const { gateway, onFinished } = renderStep(KEY_ROWS, "OpenAI API key");
    fireEvent.click(await screen.findByRole("button", { name: "Use it only when I pick it" }));
    await waitFor(() => expect(onFinished).toHaveBeenCalled());
    const places = (gateway.request.mock.calls.find(([method]) => method === "providers.confirmPlaces")?.[1] as {
      places: Array<{ place: string }>;
    }).places;
    expect(places.every((entry) => entry.place === "not_routable")).toBe(true);
  });

  it("waits while every use is off, saying so, and only Use it only when I pick it acts; one use on and it acts again", async () => {
    const { gateway, onFinished } = renderStep(KEY_ROWS, "OpenAI API key");
    const automatic = await screen.findByRole("button", { name: "Use automatically" });
    expect(automatic).toBeEnabled();
    fireEvent.click(switchFor("Spoken replies"));
    expect(automatic).toBeEnabled();
    fireEvent.click(switchFor("Memory search"));
    // Nothing is switched on: the button would make nothing automatic, so it waits and the line says what to do.
    expect(automatic).toBeDisabled();
    expect(screen.getByText("Switch on a use first.")).toBeInTheDocument();
    expect(automatic).toHaveAccessibleDescription("Switch on a use first.");
    expect(screen.queryByText(/bills? per use\./)).toBeNull();
    expect(screen.getByRole("button", { name: "Use it only when I pick it" })).toBeEnabled();
    fireEvent.click(switchFor("Chat"));
    expect(automatic).toBeEnabled();
    expect(screen.getByText("1 use bills per use.")).toBeInTheDocument();
    expect(screen.queryByText("Switch on a use first.")).toBeNull();
    // With none on again, the other button still closes the step, writing every use that can bill as only when picked.
    fireEvent.click(switchFor("Chat"));
    fireEvent.click(screen.getByRole("button", { name: "Use it only when I pick it" }));
    await waitFor(() => expect(onFinished).toHaveBeenCalled());
    const places = (gateway.request.mock.calls.find(([method]) => method === "providers.confirmPlaces")?.[1] as {
      places: Array<{ place: string }>;
    }).places;
    expect(places.every((entry) => entry.place === "not_routable")).toBe(true);
  });

  it("keeps the step and says why when the runtime does not store it", async () => {
    const { onFinished } = renderStep(KEY_ROWS, "OpenAI API key", { ok: false });
    fireEvent.click(await screen.findByRole("button", { name: "Use automatically" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The store is locked.");
    expect(onFinished).not.toHaveBeenCalled();
  });
});

describe("the last step for a key added beside the free trial", () => {
  const TRIAL_ROWS = [{ ...held("chat", "routable"), endsTrial: true }, held("embedding", "routable")];
  const ENDS_TRIAL = /with Chat on ends your Player One free trial\./;

  it("says why Chat starts on, and that confirming with it on ends the trial", async () => {
    renderStep(TRIAL_ROWS, "OpenAI API key");
    const automatic = await screen.findByRole("button", { name: "Use automatically" });
    expect(switchFor("Chat")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText(/starts on only for Chat, in place of your free trial/)).toBeInTheDocument();
    expect(screen.getByText(ENDS_TRIAL)).toBeInTheDocument();
    expect(automatic).toHaveAccessibleDescription(ENDS_TRIAL);
    // With Chat off the trial stays, so nothing is said of it above the buttons.
    fireEvent.click(switchFor("Chat"));
    expect(screen.queryByText(ENDS_TRIAL)).toBeNull();
    expect(screen.getByText("1 use bills per use.")).toBeInTheDocument();
  });

  it("says nothing of a trial where there is none", async () => {
    renderStep(KEY_ROWS, "OpenAI API key");
    expect(await screen.findByText(/on only where nothing in your plans can do the job/)).toBeInTheDocument();
    fireEvent.click(switchFor("Chat"));
    expect(screen.queryByText(ENDS_TRIAL)).toBeNull();
  });
});

describe("the last step's title", () => {
  const NOT_CONFIRMED = "Arc hasn't confirmed yet that this key works. To check it, press Test in its window on Accounts & Pools.";
  const renderTitle = (answer: Row, keyJustAdded?: boolean) =>
    render(
      <Dialog open>
        <DialogContent>
          <AddProviderLastStep
            gateway={fakeGateway(KEY_ROWS, { ok: true }, answer)}
            profileId="openai:default"
            accountName="OpenAI"
            keyJustAdded={keyJustAdded}
            onFinished={vi.fn()}
          />
        </DialogContent>
      </Dialog>,
    );

  it("says a key nothing checked is added, and how to check it", async () => {
    renderTitle({ keyUnchecked: true }, true);
    // The name alone until the answer is here: neither word is known to be true yet.
    expect(screen.getByRole("heading")).toHaveTextContent(/^OpenAI$/);
    expect(await screen.findByText("OpenAI is added")).toBeInTheDocument();
    expect(screen.getByText(NOT_CONFIRMED)).toBeInTheDocument();
    expect(screen.queryByText(/is connected/)).toBeNull();
  });

  it("leaves the second sentence out when the step is opened again later", async () => {
    renderTitle({ keyUnchecked: true });
    expect(await screen.findByText("OpenAI is added")).toBeInTheDocument();
    expect(screen.queryByText(NOT_CONFIRMED)).toBeNull();
  });

  it("says a key its provider checked is connected", async () => {
    renderTitle({}, true);
    expect(await screen.findByText("OpenAI is connected")).toBeInTheDocument();
    expect(screen.queryByText(NOT_CONFIRMED)).toBeNull();
  });
});

describe("the last step for a sign-in", () => {
  it("has the same rows, all in the plan, and one button that reads Use automatically as every last step's does", async () => {
    const { gateway, onFinished } = renderStep(SIGN_IN_ROWS, "ChatGPT");
    expect(await screen.findByText("ChatGPT is connected")).toBeInTheDocument();
    expect(screen.getAllByText("In your plan")).toHaveLength(2);
    const footer = screen.getByRole("button", { name: "Use automatically" }).parentElement as HTMLElement;
    expect(within(footer).getAllByRole("button")).toHaveLength(1);
    expect(screen.queryByText(/bills? per use|can cost extra/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Use automatically" }));
    await waitFor(() => expect(onFinished).toHaveBeenCalled());
    expect(gateway.request).toHaveBeenCalledWith("providers.confirmPlaces", {
      profileId: "openai:default",
      places: [
        { kind: "chat", place: "routable" },
        { kind: "image-description", place: "routable" },
      ],
    });
  });
});

describe("the line above the buttons", () => {
  it("is the one place to say it when every use is off: nothing to count", () => {
    const key = [row("chat", "pay_per_use", true), row("embedding", "pay_per_use", true)];
    expect(lastStepNothingOn(key, { chat: false, embedding: false })).toBe(true);
    expect(lastStepNothingOn(key, { chat: false, embedding: true })).toBe(false);
    expect(lastStepNothingOn([], {})).toBe(false);
  });

  const row = (kind: UsedForRow["kind"], phrase: UsedForRow["phrase"], canBill: boolean): UsedForRow => ({
    kind,
    place: "not_routable",
    routable: false,
    phrase,
    canBill,
  });

  it("counts the uses on that can bill, and says a plan's extra as such", () => {
    const key = [row("chat", "pay_per_use", true), row("embedding", "pay_per_use", true)];
    expect(lastStepBillingLine(key, { chat: true, embedding: false })).toBe("1 use bills per use.");
    expect(lastStepBillingLine(key, { chat: true, embedding: true })).toBe("2 uses bill per use.");
    const rows = [row("chat", "plan_can_cost_extra", true), row("pdf-reading", "in_your_plan", false)];
    expect(lastStepBillingLine(rows, { chat: true, "pdf-reading": true })).toBe("1 use can cost extra.");
    expect(lastStepBillingLine(rows, { chat: false, "pdf-reading": true })).toBeUndefined();
  });
});

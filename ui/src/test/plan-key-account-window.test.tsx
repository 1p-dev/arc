/** @vitest-environment jsdom */

/**
 * A key that is on for its coding plan's models only: the account window shows Chat switched on and in the plan, says
 * what still waits, and lets the person switch it off without a billing question.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ status: "connected", request }) }));

import { billingLines } from "@/components/provider-detail/billing-lines";
import { UsedForSection } from "@/components/provider-detail/UsedForSection";
import { enqueueUsedForWrites, type QueuedUsedForWrite } from "@/components/provider-detail/usedForSaveQueue";
import { planInUseWords, usedForNote } from "@/components/settings/used-for/usedForWords";
import { parseUsedFor, usedByItself, type UsedForAnswer } from "@/gateway/accountUsedFor";

const WIRE = {
  profileId: "volcengine:default",
  stepOpen: false,
  rows: [
    {
      kind: "chat",
      place: "not_routable",
      routable: false,
      phrase: "pay_per_use",
      canBill: true,
      why: "needs_ok",
      planInUse: { provider: "volcengine-plan", label: "Volcengine Coding Plan" },
    },
    { kind: "image-generation", place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true, why: "needs_ok" },
  ],
};
const answerOf = (wire: unknown): UsedForAnswer => {
  const answer = parseUsedFor(wire);
  if (!answer) throw new Error("the fixture is not an answer");
  return answer;
};

afterEach(cleanup);

describe("a key on for its plan's models only", () => {
  it("shows Chat on and in the plan, says what waits, and switches off without asking", async () => {
    const onSwitch = vi.fn(async () => {});
    render(
      <UsedForSection
        answer={answerOf(WIRE)}
        accountName="Volcengine key"
        biller="Volcengine"
        nameOf={() => undefined}
        onSwitch={onSwitch}
      />,
    );
    const chat = screen.getByRole("switch", { name: /^Chat:/ });
    expect(chat).toBeChecked();
    expect(screen.getByText(planInUseWords("Volcengine Coding Plan", "chat"))).toBeInTheDocument();
    expect(screen.getByText("In your plan")).toBeInTheDocument();
    // The use the plan does not serve still waits, and still says how it bills.
    expect(screen.getByRole("switch", { name: /^Making images:/ })).not.toBeChecked();
    expect(screen.getByText("Pay per use")).toBeInTheDocument();

    fireEvent.click(chat);
    await waitFor(() => expect(onSwitch).toHaveBeenCalledWith("chat", "not_routable", undefined));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("says how to allow the key's other models", () => {
    expect(planInUseWords("Volcengine Coding Plan", "chat")).toMatch(/To allow them, switch Chat off and on again\.$/);
  });

  // A key stored as the plan's own: the row cannot bill, so its per-use models are asked about apart.
  const planCardWire = (over: Record<string, unknown>) => ({
    profileId: "volcengine-plan:default",
    stepOpen: false,
    rows: [
      {
        kind: "chat",
        place: "not_routable",
        routable: false,
        phrase: "in_your_plan",
        canBill: false,
        why: "placed_off",
        perUseAsk: { plan: "Volcengine Coding Plan" },
        ...over,
      },
    ],
  });
  const renderPlanCard = (onSwitch = vi.fn(async () => {})) => {
    request.mockResolvedValue({ ok: true, payload: planCardWire({}) });
    render(
      <UsedForSection
        answer={answerOf(planCardWire({}))}
        accountName="Plan key"
        biller="Volcengine Coding Plan"
        nameOf={() => undefined}
        onSwitch={onSwitch}
      />,
    );
    fireEvent.click(screen.getByRole("switch", { name: /^Chat:/ }));
    return onSwitch;
  };

  it("a plan's own key asks about its per-use models, and a yes is sent as one to per-use billing, once", async () => {
    const onSwitch = renderPlanCard();
    expect(onSwitch).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Allow per-use models" }));
    await waitFor(() => expect(onSwitch).toHaveBeenCalledWith("chat", "routable", "pay_per_use"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onSwitch).toHaveBeenCalledTimes(1);
  });

  it("a No there switches the plan on and says yes to nothing that bills", async () => {
    const onSwitch = renderPlanCard();
    fireEvent.click(await screen.findByRole("button", { name: "Plan models only" }));
    await waitFor(() => expect(onSwitch).toHaveBeenCalledWith("chat", "routable", "not_asked"));
    expect(onSwitch).toHaveBeenCalledTimes(1);
  });

  /** A write that stays in flight until it is let go, then every later one saves at once. */
  const heldFirst = () => {
    let release = () => {};
    const first = new Promise<void>((resolve) => (release = resolve));
    const onSwitch = vi.fn(async () => {});
    onSwitch.mockImplementationOnce(() => first);
    return { onSwitch, release: () => release() };
  };

  it.each([
    { first: "Allow per-use models", last: "Plan models only", sent: "pay_per_use", kept: "not_asked" },
    { first: "Plan models only", last: "Allow per-use models", sent: "not_asked", kept: "pay_per_use" },
  ])("the last answer holds while the first still saves: $first, off, $last", async ({ first, last, sent, kept }) => {
    const { onSwitch, release } = heldFirst();
    renderPlanCard(onSwitch);
    fireEvent.click(await screen.findByRole("button", { name: first }));
    await waitFor(() => expect(onSwitch).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole("switch", { name: /^Chat:/ }));
    fireEvent.click(await screen.findByRole("switch", { name: /^Chat:/ }));
    fireEvent.click(await screen.findByRole("button", { name: last }));
    expect(onSwitch).toHaveBeenCalledTimes(1);

    release();
    await waitFor(() => expect(onSwitch).toHaveBeenCalledTimes(3));
    expect(onSwitch.mock.calls).toEqual([
      ["chat", "routable", sent],
      ["chat", "not_routable", undefined],
      ["chat", "routable", kept],
    ]);
  });

  it("the same answer again while it saves sends nothing more", async () => {
    const { onSwitch, release } = heldFirst();
    renderPlanCard(onSwitch);
    fireEvent.click(await screen.findByRole("button", { name: "Plan models only" }));
    await waitFor(() => expect(onSwitch).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole("switch", { name: /^Chat:/ }));
    fireEvent.click(await screen.findByRole("switch", { name: /^Chat:/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Plan models only" }));
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onSwitch).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: "holds a per-use yes: the off goes first", serverRoutable: false, chatWrites: ["not_routable", "routable"] },
    { name: "is on for the plan only: nothing is sent", serverRoutable: true, chatWrites: [] },
  ])("plan models only behind another kind's save, when the runtime $name", async ({ serverRoutable, chatWrites }) => {
    const { onSwitch, release } = heldFirst();
    const write = (over: Partial<QueuedUsedForWrite>): QueuedUsedForWrite => ({
      kind: "chat",
      place: "routable",
      onSwitch,
      ...over,
    });
    enqueueUsedForWrites("volcengine-plan:queued", [write({ kind: "pdf-reading", place: "not_routable" })]);
    enqueueUsedForWrites("volcengine-plan:queued", [write({ place: "not_routable" })]);
    enqueueUsedForWrites("volcengine-plan:queued", [write({ shown: "not_asked", serverRoutable, saysWhichModels: true })]);
    release();
    await waitFor(() => expect(onSwitch).toHaveBeenCalledTimes(1 + chatWrites.length));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const sent = onSwitch.mock.calls as unknown as Array<[string, string]>;
    expect(sent.filter(([kind]) => kind === "chat").map(([, place]) => place)).toEqual(chatWrites);
  });

  it("the billing section splits the plan's use from the one that bills", () => {
    expect(billingLines(answerOf(WIRE).rows)).toEqual([
      { phrase: "in_your_plan", kinds: ["Chat"] },
      { phrase: "pay_per_use", kinds: ["Making images"] },
    ]);
  });

  it("reads a plan the wire does not name whole as no plan, so the row waits as before", () => {
    const [row] = answerOf({ ...WIRE, rows: [{ ...WIRE.rows[0], planInUse: { provider: "volcengine-plan" } }] }).rows;
    expect(row).not.toHaveProperty("planInUse");
    expect(usedByItself(row)).toBe(false);
    expect(usedForNote(row, false, () => undefined)).toMatch(/^Needs your OK/);
  });
});

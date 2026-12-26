/** @vitest-environment jsdom */

/**
 * The plan question in an account's window: asked for an account an agent
 * connected, and opened again by "Change" in Billing. Each test names the exact
 * places and answer that are sent, since a use left out has no yes at how it
 * bills with the new answer.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { gateway } = vi.hoisted(() => ({ gateway: { status: "connected", request: vi.fn(), on: vi.fn(() => () => {}) } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/jobsApi", () => ({
  invalidateProviderUsage: vi.fn(),
  useProviderUsage: () => ({ data: { updatedAt: 1, providers: [] }, loading: false, refreshing: false, error: null, refetch: vi.fn() }),
}));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));

import { ProviderDetailModal } from "@/components/ProviderDetailModal";
import { AUTOMATIC_ENDS_TRIAL, CHAT_ON_ENDS_TRIAL, HARNESSES_FOLLOW_CHAT, USED_FOR_WORDS } from "@/components/settings/used-for/usedForWords";
import { parseUsedFor, type UsedForAnswer } from "@/gateway/accountUsedFor";

const ID = "cloud-ollama:default";
const KINDS = ["chat", "image-description", "pdf-reading"] as const;
type Kind = (typeof KINDS)[number];
const LABELS: Record<Kind, string> = { chat: "Chat", "image-description": "Describing images", "pdf-reading": "Reading PDFs" };
const WORDS = {
  label: "This account has a fixture plan",
  on: "The plan pays first.",
  off: "Each use is charged.",
  fact: "Fixture plan",
  answeredOn: "on a fixture plan",
  answeredOff: "no fixture plan",
};

const answerOf = (wire: Record<string, unknown>): UsedForAnswer => {
  const answer = parseUsedFor({ profileId: ID, stepOpen: false, ...wire });
  if (!answer) throw new Error("the fixture is not an answer");
  return answer;
};

/** An account an agent connected: every use waits, and the rows read as if it were on a plan. */
const asked = (question: Record<string, unknown> = {}) =>
  answerOf({
    stepOpen: true,
    rows: KINDS.map((kind) => ({ kind, place: "not_routable", routable: false, phrase: "in_your_plan", canBill: false, proposed: "routable" })),
    planQuestion: { on: "in_your_plan", off: "pay_per_use", onKinds: [...KINDS], offKinds: [...KINDS], words: WORDS, ...question },
  });

/** An account with a saved answer, and the uses that are on. */
const saved = (onPlan: boolean, on: readonly Kind[], answer: Record<string, unknown> = {}) =>
  answerOf({
    rows: KINDS.map((kind) => ({
      kind,
      place: on.includes(kind) ? "routable" : "not_routable",
      routable: on.includes(kind),
      phrase: onPlan ? "in_your_plan" : "pay_per_use",
      canBill: !onPlan,
    })),
    planAnswer: { onPlan, answered: true, on: "in_your_plan", off: "pay_per_use", words: WORDS, ...answer },
  });

const places = (on: readonly Kind[]) => KINDS.map((kind) => ({ kind, place: on.includes(kind) ? "routable" : "not_routable" }));

function open(answer: UsedForAnswer, onConfirmPlan = vi.fn(async () => {})) {
  const onSwitch = vi.fn(async () => {});
  render(
    <ProviderDetailModal
      open
      onOpenChange={() => {}}
      providerId="cloud-ollama"
      profileId={answer.profileId}
      title="Ollama Cloud"
      accountKind="subscription"
      usedFor={{
        answer,
        accountName: "Ollama Cloud",
        biller: "Ollama Cloud",
        nameOf: (id) => (id === "anthropic:max" ? "Claude" : undefined),
        onSwitch,
        onConfirmPlan,
      }}
    />,
  );
  return { onConfirmPlan, onSwitch };
}

const planSwitch = () => screen.getByRole("switch", { name: WORDS.label });
const use = (kind: Kind) => screen.getByRole("switch", { name: `${LABELS[kind]}: use Ollama Cloud automatically` });
const switchedOn = () => KINDS.filter((kind) => use(kind).getAttribute("aria-checked") === "true");
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const line = () => document.querySelector("[data-plan-uses-line]")?.textContent;
const row = (kind: Kind) => document.querySelector(`[data-used-for-kind="${kind}"]`) as HTMLElement;
const billing = () => document.querySelector("[data-provider-billing]") as HTMLElement | null;
const change = () => press("Change “Fixture plan” for Ollama Cloud");

afterEach(cleanup);

describe("an account nobody has answered for", () => {
  it("asks above the uses, says nothing of how it bills elsewhere, and saves no switch by itself", () => {
    const { onConfirmPlan, onSwitch } = open(asked());
    expect(planSwitch()).toBeChecked();
    expect(switchedOn()).toEqual([...KINDS]);
    expect(within(row("chat")).getByText("Starts when you press “Use automatically”.")).toBeInTheDocument();
    expect(screen.getByText("Arc doesn't use this account by itself yet. Choose what it may be used for.")).toBeInTheDocument();
    expect(billing()).toBeNull();
    expect(document.querySelector("[data-account-kind]")).toBeNull();
    fireEvent.click(use("chat"));
    fireEvent.click(planSwitch());
    expect(onConfirmPlan).not.toHaveBeenCalled();
    expect(onSwitch).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it("sends the uses and yes with “Use automatically”", async () => {
    const { onConfirmPlan } = open(asked());
    expect(line()).toBe("");
    press("Use automatically");
    await waitFor(() => expect(onConfirmPlan).toHaveBeenCalledWith(places(KINDS), { accountPlan: true }));
  });

  it("counts what bills and sends no without a plan", async () => {
    const { onConfirmPlan } = open(asked());
    fireEvent.click(planSwitch());
    expect(line()).toBe("3 uses bill per use.");
    expect(within(row("chat")).getByText("Pay per use")).toBeInTheDocument();
    expect(within(row("chat")).getByText(HARNESSES_FOLLOW_CHAT)).toBeInTheDocument();
    fireEvent.click(use("chat"));
    fireEvent.click(use("pdf-reading"));
    expect(line()).toBe("1 use bills per use.");
    press("Use automatically");
    await waitFor(() => expect(onConfirmPlan).toHaveBeenCalledWith(places(["image-description"]), { accountPlan: false }));
  });

  it.each([true, false])("sends every use off with “Use it only when I pick it”, on a plan: %s", async (onPlan) => {
    const { onConfirmPlan } = open(asked());
    if (!onPlan) fireEvent.click(planSwitch());
    press("Use it only when I pick it");
    await waitFor(() => expect(onConfirmPlan).toHaveBeenCalledWith(places([]), { accountPlan: onPlan }));
  });

  it("can save no with every use covered by another plan", async () => {
    const coveredBy = Object.fromEntries(KINDS.map((kind) => [kind, ["anthropic:max"]]));
    const { onConfirmPlan } = open(asked({ offKinds: [], coveredBy }));
    fireEvent.click(planSwitch());
    expect(switchedOn()).toEqual([]);
    expect(within(row("chat")).getByText("Only when you pick it. Claude covers Chat automatically.")).toBeInTheDocument();
    expect(line()).toBe("Switch on a use first.");
    expect(screen.getByRole("button", { name: "Use automatically" })).toBeDisabled();
    press("Use it only when I pick it");
    await waitFor(() => expect(onConfirmPlan).toHaveBeenCalledWith(places([]), { accountPlan: false }));
  });

  it("keeps a use switched off by hand off while the plan switch goes there and back, and sends it off", async () => {
    const { onConfirmPlan } = open(asked());
    fireEvent.click(use("pdf-reading"));
    fireEvent.click(planSwitch());
    fireEvent.click(planSwitch());
    expect(switchedOn()).toEqual(["chat", "image-description"]);
    press("Use automatically");
    await waitFor(() => expect(onConfirmPlan).toHaveBeenCalledWith(places(["chat", "image-description"]), { accountPlan: true }));
  });

  it("shows why nothing was saved, and can be pressed again", async () => {
    const refusal = "Arc couldn't update the coding harnesses' account lists.";
    open(asked(), vi.fn(async () => Promise.reject(new Error(refusal))));
    press("Use automatically");
    expect(await screen.findByRole("alert")).toHaveTextContent(refusal);
    expect(screen.getByRole("button", { name: "Use automatically" })).toBeEnabled();
  });
});

describe("the saved answer in Billing", () => {
  it("says it in the provider's words, with what the plan means for the bill", () => {
    open(saved(true, KINDS));
    expect(billing()).toHaveTextContent("Fixture planYes");
    expect(billing()).toHaveTextContent("The plan pays first.");
    expect(billing()).not.toHaveTextContent("A subscription serves it inside the plan.");
    expect(screen.queryByText(HARNESSES_FOLLOW_CHAT)).toBeNull();
  });

  it("says when nobody ever answered, and can be changed there too", () => {
    open(saved(true, KINDS, { answered: false }));
    expect(billing()).toHaveTextContent("Not answered, Arc assumes Yes");
    change();
    expect(planSwitch()).toBeChecked();
  });

  it("says under Chat what its switch means for coding harnesses, while the answer is no", () => {
    open(saved(false, ["chat"]));
    expect(billing()).toHaveTextContent("Fixture planNo");
    expect(within(row("chat")).getByText(HARNESSES_FOLLOW_CHAT)).toBeInTheDocument();
    expect(within(row("pdf-reading")).queryByText(HARNESSES_FOLLOW_CHAT)).toBeNull();
  });

  it("claims at the head of the uses only what is true of every account", () => {
    open(saved(true, KINDS));
    expect(screen.getByText("Arc picks this account by itself for the uses switched on.")).toBeInTheDocument();
    expect(screen.queryByText(/You can still pick it for anything/)).toBeNull();
  });

  it("is as before for an account whose provider asks no such question", () => {
    const { planAnswer: _gone, ...plain } = saved(false, ["chat"]);
    open(plain);
    expect(screen.queryByText("Fixture plan")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Change/ })).toBeNull();
    expect(screen.queryByText(HARNESSES_FOLLOW_CHAT)).toBeNull();
    expect(document.querySelector("[data-plan-uses]")).toBeNull();
  });
});

describe("beside the free trial", () => {
  /** Connected by an agent during the trial: the last step is closed, and Chat was left off. */
  const chatLeftOff = (over: Record<string, unknown> = {}) =>
    answerOf({
      stepOpen: false,
      chatEndsTrial: true,
      rows: [
        { kind: "chat", place: "not_routable", routable: false, phrase: "in_your_plan", canBill: false, why: "placed_off" },
        { kind: "pdf-reading", place: "routable", routable: true, phrase: "in_your_plan", canBill: false },
      ],
      ...over,
    });

  it("says above the uses what switching Chat on ends, with the last step closed, until it is switched on", async () => {
    // An account of its own: the save below never finishes, and its queue outlives the test.
    open(chatLeftOff({ profileId: "cloud-ollama:trial" }));
    const note = screen.getByText(CHAT_ON_ENDS_TRIAL);
    expect(note.compareDocumentPosition(row("chat")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    gateway.request.mockReturnValue(new Promise(() => {}));
    fireEvent.click(use("chat"));
    await waitFor(() => expect(screen.queryByText(CHAT_ON_ENDS_TRIAL)).toBeNull());
  });

  it("goes by the switch, not the row: a key on for its plan's models shows Chat on", () => {
    open(
      chatLeftOff({
        rows: [
          {
            kind: "chat",
            place: "not_routable",
            routable: false,
            phrase: "pay_per_use",
            canBill: true,
            planInUse: { provider: "fixture-plan", label: "Fixture Coding Plan" },
          },
        ],
      }),
    );
    expect(use("chat")).toBeChecked();
    expect(screen.queryByText(CHAT_ON_ENDS_TRIAL)).toBeNull();
  });

  it("says nothing where the runtime doesn't", () => {
    open(chatLeftOff({ chatEndsTrial: undefined }));
    expect(screen.queryByText(CHAT_ON_ENDS_TRIAL)).toBeNull();
  });

  it("beside the plan question, says it of the button alone, while Chat is on", () => {
    open({ ...asked(), chatEndsTrial: true });
    expect(line()).toBe(AUTOMATIC_ENDS_TRIAL);
    expect(screen.queryByText(CHAT_ON_ENDS_TRIAL)).toBeNull();
    fireEvent.click(use("chat"));
    expect(line()).toBe("");
    expect(screen.queryByText(CHAT_ON_ENDS_TRIAL)).toBeNull();
  });
});

describe("changing the saved answer", () => {
  it("opens with the answer and the uses as they stand, in the window's ordinary words", () => {
    const { onConfirmPlan } = open(saved(true, ["chat"]));
    change();
    expect(planSwitch()).toBeChecked();
    expect(planSwitch()).toHaveFocus();
    expect(switchedOn()).toEqual(["chat"]);
    expect(within(row("chat")).getByText("Used automatically.")).toBeInTheDocument();
    expect(screen.queryByText(/Starts when you press/)).toBeNull();
    expect(screen.queryByText(/doesn't use this account by itself yet/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Change/ })).toBeNull();
    expect(onConfirmPlan).not.toHaveBeenCalled();
  });

  it("keeps saying that a use's models are switched off, whatever the plan switch shows", () => {
    const answer = saved(true, KINDS);
    const rows = answer.rows.map((entry) => (entry.kind === "pdf-reading" ? { ...entry, modelsOff: true as const } : entry));
    open({ ...answer, rows });
    change();
    expect(within(row("pdf-reading")).getByText(USED_FOR_WORDS.modelsOff)).toBeInTheDocument();
    fireEvent.click(planSwitch());
    expect(within(row("pdf-reading")).getByText(USED_FOR_WORDS.modelsOff)).toBeInTheDocument();
    expect(within(row("chat")).getByText("Used automatically.")).toBeInTheDocument();
  });

  it("changes nothing with Cancel", () => {
    const { onConfirmPlan, onSwitch } = open(saved(true, KINDS));
    change();
    fireEvent.click(planSwitch());
    fireEvent.click(use("chat"));
    press("Cancel");
    expect(document.querySelector("[data-plan-uses]")).toBeNull();
    expect(switchedOn()).toEqual([...KINDS]);
    expect(billing()).toHaveTextContent("Fixture planYes");
    expect(onConfirmPlan).not.toHaveBeenCalled();
    expect(onSwitch).not.toHaveBeenCalled();
    // Opened again, it starts from the saved answer, not from what was dropped.
    change();
    expect(planSwitch()).toBeChecked();
    expect(switchedOn()).toEqual([...KINDS]);
  });

  it("to no: a covered use goes off, the others stay and are sent as a new yes, and none goes on", async () => {
    const { onConfirmPlan } = open(saved(true, ["chat", "image-description"], { coveredBy: { chat: ["anthropic:max"] } }));
    change();
    fireEvent.click(planSwitch());
    expect(switchedOn()).toEqual(["image-description"]);
    expect(line()).toBe("1 use bills per use.");
    expect(within(row("image-description")).getByText("Pay per use")).toBeInTheDocument();
    press("Use automatically");
    await waitFor(() =>
      expect(onConfirmPlan).toHaveBeenCalledWith(places(["image-description"]), { accountPlan: false, accountPlanWas: true }),
    );
    await waitFor(() => expect(document.querySelector("[data-plan-uses]")).toBeNull());
  });

  it("to yes: every use stays as it is, and one that is off is sent off", async () => {
    const { onConfirmPlan } = open(saved(false, ["pdf-reading"]));
    change();
    fireEvent.click(planSwitch());
    expect(switchedOn()).toEqual(["pdf-reading"]);
    expect(line()).toBe("");
    press("Use automatically");
    await waitFor(() => expect(onConfirmPlan).toHaveBeenCalledWith(places(["pdf-reading"]), { accountPlan: true, accountPlanWas: false }));
  });

  it("back at the saved answer: as when it was opened, except a use switched off by hand", async () => {
    const { onConfirmPlan } = open(saved(true, KINDS, { coveredBy: { chat: ["anthropic:max"] } }));
    change();
    fireEvent.click(use("pdf-reading"));
    fireEvent.click(planSwitch());
    fireEvent.click(planSwitch());
    expect(switchedOn()).toEqual(["chat", "image-description"]);
    press("Use automatically");
    await waitFor(() =>
      expect(onConfirmPlan).toHaveBeenCalledWith(places(["chat", "image-description"]), { accountPlan: true, accountPlanWas: true }),
    );
  });

  it("switches every use off with “Use it only when I pick it”", async () => {
    const { onConfirmPlan } = open(saved(true, KINDS));
    change();
    fireEvent.click(planSwitch());
    press("Use it only when I pick it");
    await waitFor(() => expect(onConfirmPlan).toHaveBeenCalledWith(places([]), { accountPlan: false, accountPlanWas: true }));
  });

  it("stays open with the reason when the saved answer changed meanwhile", async () => {
    const refusal = "The saved answer about this account's plan changed since this page showed it. Reload the page. Nothing was changed.";
    open(saved(true, KINDS), vi.fn(async () => Promise.reject(new Error(refusal))));
    change();
    press("Use automatically");
    expect(await screen.findByRole("alert")).toHaveTextContent(refusal);
    expect(document.querySelector("[data-plan-uses]")).not.toBeNull();
  });
});

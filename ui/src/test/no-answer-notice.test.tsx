/** @vitest-environment jsdom */

// The card in the chat when no account could answer: what a person sees and presses. Invented accounts and models.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: {
      status: "disconnected",
      request,
      on: vi.fn(() => vi.fn()),
      onStatus: vi.fn(() => vi.fn()),
    },
    methods: ["chat.answerFailed"] as string[],
    pick: vi.fn(),
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: state.gateway.status }),
  useFeatures: () => ({ methods: state.methods, events: [] }),
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [],
  useConnectedModels: () => ({ models: [] }),
}));
vi.mock("@/contexts/ChatModelContext", () => ({
  useChatModelOptional: () => ({}),
  useChatModelSendRef: () => ({ current: vi.fn() }),
  useChatModelSessionKeyRef: () => ({ current: null }),
}));
vi.mock("@/lib/selectModelEvent", () => ({ requestModelSelection: state.pick }));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";
import { CardActionSessionContext, WaitingCardContext } from "@/components/assistant-ui/thread/contexts";

const OLD_ADVICE = "Wait for ChatGPT to reset, or pick it with /model openai/sample-1@openai:spare.";
const older = {
  reason: "rate_limit",
  provider: "openai-codex",
  title: "ChatGPT usage limit reached",
  message: OLD_ADVICE,
  action: { label: "Review providers", path: "/admin/accounts" },
  attempts: [{ provider: "openai-codex", model: "sample-1", error: "the raw error", reason: "rate_limit" }],
  availableProviders: [{ provider: "anthropic", label: "Claude" }],
};
const noAnswer = {
  model: { ref: "openai-codex/sample-1", name: "Sample One" },
  accounts: [
    { name: "Work", provider: "OpenAI", product: "ChatGPT", reason: "usage_limit", limit: "weekly", profileId: "a" },
    { name: "Personal", provider: "OpenAI", product: "ChatGPT", reason: "model_not_offered", profileId: "b" },
  ],
  use: { ref: "openai-codex/sample-2", name: "Sample Two", account: "Personal", bill: "cannot_bill" },
  mayHaveActed: false,
  ownMessage: true,
};

// A press is remembered by its entry, so every card here is one of its own.
const ACCEPTED = {
  ok: true,
  payload: { status: "accepted", pressed: { choice: "use", name: "Sample Two", account: "Personal", runId: "run-1" } },
};
let entries = 0;
function draw(
  modelFailure: unknown = { ...older, noAnswer },
  entryId = `entry-${++entries}`,
  chat: string | null = "agent:main:chat",
) {
  const tree = (failure: unknown, waits: boolean) => (
    <MemoryRouter>
      <CardActionSessionContext.Provider value={chat}>
        <WaitingCardContext.Provider value={waits ? entryId : null}>
          <SystemNoticeCard
            system={{ type: "rate-limit", severity: "warn", data: { modelFailure: failure } }}
            text={`⚠️ ChatGPT usage limit reached. ${OLD_ADVICE}`}
            entryId={entryId}
          />
        </WaitingCardContext.Provider>
      </CardActionSessionContext.Provider>
    </MemoryRouter>
  );
  const view = render(tree(modelFailure, true));
  /** The same card as the chat brings it again: with another press on it, or with something newer below it. */
  const again = (pressed: unknown, waits = true) =>
    view.rerender(tree({ ...older, noAnswer: { ...noAnswer, pressed } }, waits));
  return { ...view, entryId, again };
}
const useButton = () => screen.queryByRole("button", { name: "Use Sample Two" });

beforeEach(() => {
  state.request.mockReset();
  state.methods = ["chat.answerFailed"];
});
afterEach(cleanup);

describe("the card of a turn no account could answer", () => {
  it("shows both accounts' reasons and one step, without the old advice", () => {
    const { container } = draw();

    expect(screen.getByText("Sample One can't answer right now")).toBeInTheDocument();
    expect(container).toHaveTextContent("Work: weekly limit reached.");
    expect(container).toHaveTextContent("Personal: OpenAI doesn't offer this model on this account.");
    expect(useButton()).toBeEnabled();
    for (const gone of [/Arc is working/, /Arc Routing/, /Switch model:/, /\/model /, /model chain/]) {
      expect(screen.queryByText(gone)).toBeNull();
    }
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it("sends the card's id and the choice, once for a double press, and then says what happened", async () => {
    let answer: (value: unknown) => void = () => {};
    state.request.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { entryId } = draw();

    fireEvent.click(useButton()!);
    fireEvent.click(useButton()!);

    expect(state.request.mock.calls).toEqual([
      ["chat.answerFailed", { sessionKey: "agent:main:chat", entryId, choice: "use" }],
    ]);
    expect(useButton()).toBeDisabled();
    await act(async () => answer(ACCEPTED));
    expect(screen.getByText("This chat now uses Sample Two")).toBeInTheDocument();
    expect(useButton()).toBeNull();
  });

  it("waits for a press that was on its way when the card is drawn anew", async () => {
    let answer: (value: unknown) => void = () => {};
    state.request.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const first = draw();
    fireEvent.click(useButton()!);
    first.unmount();

    draw(undefined, first.entryId);
    expect(useButton()).toBeDisabled();
    fireEvent.click(useButton()!);
    expect(state.request).toHaveBeenCalledTimes(1);
    await act(async () => answer(ACCEPTED));
    expect(screen.getByText("This chat now uses Sample Two")).toBeInTheDocument();
  });

  it("says what the runtime did, also when another window had pressed something else first", async () => {
    state.request.mockResolvedValue({ ok: true, payload: { pressed: { choice: "again", account: "Work" } } });
    draw();

    await act(async () => void fireEvent.click(useButton()!));

    expect(screen.getByText("Your message was sent again")).toBeInTheDocument();
    expect(screen.queryByText(/This chat now uses/)).toBeNull();
  });

  it("shows the runtime's refusal and can be pressed again", async () => {
    state.request.mockResolvedValue({ ok: false, error: { message: "Personal can't answer right now." } });
    draw();

    await act(async () => void fireEvent.click(useButton()!));

    expect(screen.getByRole("alert")).toHaveTextContent("Personal can't answer right now.");
    expect(useButton()).toBeEnabled();
  });

  it("shows a press made in another window", () => {
    const pressed = { choice: "use", name: "Sample Two", account: "Personal" };
    draw({ ...older, noAnswer: { ...noAnswer, pressed } });

    expect(screen.getByText("This chat now uses Sample Two")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("offers the buttons again after a press whose message was not sent, and takes them away once the chat goes on", () => {
    const notSent = { ...ACCEPTED.payload.pressed, notSent: "open" };
    const { again } = draw({ ...older, noAnswer: { ...noAnswer, pressed: notSent } });
    expect(screen.getByText("This chat was switched to Sample Two on your Personal account. Your message was not sent. You can try again.")).toBeInTheDocument();
    expect(useButton()).toBeEnabled();

    again(notSent, false);
    expect(screen.getByText("This chat now uses Sample Two")).toBeInTheDocument();
    expect(screen.getByText("It was switched to your Personal account. Your message was not sent.")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("follows each press: this window's answer first, then what the card brings", async () => {
    const press = (runId: string, more = {}) => ({ ...ACCEPTED.payload.pressed, runId, ...more });
    let answer: (value: unknown) => void = () => {};
    const { again } = draw();
    state.request.mockResolvedValueOnce(ACCEPTED);
    await act(async () => void fireEvent.click(useButton()!));
    expect(screen.getByText(/your message went to/)).toBeInTheDocument();

    // The card comes back: that press never got the message out.
    again(press("run-1", { notSent: "open" }));
    expect(screen.queryByText(/your message went to/)).toBeNull();

    // During the second press the thread shows the reply it waits for: the card stays, its buttons off.
    state.request.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    fireEvent.click(useButton()!);
    again(press("run-1", { notSent: "open" }), false);
    expect(useButton()).toBeDisabled();

    // The answer is newer than the card's old "not sent", until the card brings the second press itself.
    await act(async () => answer({ ok: true, payload: { pressed: press("run-2") } }));
    expect(screen.getByText(/your message went to/)).toBeInTheDocument();
    again(press("run-2", { notSent: "closed" }), false);
    expect(screen.getByText("It was switched to your Personal account. Your message was not sent.")).toBeInTheDocument();
    expect(useButton()).toBeNull();
    expect(state.request).toHaveBeenCalledTimes(2);
  });

  it("opens the picker for another model and sends nothing", () => {
    draw();
    fireEvent.click(screen.getByRole("button", { name: "Choose another model" }));
    expect(state.pick).toHaveBeenCalledTimes(1);
    expect(state.request).not.toHaveBeenCalled();
  });

  it("tells only, with no button that does nothing, where the chat takes no message", () => {
    draw(undefined, undefined, null);
    expect(screen.getByText("Sample One can't answer right now")).toBeInTheDocument();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Details"]);
  });

  it("leaves a card with its own ways on alone, whatever facts come with it", () => {
    draw({ ...older, noAnswer, links: [{ label: "Buy a plan", href: "/admin/accounts" }] });
    expect(screen.getByRole("link", { name: "Buy a plan" })).toBeInTheDocument();
    expect(useButton()).toBeNull();
  });

  it("names no model for an older row without one, and shows no empty Details", () => {
    draw({ ...older, reason: "no_usable_account", attempts: [{ ...older.attempts[0], model: "" }] });
    expect(screen.getByText("No account can answer right now")).toBeInTheDocument();
    cleanup();

    const nothing = { accounts: [], cause: { reason: "nothing_connected" }, mayHaveActed: false, ownMessage: true };
    draw({ ...older, attempts: [], noAnswer: nothing });
    expect(screen.getByText("No AI account is connected")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Details" })).toBeNull();
  });

  it("offers no press to an older runtime, nor on a card without an id", () => {
    state.methods = [];
    draw();
    expect(useButton()).toBeNull();
    cleanup();

    state.methods = ["chat.answerFailed"];
    draw(undefined, "");
    expect(useButton()).toBeNull();
    expect(screen.getByRole("button", { name: "Choose another model" })).toBeInTheDocument();
  });

  it("doesn't take an older pool without an account for a chat without a model", () => {
    const failure = { ...older, reason: "no_usable_account", title: "The account pool Shop has no account", attempts: [] };
    draw(failure);
    expect(screen.getByText("No account can answer right now")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Accounts & Pools" })).toBeInTheDocument();
    cleanup();

    draw({ ...failure, title: "No model is selected" });
    expect(screen.getByText("No model is picked for this chat")).toBeInTheDocument();
    expect(screen.getByText("The message that failed stays unanswered.")).toBeInTheDocument();
    cleanup();

    draw({ ...failure, title: "Every chat account is off in Arc" });
    expect(screen.getByText("Every chat account is switched off in Arc")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Accounts & Pools" })).toBeInTheDocument();
  });

  it("draws a failure without the new facts in the same shape, its old advice in Details", () => {
    draw(older);

    expect(screen.getByText("sample-1 can't answer right now")).toBeInTheDocument();
    expect(screen.getByText("ChatGPT usage limit reached.")).toBeInTheDocument();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Choose another model", "Details"]);
    expect(screen.getByText(OLD_ADVICE).closest("[aria-hidden]")).toHaveAttribute("aria-hidden", "true");
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(screen.getByText(OLD_ADVICE).closest("[aria-hidden]")).toHaveAttribute("aria-hidden", "false");
  });

  it("draws the free-trial busy card with no route name, no Details, and no Accounts link in read-only views", () => {
    const trialFailure = {
      reason: "rate_limit",
      provider: "player-one-trial",
      title: "Your free Player One AI is busy right now",
      message: "It isn't used up, and it should be back later.",
      action: { label: "Connect your own AI", path: "/admin/accounts" },
      attempts: [
        {
          provider: "player-one-trial",
          model: "player-one-ai",
          error: "Provider player-one-trial is in cooldown",
          reason: "rate_limit",
        },
      ],
      availableProviders: [],
      noAnswer: {
        accounts: [],
        cause: { reason: "trial_busy", canConnectOwnAi: true },
        mayHaveActed: false,
        ownMessage: true,
      },
    };
    const { container } = draw(trialFailure);
    expect(screen.getByText("Your free Player One AI is busy right now")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Connect your own AI" })).toHaveAttribute("href", "/admin/accounts");
    expect(screen.queryByRole("button", { name: "Choose another model" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Details" })).toBeNull();
    expect(container.textContent).not.toContain("player-one-trial/");
    cleanup();

    // Shared / read-only thread (chat = null): hides Connect your own AI even when saved on the entry.
    draw(trialFailure, undefined, null);
    expect(screen.getByText("Your free Player One AI is busy right now")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Connect your own AI" })).toBeNull();
    expect(screen.queryByText(/connect your own AI/i)).toBeNull();
  });
});

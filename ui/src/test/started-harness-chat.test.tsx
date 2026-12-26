/** @vitest-environment jsdom */

/**
 * What the message box says about a harness chat once it has started: the harness it runs on and the model that
 * answers, not the agent's settings it was drafted with. The hook and the trigger are real; the thread, the chat's
 * model context and the runtime's list are stubbed.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessChatModels } from "@/lib/harness-chat-models";
import type { ModelChoice } from "@/monitors/hooks";
import { fixtureModel } from "@/test/helpers/models";

const mocks = vi.hoisted(() => ({
  rows: [] as unknown[],
  ctx: null as Record<string, unknown> | null,
  thread: { isRunning: false, messages: [] as unknown[] },
}));

vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: unknown) => unknown) => selector({ thread: mocks.thread }),
}));
vi.mock("@/monitors/hooks", () => ({
  useConnectedModels: () => ({ models: mocks.rows, allModels: mocks.rows, providers: [], loading: false, error: null }),
  useSingleModelLookup: (provider: string | null, id: string | null) => ({
    model: (mocks.rows as ModelChoice[]).find((m) => m.provider === provider && m.id === id) ?? null,
    settled: true,
  }),
  splitModelRef: (ref: string | null | undefined) => {
    if (!ref) return [null, null];
    const i = ref.indexOf("/");
    return i < 0 ? [null, ref] : [ref.slice(0, i), ref.slice(i + 1)];
  },
}));
vi.mock("@/gateway/modelPurposesApi", () => ({ useModelPurposes: () => ({ purposes: null }) }));
vi.mock("@/contexts/ChatModelContext", () => ({ useChatModelOptional: () => mocks.ctx }));
const routingApi = vi.hoisted(() => ({ getTable: async () => ({}) }));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => routingApi }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/ModelInfoModal", () => ({ ModelInfoModal: () => null }));

import { ModelEffortPicker } from "@/components/chat/model-picker/ModelEffortPicker";
import { runOnHarnessDisplayName } from "@/components/chat/model-picker/useEligibleHarnesses";
import { useModelEffortState } from "@/hooks/useModelEffortState";
import { useStartedHarnessChat } from "@/hooks/useStartedHarnessChat";

const ref = (m: ModelChoice) => `${m.provider}/${m.id}`;
const DEFAULT = fixtureModel("api-flagship");
const PICKED = fixtureModel("api-mini");
const NEON = "antigravity/gemini-4-neon";
const KEY = "agent:robin:acp:one";

/** Claude Code's list, as read for the chat before it started. */
const USUAL: HarnessChatModels = {
  agentId: "robin",
  harness: "claude",
  models: [ref(DEFAULT), ref(PICKED)],
  source: "arc",
  agentDefault: ref(DEFAULT),
};
/** Antigravity's, as read once the chat runs there: `running` is the model that was only asked for. */
const MOVED: HarnessChatModels = {
  agentId: "robin",
  harness: "antigravity",
  models: [NEON, "antigravity/other"],
  source: "harness",
  running: ref(DEFAULT),
};

const user = { id: "u1", role: "user" };
const reply = (id: string, model: string, custom: Record<string, unknown> = {}) => ({
  id,
  role: "assistant",
  metadata: {
    custom: { provider: model.slice(0, model.indexOf("/")), model: model.slice(model.indexOf("/") + 1), ...custom },
  },
});

let started = false;
let pickModel: ((model: string) => void) | null = null;
const refresh = vi.fn();

function chat(over: Record<string, unknown> = {}) {
  mocks.ctx = {
    activeModel: null,
    confirmedModel: null,
    effectiveModel: null,
    routingModel: null,
    modelReady: true,
    activeEffort: null,
    activeEffortIsOverride: null,
    activeFast: null,
    pendingApply: false,
    modelFallback: null,
    sessionChosenBy: null,
    runOn: null,
    isChatStarted: () => started,
    selectModel: vi.fn(),
    selectEffort: vi.fn(),
    selectFast: vi.fn(),
    selectRunOn: vi.fn(),
    cancelQueuedModelChange: () => false,
    ...over,
  };
}
const by = (model: string, who: "you" | "agent") => ({
  activeModel: model,
  sessionChosenBy: { pin: model, chosenBy: { by: who } },
});

/** `ordinary`: the harness of an ordinary agent's chat, whose agent has no usual one. */
function Box({
  models,
  enabled = true,
  ordinary = null,
}: {
  models: HarnessChatModels | null;
  enabled?: boolean;
  ordinary?: string | null;
}) {
  const chatOnHarness = useStartedHarnessChat({
    enabled,
    isDraft: !started,
    sessionKey: KEY,
    models,
    refresh,
    usualHarness: ordinary ? null : "claude",
    ordinaryChatHarness: ordinary,
  });
  const state = useModelEffortState(chatOnHarness.models);
  pickModel = (model) => state?.pickModel(model, () => undefined);
  return (
    <MemoryRouter>
      <ModelEffortPicker
        harness={chatOnHarness.models}
        // A new function each time: the stubbed context tells the memoised picker of no change.
        onOpen={() => {}}
        runOnLabel={chatOnHarness.movedTo ? runOnHarnessDisplayName(chatOnHarness.movedTo) : undefined}
      />
    </MemoryRouter>
  );
}

const text = (selector: string) => document.querySelector(selector)?.textContent ?? null;
const model = () => text("[data-composer-model-label]");
const harness = () => text("[data-composer-run-on-label]");

function show(models: HarnessChatModels | null) {
  const view = render(<Box models={models} />);
  return (next: HarnessChatModels | null) => view.rerender(<Box models={next} />);
}

beforeEach(() => {
  mocks.rows = [DEFAULT, PICKED].map((m) => ({ ...m, connected: true }));
  mocks.thread = { isRunning: false, messages: [] };
  started = true;
  refresh.mockClear();
  chat();
});
afterEach(cleanup);

describe("a new chat started on another harness than its agent's", () => {
  it("names the harness alone until a model has answered, then the one that answered", () => {
    started = false;
    chat({ runOn: "antigravity" });
    const next = show(USUAL);
    // With no model named, Antigravity settles one as the chat starts.
    expect(model()).toBe("Its choice");
    expect(harness()).toBe("Antigravity");

    // Accepted: the pick of the harness has gone out, and the list is still Claude Code's.
    started = true;
    chat();
    mocks.thread = { isRunning: true, messages: [user] };
    next(USUAL);
    expect(model()).toBeNull();
    expect(harness()).toBe("Antigravity");
    expect(text("[data-composer-model-trigger]")).toBe("Model and effort: running on Antigravity");
    expect(refresh).toHaveBeenCalledTimes(1);

    // The list as read again names the asked-for model as running. It hasn't answered.
    next(MOVED);
    expect(model()).toBeNull();
    expect(harness()).toBe("Antigravity");

    mocks.thread = { isRunning: false, messages: [user, reply("a1", NEON)] };
    next(MOVED);
    expect(model()).toBe("Gemini 4 Neon");
    expect(harness()).toBe("Antigravity");
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("names the model that answered when the chat is opened again", () => {
    mocks.thread = { isRunning: false, messages: [user, reply("a1", NEON)] };
    show(MOVED);
    expect(model()).toBe("Gemini 4 Neon");
    expect(harness()).toBe("Antigravity");
  });
});

describe("a chat on its agent's usual harness", () => {
  it("names no harness, and reads as it did before the start until the first answer", () => {
    started = false;
    const next = show(USUAL);
    started = true;
    mocks.thread = { isRunning: true, messages: [user] };
    next(USUAL);
    expect(model()).toBe(DEFAULT.name);
    expect(harness()).toBeNull();
  });

  it("names the model that answered, not the one that was asked for", () => {
    mocks.thread = { isRunning: false, messages: [reply("a1", ref(PICKED))] };
    show({ ...USUAL, running: ref(DEFAULT) });
    expect(model()).toBe(PICKED.name);
    expect(harness()).toBeNull();
  });

  it("passes over a failed attempt, a reply that names no model and a copy sent to a channel", () => {
    mocks.thread = {
      isRunning: false,
      messages: [
        reply("a1", ref(PICKED)),
        reply("a2", ref(DEFAULT), { failedAttempt: { reason: "error" } }),
        reply("a3", "player-one/acp-runtime"),
        reply("a4", "player-one/delivery-mirror"),
      ],
    };
    show(USUAL);
    expect(model()).toBe(PICKED.name);
  });
});

describe("a model picked for a started chat", () => {
  const answered = [reply("a1", ref(DEFAULT))];

  it("shows a person's pick that the harness lists, also after a reload", () => {
    chat(by(ref(PICKED), "you"));
    mocks.thread = { isRunning: false, messages: answered };
    show(USUAL);
    expect(model()).toBe(PICKED.name);
  });

  it("shows what answered when the harness doesn't list the pick", () => {
    chat(by(ref(PICKED), "you"));
    mocks.thread = { isRunning: false, messages: [reply("a1", NEON)] };
    show(MOVED);
    expect(model()).toBe("Gemini 4 Neon");
  });

  it("doesn't take a switch the agent made before the page opened for a person's pick", () => {
    // The chat's settings arrive after its first render.
    mocks.thread = { isRunning: false, messages: answered };
    const next = show(USUAL);
    chat(by(ref(PICKED), "agent"));
    next(USUAL);
    expect(model()).toBe(DEFAULT.name);
  });

  it("shows the agent's own switch, made during a turn, until a turn that went out with it is answered", () => {
    mocks.thread = { isRunning: true, messages: [...answered, user] };
    const next = show(USUAL);
    chat(by(ref(PICKED), "agent"));
    next(USUAL);
    expect(model()).toBe(PICKED.name);

    // The turn it was made in is answered by the model before it.
    const second = [...answered, user, reply("a2", ref(DEFAULT))];
    mocks.thread = { isRunning: false, messages: second };
    next(USUAL);
    expect(model()).toBe(PICKED.name);

    // The next one went out with it.
    mocks.thread = { isRunning: true, messages: [...second, user] };
    next(USUAL);
    expect(model()).toBe(PICKED.name);
    mocks.thread = { isRunning: false, messages: [...second, user, reply("a3", ref(DEFAULT))] };
    next(USUAL);
    expect(model()).toBe(DEFAULT.name);
  });

  it("shows a switch the agent made before the page opened as in use, at the chat's own level, once it answered", async () => {
    const efforts = { [ref(DEFAULT)]: ["low", "high"], [ref(PICKED)]: ["low", "high"] };
    const listed: HarnessChatModels = {
      ...USUAL,
      efforts,
      effortLevels: ["low", "high"],
      effort: "low",
      defaultEfforts: { [ref(DEFAULT)]: "high", [ref(PICKED)]: "high" },
    };
    mocks.thread = { isRunning: false, messages: [reply("a1", ref(PICKED))] };
    const next = show(listed);
    chat(by(ref(PICKED), "agent"));
    next(listed);
    expect(model()).toBe(PICKED.name);

    await act(async () => {
      fireEvent.click(document.querySelector("[data-composer-model-trigger]")!);
    });
    await screen.findByRole("dialog", { name: "Choose a model" });
    expect(document.querySelector("[data-model-use]")).toBeDisabled();
    expect(document.querySelector('[data-effort-shape] [role="radio"][aria-label^="Low"]')).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it("can pick the model that answered in place of the stored one, with a level", async () => {
    const efforts = { [ref(DEFAULT)]: ["low", "high"], [ref(PICKED)]: ["low", "high"] };
    const listed: HarnessChatModels = { ...USUAL, efforts, effortLevels: ["low", "high"], effort: "low" };
    chat(by(ref(PICKED), "you"));
    mocks.thread = { isRunning: true, messages: [...answered, user] };
    const next = show(listed);
    mocks.thread = { isRunning: false, messages: [...answered, user, reply("a2", ref(DEFAULT))] };
    next(listed);
    expect(model()).toBe(DEFAULT.name);

    await act(async () => {
      fireEvent.click(document.querySelector("[data-composer-model-trigger]")!);
    });
    await screen.findByRole("dialog", { name: "Choose a model" });
    fireEvent.click(document.querySelector(`[data-model-row="${ref(DEFAULT)}"] [data-picker-item]`)!);
    fireEvent.click(document.querySelector('[data-effort-shape] [role="radio"][aria-label="High"]')!);
    const use = document.querySelector<HTMLButtonElement>("[data-model-use]")!;
    expect(use).toBeEnabled();
    fireEvent.click(use);
    const ctx = mocks.ctx as { selectModel: unknown; selectEffort: unknown };
    expect(ctx.selectModel).toHaveBeenCalledWith(ref(DEFAULT), "high");
    expect(ctx.selectEffort).not.toHaveBeenCalled();
  });

  it("gives way once another model has answered it, and stands again when picked again", () => {
    chat(by(ref(PICKED), "you"));
    mocks.thread = { isRunning: false, messages: answered };
    const next = show(USUAL);
    mocks.thread = { isRunning: true, messages: [...answered, user] };
    next(USUAL);
    expect(model()).toBe(PICKED.name);
    mocks.thread = { isRunning: false, messages: [...answered, user, reply("a2", ref(DEFAULT))] };
    next(USUAL);
    expect(model()).toBe(DEFAULT.name);

    act(() => pickModel?.(ref(PICKED)));
    expect((mocks.ctx as { selectModel: unknown }).selectModel).toHaveBeenCalledWith(ref(PICKED), undefined);
    expect(model()).toBe(PICKED.name);
  });

  it("stands when it was made during a turn that another model then answered", () => {
    mocks.thread = { isRunning: true, messages: [...answered, user] };
    const next = show(USUAL);
    chat({ ...by(ref(PICKED), "you"), pendingApply: true });
    next(USUAL);
    mocks.thread = { isRunning: false, messages: [...answered, user, reply("a2", ref(DEFAULT))] };
    next(USUAL);
    expect(model()).toBe(PICKED.name);
  });

  it("stands when the same model answered under another provider name", () => {
    chat(by(ref(PICKED), "you"));
    mocks.thread = { isRunning: true, messages: answered };
    const next = show(USUAL);
    mocks.thread = { isRunning: false, messages: [...answered, reply("a2", `elsewhere/${PICKED.id}`)] };
    next(USUAL);
    expect(model()).toBe(PICKED.name);
  });
});

describe("a stored pick while the harness's list is unread, in an ordinary agent's chat", () => {
  const answeredByNeon = [user, reply("a1", NEON)];

  it("gives way to the model that answered when the chat is opened", () => {
    // On an opened chat's first render the context doesn't say yet that it has started.
    chat({ activeModel: ref(PICKED), isChatStarted: () => false });
    mocks.thread = { isRunning: false, messages: answeredByNeon };
    const view = render(<Box models={null} ordinary="antigravity" />);
    chat({ activeModel: ref(PICKED) });
    view.rerender(<Box models={null} ordinary="antigravity" />);
    expect(model()).toBe("Gemini 4 Neon");
    expect(harness()).toBe("Antigravity");

    view.rerender(<Box models={MOVED} ordinary="antigravity" />);
    expect(model()).toBe("Gemini 4 Neon");
  });

  it("isn't named when a rule stored it at the start, before or after another model answers", () => {
    started = false;
    chat({ effectiveModel: ref(DEFAULT) });
    const view = render(<Box models={null} enabled={false} />);
    started = true;
    chat({ activeModel: ref(PICKED) });
    mocks.thread = { isRunning: true, messages: [user] };
    view.rerender(<Box models={null} ordinary="antigravity" />);
    expect(model()).toBeNull();
    expect(harness()).toBe("Antigravity");

    mocks.thread = { isRunning: false, messages: answeredByNeon };
    view.rerender(<Box models={null} ordinary="antigravity" />);
    expect(model()).toBe("Gemini 4 Neon");
  });

  it("stands when it was picked before the first message", () => {
    started = false;
    chat({ activeModel: NEON, effectiveModel: NEON, runOn: "antigravity" });
    const view = render(<Box models={null} enabled={false} />);
    started = true;
    chat({ activeModel: NEON });
    mocks.thread = { isRunning: true, messages: [user] };
    view.rerender(<Box models={null} ordinary="antigravity" />);
    expect(model()).toBe("Gemini 4 Neon");
    expect(harness()).toBe("Antigravity");
  });
});

it("leaves a chat on Arc itself alone", () => {
  mocks.thread = { isRunning: true, messages: [user] };
  chat({ effectiveModel: ref(DEFAULT) });
  render(<Box models={null} enabled={false} />);
  expect(model()).toBe(DEFAULT.name);
  expect(harness()).toBeNull();
  expect(refresh).not.toHaveBeenCalled();
});

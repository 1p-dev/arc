/** @vitest-environment jsdom */

/**
 * The picker keeps every live update (private-repo/1p/plans/ui-shell/ B57). These drive the
 * REAL ChatModelProvider, the real catalogue hooks and the real event wiring
 * (`wireModelChoiceEvents`) with a fake gateway, open the picker, fire the
 * gateway event, and assert the open panel and the trigger moved:
 *
 * - a route change (`routing.event` route.table_updated),
 * - a catalogue revision (`config.changed` with a catalogue reason),
 * - a provider switched off (`config.changed`, availability stamped),
 * - an account cooling down (`cooldowns.changed`),
 * - an effort default change (`config.changed`, new levels from routing.test
 *   and models.get),
 * - another tab or the agent switching the model, and a fallback starting and
 *   ending, which reach the context through `useChatSync` (pinned in
 *   useChatSync.test.tsx) and the restore calls driven here.
 *
 * The last block drives the chat's own session the same way: the server's pin
 * through the real rule (`useServerPinSync`), its settings through
 * `restoreSettings`, and a live chat's turn-boundary queue through a fake.
 */
import { useLayoutEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelChoice, ModelEffortSpec } from "@/monitors/hooks";
import { fixtureModel } from "@/test/helpers/models";

type Handler = (payload: unknown) => void;

const state = vi.hoisted(() => {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const statusListeners = new Set<(status: string) => void>();
  const gateway = {
    status: "connected",
    request: vi.fn(),
    on: (event: string, handler: (payload: unknown) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
      return () => listeners.get(event)?.delete(handler);
    },
    onStatus: (handler: (status: string) => void) => {
      statusListeners.add(handler);
      return () => statusListeners.delete(handler);
    },
  };
  return {
    gateway,
    listeners,
    statusListeners,
    list: [] as unknown[],
    /** routing.test answers: the primary and each entry's level, alone or
     *  with the ladder tier that set it. */
    defaultRoute: { primary: "", efforts: {} as Record<string, string | { level: string; source: string }> },
    agentRoute: { primary: "", efforts: {} as Record<string, string | { level: string; source: string }> },
    /** Whether models.purposes reports a usable decision model. */
    decisionReady: false,
    /** Whether routing.test reports the route as an Auto pick. */
    routeAutoPick: false,
    /** models.purposes' `auto.routable`: whether Auto has a chat model used automatically. Undefined: left out. */
    autoRoutable: undefined as boolean | undefined,
    /** routing.test's `chosenBy` for the agent's route. */
    routeChosenBy: null as unknown,
  };
});

vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(state.gateway) };
});
vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentList: () => [],
}));
const routingApi = vi.hoisted(() => ({ getTable: async () => ({}) }));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => routingApi }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/ModelInfoModal", () => ({ ModelInfoModal: () => null }));

import {
  ChatModelProvider,
  useChatModel,
  useChatModelChatStartedRef,
  useChatModelSessionKeyRef,
  useChatModelSessionSettingsCancelRef,
  useChatModelSessionSettingsQueueRef,
} from "@/contexts/ChatModelContext";
import { useServerPinSync } from "@/lib/sessionPinSync";
import { ModelEffortPicker } from "@/components/chat/model-picker/ModelEffortPicker";
import { markModelCatalogChanged, wireModelChoiceEvents } from "@/gateway/modelCatalogRevision";

function emit(event: string, payload: unknown = {}) {
  act(() => {
    for (const handler of [...(state.listeners.get(event) ?? [])]) (handler as Handler)(payload);
  });
}

const spec = (levels: string[], def: string): ModelEffortSpec => ({ levels, native: def, default: def });
const ref = (m: ModelChoice) => `${m.provider}/${m.id}`;
const row = (m: ModelChoice) => document.querySelector<HTMLElement>(`[data-model-row="${ref(m)}"]`);
const trigger = () => document.querySelector<HTMLButtonElement>("[data-composer-model-trigger]")!;
const modelLabel = () => trigger().querySelector("[data-composer-model-label]")?.textContent;
const effortLabel = () => trigger().querySelector("[data-composer-effort-label]")?.textContent ?? null;

let FLAGSHIP: ModelChoice;
let THINKER: ModelChoice;
let PLAN: ModelChoice;
let context: ReturnType<typeof useChatModel> | null = null;

function Probe() {
  context = useChatModel();
  return null;
}

function routePayload(route: { primary: string; efforts: Record<string, string | { level: string; source: string }> }) {
  const [provider, model] = [route.primary.slice(0, route.primary.indexOf("/")), route.primary.slice(route.primary.indexOf("/") + 1)];
  return {
    route: { primary: { provider, model } },
    effort: Object.entries(route.efforts).map(([m, level]) =>
      typeof level === "string" ? { model: m, level } : { model: m, ...level },
    ),
  };
}

let unwire: () => void = () => {};

beforeEach(() => {
  FLAGSHIP = { ...fixtureModel("api-flagship"), connected: true, effort: spec(["low", "medium", "high", "xhigh", "max"], "high"), configuredEffort: "high" };
  THINKER = { ...fixtureModel("api-thinker"), connected: true, effort: spec(["adaptive"], "adaptive") };
  PLAN = { ...fixtureModel("plan-default"), connected: true, effort: spec(["off", "high"], "high") };
  state.list = [FLAGSHIP, THINKER, PLAN];
  state.defaultRoute = { primary: ref(FLAGSHIP), efforts: { [ref(FLAGSHIP)]: "high" } };
  state.agentRoute = { primary: ref(FLAGSHIP), efforts: { [ref(FLAGSHIP)]: "high" } };
  state.decisionReady = false;
  state.routeAutoPick = false;
  state.autoRoutable = undefined;
  state.routeChosenBy = null;
  state.gateway.request.mockReset();
  state.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
    const rows = state.list as ModelChoice[];
    switch (method) {
      case "routing.test": {
        const agent = (params.context as { agentId?: string } | undefined)?.agentId;
        const routed = routePayload(agent ? state.agentRoute : state.defaultRoute);
        const payload = agent ? { ...routed, chosenBy: state.routeChosenBy } : routed;
        return {
          ok: true,
          payload: state.routeAutoPick ? { ...payload, route: { ...payload.route, autoPick: { models: [] } } } : payload,
        };
      }
      case "models.list":
        return { ok: true, payload: { models: rows } };
      case "onboard.status":
        return { ok: true, payload: { providers: [] } };
      case "models.purposes":
        return {
          ok: true,
          payload: {
            revision: 1,
            purposes: {
              judgement: {
                providers: state.decisionReady ? [{ provider: "typesafe", usable: true, default: { id: "jev-1.13.0" } }] : [],
              },
            },
            ...(state.autoRoutable === undefined ? {} : { auto: { routable: state.autoRoutable } }),
          },
        };
      case "models.get":
        return {
          ok: true,
          payload: { model: rows.find((m) => m.provider === params.provider && m.id === params.id) ?? null },
        };
      default:
        return { ok: true, payload: {} };
    }
  });
  context = null;
  unwire = wireModelChoiceEvents(state.gateway);
  // Every test starts from a stale snapshot, as a fresh page would.
  markModelCatalogChanged();
});

afterEach(() => {
  cleanup();
  unwire();
  state.listeners.clear();
});

async function renderOpenPicker() {
  render(
    <MemoryRouter>
      <ChatModelProvider agentId="main">
        <Probe />
        <ModelEffortPicker />
      </ChatModelProvider>
    </MemoryRouter>,
  );
  await waitFor(() => expect(modelLabel()).toBe(FLAGSHIP.name));
  fireEvent.click(trigger());
  await waitFor(() => expect(row(FLAGSHIP)).toBeTruthy());
}

const bar = () => document.querySelector<HTMLElement>("[data-model-use-bar]");
const routingTestCalls = () => state.gateway.request.mock.calls.filter(([method]) => method === "routing.test").length;
const listCalls = () => state.gateway.request.mock.calls.filter(([method]) => method === "models.list").length;

describe("the open picker follows the gateway", () => {
  it("re-resolves the route on a routing-table change: trigger, the bar and the star move", async () => {
    await renderOpenPicker();
    expect(bar()).toHaveTextContent(`Right now that is ${FLAGSHIP.name}.`);

    state.agentRoute = { primary: ref(THINKER), efforts: { [ref(THINKER)]: "adaptive" } };
    emit("routing.event", { type: "route.table_updated" });

    await waitFor(() => expect(modelLabel()).toBe(THINKER.name));
    expect(bar()).toHaveTextContent(`Right now that is ${THINKER.name}.`);
    await waitFor(() => expect(within(row(THINKER)!).getByLabelText("routing default")).toBeInTheDocument());
    expect(effortLabel()).toBe("Auto");
  });

  it("ignores per-message and warning routing events", async () => {
    await renderOpenPicker();
    const before = routingTestCalls();
    emit("routing.event", { type: "route.resolved" });
    emit("routing.event", { type: "route.capability_warning" });
    await new Promise((r) => setTimeout(r, 20));
    expect(routingTestCalls()).toBe(before);
  });

  it("shows a model the catalogue gained while the panel is open", async () => {
    await renderOpenPicker();
    const mini = { ...fixtureModel("api-mini"), connected: true } as ModelChoice;
    state.list = [...(state.list as ModelChoice[]), mini];
    const before = listCalls();
    emit("config.changed", { reasons: ["catalog:flush"] });
    await waitFor(() => expect(row(mini)).toBeTruthy());
    expect(listCalls()).toBeGreaterThan(before);
  });

  it("greys the rows of a provider switched off while the panel is open", async () => {
    await renderOpenPicker();
    state.list = (state.list as ModelChoice[]).map((m) =>
      m.provider === FLAGSHIP.provider && m.id !== FLAGSHIP.id
        ? { ...m, availability: { state: "unavailable", level: "provider", reason: "provider_disabled", source: "operator" } }
        : m,
    );
    emit("config.changed", { reasons: ["catalog:providers.setEnabled"] });
    await waitFor(() =>
      expect(row(THINKER)!.querySelector("[data-picker-item]")).toHaveAttribute("aria-disabled", "true"),
    );
  });

  it("marks an account cooling down while the panel is open", async () => {
    await renderOpenPicker();
    const until = Date.now() + 60 * 60 * 1000;
    state.list = (state.list as ModelChoice[]).map((m) =>
      m.id === THINKER.id
        ? { ...m, availability: { state: "cooled", level: "account", reason: "cooled", source: "automatic", until } }
        : m,
    );
    emit("cooldowns.changed", { type: "set", provider: THINKER.provider, until });
    await waitFor(() => {
      const chips = row(THINKER)!.querySelectorAll("span[title]");
      expect([...chips].some((chip) => /cool/i.test(chip.getAttribute("title") ?? ""))).toBe(true);
    });
    // Automatic states stay selectable (ruling 23).
    expect(row(THINKER)!.querySelector("[data-picker-item]")).not.toHaveAttribute("aria-disabled");
  });

  it("moves the effort when an effort default changes", async () => {
    await renderOpenPicker();
    expect(effortLabel()).toBe("High");
    expect(within(document.querySelector("[role=radiogroup]") as HTMLElement).getByRole("radio", { name: "High (recommended)" })).toHaveAttribute("aria-checked", "true");

    state.agentRoute = { primary: ref(FLAGSHIP), efforts: { [ref(FLAGSHIP)]: "max" } };
    state.list = (state.list as ModelChoice[]).map((m) => (m.id === FLAGSHIP.id ? { ...m, configuredEffort: "max" } : m));
    emit("config.changed", { changedPaths: ["agents.defaults.models"] });

    await waitFor(() => expect(effortLabel()).toBe("Max"));
    expect(screen.getByRole("radio", { name: "Max" })).toHaveAttribute("aria-checked", "true");
  });

  it("follows a model switch made in another tab or by the agent", async () => {
    await renderOpenPicker();
    act(() => context!.restoreModel(ref(PLAN)));
    await waitFor(() => expect(modelLabel()).toBe(PLAN.name));
    await waitFor(() => expect(row(PLAN)!.querySelector("[data-picker-item]")).toHaveAttribute("aria-current", "true"));
    expect(screen.getByRole("radio", { name: "This model" })).toHaveAttribute("aria-checked", "true");
    // The effort area now offers the switch PLAN has.
    expect(screen.getByRole("switch", { name: "Thinking" })).toBeInTheDocument();

    act(() => context!.restoreModel(null));
    await waitFor(() => expect(modelLabel()).toBe(FLAGSHIP.name));
    expect(screen.getByRole("radio", { name: "Your routing" })).toHaveAttribute("aria-checked", "true");
  });

  it("shows a fallback when it starts and clears it when it ends", async () => {
    await renderOpenPicker();
    act(() => context!.restoreFallback({ selected: ref(FLAGSHIP), active: ref(THINKER), reason: "rate limited" }));
    await waitFor(() => expect(modelLabel()).toBe(THINKER.name));
    expect(trigger().className).toContain("tone-warning-fg");
    const panel = document.querySelector<HTMLElement>("[data-model-picker-panel]")!;
    expect(within(panel).getByRole("status")).toHaveTextContent(`Selected ${FLAGSHIP.name}, running on ${THINKER.name}`);

    act(() => context!.restoreFallback(null));
    await waitFor(() => expect(modelLabel()).toBe(FLAGSHIP.name));
    expect(trigger().className).not.toContain("tone-warning-fg");
    expect(within(panel).queryByRole("status")).toBeNull();
  });

  it("re-reads everything on a reconnect", async () => {
    await renderOpenPicker();
    const routes = routingTestCalls();
    const lists = listCalls();
    act(() => {
      for (const handler of [...state.statusListeners]) handler("connected");
    });
    await waitFor(() => expect(routingTestCalls()).toBeGreaterThan(routes));
    await waitFor(() => expect(listCalls()).toBeGreaterThan(lists));
  });
});

describe("the closed picker", () => {
  it("does not pull the model list at mount, only the one row it shows", async () => {
    render(
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          <ModelEffortPicker />
        </ChatModelProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(modelLabel()).toBe(FLAGSHIP.name));
    expect(listCalls()).toBe(0);
    expect(state.gateway.request).toHaveBeenCalledWith("models.get", { provider: FLAGSHIP.provider, id: FLAGSHIP.id });
  });

  it("updates its label on a route change without being opened", async () => {
    render(
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          <ModelEffortPicker />
        </ChatModelProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(modelLabel()).toBe(FLAGSHIP.name));
    state.agentRoute = { primary: ref(PLAN), efforts: { [ref(PLAN)]: "off" } };
    emit("routing.event", { type: "route.rule_pruned" });
    await waitFor(() => expect(modelLabel()).toBe(PLAN.name));
    expect(effortLabel()).toBe("Thinking off");
    expect(listCalls()).toBe(0);
  });
});

describe("the picker against the chat's own session", () => {
  const SESSION = "agent:main:picker-session";
  let OTHER: ModelChoice;
  let NARROW: ModelChoice;
  let queued: Array<Record<string, unknown>>;

  beforeEach(() => {
    // OTHER has every level FLAGSHIP has; NARROW stops at High.
    OTHER = {
      ...fixtureModel("api-snapshot-20260115"),
      connected: true,
      capabilities: { agentic: "native" },
      effort: spec(["low", "medium", "high", "xhigh", "max"], "high"),
      configuredEffort: "high",
    } as ModelChoice;
    NARROW = {
      ...fixtureModel("api-mini"),
      connected: true,
      capabilities: { agentic: "native" },
      effort: spec(["low", "medium", "high"], "medium"),
      configuredEffort: "medium",
    } as ModelChoice;
    state.list = [...(state.list as ModelChoice[]), OTHER, NARROW];
    queued = [];
  });

  /** A live chat: started, with a session key and a turn-boundary queue that
   *  records each change it is handed while a run is active. */
  function LiveChat({ running = false }: { running?: boolean }) {
    const chat = useChatModel();
    const queueRef = useChatModelSessionSettingsQueueRef();
    const cancelRef = useChatModelSessionSettingsCancelRef();
    useChatModelChatStartedRef().current = true;
    useChatModelSessionKeyRef().current = SESSION;
    useLayoutEffect(() => {
      chat.notifyRunState(running);
    }, [chat, running]);
    queueRef.current = (patch) => {
      queued.push({ ...patch });
      return true;
    };
    cancelRef.current = () => {
      if (queued.length === 0) return false;
      queued = [];
      return true;
    };
    return null;
  }

  /** Records what is queued behind the first message of a chat that has not started. */
  function FirstSendQueue() {
    useChatModelSessionSettingsQueueRef().current = (patch) => {
      queued.push({ ...patch });
      return true;
    };
    return null;
  }

  /** The server's pin for the chat, through the rule AgentRuntimeProvider runs. */
  function PinSync({ serverPin }: { serverPin: string | null }) {
    const chat = useChatModel();
    useServerPinSync({
      sessionKey: SESSION,
      serverPin,
      shown: chat.activeModel,
      restoreModel: chat.restoreModel,
      isPickPending: chat.isModelPickPending,
    });
    return null;
  }

  /** `label`: what the model button reads once the route has answered. */
  async function renderChat(options: { live?: boolean; running?: boolean; firstSend?: boolean; label?: string } = {}) {
    const tree = (serverPin: string | null) => (
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          {options.live && <LiveChat running={options.running} />}
          {options.firstSend && <FirstSendQueue />}
          <PinSync serverPin={serverPin} />
          <Probe />
          <ModelEffortPicker />
        </ChatModelProvider>
      </MemoryRouter>
    );
    const view = render(tree(null));
    await waitFor(() => expect(modelLabel()).toBe(options.label ?? FLAGSHIP.name));
    return { setServerPin: (pin: string | null) => view.rerender(tree(pin)) };
  }

  async function openPanel(expectedRow: ModelChoice = FLAGSHIP) {
    fireEvent.click(trigger());
    await waitFor(() => expect(row(expectedRow)).toBeTruthy());
  }

  const applyButton = () => document.querySelector<HTMLButtonElement>("[data-model-use]")!;
  /** Highlight the row, then press Use (a click alone only highlights). */
  /** Use closes the modal, so a pick after the first opens it again. */
  async function ensureOpen(expectedRow: ModelChoice = FLAGSHIP) {
    if (applyButton()) return;
    fireEvent.click(trigger());
    await waitFor(() => expect(row(expectedRow)).toBeTruthy());
  }
  const pick = async (m: ModelChoice) => {
    await ensureOpen();
    fireEvent.click(row(m)!.querySelector<HTMLElement>("[data-picker-item]")!);
    fireEvent.click(applyButton());
  };

  it("shows the session's own level after a new chat's first turn, once the pin read back is confirmed", async () => {
    const { setServerPin } = await renderChat();
    act(() => context!.selectModel(ref(OTHER)));
    await waitFor(() => expect(modelLabel()).toBe(OTHER.name));
    // Before the session answers: the model's own default.
    expect(effortLabel()).toBe("High");

    // The first message carries the pick; the session is born with it.
    act(() => {
      context!.consumePendingSessionSettings();
    });
    // After the turn the read-back names the pin and the level the session
    // resolved for it (an agent default the route does not know about).
    setServerPin(ref(OTHER));
    act(() => context!.restoreSettings({ thinkingLevel: "low", thinkingLevelIsOverride: false, thinkingLevelSource: "agent-default" }));
    await waitFor(() => expect(effortLabel()).toBe("Low"));
    expect(context!.confirmedModel).toBe(ref(OTHER));
  });

  it("lands a sticky fallback promotion during a new chat's first run", async () => {
    const { setServerPin } = await renderChat();
    act(() => context!.selectModel(ref(OTHER)));
    act(() => {
      context!.consumePendingSessionSettings();
    });
    // No read-back yet; the first run falls back and the runtime pins it.
    setServerPin(ref(THINKER));
    await waitFor(() => expect(modelLabel()).toBe(THINKER.name));
    expect(context!.activeModel).toBe(ref(THINKER));
  });

  it("keeps a queued pick on screen when the server reports another pin before the turn boundary", async () => {
    const { setServerPin } = await renderChat({ live: true, running: true });
    setServerPin(ref(FLAGSHIP));
    await waitFor(() => expect(context!.activeModel).toBe(ref(FLAGSHIP)));
    act(() => context!.selectModel(ref(OTHER)));
    setServerPin(ref(THINKER));
    await new Promise((r) => setTimeout(r, 10));
    expect(modelLabel()).toBe(OTHER.name);
  });

  it("takes a chosen level off a new chat's draft when the new model lacks it, and keeps one it has (B53)", async () => {
    await renderChat();
    await openPanel();
    fireEvent.click(screen.getByRole("radio", { name: "Extra" }));
    fireEvent.click(applyButton());
    await pick(OTHER);
    await waitFor(() => expect(modelLabel()).toBe(OTHER.name));
    expect(effortLabel()).toBe("Extra");

    await pick(NARROW);
    await waitFor(() => expect(modelLabel()).toBe(NARROW.name));
    // The trigger shows NARROW's own level, and the first message asks for
    // exactly that: no Extra for the runtime to clamp onto NARROW.
    expect(effortLabel()).toBe("Medium");
    let draft: Record<string, unknown> = {};
    act(() => {
      draft = context!.consumePendingSessionSettings();
    });
    expect(draft).toStrictEqual({ model: ref(NARROW) });
  });

  const autoRow = () => screen.queryByRole("radio", { name: "Auto" });
  const chooseAuto = async () => {
    await ensureOpen();
    fireEvent.click(autoRow()!);
    fireEvent.click(applyButton());
  };
  const followRouting = async () => {
    await ensureOpen();
    fireEvent.click(screen.getByRole("radio", { name: "Your routing" }));
    fireEvent.click(applyButton());
  };
  const actorLabel = () => trigger().querySelector("[data-composer-model-actor]")?.textContent ?? null;

  // The production sweep, phase 1: the chip says what chose the model, from the runtime's own records.
  it("says on the chip what chose a pinned model, while it shows the server's pin", async () => {
    const { setServerPin } = await renderChat({ live: true });
    setServerPin(ref(OTHER));
    const restore = (chosenBy: unknown) =>
      act(() => context!.restoreChatChoice({ sessionKey: SESSION, pin: ref(OTHER), chosenBy: chosenBy as never }));
    restore({ by: "auto", model: ref(OTHER), route: "coding" });
    await waitFor(() => expect(actorLabel()).toBe("Auto (route: coding)"));
    restore({ by: "agent" });
    await waitFor(() => expect(actorLabel()).toBe("Agent's pick"));
    restore({ by: "plan", from: "openai/gpt-6" });
    await waitFor(() => expect(actorLabel()).toBe("On your plan"));
    restore({ by: "you" });
    await waitFor(() => expect(actorLabel()).toBe("Your pick"));
    // A pick of this tab is the operator's: the server's record no longer describes it.
    restore({ by: "agent" });
    await waitFor(() => expect(actorLabel()).toBe("Agent's pick"));
    act(() => context!.selectModel(ref(NARROW)));
    await waitFor(() => expect(modelLabel()).toBe(NARROW.name));
    expect(actorLabel()).toBe("Your pick");
  });

  // The live check of roll 82: the chip said Auto, the picker opened on "This model ... In use". It opens on Auto now,
  // saying what Auto chose and its route, and Your routing says what routing alone gives.
  it("opens on Auto for a model Auto chose, naming the model and its route, and Your routing says Auto chose instead", async () => {
    const { setServerPin } = await renderChat({ live: true });
    setServerPin(ref(OTHER));
    act(() =>
      context!.restoreChatChoice({
        sessionKey: SESSION,
        pin: ref(OTHER),
        chosenBy: { by: "auto", model: ref(OTHER), route: "coding" },
      }),
    );
    await waitFor(() => expect(actorLabel()).toBe("Auto (route: coding)"));
    await openPanel();
    await waitFor(() => expect(bar()?.textContent).toContain(`Arc picked ${OTHER.name} for this chat from your first message (route: coding).`));
    expect(within(bar()!).getByRole("radio", { name: "Auto" })).toHaveAttribute("aria-checked", "true");
    expect(bar()?.textContent).toContain("In use");
    fireEvent.click(screen.getByRole("radio", { name: "Your routing" }));
    await waitFor(() => expect(bar()?.textContent).toContain(`Your routing gives ${FLAGSHIP.name} now. This chat uses what Arc picked instead.`));
  });

  it("says what chose a chat that follows routing, asking the route with the chat's own context", async () => {
    state.routeChosenBy = { by: "agent-models" };
    await renderChat();
    act(() => context!.restoreChatChoice({ sessionKey: SESSION, pin: null, chosenBy: null }));
    await waitFor(() => expect(actorLabel()).toBe("Agent's models"));
    const asked = state.gateway.request.mock.calls
      .filter(([method]) => method === "routing.test")
      .map(([, params]) => (params as { context?: Record<string, unknown> }).context);
    expect(asked).toContainEqual({ agentId: "main", chatSessionKey: SESSION });
    // Auto's record wins when the operator's route for the work served the chat with nothing pinned.
    act(() =>
      context!.restoreChatChoice({ sessionKey: SESSION, pin: null, chosenBy: { by: "auto", route: "coding" } }),
    );
    await waitFor(() => expect(actorLabel()).toBe("Auto (route: coding)"));
  });

  it("offers Auto on a new chat while a decision model is ready, and the first message carries Auto alone", async () => {
    state.decisionReady = true;
    await renderChat();
    await openPanel();
    await waitFor(() => expect(autoRow()).toBeTruthy());
    fireEvent.click(screen.getByRole("radio", { name: "Extra" }));
    fireEvent.click(applyButton());
    await chooseAuto();
    await waitFor(() => expect(modelLabel()).toBe("Auto"));
    expect(effortLabel()).toBeNull();
    let draft: Record<string, unknown> = {};
    act(() => {
      draft = context!.consumePendingSessionSettings();
    });
    // Auto picks the effort too, so a level drafted before it is not sent.
    expect(draft).toStrictEqual({ autoModel: true });
    expect(context!.autoModel).toBe(false);
  });

  it("never sends a drafted Fast mode with a new chat that starts on Auto, and keeps it for a model picked after", async () => {
    const turnedOn = { fastMode: true, fastModeCostShown: true };
    const drafted = () => {
      let draft: unknown;
      act(() => {
        draft = context!.consumePendingSessionSettings();
      });
      return draft;
    };
    await renderChat();
    act(() => context!.selectFast(true));
    act(() => context!.selectAuto());
    expect(context!.peekPendingSessionSettings()).toStrictEqual({ autoModel: true });
    act(() => context!.selectModel(ref(OTHER)));
    expect(context!.peekPendingSessionSettings()).toStrictEqual({ model: ref(OTHER), ...turnedOn });
    act(() => context!.selectAuto());
    expect(drafted()).toStrictEqual({ autoModel: true });
    expect(context!.activeFast).toBeNull();

    // A route that names its model keeps the switch.
    act(() => context!.selectFast(true));
    expect(drafted()).toStrictEqual(turnedOn);
    cleanup();

    // A new chat whose route is an Auto pick reads "Auto", not the model the route names.
    state.routeAutoPick = true;
    await renderChat({ label: "Auto" });
    await waitFor(() => expect(context!.routeIsAutoPick).toBe(true));
    act(() => context!.selectFast(true));
    expect(drafted()).toStrictEqual({});
  });

  describe("Fast mode picked around a first message", () => {
    const turnedOn = { fastMode: true, fastModeCostShown: true };
    /** The first message leaves with the picks of `before`, and is accepted after the picks of `meanwhile`. */
    async function sendFirst(before: () => void, meanwhile?: () => void) {
      await renderChat({ firstSend: true });
      act(before);
      const sent = context!.peekPendingSessionSettings();
      if (meanwhile) act(meanwhile);
      act(() => void context!.consumePendingSessionSettings(sent, SESSION));
      return sent;
    }
    const fastThenAuto = () => {
      context!.selectFast(true);
      context!.selectAuto();
    };

    it("writes nothing after a start on Auto, which left it out", async () => {
      expect(await sendFirst(fastThenAuto)).toStrictEqual({ autoModel: true });
      expect(queued).toStrictEqual([]);
      expect(context!.activeFast).toBeNull();
    });

    it("keeps it, with word that its cost was shown, when it is turned on while the message is on its way", async () => {
      expect(await sendFirst(() => {}, () => context!.selectFast(true))).toStrictEqual({});
      expect(queued).toStrictEqual([turnedOn]);
    });

    it("leaves it as the chat was started when Auto is picked too late", async () => {
      const sent = await sendFirst(
        () => {
          context!.selectModel(ref(OTHER));
          context!.selectFast(true);
        },
        () => context!.selectAuto(),
      );
      expect(sent).toStrictEqual({ model: ref(OTHER), ...turnedOn });
      expect(queued).toStrictEqual([]);
      expect(context!.activeFast).toBe(true);
    });

    it("takes it off, and shows it off, when a route that asks Auto is picked in place of the model", async () => {
      state.routeAutoPick = true;
      render(
        <MemoryRouter>
          <ChatModelProvider agentId="main">
            <FirstSendQueue />
            <Probe />
            <ModelEffortPicker />
          </ChatModelProvider>
        </MemoryRouter>,
      );
      await waitFor(() => expect(context!.routeIsAutoPick).toBe(true));
      act(() => {
        context!.selectModel(ref(OTHER));
        context!.selectFast(true);
      });
      const sent = context!.peekPendingSessionSettings();
      expect(sent).toStrictEqual({ model: ref(OTHER), ...turnedOn });
      act(() => context!.selectModel(null));
      act(() => void context!.consumePendingSessionSettings(sent, SESSION));
      expect(queued).toStrictEqual([{ model: null, fastMode: null }]);
      expect(context!.activeFast).toBeNull();
    });

    it("shows it off, and doesn't write it again, when the server left it out with a refused model", async () => {
      await renderChat({ firstSend: true });
      act(() => context!.selectModel(ref(OTHER), null, true));
      const sent = context!.peekPendingSessionSettings();
      expect(sent).toStrictEqual({ model: ref(OTHER), ...turnedOn });
      act(() => void context!.consumePendingSessionSettings(sent, SESSION, []));
      expect(queued).toStrictEqual([]);
      expect(context!.activeFast).toBeNull();
    });

    it("writes it with a model picked in place of Auto", async () => {
      await sendFirst(fastThenAuto, () => context!.selectModel(ref(OTHER)));
      expect(queued).toStrictEqual([{ model: ref(OTHER), thinkingLevel: null, ...turnedOn }]);
    });
  });

  it("takes Auto off when a model is picked, or routing followed", async () => {
    state.decisionReady = true;
    await renderChat();
    await openPanel();
    await waitFor(() => expect(autoRow()).toBeTruthy());
    await chooseAuto();
    await waitFor(() => expect(modelLabel()).toBe("Auto"));
    await pick(OTHER);
    await waitFor(() => expect(modelLabel()).toBe(OTHER.name));
    await chooseAuto();
    await waitFor(() => expect(modelLabel()).toBe("Auto"));
    await followRouting();
    await waitFor(() => expect(modelLabel()).toBe(FLAGSHIP.name));
    let draft: Record<string, unknown> = {};
    act(() => {
      draft = context!.consumePendingSessionSettings();
    });
    expect(draft).toStrictEqual({});
  });

  it("reads Auto on a new chat whose route is an Auto pick, and Your routing says so", async () => {
    state.decisionReady = true;
    state.routeAutoPick = true;
    render(
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          <Probe />
          <ModelEffortPicker />
        </ChatModelProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(modelLabel()).toBe("Auto"));
    fireEvent.click(trigger());
    await waitFor(() => expect(row(FLAGSHIP)).toBeTruthy());
    // In plain words, not the router's: no "Auto pick" for a person to decode.
    expect(bar()?.textContent).toContain("Arc picks the best model for each chat from your first message.");
    expect(bar()?.textContent).not.toContain("Auto pick");
    // Your routing already means Auto, so the separate Auto segment is not offered.
    expect(autoRow()).toBeNull();
    // Picking a model still takes the chat off Auto.
    await pick(THINKER);
    await waitFor(() => expect(modelLabel()).toBe(THINKER.name));
  });

  it("reads the routed model, not Auto, once the chat has started", async () => {
    state.routeAutoPick = true;
    await renderChat({ live: true });
    expect(modelLabel()).toBe(FLAGSHIP.name);
  });

  it("shows Auto but will not take it, saying why, while no model is used automatically", async () => {
    state.decisionReady = true;
    state.autoRoutable = false;
    await renderChat();
    await openPanel();
    await waitFor(() => expect(autoRow()).toBeTruthy());
    await waitFor(() => expect(autoRow()).toBeDisabled());
    expect(document.querySelector("[data-auto-unavailable]")?.textContent).toBe(
      "Arc has no model to pick from yet. Allow one to be used automatically first.",
    );
    fireEvent.click(autoRow()!);
    expect(context!.autoModel).toBe(false);
  });

  it("does not offer Auto with no decision model, nor on a chat that has started", async () => {
    await renderChat();
    await openPanel();
    await new Promise((r) => setTimeout(r, 10));
    expect(autoRow()).toBeNull();
    cleanup();
    state.decisionReady = true;
    await renderChat({ live: true });
    await openPanel();
    await new Promise((r) => setTimeout(r, 10));
    expect(autoRow()).toBeNull();
  });

  it("takes a queued level off a live chat's waiting change when the new model lacks it", async () => {
    await renderChat({ live: true, running: true });
    act(() => context!.restoreSettings({ thinkingLevel: "medium", thinkingLevelIsOverride: false, thinkingLevelSource: "global-default" }));
    await openPanel();
    fireEvent.click(screen.getByRole("radio", { name: "Extra" }));
    expect(queued).toHaveLength(0);
    expect(effortLabel()).toBe("Medium");
    fireEvent.click(applyButton());
    expect(queued.at(-1)).toStrictEqual({ thinkingLevel: "xhigh" });

    await pick(NARROW);
    await waitFor(() => expect(modelLabel()).toBe(NARROW.name));
    const change = queued.at(-1)!;
    // undefined takes the field off the waiting change (useChatSync merges).
    expect(change.model).toBe(ref(NARROW));
    expect(Object.keys(change)).toContain("thinkingLevel");
    expect(change.thinkingLevel).toBeUndefined();
    expect(effortLabel()).toBe("Medium");
  });

  it("keeps a queued effort and fast pick through a settings read-back, so a model switch still carries the level", async () => {
    state.list = (state.list as ModelChoice[]).map((m) =>
      m.id === FLAGSHIP.id ? { ...m, effort: { ...m.effort!, toggles: { fast: true } } } : m,
    );
    await renderChat({ live: true, running: true });
    act(() => context!.restoreSettings({ thinkingLevel: "medium", thinkingLevelIsOverride: false, thinkingLevelSource: "global-default", fastMode: false }));
    await waitFor(() => expect(effortLabel()).toBe("Medium"));
    await openPanel();
    fireEvent.click(screen.getByRole("radio", { name: "Max" }));
    fireEvent.click(screen.getByRole("switch", { name: /Fast mode/ }));
    expect(queued).toHaveLength(0);
    expect(effortLabel()).toBe("Medium");
    fireEvent.click(applyButton());
    await waitFor(() => expect(effortLabel()).toBe("Max"));

    // An Admin effort default moves the inherited level; the model-choice
    // revision re-reads chat.activity while the pick still waits.
    act(() => context!.restoreSettings({ thinkingLevel: "high", thinkingLevelIsOverride: false, thinkingLevelSource: "model-default", fastMode: false }));
    expect(effortLabel()).toBe("Max");
    expect(context!.activeEffortIsOverride).toBe(true);
    expect(context!.activeFast).toBe(true);

    await pick(OTHER);
    await waitFor(() => expect(modelLabel()).toBe(OTHER.name));
    expect(queued.at(-1)).toStrictEqual({ model: ref(OTHER), thinkingLevel: "max" });
  });

  it("says the cost was shown with a Fast mode turned on here, and never sends one only read from the server", async () => {
    const turnedOn = { fastMode: true, fastModeCostShown: true };
    let draft: unknown;
    await renderChat();
    act(() => context!.restoreSettings({ fastMode: true }));
    act(() => {
      draft = context!.consumePendingSessionSettings();
    });
    expect(draft).toEqual({});

    act(() => context!.selectFast(true));
    act(() => context!.selectFast(false));
    act(() => {
      draft = context!.consumePendingSessionSettings();
    });
    expect(draft).toEqual({ fastMode: false });

    act(() => context!.selectFast(true));
    act(() => {
      draft = context!.consumePendingSessionSettings();
    });
    expect(draft).toEqual(turnedOn);
    cleanup();

    await renderChat({ live: true, running: true });
    act(() => context!.selectFast(true));
    expect(queued.at(-1)).toEqual(turnedOn);
    act(() => context!.selectFast(false));
    expect(queued.at(-1)).toEqual({ fastMode: false });
  });

  it("puts the effort, fast mode and the hourglass back when a waiting change is retracted", async () => {
    state.list = (state.list as ModelChoice[]).map((m) =>
      m.id === FLAGSHIP.id ? { ...m, effort: { ...m.effort!, toggles: { fast: true } } } : m,
    );
    await renderChat({ live: true, running: true });
    act(() => context!.restoreSettings({ thinkingLevel: "medium", thinkingLevelIsOverride: false, fastMode: false }));
    await openPanel();
    fireEvent.click(screen.getByRole("radio", { name: "Max" }));
    fireEvent.click(screen.getByRole("switch", { name: /Fast mode/ }));
    fireEvent.click(applyButton());
    // The server's level moves while the change waits.
    act(() => context!.restoreSettings({ thinkingLevel: "high", thinkingLevelIsOverride: false }));
    expect(context!.pendingApply).toBe(true);

    // Clicking the model in use retracts the waiting change.
    await pick(FLAGSHIP);
    await waitFor(() => expect(effortLabel()).toBe("High"));
    expect(context!.activeEffortIsOverride).toBe(false);
    expect(context!.activeFast).toBe(false);
    expect(context!.pendingApply).toBe(false);
  });

  it("stages effort on a live Astra chat until Use, records once on Use without changing model, and discards on close (T-f8dd85d45328)", async () => {
    const ASTRA = {
      ...fixtureModel("api-flagship"),
      id: "gpt-6.2-astra",
      name: "GPT-6.2 Astra",
      provider: "openai",
      connected: true,
      effort: { ...spec(["low", "medium", "high", "xhigh", "max"], "high"), native: "medium", toggles: { fast: true } },
      configuredEffort: "high",
    } as ModelChoice;
    state.list = [ASTRA, ...(state.list as ModelChoice[])];
    const { setServerPin } = await renderChat({ live: true, running: true });
    setServerPin(ref(ASTRA));
    act(() => context!.restoreSettings({ thinkingLevel: "high", thinkingLevelIsOverride: false, thinkingLevelSource: "model-default" }));
    await waitFor(() => expect(modelLabel()).toBe("GPT-6.2 Astra"));
    expect(effortLabel()).toBe("High");

    await openPanel(ASTRA);
    expect(applyButton()).toBeDisabled();

    // Selecting Extra stages it in the picker without updating live effort or posting to the chat.
    fireEvent.click(screen.getByRole("radio", { name: "Extra" }));
    expect(applyButton()).toBeEnabled();
    expect(effortLabel()).toBe("High");
    expect(queued).toHaveLength(0);

    // Reselecting High clears the pending change and disables Use.
    fireEvent.click(screen.getByRole("radio", { name: "High (recommended)" }));
    expect(applyButton()).toBeDisabled();
    expect(queued).toHaveLength(0);

    // Staging Max then closing without Use discards it and posts nothing.
    fireEvent.click(screen.getByRole("radio", { name: "Max" }));
    expect(applyButton()).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(queued).toHaveLength(0);
    expect(effortLabel()).toBe("High");

    // Reopening starts at High; staging Extra and pressing Use applies and records once on the same model.
    await ensureOpen(ASTRA);
    expect(screen.getByRole("radio", { name: "High (recommended)" })).toHaveAttribute("aria-checked", "true");
    expect(applyButton()).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: "Extra" }));
    fireEvent.click(applyButton());
    await waitFor(() => expect(effortLabel()).toBe("Extra"));
    expect(queued).toStrictEqual([{ thinkingLevel: "xhigh" }]);
    expect(context!.activeModel).toBe(ref(ASTRA));
    expect(modelLabel()).toBe("GPT-6.2 Astra");
  });

  it("stages effort on a second effort-capable model following routing and records once on Use without pinning (T-f8dd85d45328)", async () => {
    await renderChat({ live: true, running: true });
    act(() => context!.restoreSettings({ thinkingLevel: "high", thinkingLevelIsOverride: false, thinkingLevelSource: "model-default" }));
    await waitFor(() => expect(effortLabel()).toBe("High"));

    await openPanel();
    fireEvent.click(screen.getByRole("radio", { name: "Low" }));
    expect(applyButton()).toBeEnabled();
    expect(effortLabel()).toBe("High");
    expect(queued).toHaveLength(0);

    fireEvent.click(applyButton());
    await waitFor(() => expect(effortLabel()).toBe("Low"));
    expect(queued).toStrictEqual([{ thinkingLevel: "low" }]);
    expect(context!.activeModel).toBeNull();
    expect(modelLabel()).toBe(FLAGSHIP.name);
  });

  it("credits the route only with an entry's own level, and keeps its tag over Recommended", async () => {
    state.agentRoute = { primary: ref(FLAGSHIP), efforts: { [ref(FLAGSHIP)]: { level: "xhigh", source: "model-default" } } };
    await renderChat();
    await openPanel();
    // The model lands on its model default; nothing says the route set it.
    await waitFor(() => expect(effortLabel()).toBe("Extra"));
    const panel = document.querySelector<HTMLElement>("[data-model-picker-panel]")!;
    expect(within(panel).queryByText("Set by your route")).toBeNull();
    expect(panel.querySelector("[data-route-mark]")).toBeNull();

    // The route's entry carries the catalogue default as its own level.
    state.agentRoute = { primary: ref(FLAGSHIP), efforts: { [ref(FLAGSHIP)]: { level: "high", source: "entry" } } };
    emit("routing.event", { type: "route.table_updated" });
    await waitFor(() => expect(effortLabel()).toBe("High"));
    await waitFor(() => expect(within(panel).getByText("Set by your route")).toBeInTheDocument());
    expect(within(panel).queryByText("Recommended")).toBeNull();
    expect(screen.getByRole("radio", { name: "High (recommended, set by your route)" })).toBeInTheDocument();
  });
});

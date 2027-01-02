/** @vitest-environment jsdom */

/**
 * The composer's one model-and-effort picker (private-repo/1p/plans/ui-shell/ B53, B55,
 * B56; design A of model-picker-mock.html). The context and the catalogue are
 * stubbed here; model-effort-live-updates.test.tsx drives the real ones.
 */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelChoice, ModelEffortSpec } from "@/monitors/hooks";
import { fixtureModel, fixtureModels, fixtureProviderAccount } from "@/test/helpers/models";

const mocks = vi.hoisted(() => ({
  models: [] as unknown[],
  /** Every catalogue row, connected or not; the connected rows when null. */
  allModels: null as unknown[] | null,
  providers: [] as unknown[],
  /** Rows models.get knows that the connected list may not (a model left the list). */
  lookupRows: [] as unknown[],
  ctx: null as Record<string, unknown> | null,
  mobile: false,
  resolveCalls: [] as Array<{ ref: unknown; servingProvider: unknown }>,
  /** Refs whose models.get has not answered yet. */
  unsettled: new Set<string>(),
  /** The `models.purposes` answer the Auto choice reads. */
  purposes: null as unknown,
}));

vi.mock("@/monitors/hooks", () => ({
  useConnectedModels: () => ({
    models: mocks.models,
    allModels: mocks.allModels ?? mocks.models,
    providers: mocks.providers,
    loading: false,
    error: null,
  }),
  useSingleModelLookup: (provider: string | null, id: string | null) => {
    if (!provider || !id) return { model: null, settled: true };
    if (mocks.unsettled.has(`${provider}/${id}`)) return { model: null, settled: false };
    const rows = [...(mocks.models as ModelChoice[]), ...(mocks.lookupRows as ModelChoice[])];
    return { model: rows.find((m) => m.provider === provider && m.id === id) ?? null, settled: true };
  },
  splitModelRef: (ref: string | null | undefined) => {
    if (!ref) return [null, null];
    const i = ref.indexOf("/");
    return i < 0 ? [null, ref] : [ref.slice(0, i), ref.slice(i + 1)];
  },
}));
vi.mock("@/gateway/modelPurposesApi", () => ({ useModelPurposes: () => ({ purposes: mocks.purposes }) }));
vi.mock("@/contexts/ChatModelContext", () => ({ useChatModelOptional: () => mocks.ctx }));
const routingApi = vi.hoisted(() => ({ getTable: async () => ({}) }));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => routingApi }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mocks.mobile }));
vi.mock("@/components/ModelInfoModal", () => ({
  ModelInfoModal: ({ model }: { model: ModelChoice }) => <div data-testid="model-info">{model.name}</div>,
}));
vi.mock("@/lib/resolveModelRow", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/resolveModelRow")>();
  return {
    resolveModelRow: (rows: unknown[], ref: unknown, options?: { servingProvider?: unknown }) => {
      mocks.resolveCalls.push({ ref, servingProvider: options?.servingProvider ?? null });
      return real.resolveModelRow(rows as never, ref as never, options as never);
    },
  };
});

import postcss, { type AtRule } from "postcss";
import tailwindcss from "tailwindcss";
import { ModelEffortPicker } from "@/components/chat/model-picker/ModelEffortPicker";
import { ComposerModelControlsReveal } from "@/components/chat/ComposerModelControlsReveal";
import { resolveProviderFamily } from "@/components/modelProviders";
import { effortLevelNote, thinkingNote } from "@/lib/effort-notes";
import { requestModelSelection } from "@/lib/selectModelEvent";
import type { HarnessChatModels } from "@/lib/harness-chat-models";

const spec = (levels: string[], def: string, extra: Partial<ModelEffortSpec> = {}): ModelEffortSpec => ({
  levels,
  native: def,
  default: def,
  ...extra,
});
const BAR = spec(["low", "medium", "high", "xhigh", "max"], "high", { toggles: { fast: true } });

const ref = (m: ModelChoice) => `${m.provider}/${m.id}`;
/** Fixture rows with the fields a test needs added. */
function withEffort(name: string, effort: ModelEffortSpec | undefined, extra: Partial<ModelChoice> = {}): ModelChoice {
  return { ...fixtureModel(name), connected: true, effort, ...extra } as ModelChoice;
}

let FLAGSHIP: ModelChoice;
let MINI: ModelChoice;
let THINKER: ModelChoice;
let PLAN: ModelChoice;

function chatModel(over: Record<string, unknown> = {}) {
  const effective = (over.effectiveModel as string | undefined) ?? ref(FLAGSHIP);
  return {
    activeModel: null,
    confirmedModel: null,
    effectiveModel: effective,
    routingModel: ref(FLAGSHIP),
    defaultModel: ref(FLAGSHIP),
    routedModel: ref(FLAGSHIP),
    modelReady: true,
    activeEffort: null,
    activeEffortIsOverride: null,
    activeEffortSource: null,
    routeThinking: null,
    routedEffort: null,
    routedEntryEfforts: null,
    activeFast: null,
    pendingApply: false,
    modelFallback: null,
    selectModel: vi.fn(),
    selectEffort: vi.fn(),
    selectFast: vi.fn(),
    cancelQueuedModelChange: vi.fn(() => false),
    ...over,
  };
}

function renderPicker(
  props: { currentSessionTokens?: number; onCompactRequest?: () => void; harness?: HarnessChatModels; onOpen?: () => void } = {},
) {
  return render(
    <MemoryRouter>
      <ModelEffortPicker {...props} />
    </MemoryRouter>,
  );
}

const trigger = () => document.querySelector<HTMLButtonElement>("[data-composer-model-trigger]")!;
/**
 * Opens the panel and lets it settle. The panel reads the operator's provider
 * order when it mounts (useOperatorProviderOrder) and that answer lands a tick
 * later; the click runs in an async act so the update lands inside it, not
 * after the test has moved on (React's "not wrapped in act" warning).
 */
async function openPicker() {
  await act(async () => {
    fireEvent.click(trigger());
  });
  const dialog = await screen.findByRole("dialog", { name: "Choose a model" });
  return dialog.querySelector<HTMLElement>("[data-model-picker-panel]")!;
}
const applyButton = () => document.querySelector<HTMLButtonElement>("[data-model-use]")!;
const segment = (name: string) => screen.getByRole("radio", { name });
const row = (m: ModelChoice) => document.querySelector<HTMLElement>(`[data-model-row="${ref(m)}"]`)!;
const pickButton = (m: ModelChoice) => row(m).querySelector<HTMLButtonElement>("[data-picker-item]")!;
const ctx = () => mocks.ctx as ReturnType<typeof chatModel>;

beforeEach(() => {
  FLAGSHIP = withEffort("api-flagship", BAR, { cost: { input: 2, output: 10 } });
  MINI = withEffort("api-mini", spec(["off", "high"], "high"));
  THINKER = withEffort("api-thinker", spec(["adaptive"], "adaptive", { note: "Always thinks." }));
  PLAN = withEffort("plan-default", spec(["off"], "off"));
  mocks.models = [FLAGSHIP, MINI, THINKER, PLAN];
  mocks.allModels = null;
  mocks.providers = [];
  mocks.lookupRows = [];
  mocks.mobile = false;
  mocks.resolveCalls = [];
  mocks.unsettled = new Set();
  mocks.purposes = null;
  mocks.ctx = chatModel();
  delete document.documentElement.dataset.sidebarChatControlsPreserved;
  delete document.documentElement.dataset.sidebarChatModelLabel;
  delete document.documentElement.dataset.sidebarChatEffortLabel;
});
afterEach(cleanup);

describe("the trigger reads model and effort", () => {
  it("shows the bar's level after the name", () => {
    mocks.ctx = chatModel({ activeEffort: "xhigh", activeEffortIsOverride: true });
    renderPicker();
    expect(trigger().querySelector("[data-composer-model-label]")?.textContent).toBe(FLAGSHIP.name);
    expect(trigger().querySelector("[data-composer-effort-label]")?.textContent).toBe("Extra");
  });

  it("shows the name alone for a model without a thinking step", () => {
    mocks.ctx = chatModel({ effectiveModel: ref(PLAN), activeEffort: "off" });
    renderPicker();
    expect(trigger().querySelector("[data-composer-model-label]")?.textContent).toBe(PLAN.name);
    expect(trigger().querySelector("[data-composer-effort-label]")).toBeNull();
  });

  it("shows the one level of a fixed model", () => {
    mocks.ctx = chatModel({ effectiveModel: ref(THINKER) });
    renderPicker();
    expect(trigger().querySelector("[data-composer-effort-label]")?.textContent).toBe("Auto");
  });

  it("says Thinking off, or the on level, for the switch", () => {
    mocks.ctx = chatModel({ effectiveModel: ref(MINI), activeEffort: "off", activeEffortIsOverride: true });
    const { unmount } = renderPicker();
    expect(trigger().querySelector("[data-composer-effort-label]")?.textContent).toBe("Thinking off");
    unmount();
    mocks.ctx = chatModel({ effectiveModel: ref(MINI), activeEffort: "high", activeEffortIsOverride: true });
    renderPicker();
    expect(trigger().querySelector("[data-composer-effort-label]")?.textContent).toBe("High");
  });

  it("carries the fast glyph only while fast mode is on and the model has it", () => {
    mocks.ctx = chatModel({ activeFast: true });
    const { unmount } = renderPicker();
    expect(within(trigger()).getByText(", fast mode on")).toBeInTheDocument();
    unmount();
    mocks.ctx = chatModel({ effectiveModel: ref(MINI), activeFast: true });
    renderPicker();
    expect(within(trigger()).queryByText(", fast mode on")).toBeNull();
  });

  it("names the serving model in the warn tone during a fallback (ruling 2026-09-11)", () => {
    mocks.ctx = chatModel({
      modelFallback: { selected: ref(FLAGSHIP), active: ref(MINI), reason: "rate limited" },
    });
    renderPicker();
    expect(trigger().querySelector("[data-composer-model-label]")?.textContent).toBe(MINI.name);
    expect(trigger().className).toContain("tone-warning-fg");
    expect(within(trigger()).getByText("(running on a fallback)")).toBeInTheDocument();
  });

  // T-01ba3cb8b672: a turn that runs on an account billing per use says so on the chip, whether or not it is a
  // fallback (a pin left on Player One Provider while the plan rests), and a plan says nothing.
  // T-cbf778d4a8f4: a provider with a plan sign-in and a key reads as in-plan on its own, so the chip asks the chat's
  // own account (chat.activity `accountBilling`) for the model's provider when the chat names one.
  it("follows the chat's own account on the model's provider, not the provider's phrase", () => {
    mocks.models = [{ ...FLAGSHIP, billing: "in_your_plan" }, MINI, THINKER, PLAN];
    mocks.ctx = chatModel({ accountBilling: [{ provider: FLAGSHIP.provider, billing: "pay_per_use" }] });
    const movedToKey = renderPicker();
    expect(trigger().querySelector("[data-composer-model-billing]")?.textContent).toBe("Pay per use");
    movedToKey.unmount();

    // The account on the sign-in quiets a provider phrase that bills.
    mocks.models = [{ ...FLAGSHIP, billing: "pay_per_use" }, MINI, THINKER, PLAN];
    mocks.ctx = chatModel({ accountBilling: [{ provider: FLAGSHIP.provider, billing: "in_your_plan" }] });
    const onPlan = renderPicker();
    expect(trigger().querySelector("[data-composer-model-billing]")).toBeNull();
    onPlan.unmount();

    // Another provider's account says nothing about this model: the provider's phrase answers.
    mocks.ctx = chatModel({ accountBilling: [{ provider: "elsewhere", billing: "in_your_plan" }] });
    renderPicker();
    expect(trigger().querySelector("[data-composer-model-billing]")?.textContent).toBe("Pay per use");
  });

  it("says Pay per use on the chip for a model that bills per use, fallback or not", () => {
    mocks.models = [{ ...FLAGSHIP, billing: "pay_per_use" }, { ...MINI, billing: "in_your_plan" }, THINKER, PLAN];
    mocks.ctx = chatModel();
    const { unmount } = renderPicker();
    expect(trigger().querySelector("[data-composer-model-billing]")?.textContent).toBe("Pay per use");
    unmount();

    mocks.ctx = chatModel({ effectiveModel: ref(MINI) });
    const plan = renderPicker();
    expect(trigger().querySelector("[data-composer-model-billing]")).toBeNull();
    plan.unmount();

    // A fallback names the model serving, and so does the note: MINI's plan, not FLAGSHIP's per-use bill.
    mocks.ctx = chatModel({ modelFallback: { selected: ref(FLAGSHIP), active: ref(MINI), reason: "rate limited" } });
    const fellToPlan = renderPicker();
    expect(trigger().querySelector("[data-composer-model-billing]")).toBeNull();
    fellToPlan.unmount();

    mocks.ctx = chatModel({
      effectiveModel: ref(MINI),
      modelFallback: { selected: ref(MINI), active: ref(FLAGSHIP), reason: "rate limited" },
    });
    renderPicker();
    expect(trigger().querySelector("[data-composer-model-billing]")?.textContent).toBe("Pay per use");
  });

  it("reads Select a model when nothing routable can serve, and a refused send opens the picker straight to the choice", async () => {
    mocks.ctx = chatModel({
      effectiveModel: null,
      routingModel: null,
      defaultModel: null,
      routedModel: null,
      needsModelSelection: true,
    });
    renderPicker();
    expect(trigger().querySelector("[data-composer-model-label]")?.textContent).toBe("Select a model");
    expect(trigger().className).toContain("tone-warning-fg");
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    // The composer asks for the picker when it refuses a send.
    await act(async () => {
      requestModelSelection();
    });
    expect(await screen.findByRole("dialog", { name: "Choose a model" })).toBeInTheDocument();
    expect(trigger()).toHaveAttribute("aria-expanded", "true");
  });

  it("reads the model, not Select, once the chat has a pin", () => {
    mocks.ctx = chatModel({ activeModel: ref(FLAGSHIP), needsModelSelection: true });
    renderPicker();
    expect(trigger().querySelector("[data-composer-model-label]")?.textContent).toBe(FLAGSHIP.name);
  });

  it("marks a change waiting for the next turn", () => {
    mocks.ctx = chatModel({ pendingApply: true });
    renderPicker();
    expect(within(trigger()).getByText("(applies from the next turn)")).toBeInTheDocument();
  });

  it("stays invisible and busy until the route and the row have answered, holding a handoff label meanwhile", () => {
    mocks.ctx = chatModel({ modelReady: false });
    const { unmount } = renderPicker();
    expect(trigger()).toHaveAttribute("aria-busy", "true");
    expect(trigger()).toHaveClass("invisible");
    expect(trigger()).toHaveAttribute("aria-label", "Loading model");
    unmount();

    document.documentElement.dataset.sidebarChatControlsPreserved = "true";
    document.documentElement.dataset.sidebarChatModelLabel = "Previous Model";
    document.documentElement.dataset.sidebarChatEffortLabel = "Max";
    renderPicker();
    expect(trigger()).not.toHaveClass("invisible");
    expect(trigger().querySelector("[data-composer-model-label]")?.textContent).toBe("Previous Model");
    expect(trigger().querySelector("[data-composer-effort-label]")?.textContent).toBe("Max");
  });

  it("is a dialog button whose expanded state follows the panel", async () => {
    renderPicker();
    expect(trigger()).toHaveAttribute("aria-haspopup", "dialog");
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    await openPicker();
    expect(trigger()).toHaveAttribute("aria-expanded", "true");
    // The mock's trigger chevron points down open or closed; only the row
    // expanders turn (B56).
    expect(trigger().querySelector("svg.lucide-chevron-down")?.getAttribute("class")).not.toContain("rotate");
  });
});

/**
 * B63 (operator, 2026-10-13): where the composer leaves the trigger under
 * 200px of room, every portrait phone, it shows the model alone; with more
 * room it reads "<model> · <effort>". The room is a size container (the model
 * controls' wrapper), so the rule is CSS: jsdom cannot lay it out, so these
 * tests pin the classes on the real elements and compile those classes with
 * Tailwind to pin the rule they make. The live check is the screenshots in
 * .local/shell-shots/picker-narrow/.
 */
describe("a narrow room shows the model alone (B63)", () => {
  function renderInRoom() {
    return render(
      <MemoryRouter>
        <ComposerModelControlsReveal ready>
          <ModelEffortPicker />
        </ComposerModelControlsReveal>
      </MemoryRouter>,
    );
  }
  const room = () => document.querySelector<HTMLElement>("[data-composer-model-controls]")!;
  const effortLabel = () => trigger().querySelector<HTMLElement>("[data-composer-effort-label]")!;
  const dot = () => effortLabel().previousElementSibling!.previousElementSibling as HTMLElement;
  const classes = (el: Element) => (el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  const NARROW = "@container_model-picker-room_(width<200px)";
  /** The trigger's accessible name. Its spans are flex items, so jsdom and
   *  Chrome alike space their text apart ("Name , High"); either spacing
   *  passes. */
  const spoken = (text: string) =>
    new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/, /g, "\\s*, ")}$`);

  /** The CSS Tailwind makes from one element's classes: the declarations
   *  under a container query, the ones under no query at all (they hold at
   *  any width), and the container queries it wrote. */
  async function compiled(el: Element) {
    const raw = `<div class="${classes(el).join(" ")}"></div>`;
    const result = await postcss([
      tailwindcss({ content: [{ raw, extension: "html" }], corePlugins: { preflight: false } }),
    ]).process("@tailwind utilities;", { from: undefined });
    const narrow: Record<string, string> = {};
    const always: Record<string, string> = {};
    const queries = new Set<string>();
    result.root.walkDecls((decl) => {
      const parent = decl.parent?.parent;
      const query = parent?.type === "atrule" ? (parent as AtRule) : null;
      if (!query) always[decl.prop] = decl.value;
      else if (query.name === "container") {
        queries.add(`@container ${query.params}`);
        narrow[decl.prop] = decl.value;
      }
    });
    return { narrow, always, queries: [...queries] };
  }

  it("keeps the effort word in the DOM, the handoff's attribute and the accessible name, hidden only in a narrow room", () => {
    mocks.ctx = chatModel({ activeEffort: "xhigh", activeEffortIsOverride: true });
    renderInRoom();
    expect(effortLabel()).toHaveTextContent("Extra");
    expect(trigger()).toHaveAccessibleName(spoken(`Model and effort: ${FLAGSHIP.name}, Extra`));
    // Visually hidden in the narrow room, never display:none, which would
    // take it out of the accessible name.
    expect(classes(effortLabel()).filter((c) => /sr-only|hidden|invisible/.test(c))).toEqual([`[${NARROW}]:sr-only`]);
    expect(classes(dot())).toContain(`[${NARROW}]:hidden`);
    // The model name never gives way to the rule.
    expect(classes(trigger().querySelector("[data-composer-model-label]")!).join(" ")).not.toContain("@container");
  });

  it("holds the same in the fallback look (B62) and during a sidebar handoff", () => {
    mocks.ctx = chatModel({ modelFallback: { selected: ref(FLAGSHIP), active: ref(MINI), reason: "rate limited" } });
    const { unmount } = renderInRoom();
    expect(trigger().className).toContain("tone-warning-fg");
    expect(trigger()).toHaveAccessibleName(spoken(`Model and effort: ${MINI.name} (running on a fallback), High`));
    expect(classes(effortLabel())).toContain(`[${NARROW}]:sr-only`);
    unmount();

    mocks.ctx = chatModel({ modelReady: false });
    document.documentElement.dataset.sidebarChatControlsPreserved = "true";
    document.documentElement.dataset.sidebarChatModelLabel = "Previous Model";
    document.documentElement.dataset.sidebarChatEffortLabel = "Max";
    renderInRoom();
    expect(effortLabel()).toHaveTextContent("Max");
    expect(classes(effortLabel())).toContain(`[${NARROW}]:sr-only`);
  });

  it("makes the model controls' wrapper the room the rule measures", async () => {
    renderInRoom();
    expect(room()).toContainElement(trigger());
    const { always, queries } = await compiled(room());
    expect(always["container-type"]).toBe("inline-size");
    expect(always["container-name"]).toBe("model-picker-room");
    expect(queries).toEqual([]);
  });

  it("compiles to a query on that room: under 200px the word is out of sight but still read, the dot gone", async () => {
    renderInRoom();
    const effort = await compiled(effortLabel());
    expect(effort.queries).toEqual(["@container model-picker-room (width<200px)"]);
    expect(effort.narrow).toMatchObject({ position: "absolute", width: "1px", height: "1px", clip: "rect(0, 0, 0, 0)" });
    expect(effort.narrow.display).toBeUndefined();
    const marker = await compiled(dot());
    expect(marker.queries).toEqual(["@container model-picker-room (width<200px)"]);
    expect(marker.narrow).toEqual({ display: "none" });
  });

  it("compiles nothing that hides the word or the dot in a wide room", async () => {
    renderInRoom();
    for (const el of [effortLabel(), dot(), trigger()]) {
      const { always } = await compiled(el);
      expect(Object.keys(always).length).toBeGreaterThan(0);
      expect(always.display).not.toBe("none");
      expect(always.position).not.toBe("absolute");
      expect(always.clip).toBeUndefined();
      expect(always.visibility).toBeUndefined();
    }
  });

  it("clips the whole model, effort and routing line with an ellipsis inside the trigger at narrow widths", async () => {
    mocks.ctx = chatModel({
      activeEffort: "high",
      activeEffortIsOverride: true,
      routeDecision: { source: "default_pool", label: "Default Pool order" },
    });
    renderInRoom();
    expect(classes(trigger())).toContain("max-w-full");
    const run = trigger().querySelector<HTMLElement>("[data-composer-model-text]")!;
    expect(run).toBeTruthy();
    expect(run).toContainElement(trigger().querySelector("[data-composer-model-label]")!);
    expect(run).toContainElement(effortLabel());
    expect(run).toContainElement(trigger().querySelector("[data-composer-model-actor]")!);
    const { always } = await compiled(run);
    expect(always.overflow).toBe("hidden");
    expect(always["text-overflow"]).toBe("ellipsis");
    expect(always["white-space"]).toBe("nowrap");
    expect(always["min-width"]).toBe("0px");
  });

  it("drops a trailing part and its bullet when it cannot show at least a few letters, while keeping it when enough room exists", () => {
    const callbacks: Array<() => void> = [];
    const OriginalRO = globalThis.ResizeObserver;
    class FakeRO {
      constructor(cb: ResizeObserverCallback) {
        callbacks.push(() => cb([], this as unknown as ResizeObserver));
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = FakeRO as unknown as typeof ResizeObserver;
    try {
      mocks.ctx = chatModel({
        activeEffort: "high",
        activeEffortIsOverride: true,
        routeDecision: { source: "default_pool", label: "Default order" },
      });
      renderInRoom();
      const run = trigger().querySelector<HTMLElement>("[data-composer-model-text]")!;
      const parts = Array.from(run.querySelectorAll<HTMLElement>("[data-composer-model-part]"));
      expect(parts).toHaveLength(2);
      const [effortPart, actorPart] = parts;
      const effortText = effortPart.querySelector<HTMLElement>("[data-composer-part-text]")!;
      const actorText = actorPart.querySelector<HTMLElement>("[data-composer-part-text]")!;

      let runClientWidth = 160;
      Object.defineProperty(run, "clientWidth", { configurable: true, get: () => runClientWidth });
      Object.defineProperty(run, "scrollWidth", {
        configurable: true,
        get: () => (actorPart.dataset.partClipped === "true" ? 134 : 209),
      });
      run.getBoundingClientRect = () => ({ left: 20, right: 20 + runClientWidth, width: runClientWidth, top: 0, bottom: 16, height: 16, x: 20, y: 0, toJSON: () => ({}) });
      effortText.getBoundingClientRect = () => ({ left: 120, right: 146, width: 26, top: 0, bottom: 16, height: 16, x: 120, y: 0, toJSON: () => ({}) });
      // At 160px wide, only 11px of the trailing actor text fits -> drop it and its bullet.
      actorText.getBoundingClientRect = () => ({ left: 169, right: 229, width: 60, top: 0, bottom: 16, height: 16, x: 169, y: 0, toJSON: () => ({}) });

      for (const cb of callbacks) cb();
      expect(actorPart.getAttribute("data-part-clipped")).toBe("true");
      expect(effortPart.getAttribute("data-part-clipped")).toBeNull();
      expect(classes(actorPart)).toContain("data-[part-clipped=true]:sr-only");

      // At 197px wide, 48px of the actor text fits -> keep it so it truncates cleanly ("Default…").
      runClientWidth = 197;
      for (const cb of callbacks) cb();
      expect(actorPart.getAttribute("data-part-clipped")).toBeNull();
      expect(effortPart.getAttribute("data-part-clipped")).toBeNull();
    } finally {
      globalThis.ResizeObserver = OriginalRO;
    }
  });

  // The billing words get a second line of their own in a narrow room, whole or not drawn at all (phone model button).
  const runOf = () => trigger().querySelector<HTMLElement>("[data-composer-model-text]")!;
  const billingPart = () => trigger().querySelector<HTMLElement>('[data-composer-model-part="billing"]');
  const bills = () => {
    mocks.models = [{ ...FLAGSHIP, billing: "pay_per_use" }, MINI, THINKER, PLAN];
  };

  it("gives the billing words a second line of their own, 11px, left-aligned, in any room up to a phone's widest", async () => {
    bills();
    renderInRoom();
    const part = billingPart()!;
    const words = part.querySelector<HTMLElement>("[data-composer-model-billing]")!;
    const stacked = "@container model-picker-room (width<250px)";
    const second = await compiled(part);
    expect(second.queries).toEqual([stacked]);
    expect(second.narrow).toMatchObject({ display: "block", "font-size": "11px" });
    expect(second.always.display).toBeUndefined();
    expect(second.always["font-size"]).toBeUndefined();
    const lines = await compiled(runOf());
    expect(lines.queries).toEqual([stacked]);
    expect(lines.narrow).toMatchObject({ "line-height": "13px", "text-align": "left" });
    expect(lines.always["line-height"]).toBeUndefined();
    expect(lines.always["text-align"]).toBeUndefined();
    // No dot before the words on their own line, in the same rooms.
    const dotBefore = await compiled(part.querySelector<HTMLElement>("[aria-hidden]")!);
    expect(dotBefore.queries).toEqual([stacked]);
    expect(dotBefore.narrow).toEqual({ display: "none" });
    // The room no longer hides the words; only a clip can, and a clip keeps them in the accessible name.
    expect(classes(words).join(" ")).not.toContain("sr-only");
    expect(classes(part)).toContain("data-[part-clipped=true]:sr-only");
    expect(trigger()).toHaveAccessibleName(/, Pay per use$/);
  });

  it("stays one line, as before, for a model that does not bill", async () => {
    mocks.models = [{ ...FLAGSHIP, billing: "in_your_plan" }, MINI, THINKER, PLAN];
    renderInRoom();
    expect(billingPart()).toBeNull();
    expect((await compiled(runOf())).narrow).toEqual({});
    expect(classes(runOf()).join(" ")).not.toContain("leading-");
  });

  it("keeps the warning sign before the name when the words get their line", () => {
    bills();
    mocks.ctx = chatModel({
      effectiveModel: ref(MINI),
      modelFallback: { selected: ref(MINI), active: ref(FLAGSHIP), reason: "rate limited" },
    });
    renderInRoom();
    const sign = trigger().querySelector("svg")!;
    expect(runOf().contains(sign)).toBe(false);
    expect(sign.compareDocumentPosition(runOf()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(classes(sign).join(" ")).not.toContain("@container");
    expect(trigger().className).toContain("tone-warning-fg");
    expect(billingPart()).not.toBeNull();
  });

  it("shows the second line whole or not at all, and a clipped one is still in the accessible name", () => {
    const callbacks: Array<() => void> = [];
    const OriginalRO = globalThis.ResizeObserver;
    class FakeRO {
      constructor(cb: ResizeObserverCallback) {
        callbacks.push(() => cb([], this as unknown as ResizeObserver));
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = FakeRO as unknown as typeof ResizeObserver;
    // jsdom has no Tailwind: this stands in for the narrow room's rule that makes the words a block of their own.
    const narrow = document.createElement("style");
    narrow.textContent = '[data-composer-model-part="billing"] { display: block; }';
    try {
      bills();
      renderInRoom();
      const run = runOf();
      const part = billingPart()!;
      const words = part.querySelector<HTMLElement>("[data-composer-part-text]")!;
      const rect = (left: number, width: number) =>
        ({ left, right: left + width, width, top: 0, bottom: 13, height: 13, x: left, y: 0, toJSON: () => ({}) }) as DOMRect;
      let width = 107;
      Object.defineProperty(run, "clientWidth", { configurable: true, get: () => width });
      // The name is cut in every case below; the words are what is under test.
      Object.defineProperty(run, "scrollWidth", { configurable: true, get: () => 164 });
      run.getBoundingClientRect = () => rect(61, width);
      words.getBoundingClientRect = () => rect(140, 60);
      const clipped = () => part.getAttribute("data-part-clipped");

      // A wide room has no block rule: the few-letters rule still decides, as before.
      for (const cb of callbacks) cb();
      expect(clipped()).toBe("true");

      document.head.appendChild(narrow);
      for (const cb of callbacks) cb();
      expect(clipped()).toBeNull();
      width = 61;
      for (const cb of callbacks) cb();
      expect(clipped()).toBeNull();
      width = 37;
      for (const cb of callbacks) cb();
      expect(clipped()).toBe("true");
      expect(trigger()).toHaveAccessibleName(/, Pay per use$/);
    } finally {
      narrow.remove();
      globalThis.ResizeObserver = OriginalRO;
    }
  });
});

describe("the panel", () => {
  it("offers Your routing in the bar, naming the routed model, chosen while the chat follows it", async () => {
    renderPicker();
    await openPicker();
    expect(segment("Your routing")).toHaveAttribute("aria-checked", "true");
    expect(document.querySelector("[data-model-use-bar]")).toHaveTextContent(
      `Your routing settings choose the model. Right now that is ${FLAGSHIP.name}.`,
    );
    // Nothing to apply: the chat already follows it.
    expect(applyButton()).toBeDisabled();
    // Design A: while the chat follows, no model row is current. The routed
    // model carries the default star alone, no fill or tick.
    expect(within(row(FLAGSHIP)).getByLabelText("routing default")).toBeInTheDocument();
    expect(row(FLAGSHIP)).not.toHaveAttribute("data-selected");
    expect(pickButton(FLAGSHIP)).not.toHaveAttribute("aria-current");
    expect(within(row(FLAGSHIP)).queryByLabelText("in use")).toBeNull();
    expect(document.querySelectorAll("[data-model-row][data-selected]")).toHaveLength(0);
    expect(document.querySelectorAll("[data-model-row][data-highlighted]")).toHaveLength(0);
  });

  it("names the agent's routed model, not the global default", async () => {
    mocks.ctx = chatModel({ routingModel: ref(MINI), effectiveModel: ref(MINI), defaultModel: ref(FLAGSHIP) });
    renderPicker();
    await openPicker();
    expect(document.querySelector("[data-model-use-bar]")).toHaveTextContent(`Right now that is ${MINI.name}.`);
    // The default star marks what following gives, too.
    expect(within(row(MINI)).getByLabelText("routing default")).toBeInTheDocument();
    expect(within(row(FLAGSHIP)).queryByLabelText("routing default")).toBeNull();
  });

  it("shows a plain unavailable line and hides effort when no account is connected (never a fake Model placeholder)", async () => {
    mocks.models = [];
    mocks.providers = [];
    mocks.ctx = chatModel({
      effectiveModel: null,
      routingModel: null,
      activeModel: null,
      defaultModel: null,
      modelReady: true,
      needsModelSelection: true,
    });
    renderPicker();
    expect(trigger().querySelector("[data-composer-model-label]")?.textContent).toBe("Select a model");
    await openPicker();
    const bar = document.querySelector("[data-model-use-bar]")!;
    expect(bar).toHaveTextContent("No model is available right now.");
    expect(bar.textContent).not.toContain("Right now that is");
    expect(bar.textContent).not.toContain("Model.");
    expect(bar.textContent).not.toContain("In use");
    expect(document.querySelector("[data-effort-shape]")).toBeNull();
    expect(document.body.textContent).not.toContain("for Model");
  });

  it("never falls back to the placeholder Model name while routing has not settled yet", async () => {
    mocks.models = [];
    mocks.providers = [];
    mocks.ctx = chatModel({
      effectiveModel: null,
      routingModel: null,
      activeModel: null,
      defaultModel: null,
      modelReady: false,
      needsModelSelection: false,
    });
    renderPicker();
    await openPicker();
    const bar = document.querySelector("[data-model-use-bar]")!;
    expect(bar).toHaveTextContent("Your routing settings choose the model. It is not known yet.");
    expect(bar.textContent).not.toContain("Right now that is Model");
    expect(document.querySelector("[data-effort-shape]")).toBeNull();
  });

  it("un-pins through Your routing and Use", async () => {
    mocks.ctx = chatModel({ activeModel: ref(MINI), effectiveModel: ref(MINI) });
    renderPicker();
    await openPicker();
    expect(applyButton()).toBeDisabled();
    fireEvent.click(segment("Your routing"));
    // Highlighted only, until Use.
    expect(ctx().selectModel).not.toHaveBeenCalled();
    expect(applyButton()).toBeEnabled();
    fireEvent.click(applyButton());
    expect(ctx().selectModel).toHaveBeenCalledWith(null, null);
  });

  it("lists the provider's models with every state: tick, pinned, only when picked, top effort, chips, tagline", async () => {
    // A model Player One does not use by itself wears the runtime's mark; one in no chain is still used automatically.
    const manual = { ...MINI, routed: false, notRoutable: { level: "model" as const, reason: "model_placed_not_routable" } };
    const outOfChains = { ...THINKER, routed: false };
    mocks.models = [FLAGSHIP, manual, outOfChains, PLAN];
    mocks.ctx = chatModel({ activeModel: ref(FLAGSHIP) });
    renderPicker();
    await openPicker();
    const flagship = row(FLAGSHIP);
    expect(pickButton(FLAGSHIP)).toHaveAttribute("aria-current", "true");
    expect(within(flagship).getByLabelText("in use")).toBeInTheDocument();
    expect(within(flagship).getByText("Pinned")).toBeInTheDocument();
    expect(within(flagship).getByText("200k · Max")).toBeInTheDocument();
    expect(within(flagship).getByText("Agentic")).toBeInTheDocument();
    expect(within(flagship).getByText("Coding")).toBeInTheDocument();
    expect(within(flagship).getByText("Vision")).toBeInTheDocument();
    expect(within(flagship).getByText("Fast")).toBeInTheDocument();
    if (FLAGSHIP.tagline) {
      const description = within(flagship).getByText(FLAGSHIP.tagline);
      expect(description).toBeInTheDocument();
      // One step up from the 11px chips, on its own line height, never cut to one line.
      expect(description).toHaveClass("text-[13px]", "leading-[1.5]");
      expect(description.className).not.toMatch(/truncate|line-clamp|whitespace-nowrap/);
    }
    expect(within(row(manual)).getByText("Only when picked")).toBeInTheDocument();
    expect(within(row(outOfChains)).queryByText("Only when picked")).toBeNull();
    expect(screen.queryByText("Manual only")).toBeNull();
    expect(within(row(manual)).queryByText("Vision")).toBeNull();
  });

  it("sets models graded weak for agent loops apart under Not agentic", async () => {
    renderPicker();
    await openPicker();
    const models = document.querySelector<HTMLElement>('[role=group][aria-label$="models"]')!;
    const label = within(models).getByText("Not agentic");
    const follows = (a: Node, b: Node) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    expect(follows(row(FLAGSHIP), label)).toBe(true);
    expect(follows(label, row(MINI))).toBe(true);
  });

  it("leaves chat-unsupported specialists out", async () => {
    const specialists = fixtureModels().filter((m) => m.capabilities?.chat === "unsupported");
    expect(specialists.length).toBeGreaterThan(0);
    mocks.models = [FLAGSHIP, ...specialists.map((m) => ({ ...m, connected: true }))];
    renderPicker();
    await openPicker();
    expect(row(FLAGSHIP)).toBeTruthy();
    for (const specialist of specialists) {
      expect(document.querySelector(`[data-model-row="${ref(specialist)}"]`), specialist.id).toBeNull();
    }
  });

  it("greys a row the operator turned off, with the red label and no pick (ruling 23)", async () => {
    const off = { ...MINI, capabilities: { agentic: "native" as const }, availability: { state: "unavailable" as const, level: "account" as const, reason: "account_disabled" as const, source: "operator" as const } };
    mocks.models = [FLAGSHIP, off];
    renderPicker();
    await openPicker();
    const chip = within(row(off)).getByText("Off");
    expect(chip.className).toContain("bg-destructive");
    expect(pickButton(off)).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(pickButton(off));
    expect(ctx().selectModel).not.toHaveBeenCalled();
  });

  it("ticks the provider holding the model in use and labels each provider and row with its account kind", async () => {
    const account = (provider: string) => {
      const a = fixtureProviderAccount(provider);
      return {
        provider,
        source: "profile",
        type: "api_key",
        ...(a ? { catalogueAccount: a } : {}),
        catalogueBilling: a?.plan === "always" ? { perToken: false, plan: true } : { perToken: true, plan: false },
      };
    };
    const always = { ...fixtureModel("always-default"), connected: true } as ModelChoice;
    mocks.models = [FLAGSHIP, always];
    mocks.providers = [account(FLAGSHIP.provider), account(always.provider)];
    renderPicker();
    await openPicker();
    const providers = document.querySelector<HTMLElement>("[role=group][aria-label=Providers]")!;
    const apiRow = providers.querySelector<HTMLElement>(`[data-provider="${resolveProviderFamily(FLAGSHIP.provider).id}"]`)!;
    const planRow = providers.querySelector<HTMLElement>(`[data-provider="${resolveProviderFamily(always.provider).id}"]`)!;
    expect(apiRow).toHaveTextContent("API");
    expect(planRow).toHaveTextContent("Sub");
    expect(within(apiRow).getByLabelText("holds the model in use")).toBeInTheDocument();
    expect(within(planRow).queryByLabelText("holds the model in use")).toBeNull();
    expect(within(row(FLAGSHIP)).getByText("API")).toBeInTheDocument();
  });

  it("resolves an ambiguous bare id through the shared rule with the routed provider (#573)", async () => {
    mocks.ctx = chatModel({ effectiveModel: FLAGSHIP.id });
    renderPicker();
    await openPicker();
    const call = mocks.resolveCalls.find((c) => c.ref === FLAGSHIP.id);
    expect(call?.servingProvider).toBe(FLAGSHIP.provider);
  });

  it("ends the provider column with Add an account, linking to Admin, Accounts & Pools", async () => {
    renderPicker();
    await openPicker();
    const link = screen.getByRole("link", { name: /Add an account/ });
    expect(link).toHaveAttribute("href", "/admin/accounts");
  });
});

describe("search across providers", () => {
  it("matches names and ids in every provider, hides the providers without a match and Add an account", async () => {
    renderPicker();
    await openPicker();
    fireEvent.change(screen.getByRole("textbox", { name: "Search all models" }), { target: { value: "fixture plan" } });
    expect(row(PLAN)).toBeTruthy();
    expect(document.querySelector(`[data-model-row="${ref(FLAGSHIP)}"]`)).toBeNull();
    expect(screen.getByText("1 matching")).toBeInTheDocument();
    const providers = document.querySelector<HTMLElement>("[role=group][aria-label=Providers]")!;
    expect(providers.querySelectorAll("[data-provider]")).toHaveLength(1);
    expect(screen.queryByRole("link", { name: /Add an account/ })).toBeNull();

    fireEvent.change(screen.getByRole("textbox", { name: "Search all models" }), { target: { value: "fixture api" } });
    expect(row(FLAGSHIP)).toBeTruthy();
    expect(row(THINKER)).toBeTruthy();

    fireEvent.change(screen.getByRole("textbox", { name: "Search all models" }), { target: { value: "zzz" } });
    expect(screen.getByText("No model matches.")).toBeInTheDocument();
  });
});

describe("provider column", () => {
  const providersColumn = () => document.querySelector<HTMLElement>("[role=group][aria-label=Providers]")!;
  const providerRow = (m: ModelChoice) =>
    providersColumn().querySelector<HTMLElement>(`[data-provider="${resolveProviderFamily(m.provider).id}"]`)!;

  it("switches the models on a click, not on a hover", async () => {
    renderPicker();
    await openPicker();
    expect(row(FLAGSHIP)).toBeTruthy();
    expect(document.querySelector(`[data-model-row="${ref(PLAN)}"]`)).toBeNull();

    // The pointer crossing another provider on its way to the models changes nothing.
    fireEvent.mouseEnter(providerRow(PLAN));
    fireEvent.mouseOver(providerRow(PLAN));
    fireEvent.pointerEnter(providerRow(PLAN));
    expect(row(FLAGSHIP)).toBeTruthy();
    expect(document.querySelector(`[data-model-row="${ref(PLAN)}"]`)).toBeNull();
    expect(providerRow(FLAGSHIP)).toHaveAttribute("aria-current", "true");

    fireEvent.click(providerRow(PLAN));
    expect(row(PLAN)).toBeTruthy();
    expect(document.querySelector(`[data-model-row="${ref(FLAGSHIP)}"]`)).toBeNull();
    expect(providerRow(PLAN)).toHaveAttribute("aria-current", "true");
  });

  it("switches the models on a click in the stacked (phone) layout too", async () => {
    mocks.mobile = true;
    renderPicker();
    await openPicker();
    fireEvent.mouseEnter(providerRow(PLAN));
    expect(document.querySelector(`[data-model-row="${ref(PLAN)}"]`)).toBeNull();
    fireEvent.click(providerRow(PLAN));
    expect(row(PLAN)).toBeTruthy();
  });

  it("switches the models when the keyboard moves to another provider", async () => {
    renderPicker();
    await openPicker();
    providerRow(FLAGSHIP).focus();
    fireEvent.keyDown(providerRow(FLAGSHIP), { key: "ArrowDown" });
    expect(row(PLAN)).toBeTruthy();
    expect(providerRow(PLAN)).toHaveAttribute("aria-current", "true");
  });
});

describe("search by provider name", () => {
  const search = (value: string) =>
    fireEvent.change(screen.getByRole("textbox", { name: "Search all models" }), { target: { value } });
  const rowsShown = () => [...document.querySelectorAll<HTMLElement>("[data-model-row]")].map((r) => r.dataset.modelRow);

  it("lists a provider's models for its display name, its id, and the start of either", async () => {
    renderPicker();
    await openPicker();
    const family = resolveProviderFamily(PLAN.provider);
    for (const query of [family.label, family.id, family.label.slice(0, -2).toUpperCase()]) {
      search(query);
      expect(rowsShown()).toContain(ref(PLAN));
      expect(rowsShown()).not.toContain(ref(FLAGSHIP));
    }
  });

  it("finds the real provider names: claude, anthropic, openai, google, xai", async () => {
    const rows = ["anthropic", "openai", "google", "xai"].map(
      (provider) => ({ ...fixtureModel("api-flagship"), id: `${provider}-model`, provider, connected: true }) as ModelChoice,
    );
    mocks.models = rows;
    mocks.ctx = chatModel({ effectiveModel: ref(rows[0]) });
    renderPicker();
    await openPicker();
    const shown = (query: string) => {
      search(query);
      return rowsShown();
    };
    expect(shown("claude")).toEqual([ref(rows[0])]);
    expect(shown("anthropic")).toEqual([ref(rows[0])]);
    expect(shown("openai")).toEqual([ref(rows[1])]);
    expect(shown("google")).toEqual([ref(rows[2])]);
    expect(shown("gemini")).toEqual([ref(rows[2])]);
    expect(shown("xai")).toEqual([ref(rows[3])]);
  });

  it("puts the provider a query names ahead of models that only match by name, and keeps those", async () => {
    const stray = { ...fixtureModel("api-flagship"), id: "claude-lookalike", name: "Claude lookalike", provider: "xai", connected: true } as ModelChoice;
    const claude = { ...fixtureModel("api-flagship"), id: "sonnet-x", provider: "anthropic", connected: true } as ModelChoice;
    mocks.models = [stray, claude];
    mocks.ctx = chatModel({ effectiveModel: ref(claude) });
    renderPicker();
    await openPicker();
    search("claude");
    expect(rowsShown()).toEqual([ref(claude), ref(stray)]);
  });
});

describe("picking a model", () => {
  it("only highlights a row on a click, and Use pins it and closes the modal", async () => {
    renderPicker();
    await openPicker();
    fireEvent.click(pickButton(THINKER));
    expect(ctx().selectModel).not.toHaveBeenCalled();
    expect(row(THINKER)).toHaveAttribute("data-highlighted");
    expect(segment("This model")).toHaveAttribute("aria-checked", "true");
    expect(document.querySelector("[data-model-use-bar]")).toHaveTextContent(`${THINKER.name} answers every message in this chat.`);
    expect(applyButton()).toBeEnabled();
    fireEvent.click(applyButton());
    expect(ctx().selectModel).toHaveBeenCalledWith(ref(THINKER), null);
    expect(document.querySelector("[data-model-picker-panel]")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("applies a row at once with Enter or a double click", async () => {
    renderPicker();
    await openPicker();
    fireEvent.keyDown(pickButton(THINKER), { key: "Enter" });
    expect(ctx().selectModel).toHaveBeenCalledTimes(1);
    expect(ctx().selectModel).toHaveBeenCalledWith(ref(THINKER), null);
    // Both close the modal, as Use does.
    expect(document.querySelector("[data-model-picker-panel]")).toBeNull();
    await openPicker();
    fireEvent.doubleClick(pickButton(MINI));
    expect(ctx().selectModel).toHaveBeenLastCalledWith(ref(MINI), null);
    expect(document.querySelector("[data-model-picker-panel]")).toBeNull();
  });

  it("greys Use while the highlighted model is the chat's own, and un-greys it on another", async () => {
    mocks.ctx = chatModel({ activeModel: ref(FLAGSHIP) });
    renderPicker();
    await openPicker();
    expect(row(FLAGSHIP)).toHaveAttribute("data-highlighted");
    expect(applyButton()).toBeDisabled();
    expect(document.querySelector("[data-model-use-bar]")).toHaveTextContent(`${FLAGSHIP.name} answers every message`);
    fireEvent.click(pickButton(MINI));
    expect(applyButton()).toBeEnabled();
    // The model in use keeps its tick while another is highlighted.
    expect(within(row(FLAGSHIP)).getByLabelText("in use")).toBeInTheDocument();
    expect(row(FLAGSHIP)).not.toHaveAttribute("data-highlighted");
    // Back to the chat's own model: nothing to apply again.
    fireEvent.click(pickButton(FLAGSHIP));
    expect(applyButton()).toBeDisabled();
    fireEvent.keyDown(pickButton(FLAGSHIP), { key: "Enter" });
    expect(ctx().selectModel).not.toHaveBeenCalled();
  });

  it("keeps a chosen effort when the new model has it (B53)", async () => {
    const other = withEffort("api-snapshot-20260115", spec(["low", "high"], "low"), { capabilities: { agentic: "native" } });
    mocks.models = [FLAGSHIP, other];
    mocks.ctx = chatModel({ activeEffort: "high", activeEffortIsOverride: true });
    renderPicker();
    await openPicker();
    fireEvent.click(pickButton(other));
    fireEvent.click(applyButton());
    // One change: the model and the kept level together.
    expect(ctx().selectModel).toHaveBeenCalledWith(ref(other), "high");
    expect(ctx().selectEffort).not.toHaveBeenCalled();
  });

  it("lets the new model take its own level when it lacks the chosen one, or when the level was inherited", async () => {
    mocks.ctx = chatModel({ activeEffort: "xhigh", activeEffortIsOverride: true });
    const { unmount } = renderPicker();
    await openPicker();
    fireEvent.click(pickButton(MINI));
    fireEvent.click(applyButton());
    // null: MINI takes its own level, and the chosen one comes off the
    // request (the draft or the waiting change) instead of riding along.
    expect(ctx().selectModel).toHaveBeenCalledWith(ref(MINI), null);
    expect(ctx().selectEffort).not.toHaveBeenCalled();
    unmount();

    mocks.ctx = chatModel({ activeEffort: "high", activeEffortIsOverride: false });
    renderPicker();
    await openPicker();
    fireEvent.click(pickButton(MINI));
    fireEvent.click(applyButton());
    expect(ctx().selectModel).toHaveBeenCalledWith(ref(MINI), null);
    expect(ctx().selectEffort).not.toHaveBeenCalled();
  });

  it("keeps the trigger and the effort area on the picked row's levels until its own lookup answers", async () => {
    mocks.unsettled.add(ref(MINI));
    const { rerender } = renderPicker();
    await openPicker();
    fireEvent.click(pickButton(MINI));
    fireEvent.click(applyButton());
    expect(ctx().selectModel).toHaveBeenCalledWith(ref(MINI), null);
    // The context moves to the pick; models.get for it has not answered. (A
    // changed prop gets the re-render past the picker's memo.)
    mocks.ctx = chatModel({ activeModel: ref(MINI), effectiveModel: ref(MINI), activeEffort: "high", activeEffortIsOverride: false });
    rerender(
      <MemoryRouter>
        <ModelEffortPicker currentSessionTokens={1} />
      </MemoryRouter>,
    );
    // The row's own name, not the id's spelling (labelFor's fallback).
    expect(trigger().querySelector("[data-composer-model-label]")?.textContent).toBe(MINI.name);
    expect(trigger()).toHaveAttribute("aria-busy", "false");
    expect(trigger().className).not.toContain("invisible");
    // The modal closed on Use; opened again it holds the picked row's switch, not "no settings", and has nothing left to apply.
    expect(document.querySelector("[data-model-picker-panel]")).toBeNull();
    await openPicker();
    expect(document.querySelector("[data-effort-shape]")?.getAttribute("data-effort-shape")).toBe("switch");
    expect(applyButton()).toBeDisabled();
  });

  it("shows the new model's level in the effort area before the gateway answers", () => {
    // Pinned to MINI, the gateway has not confirmed it, the chat's inherited
    // level was resolved for the previous model.
    mocks.ctx = chatModel({ activeModel: ref(THINKER), confirmedModel: null, effectiveModel: ref(THINKER), activeEffort: "low", activeEffortIsOverride: false });
    renderPicker();
    expect(trigger().querySelector("[data-composer-effort-label]")?.textContent).toBe("Auto");
  });

  it("says what a click will do", async () => {
    mocks.ctx = chatModel({ activeModel: ref(FLAGSHIP) });
    renderPicker();
    await openPicker();
    expect(pickButton(THINKER)).toHaveAttribute("title", `Select ${THINKER.name}, then press Use`);
    expect(pickButton(FLAGSHIP)).toHaveAttribute("title", `${FLAGSHIP.name} is pinned to this chat`);
  });

  it("retracts a queued change when the queued model is applied again", async () => {
    const cancelQueuedModelChange = vi.fn(() => true);
    // Following routing, with a change to the routed model waiting: pinning
    // that model is a new choice, and the context takes the waiting one back.
    mocks.ctx = chatModel({ activeModel: null, cancelQueuedModelChange });
    renderPicker();
    await openPicker();
    fireEvent.click(pickButton(FLAGSHIP));
    fireEvent.click(applyButton());
    expect(cancelQueuedModelChange).toHaveBeenCalled();
    expect(ctx().selectModel).not.toHaveBeenCalled();
  });
});

describe("the effort follows the highlighted row", () => {
  /** A model with its own levels and default, and Fast, unlike the flagship's five. */
  let ALT: ModelChoice;
  beforeEach(() => {
    ALT = withEffort("api-snapshot-20260115", spec(["low", "high"], "low", { toggles: { fast: true } }));
    mocks.models = [FLAGSHIP, MINI, THINKER, PLAN, ALT];
  });
  const effortArea = () => document.querySelector<HTMLElement>("[data-effort-shape]")!;

  it("shows the chat's own effort while its own model is highlighted", async () => {
    mocks.ctx = chatModel({ activeModel: ref(FLAGSHIP), activeEffort: "medium", activeEffortIsOverride: true });
    renderPicker();
    await openPicker();
    expect(effortArea()).toHaveAttribute("data-effort-shape", "bar");
    expect(within(effortArea()).getByRole("radio", { name: "Medium" })).toHaveAttribute("aria-checked", "true");
    expect(effortArea()).toHaveTextContent(`for ${FLAGSHIP.name}`);
  });

  it("shows the highlighted model's levels, recommended level and Fast, not the model in use's", async () => {
    mocks.ctx = chatModel({ activeModel: ref(FLAGSHIP) });
    renderPicker();
    await openPicker();
    expect(within(effortArea()).getAllByRole("radio")).toHaveLength(5);
    expect(within(effortArea()).getByRole("radio", { name: "High (recommended)" })).toBeInTheDocument();

    fireEvent.click(pickButton(ALT));
    // Two levels, the recommended one is Low, and this model has Fast too.
    expect(effortArea()).toHaveTextContent(`for ${ALT.name}`);
    expect(within(effortArea()).getAllByRole("radio").map((r) => r.getAttribute("aria-label"))).toEqual(["Low (recommended)", "High"]);
    expect(within(effortArea()).getByRole("switch", { name: /Fast mode/ })).toBeInTheDocument();

    fireEvent.click(pickButton(MINI));
    // A thinking switch, no Fast.
    expect(effortArea()).toHaveAttribute("data-effort-shape", "switch");
    expect(within(effortArea()).queryByRole("switch", { name: /Fast mode/ })).toBeNull();

    // Back on the model in use: its own effort stages until Use.
    fireEvent.click(pickButton(FLAGSHIP));
    expect(effortArea()).toHaveAttribute("data-effort-shape", "bar");
    fireEvent.click(within(effortArea()).getByRole("radio", { name: "Max" }));
    expect(ctx().selectEffort).not.toHaveBeenCalled();
    expect(applyButton()).toBeEnabled();
    fireEvent.click(applyButton());
    expect(ctx().selectEffort).toHaveBeenCalledTimes(1);
    expect(ctx().selectEffort).toHaveBeenCalledWith("max");
    expect(ctx().selectModel).not.toHaveBeenCalled();
  });

  it("keeps what is set for the highlighted model for Use, and applies nothing before it", async () => {
    mocks.ctx = chatModel({ activeModel: ref(FLAGSHIP) });
    renderPicker();
    await openPicker();
    fireEvent.click(pickButton(ALT));
    fireEvent.click(within(effortArea()).getByRole("radio", { name: "High" }));
    fireEvent.click(within(effortArea()).getByRole("switch", { name: /Fast mode/ }));
    expect(ctx().selectEffort).not.toHaveBeenCalled();
    expect(ctx().selectFast).not.toHaveBeenCalled();
    expect(within(effortArea()).getByRole("radio", { name: "High" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(pickButton(MINI));
    expect(effortArea()).toHaveAttribute("data-effort-shape", "switch");
    expect(ctx().selectModel).not.toHaveBeenCalled();
  });

  it("sends the model, its level and Fast together on Use", async () => {
    mocks.ctx = chatModel({ activeModel: ref(FLAGSHIP) });
    renderPicker();
    await openPicker();
    fireEvent.click(pickButton(ALT));
    fireEvent.click(within(effortArea()).getByRole("radio", { name: "High" }));
    fireEvent.click(within(effortArea()).getByRole("switch", { name: /Fast mode/ }));
    fireEvent.click(applyButton());
    expect(ctx().selectModel).toHaveBeenCalledTimes(1);
    expect(ctx().selectModel).toHaveBeenCalledWith(ref(ALT), "high", true);
    expect(ctx().selectFast).not.toHaveBeenCalled();
    expect(ctx().selectEffort).not.toHaveBeenCalled();
    expect(document.querySelector("[data-model-picker-panel]")).toBeNull();
  });

  it("shows the chat's Fast on for a highlighted model that will run fast, and can turn it off with the switch of model", async () => {
    mocks.ctx = chatModel({ activeModel: ref(FLAGSHIP), activeFast: true });
    renderPicker();
    await openPicker();
    fireEvent.click(pickButton(ALT));
    const fast = () => within(effortArea()).getByRole("switch", { name: /Fast mode/ });
    expect(effortArea()).toHaveTextContent(`for ${ALT.name}`);
    expect(fast()).toHaveAttribute("aria-checked", "true");
    fireEvent.click(fast());
    expect(fast()).toHaveAttribute("aria-checked", "false");
    fireEvent.click(applyButton());
    expect(ctx().selectModel).toHaveBeenCalledWith(ref(ALT), null, false);
    expect(ctx().selectFast).not.toHaveBeenCalled();
  });

  it("shows the chat's Fast on for a highlighted model when the model in use has no Fast", async () => {
    mocks.ctx = chatModel({ activeModel: ref(MINI), effectiveModel: ref(MINI), activeFast: true });
    renderPicker();
    await openPicker();
    expect(within(effortArea()).queryByRole("switch", { name: /Fast mode/ })).toBeNull();
    fireEvent.click(pickButton(ALT));
    expect(within(effortArea()).getByRole("switch", { name: /Fast mode/ })).toHaveAttribute("aria-checked", "true");
    // Use changes the model alone: the chat's switch is on already.
    fireEvent.click(applyButton());
    expect(ctx().selectModel).toHaveBeenCalledWith(ref(ALT), null);
    expect(ctx().selectFast).not.toHaveBeenCalled();
  });

  it("sends the model with its own level when none was set, and leaves Fast alone", async () => {
    mocks.ctx = chatModel({ activeModel: ref(FLAGSHIP) });
    renderPicker();
    await openPicker();
    fireEvent.click(pickButton(ALT));
    fireEvent.click(applyButton());
    expect(ctx().selectModel).toHaveBeenCalledWith(ref(ALT), null);
    expect(ctx().selectFast).not.toHaveBeenCalled();
  });
});

describe("the line under the effort control follows the level (4.0.25: it did not move)", () => {
  const note = () => document.querySelector<HTMLElement>("[data-effort-note]")!;
  let ALT: ModelChoice;
  beforeEach(() => {
    ALT = withEffort("api-snapshot-20260115", spec(["low", "medium", "high"], "medium"));
    mocks.models = [FLAGSHIP, MINI, THINKER, PLAN, ALT];
  });

  it("has a line of its own for every level, and for the thinking switch on and off", () => {
    const levels = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "adaptive"];
    const lines = levels.map((l) => effortLevelNote(l));
    expect(new Set(lines).size).toBe(levels.length);
    expect(lines).not.toContain(effortLevelNote(null));
    expect(thinkingNote(true)).not.toBe(thinkingNote(false));
  });

  it("describes the level the live bar is on, as the chat's level moves", async () => {
    mocks.ctx = chatModel({ activeModel: ref(FLAGSHIP), activeEffort: "low", activeEffortIsOverride: true });
    const { rerender } = renderPicker();
    await openPicker();
    expect(note()).toHaveTextContent(effortLevelNote("low"));
    mocks.ctx = chatModel({ activeModel: ref(FLAGSHIP), activeEffort: "max", activeEffortIsOverride: true });
    rerender(
      <MemoryRouter>
        <ModelEffortPicker currentSessionTokens={1} />
      </MemoryRouter>,
    );
    expect(note()).toHaveTextContent(effortLevelNote("max"));
    expect(note()).not.toHaveTextContent(effortLevelNote("low"));
  });

  it("describes the draft level of a highlighted row as it moves by a click, the keyboard and a click in the area", async () => {
    mocks.ctx = chatModel({ activeModel: ref(FLAGSHIP) });
    renderPicker();
    const panel = await openPicker();
    fireEvent.click(pickButton(ALT));
    const area = panel.querySelector<HTMLElement>("[data-effort-shape]")!;
    // Its own recommended level to begin with.
    expect(note()).toHaveTextContent(effortLevelNote("medium"));
    fireEvent.click(within(area).getByRole("radio", { name: "High" }));
    expect(note()).toHaveTextContent(effortLevelNote("high"));
    fireEvent.keyDown(within(area).getByRole("radio", { name: "High" }), { key: "ArrowLeft" });
    expect(note()).toHaveTextContent(effortLevelNote("medium"));
    fireEvent.keyDown(within(area).getByRole("radio", { name: "Medium (recommended)" }), { key: "Home" });
    expect(note()).toHaveTextContent(effortLevelNote("low"));
    // A click anywhere in the area, measured along the track.
    vi.spyOn(within(area).getByRole("radiogroup"), "getBoundingClientRect").mockReturnValue({
      left: 100, right: 500, top: 0, bottom: 24, width: 400, height: 24, x: 100, y: 0, toJSON: () => ({}),
    });
    fireEvent.click(area, { clientX: 490 });
    expect(note()).toHaveTextContent(effortLevelNote("high"));
  });

  it("changes with the model when another row is highlighted", async () => {
    mocks.ctx = chatModel({ activeModel: ref(FLAGSHIP), activeEffort: "xhigh", activeEffortIsOverride: true });
    renderPicker();
    await openPicker();
    expect(note()).toHaveTextContent(effortLevelNote("xhigh"));
    fireEvent.click(pickButton(ALT));
    // xhigh is not one of ALT's levels: it shows ALT's own.
    expect(note()).not.toHaveTextContent(effortLevelNote("xhigh"));
    expect(note()).toHaveTextContent(effortLevelNote("medium"));
  });

  it("says what the thinking switch means in each state", async () => {
    mocks.ctx = chatModel({ activeModel: ref(FLAGSHIP) });
    renderPicker();
    await openPicker();
    fireEvent.click(pickButton(MINI));
    const toggle = screen.getByRole("switch", { name: "Thinking" });
    expect(note()).toHaveTextContent(thinkingNote(true));
    fireEvent.click(toggle);
    expect(note()).toHaveTextContent(thinkingNote(false));
    fireEvent.click(toggle);
    expect(note()).toHaveTextContent(thinkingNote(true));
  });
});

describe("the bar's choice of who picks (Your routing, Auto)", () => {
  it("offers Auto on a new chat the decision model can answer, and applies it with Use", async () => {
    mocks.ctx = chatModel({ isChatStarted: () => false, selectAuto: vi.fn() });
    mocks.purposes = { purposes: { judgement: { providers: [{ usable: true, default: "a/b" }] } } };
    renderPicker();
    await openPicker();
    fireEvent.click(segment("Auto"));
    expect(document.querySelector("[data-model-use-bar]")).toHaveTextContent("Arc picks the best model for this chat from your first message.");
    expect(applyButton()).toBeEnabled();
    fireEvent.click(applyButton());
    expect((ctx() as unknown as { selectAuto: ReturnType<typeof vi.fn> }).selectAuto).toHaveBeenCalled();
  });

  it("does not offer Auto once the chat has started", async () => {
    renderPicker();
    await openPicker();
    expect(screen.queryByRole("radio", { name: "Auto" })).toBeNull();
  });
});

describe("changing the effort while Auto is highlighted (T-ca78baf884a5)", () => {
  /** Two levels, one fewer than the flagship's top, and Fast. */
  let ALT: ModelChoice;
  beforeEach(() => {
    ALT = withEffort("api-snapshot-20260115", spec(["low", "high"], "low", { toggles: { fast: true } }));
    mocks.models = [FLAGSHIP, MINI, THINKER, PLAN, ALT];
  });
  const effortArea = () => document.querySelector<HTMLElement>("[data-effort-shape]")!;
  /** A started chat whose model Auto chose: it opens on Auto, In use. */
  const autoChose = (pin: ModelChoice, routing: ModelChoice) =>
    chatModel({
      activeModel: ref(pin),
      confirmedModel: ref(pin),
      effectiveModel: ref(pin),
      routingModel: ref(routing),
      isChatStarted: () => true,
      sessionChosenBy: { pin: ref(pin), chosenBy: { by: "auto", model: ref(pin) } },
    });

  it("moves to Your routing with that effort, and Use shows and applies both", async () => {
    mocks.ctx = autoChose(FLAGSHIP, FLAGSHIP);
    renderPicker();
    await openPicker();
    expect(segment("Auto")).toHaveAttribute("aria-checked", "true");
    expect(applyButton()).toBeDisabled();

    fireEvent.click(within(effortArea()).getByRole("radio", { name: "Max" }));
    expect(segment("Your routing")).toHaveAttribute("aria-checked", "true");
    expect(within(effortArea()).getByRole("radio", { name: "Max" })).toHaveAttribute("aria-checked", "true");
    // Drafted, not applied: nothing reaches the chat until Use, and the line says what Use will do.
    expect(ctx().selectEffort).not.toHaveBeenCalled();
    expect(document.querySelector("[data-model-use-bar]")).toHaveTextContent(`Use to follow your routing: ${FLAGSHIP.name} at Max.`);
    expect(applyButton()).toBeEnabled();

    fireEvent.click(applyButton());
    expect(ctx().selectModel).toHaveBeenCalledWith(null, "max");
  });

  it("snaps the level to the nearest one the routed model has, and shows it", async () => {
    mocks.ctx = autoChose(FLAGSHIP, ALT);
    renderPicker();
    await openPicker();
    fireEvent.click(within(effortArea()).getByRole("radio", { name: "Max" }));
    expect(segment("Your routing")).toHaveAttribute("aria-checked", "true");
    expect(effortArea()).toHaveTextContent(`for ${ALT.name}`);
    // ALT has Low and High: Max lands on High, not on ALT's default.
    expect(within(effortArea()).getByRole("radio", { name: "High" })).toHaveAttribute("aria-checked", "true");
    expect(document.querySelector("[data-model-use-bar]")).toHaveTextContent(`Use to follow your routing: ${ALT.name} at High.`);
    fireEvent.click(applyButton());
    expect(ctx().selectModel).toHaveBeenCalledWith(null, "high");
  });

  it("takes Fast along to Your routing when the routed model has it", async () => {
    mocks.ctx = autoChose(FLAGSHIP, ALT);
    renderPicker();
    await openPicker();
    fireEvent.click(within(effortArea()).getByRole("switch", { name: /Fast mode/ }));
    expect(segment("Your routing")).toHaveAttribute("aria-checked", "true");
    expect(within(effortArea()).getByRole("switch", { name: /Fast mode/ })).toHaveAttribute("aria-checked", "true");
    expect(ctx().selectFast).not.toHaveBeenCalled();
    expect(document.querySelector("[data-model-use-bar]")).toHaveTextContent(`Use to follow your routing: ${ALT.name}, Fast on.`);
    fireEvent.click(applyButton());
    expect(ctx().selectModel).toHaveBeenCalledWith(null, null, true);
    expect(ctx().selectFast).not.toHaveBeenCalled();
  });

  it("stages an effort change on a chat that follows routing until Use, without pinning or changing model", async () => {
    renderPicker();
    await openPicker();
    fireEvent.click(within(effortArea()).getByRole("radio", { name: "Max" }));
    expect(ctx().selectEffort).not.toHaveBeenCalled();
    expect(ctx().selectModel).not.toHaveBeenCalled();
    expect(segment("Your routing")).toHaveAttribute("aria-checked", "true");
    expect(document.querySelector("[data-model-use-bar]")).toHaveTextContent(`Use to set ${FLAGSHIP.name} to Max.`);
    expect(applyButton()).toBeEnabled();
    fireEvent.click(applyButton());
    expect(ctx().selectEffort).toHaveBeenCalledTimes(1);
    expect(ctx().selectEffort).toHaveBeenCalledWith("max");
    expect(ctx().selectModel).not.toHaveBeenCalled();
  });

  it("moves back to Your routing and stages effort when Auto is highlighted on a new routed chat", async () => {
    mocks.ctx = chatModel({ isChatStarted: () => false, selectAuto: vi.fn() });
    mocks.purposes = { purposes: { judgement: { providers: [{ usable: true, default: "a/b" }] } } };
    renderPicker();
    await openPicker();
    fireEvent.click(segment("Auto"));
    expect(segment("Auto")).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(effortArea()).getByRole("radio", { name: "Max" }));
    expect(segment("Your routing")).toHaveAttribute("aria-checked", "true");
    expect(ctx().selectEffort).not.toHaveBeenCalled();
    expect(ctx().selectModel).not.toHaveBeenCalled();
    expect(applyButton()).toBeEnabled();
    fireEvent.click(applyButton());
    expect(ctx().selectEffort).toHaveBeenCalledTimes(1);
    expect(ctx().selectEffort).toHaveBeenCalledWith("max");
    expect(ctx().selectModel).not.toHaveBeenCalled();
  });
});

describe("staging effort on the current model until Use (T-f8dd85d45328)", () => {
  let ASTRA: ModelChoice;
  const effortArea = () => document.querySelector<HTMLElement>("[data-effort-shape]")!;
  const useBar = () => document.querySelector<HTMLElement>("[data-model-use-bar]")!;

  beforeEach(() => {
    ASTRA = {
      ...fixtureModel("api-flagship"),
      id: "gpt-6.2-astra",
      name: "GPT-6.2 Astra",
      provider: "openai",
      connected: true,
      effort: spec(["low", "medium", "high", "xhigh", "max"], "high", { native: "medium", toggles: { fast: true } }),
      configuredEffort: "high",
    } as ModelChoice;
    mocks.models = [ASTRA, FLAGSHIP, MINI, THINKER, PLAN];
  });

  it("stages effort on pinned Astra, enables Use, and applies once on Use without changing model", async () => {
    mocks.ctx = chatModel({
      activeModel: ref(ASTRA),
      confirmedModel: ref(ASTRA),
      effectiveModel: ref(ASTRA),
      activeEffort: "high",
      activeEffortIsOverride: false,
    });
    renderPicker();
    await openPicker();
    expect(applyButton()).toBeDisabled();
    expect(within(useBar()).getByText("In use")).toBeInTheDocument();

    fireEvent.click(within(effortArea()).getByRole("radio", { name: "Extra" }));
    expect(ctx().selectEffort).not.toHaveBeenCalled();
    expect(ctx().selectModel).not.toHaveBeenCalled();
    expect(ctx().selectFast).not.toHaveBeenCalled();
    expect(within(effortArea()).getByRole("radio", { name: "Extra" })).toHaveAttribute("aria-checked", "true");
    expect(applyButton()).toBeEnabled();
    expect(within(useBar()).queryByText("In use")).toBeNull();
    expect(useBar()).toHaveTextContent("Use to set GPT-6.2 Astra to Extra.");
    // Live trigger stays on the current effort until Use.
    expect(trigger().querySelector("[data-composer-effort-label]")?.textContent).toBe("High");

    // Switching to another stop still only stages; nothing reaches the chat.
    fireEvent.click(within(effortArea()).getByRole("radio", { name: "Max" }));
    expect(ctx().selectEffort).not.toHaveBeenCalled();
    expect(useBar()).toHaveTextContent("Use to set GPT-6.2 Astra to Max.");

    fireEvent.click(applyButton());
    expect(ctx().selectEffort).toHaveBeenCalledTimes(1);
    expect(ctx().selectEffort).toHaveBeenCalledWith("max");
    expect(ctx().selectModel).not.toHaveBeenCalled();
    expect(ctx().selectFast).not.toHaveBeenCalled();
    expect(document.querySelector("[data-model-picker-panel]")).toBeNull();
  });

  it("clears the pending change and disables Use when the original effort is reselected", async () => {
    mocks.ctx = chatModel({
      activeModel: ref(ASTRA),
      confirmedModel: ref(ASTRA),
      effectiveModel: ref(ASTRA),
      activeEffort: "high",
      activeEffortIsOverride: false,
      activeFast: false,
    });
    renderPicker();
    await openPicker();

    fireEvent.click(within(effortArea()).getByRole("radio", { name: "Max" }));
    expect(applyButton()).toBeEnabled();
    expect(within(useBar()).queryByText("In use")).toBeNull();

    fireEvent.click(within(effortArea()).getByRole("radio", { name: "High (recommended)" }));
    expect(applyButton()).toBeDisabled();
    expect(within(useBar()).getByText("In use")).toBeInTheDocument();
    expect(useBar()).toHaveTextContent("GPT-6.2 Astra answers every message in this chat.");
    expect(ctx().selectEffort).not.toHaveBeenCalled();

    // If Fast is also toggled, returning effort to original keeps Use enabled until Fast returns too.
    fireEvent.click(within(effortArea()).getByRole("radio", { name: "Low" }));
    fireEvent.click(within(effortArea()).getByRole("switch", { name: /Fast mode/ }));
    expect(useBar()).toHaveTextContent("Use to set GPT-6.2 Astra to Low, Fast on.");
    fireEvent.click(within(effortArea()).getByRole("radio", { name: "High (recommended)" }));
    expect(applyButton()).toBeEnabled();
    expect(useBar()).toHaveTextContent("Use to turn Fast on for GPT-6.2 Astra.");
    fireEvent.click(within(effortArea()).getByRole("switch", { name: /Fast mode/ }));
    expect(applyButton()).toBeDisabled();
    expect(within(useBar()).getByText("In use")).toBeInTheDocument();
    expect(ctx().selectEffort).not.toHaveBeenCalled();
    expect(ctx().selectFast).not.toHaveBeenCalled();
  });

  it("discards a staged effort change when the picker closes without pressing Use", async () => {
    mocks.ctx = chatModel({
      activeModel: ref(ASTRA),
      confirmedModel: ref(ASTRA),
      effectiveModel: ref(ASTRA),
      activeEffort: "high",
      activeEffortIsOverride: false,
    });
    renderPicker();
    await openPicker();

    fireEvent.click(within(effortArea()).getByRole("radio", { name: "Extra" }));
    expect(applyButton()).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(document.querySelector("[data-model-picker-panel]")).toBeNull();
    expect(ctx().selectEffort).not.toHaveBeenCalled();
    expect(ctx().selectModel).not.toHaveBeenCalled();

    // Reopening starts fresh at the current effort with Use disabled.
    await openPicker();
    expect(within(effortArea()).getByRole("radio", { name: "High (recommended)" })).toHaveAttribute("aria-checked", "true");
    expect(applyButton()).toBeDisabled();
    expect(within(useBar()).getByText("In use")).toBeInTheDocument();
  });

  it("stages Thinking switch changes on a switch-shaped model until Use", async () => {
    mocks.ctx = chatModel({
      activeModel: ref(MINI),
      confirmedModel: ref(MINI),
      effectiveModel: ref(MINI),
      activeEffort: "high",
      activeEffortIsOverride: true,
    });
    renderPicker();
    await openPicker();
    const toggle = within(effortArea()).getByRole("switch", { name: "Thinking" });
    expect(applyButton()).toBeDisabled();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(ctx().selectEffort).not.toHaveBeenCalled();
    expect(applyButton()).toBeEnabled();
    expect(useBar()).toHaveTextContent(`Use to set ${MINI.name} to Off.`);

    // Toggling back clears the pending change and disables Use.
    fireEvent.click(toggle);
    expect(applyButton()).toBeDisabled();

    // Toggling off and pressing Use applies once without changing model.
    fireEvent.click(toggle);
    fireEvent.click(applyButton());
    expect(ctx().selectEffort).toHaveBeenCalledTimes(1);
    expect(ctx().selectEffort).toHaveBeenCalledWith("off");
    expect(ctx().selectModel).not.toHaveBeenCalled();
  });
});

describe("compaction-needed rows", () => {
  it("marks a model too small for the thread, and a click compacts instead of switching", async () => {
    const onCompactRequest = vi.fn();
    const small = { ...MINI, tokenizerFamily: FLAGSHIP.tokenizerFamily ?? FLAGSHIP.provider, provider: FLAGSHIP.provider, contextWindow: 32_000 };
    mocks.models = [FLAGSHIP, small];
    renderPicker({ currentSessionTokens: 150_000, onCompactRequest });
    await openPicker();
    expect(within(row(small)).getByText("Compaction needed")).toBeInTheDocument();
    expect(pickButton(small).getAttribute("title")).toMatch(/^Compaction needed/);
    fireEvent.click(pickButton(small));
    expect(onCompactRequest).toHaveBeenCalled();
    expect(ctx().selectModel).not.toHaveBeenCalled();
    expect(document.querySelector("[data-model-picker-panel]")).toBeNull();
  });

  it("never marks the model in use, even when the thread outgrew it", async () => {
    renderPicker({ currentSessionTokens: 5_000_000, onCompactRequest: vi.fn() });
    await openPicker();
    expect(within(row(FLAGSHIP)).queryByText("Compaction needed")).toBeNull();
  });
});

describe("the fallback warning", () => {
  it("says which model was selected and which is answering, across the top of the panel", async () => {
    mocks.ctx = chatModel({ modelFallback: { selected: ref(FLAGSHIP), active: ref(MINI), reason: "rate limited" } });
    renderPicker();
    const panel = await openPicker();
    const status = within(panel).getByRole("status");
    expect(status).toHaveTextContent(`Selected ${FLAGSHIP.name}, running on ${MINI.name}: rate limited.`);
  });
});

describe("expanding a row (B56)", () => {
  it("opens the details card with a chevron that turns, from the catalogue's own fields", async () => {
    renderPicker();
    await openPicker();
    const chevron = within(row(FLAGSHIP)).getByRole("button", { name: `Show details for ${FLAGSHIP.name}` });
    expect(chevron).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(chevron);
    const open = within(row(FLAGSHIP)).getByRole("button", { name: `Hide details for ${FLAGSHIP.name}` });
    expect(open).toHaveAttribute("aria-expanded", "true");
    expect(open.querySelector("svg")?.getAttribute("class")).toContain("rotate-180");
    const card = document.getElementById(open.getAttribute("aria-controls")!)!;
    expect(card).toHaveTextContent("Context200k tokens");
    expect(card).toHaveTextContent("EffortLow, Medium, High (recommended), Extra, Max");
    expect(card).toHaveTextContent("Cost$2.00 in · $10.00 out per 1M tokens");
    expect(card).toHaveTextContent("Good atRunning agents and tools, coding, reading images");
    // A row without an output limit, cutoff, retirement date or docs link
    // shows none of them: no placeholder.
    expect(card).not.toHaveTextContent(" out,");
    expect(card).not.toHaveTextContent("Knows up to");
    expect(card).not.toHaveTextContent("Retire");
    expect(within(card).queryByRole("link")).toBeNull();
    expect(within(row(FLAGSHIP)).queryByText(/^Retire/)).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: "All details" }));
    expect(screen.getByTestId("model-info")).toHaveTextContent(FLAGSHIP.name);
  });

  it("keeps the row's fill 8px under the open card, as the mock's padding does", async () => {
    renderPicker();
    await openPicker();
    fireEvent.click(within(row(FLAGSHIP)).getByRole("button", { name: `Show details for ${FLAGSHIP.name}` }));
    const card = row(FLAGSHIP).querySelector("dl")!.parentElement!;
    // Padding inside what opens: on the row it would snap in before the card
    // and out after it, and nothing may move by itself.
    expect(row(FLAGSHIP)).not.toHaveClass("pb-2");
    expect(card.parentElement).toHaveClass("flow-root", "pb-2");
    expect(card.className).not.toMatch(/\bmb-/);
  });

  it("shows the output limit, knowledge cutoff, retirement and Learn more when the catalogue has them", async () => {
    FLAGSHIP = withEffort("api-flagship", BAR, {
      cost: { input: 2, output: 10 },
      contextWindow: 872_000,
      maxTokens: 128_000,
      knowledgeCutoff: "2026-03",
      releasedAt: "2026-08-19",
      retiresOn: "2099-11-30",
      docs: "https://example.com/models/flagship",
    });
    mocks.models = [FLAGSHIP, MINI, THINKER, PLAN];
    renderPicker();
    await openPicker();
    // The amber chip sits on the row itself, before the account chip.
    const chip = within(row(FLAGSHIP)).getByText("Retires 30 Nov 2099");
    expect(chip.className).toContain("bg-[#fdf3e2]");
    fireEvent.click(within(row(FLAGSHIP)).getByRole("button", { name: `Show details for ${FLAGSHIP.name}` }));
    const card = document.getElementById(
      within(row(FLAGSHIP)).getByRole("button", { name: `Hide details for ${FLAGSHIP.name}` }).getAttribute("aria-controls")!,
    )!;
    const terms = [...card.querySelectorAll("dt")].map((dt) => dt.textContent);
    expect(terms).toEqual(["Context", "Effort", "Cost", "Good at", "Knows up to", "Released", "Retires"]);
    expect(card).toHaveTextContent("Context872k tokens in, 128k out");
    expect(card).toHaveTextContent("Knows up toMar 2026");
    expect(card).toHaveTextContent("Released19 Aug 2026");
    const retires = [...card.querySelectorAll("dd")].at(-1)!;
    expect(retires).toHaveTextContent("30 Nov 2099: pick a newer model before then");
    expect(retires.className).toContain("text-[hsl(var(--tone-warning-fg))]");
    const learn = within(card).getByRole("link", { name: `Learn more about ${FLAGSHIP.name} (opens in a new tab)` });
    expect(learn).toHaveTextContent("Learn more ↗");
    expect(learn).toHaveAttribute("href", "https://example.com/models/flagship");
    expect(learn).toHaveAttribute("target", "_blank");
    expect(learn).toHaveAttribute("rel", "noopener noreferrer");
    // "All details" stays, after Learn more.
    expect(within(card).getByRole("button", { name: "All details" })).toBeInTheDocument();
  });

  it("says Retired once the date has passed, and links only an https page", async () => {
    FLAGSHIP = withEffort("api-flagship", BAR, { retiresOn: "2001-02-03", docs: "javascript:alert(1)" });
    mocks.models = [FLAGSHIP, MINI, THINKER, PLAN];
    renderPicker();
    await openPicker();
    expect(within(row(FLAGSHIP)).getByText("Retired 3 Feb 2001")).toBeInTheDocument();
    fireEvent.click(within(row(FLAGSHIP)).getByRole("button", { name: `Show details for ${FLAGSHIP.name}` }));
    const card = document.getElementById(
      within(row(FLAGSHIP)).getByRole("button", { name: `Hide details for ${FLAGSHIP.name}` }).getAttribute("aria-controls")!,
    )!;
    expect(card).toHaveTextContent("Retired3 Feb 2001: pick a newer model");
    expect(card).not.toHaveTextContent("before then");
    expect(within(card).queryByRole("link")).toBeNull();
  });
});

describe("the effort area in the four shapes (B55)", () => {
  it("draws a radiogroup bar with the recommended level marked, stages picks, and applies through the context on Use", async () => {
    mocks.ctx = chatModel({ activeEffort: "medium", activeEffortIsOverride: true });
    renderPicker();
    const panel = await openPicker();
    const bar = within(panel).getByRole("radiogroup", { name: `Effort for ${FLAGSHIP.name}` });
    const radios = within(bar).getAllByRole("radio");
    expect(radios.map((r) => r.getAttribute("aria-label"))).toEqual(["Low", "Medium", "High (recommended)", "Extra", "Max"]);
    expect(within(bar).getByRole("radio", { name: "Medium" })).toHaveAttribute("aria-checked", "true");
    expect(within(bar).getByRole("radio", { name: "Medium" })).toHaveAttribute("tabindex", "0");
    expect(within(bar).getByRole("radio", { name: "Low" })).toHaveAttribute("tabindex", "-1");
    fireEvent.click(within(bar).getByRole("radio", { name: "Max" }));
    expect(within(bar).getByRole("radio", { name: "Max" })).toHaveAttribute("aria-checked", "true");
    expect(ctx().selectEffort).not.toHaveBeenCalled();
    fireEvent.keyDown(within(bar).getByRole("radio", { name: "Max" }), { key: "ArrowLeft" });
    expect(within(bar).getByRole("radio", { name: "Extra" })).toHaveAttribute("aria-checked", "true");
    expect(ctx().selectEffort).not.toHaveBeenCalled();
    fireEvent.click(applyButton());
    expect(ctx().selectEffort).toHaveBeenCalledTimes(1);
    expect(ctx().selectEffort).toHaveBeenCalledWith("xhigh");
  });

  describe("a click anywhere in the effort area moves the bar to the nearest stop", () => {
    /** The track spans x 100 to 500 (400px), so its five stops are at 100, 200, 300, 400 and 500. */
    async function openWithTrack() {
      mocks.ctx = chatModel({ activeEffort: "medium", activeEffortIsOverride: true });
      renderPicker();
      const panel = await openPicker();
      const area = panel.querySelector<HTMLElement>("[data-effort-shape]")!;
      const track = within(area).getByRole("radiogroup");
      vi.spyOn(track, "getBoundingClientRect").mockReturnValue({
        left: 100, right: 500, top: 0, bottom: 24, width: 400, height: 24, x: 100, y: 0, toJSON: () => ({}),
      });
      return { area, track };
    }
    const checkedLevel = (area: HTMLElement) =>
      area.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')?.dataset.level;

    it("takes the stop nearest along the track, wherever in the area the click lands", async () => {
      const { area } = await openWithTrack();
      const head = area.firstElementChild as HTMLElement;
      // Above the track, in the heading row, still measured along the track's axis.
      fireEvent.click(head, { clientX: 130 });
      expect(checkedLevel(area)).toBe("low");
      fireEvent.click(area, { clientX: 220 });
      expect(checkedLevel(area)).toBe("medium");
      // Past the halfway point to the next stop it is that stop (250 is the middle).
      fireEvent.click(area, { clientX: 260 });
      expect(checkedLevel(area)).toBe("high");
      fireEvent.click(area, { clientX: 351 });
      expect(checkedLevel(area)).toBe("xhigh");
      // Past either end it is the end stop, and a click beyond the track's edge is not off the bar.
      fireEvent.click(area, { clientX: 900 });
      expect(checkedLevel(area)).toBe("max");
      fireEvent.click(area, { clientX: 5 });
      expect(checkedLevel(area)).toBe("low");
      expect(ctx().selectEffort).not.toHaveBeenCalled();
      fireEvent.click(applyButton());
      expect(ctx().selectEffort).toHaveBeenCalledTimes(1);
      expect(ctx().selectEffort).toHaveBeenCalledWith("low");
    });

    it("leaves the Fast switch to its own action", async () => {
      const { area } = await openWithTrack();
      fireEvent.click(within(area).getByRole("switch", { name: /Fast mode/ }), { clientX: 480 });
      expect(checkedLevel(area)).toBe("medium");
      expect(within(area).getByRole("switch", { name: /Fast mode/ })).toHaveAttribute("aria-checked", "true");
      expect(ctx().selectFast).not.toHaveBeenCalled();
      expect(ctx().selectEffort).not.toHaveBeenCalled();
      fireEvent.click(applyButton());
      expect(ctx().selectFast).toHaveBeenCalledWith(true);
      expect(ctx().selectEffort).not.toHaveBeenCalled();
    });

    it("follows a drag along the track, one pick for each stop it reaches, and not the click after it", async () => {
      const { area } = await openWithTrack();
      const pointer = (type: string, clientX: number) =>
        act(() => {
          area.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX, button: 0 }));
        });
      pointer("pointerdown", 300);
      pointer("pointermove", 302);
      expect(checkedLevel(area)).toBe("medium");
      pointer("pointermove", 410);
      pointer("pointermove", 420);
      expect(checkedLevel(area)).toBe("xhigh");
      pointer("pointermove", 120);
      expect(checkedLevel(area)).toBe("low");
      pointer("pointerup", 120);
      // The click that ends the drag is swallowed (even at another x).
      fireEvent.click(area, { clientX: 490 });
      expect(checkedLevel(area)).toBe("low");
      expect(ctx().selectEffort).not.toHaveBeenCalled();
      fireEvent.click(applyButton());
      expect(ctx().selectEffort).toHaveBeenCalledTimes(1);
      expect(ctx().selectEffort).toHaveBeenCalledWith("low");
    });
  });

  it("marks the route's level on the bar, beside the recommended one, after the operator moves off it", async () => {
    mocks.ctx = chatModel({
      activeEffort: "medium",
      activeEffortIsOverride: true,
      routeThinking: { [ref(FLAGSHIP)]: "xhigh" },
    });
    renderPicker();
    const panel = await openPicker();
    const bar = within(panel).getByRole("radiogroup", { name: `Effort for ${FLAGSHIP.name}` });
    expect(within(bar).getAllByRole("radio").map((r) => r.getAttribute("aria-label"))).toEqual([
      "Low",
      "Medium",
      "High (recommended)",
      "Extra (set by your route)",
      "Max",
    ]);
    const marks = panel.querySelectorAll("[data-route-mark]");
    expect(marks).toHaveLength(1);
    expect(marks[0].parentElement).toHaveTextContent("Extraroute");
    // The chosen level is the chat's own, so the head carries no route tag.
    expect(within(panel).queryByText("Set by your route")).toBeNull();
  });

  it("tags the route's level as the route's even when it is also the recommended one", async () => {
    mocks.ctx = chatModel({ activeEffort: "high", activeEffortIsOverride: false, routeThinking: { [ref(FLAGSHIP)]: "high" } });
    renderPicker();
    const panel = await openPicker();
    expect(within(panel).getByText("Set by your route")).toBeInTheDocument();
    expect(within(panel).queryByText("Recommended")).toBeNull();
  });

  it("does not credit the route with a level an effort default gave the model", async () => {
    // routing.test resolves every entry's level through the whole ladder; only
    // an entry's own level is the route's.
    mocks.ctx = chatModel({
      activeEffort: null,
      routedEntryEfforts: { [ref(FLAGSHIP)]: { level: "xhigh", source: "model-default" } },
    });
    const { unmount } = renderPicker();
    let panel = await openPicker();
    expect(trigger().querySelector("[data-composer-effort-label]")?.textContent).toBe("Extra");
    expect(within(panel).queryByText("Set by your route")).toBeNull();
    expect(panel.querySelector("[data-route-mark]")).toBeNull();
    unmount();

    mocks.ctx = chatModel({
      activeEffort: null,
      routedEntryEfforts: { [ref(FLAGSHIP)]: { level: "xhigh", source: "entry" } },
    });
    renderPicker();
    panel = await openPicker();
    expect(within(panel).getByText("Set by your route")).toBeInTheDocument();
    expect(panel.querySelector("[data-route-mark]")).toBeTruthy();
  });

  it("puts fast mode in the head where the row has it", async () => {
    renderPicker();
    const panel = await openPicker();
    const fast = within(panel).getByRole("switch", { name: /Fast mode/ });
    fireEvent.click(fast);
    expect(ctx().selectFast).not.toHaveBeenCalled();
    expect(applyButton()).toBeEnabled();
    fireEvent.click(applyButton());
    expect(ctx().selectFast).toHaveBeenCalledWith(true);
  });

  describe("says in words what Fast costs, beside the switch", () => {
    const account = (provider: string, accountKind: "api" | "subscription") => ({
      id: `${provider}:${accountKind}`,
      provider,
      source: "profile",
      type: accountKind === "api" ? "api_key" : "oauth",
      accountKind,
    });
    /** The flagship on another provider: the cost is known for a few providers by name. */
    const on = (provider: string): ModelChoice => ({ ...FLAGSHIP, provider });
    const cost = () => document.querySelector<HTMLElement>("[data-fast-cost]");
    const useModel = (model: ModelChoice, over: Record<string, unknown> = {}) => {
      mocks.models = [model, MINI];
      mocks.ctx = chatModel({ activeModel: ref(model), effectiveModel: ref(model), routingModel: ref(model), ...over });
    };

    it.each([
      ["an API key", "openai", "api", "Fast answers sooner and costs twice the price."],
      [
        "a ChatGPT plan",
        "openai-codex",
        "subscription",
        "Fast answers sooner and uses up your plan faster. On an API key it costs twice the price.",
      ],
    ] as const)("on %s, with the switch off and on, and to a screen reader", async (_who, provider, kind, line) => {
      useModel(on(provider));
      mocks.providers = [account(provider, kind)];
      renderPicker();
      const panel = await openPicker();
      const fast = within(panel).getByRole("switch", { name: `Fast mode. ${line}` });
      expect(fast).toHaveAttribute("aria-checked", "false");
      expect(cost()).toHaveTextContent(line);
      expect(fast.closest("label")).toContainElement(cost());
      fireEvent.click(fast);
      expect(fast).toHaveAttribute("aria-checked", "true");
      expect(cost()).toHaveTextContent(line);
    });

    describe("on a Claude plan, where Fast does nothing", () => {
      const line = "Fast has no effect on a Claude plan. It needs an API key.";
      const fastSwitch = () => screen.getByRole("switch", { name: `Fast mode. ${line}` });

      it("can't be turned on, and says why", async () => {
        useModel(on("anthropic"));
        mocks.providers = [account("anthropic", "subscription")];
        renderPicker();
        await openPicker();
        expect(cost()).toHaveTextContent(line);
        expect(fastSwitch()).toBeDisabled();
        fireEvent.click(fastSwitch());
        expect(fastSwitch()).toHaveAttribute("aria-checked", "false");
        expect(applyButton()).toBeDisabled();
        expect(ctx().selectFast).not.toHaveBeenCalled();
      });

      it("can be turned off when it was on", async () => {
        useModel(on("anthropic"), { activeFast: true });
        mocks.providers = [account("anthropic", "subscription")];
        renderPicker();
        await openPicker();
        expect(cost()).toHaveTextContent(line);
        expect(fastSwitch()).toBeEnabled();
        fireEvent.click(fastSwitch());
        fireEvent.click(applyButton());
        expect(ctx().selectFast).toHaveBeenCalledWith(false);
      });
    });

    it("never says twice before the accounts are known", async () => {
      useModel(on("openai"));
      renderPicker();
      await openPicker();
      expect(cost()).toHaveTextContent("Fast answers sooner and can cost more.");
      expect(cost()).not.toHaveTextContent("twice");
    });

    it("can cost more, and can be turned on, in a chat on the key when a Claude sign-in stands beside it", async () => {
      useModel(on("anthropic"), { accountBilling: [{ provider: "anthropic", billing: "pay_per_use" }] });
      mocks.providers = [account("anthropic", "subscription"), account("anthropic", "api")];
      renderPicker();
      const panel = await openPicker();
      expect(cost()).toHaveTextContent("Fast answers sooner and can cost more.");
      const fast = within(panel).getByRole("switch", { name: /Fast mode/ });
      expect(fast).toBeEnabled();
      fireEvent.click(fast);
      fireEvent.click(applyButton());
      expect(ctx().selectFast).toHaveBeenCalledWith(true);
    });

    it("can cost more on a router's row that counts as API", async () => {
      useModel(on("cliproxy"));
      mocks.providers = [account("cliproxy", "api")];
      renderPicker();
      await openPicker();
      expect(cost()).toHaveTextContent("Fast answers sooner and can cost more.");
    });

    it("follows the highlighted model, and goes with a model that has no Fast", async () => {
      const other = { ...withEffort("api-snapshot-20260115", BAR), provider: "openai-codex" };
      useModel(on("openai"));
      mocks.models = [on("openai"), other, MINI];
      mocks.providers = [account("openai", "api"), account("openai-codex", "subscription")];
      renderPicker();
      await openPicker();
      expect(cost()).toHaveTextContent("costs twice the price");
      fireEvent.change(screen.getByRole("textbox", { name: "Search all models" }), { target: { value: other.id } });
      fireEvent.click(pickButton(other));
      expect(cost()).toHaveTextContent("uses up your plan faster");
      fireEvent.change(screen.getByRole("textbox", { name: "Search all models" }), { target: { value: MINI.id } });
      fireEvent.click(pickButton(MINI));
      expect(cost()).toBeNull();
    });

    describe("where Auto will pick the model, whose cost nobody has seen", () => {
      const fast = () => screen.queryByRole("switch", { name: /Fast mode/ });
      const other = () => ({ ...withEffort("api-snapshot-20260115", BAR), provider: "openai" }) as ModelChoice;
      /** A chat on a picked model, whose route is an Auto pick that would give `other` now. */
      const usePinnedBesideAutoPick = (over: Record<string, unknown> = {}) => {
        useModel(on("openai"), { routingModel: ref(other()), routeIsAutoPick: true, ...over });
        mocks.models = [on("openai"), other(), MINI];
        mocks.providers = [account("openai", "api")];
      };

      it("offers no Fast while Auto is highlighted on a new chat", async () => {
        useModel(on("openai"), { activeModel: null, isChatStarted: () => false, selectAuto: vi.fn() });
        mocks.providers = [account("openai", "api")];
        mocks.purposes = { purposes: { judgement: { providers: [{ usable: true, default: "a/b" }] } } };
        renderPicker();
        await openPicker();
        expect(fast()).toBeInTheDocument();
        fireEvent.click(segment("Auto"));
        expect(fast()).toBeNull();
        expect(cost()).toBeNull();
        fireEvent.click(applyButton());
        expect(ctx().selectFast).not.toHaveBeenCalled();
      });

      it("reads a drafted Fast as off on Auto, and as on again for a model highlighted from there", async () => {
        useModel(on("openai"), { activeModel: null, isChatStarted: () => false, autoModel: true, activeFast: true });
        mocks.providers = [account("openai", "api")];
        renderPicker();
        expect(within(trigger()).queryByText(", fast mode on")).toBeNull();
        await openPicker();
        expect(fast()).toBeNull();
        fireEvent.click(pickButton(on("openai")));
        expect(fast()).toHaveAttribute("aria-checked", "true");
        expect(cost()).toHaveTextContent("costs twice the price");
      });

      it("offers and sends no Fast on a new chat's way to a route that is an Auto pick", async () => {
        usePinnedBesideAutoPick({ isChatStarted: () => false });
        renderPicker();
        await openPicker();
        fireEvent.click(fast()!);
        fireEvent.click(segment("Your routing"));
        expect(fast()).toBeNull();
        expect(cost()).toBeNull();
        fireEvent.click(applyButton());
        expect(ctx().selectModel).toHaveBeenCalledWith(null, null);
        expect(ctx().selectFast).not.toHaveBeenCalled();
      });

      it("turns Fast off when a started chat goes to a route that is an Auto pick", async () => {
        usePinnedBesideAutoPick({ isChatStarted: () => true, activeFast: true });
        renderPicker();
        await openPicker();
        expect(fast()).toHaveAttribute("aria-checked", "true");
        fireEvent.click(segment("Your routing"));
        expect(fast()).toBeNull();
        fireEvent.click(applyButton());
        expect(ctx().selectModel).toHaveBeenCalledWith(null, null, false);
        expect(ctx().selectFast).not.toHaveBeenCalled();
      });

      it("lets a started chat that follows such a route turn Fast off, and not on", async () => {
        const follows = { activeModel: null, isChatStarted: () => true, routeIsAutoPick: true };
        useModel(on("openai"), { ...follows, activeFast: true });
        mocks.providers = [account("openai", "api")];
        const view = renderPicker();
        await openPicker();
        fireEvent.click(fast()!);
        fireEvent.click(applyButton());
        expect(ctx().selectFast).toHaveBeenCalledWith(false);
        view.unmount();

        useModel(on("openai"), follows);
        renderPicker();
        await openPicker();
        expect(fast()).toBeNull();
      });

      it("offers Fast again once Auto has picked, for the model it picked", async () => {
        usePinnedBesideAutoPick({
          isChatStarted: () => true,
          sessionChosenBy: { pin: ref(on("openai")), chosenBy: { by: "auto", model: ref(on("openai")) } },
        });
        renderPicker();
        await openPicker();
        expect(segment("Auto")).toHaveAttribute("aria-checked", "true");
        expect(fast()).toBeInTheDocument();
        expect(cost()).toHaveTextContent("costs twice the price");
        // The route would ask Auto again, so Fast goes with the model Auto picked.
        fireEvent.click(fast()!);
        expect(segment("This model")).toHaveAttribute("aria-checked", "true");
        expect(fast()).toHaveAttribute("aria-checked", "true");
        fireEvent.click(applyButton());
        expect(ctx().selectModel).toHaveBeenCalledWith(ref(on("openai")), null, true);
        expect(ctx().selectFast).not.toHaveBeenCalled();
      });

      it("turns Fast off on the way from Auto's pick to a route that would ask Auto again", async () => {
        usePinnedBesideAutoPick({
          isChatStarted: () => true,
          activeFast: true,
          sessionChosenBy: { pin: ref(on("openai")), chosenBy: { by: "auto", model: ref(on("openai")) } },
        });
        renderPicker();
        await openPicker();
        expect(fast()).toHaveAttribute("aria-checked", "true");
        fireEvent.click(segment("Your routing"));
        expect(fast()).toBeNull();
        fireEvent.click(applyButton());
        expect(ctx().selectModel).toHaveBeenCalledWith(null, null, false);
        expect(ctx().selectFast).not.toHaveBeenCalled();
      });
    });

    it("shows on the phone sheet too", async () => {
      mocks.mobile = true;
      useModel(on("openai"));
      mocks.providers = [account("openai", "api")];
      renderPicker();
      const panel = await openPicker();
      expect(panel).toHaveAttribute("data-model-picker-panel", "stacked");
      expect(cost()).toHaveTextContent("Fast answers sooner and costs twice the price.");
    });
  });

  it("draws the effort area in the mock's tones (light rail on the chip tone, muted fast glyph, the mock's dark amber)", async () => {
    mocks.ctx = chatModel({ activeFast: true });
    renderPicker();
    const panel = await openPicker();
    const area = panel.querySelector<HTMLElement>("[data-effort-shape=bar]")!;
    const rail = area.querySelector<HTMLElement>("[role=radiogroup] > span[aria-hidden]")!;
    expect(rail).toHaveClass("bg-[#f1f0ec]", "dark:bg-sidebar-primary");
    expect(rail).not.toHaveClass("bg-muted");
    const fast = within(panel).getByRole("switch", { name: /Fast mode/ });
    expect(fast.className).toContain("dark:data-[state=checked]:bg-[#f0b45a]");
    // Mock `.toggle`: only the switch (and the trigger's glyph) turn amber.
    expect(fast.closest("label")?.querySelector("svg")?.getAttribute("class")).not.toContain("tone-warning");
    expect(trigger().querySelector("svg")?.getAttribute("class")).toContain("tone-warning");
  });

  it("sets the Thinking switch's second line at 11px on its own line height", async () => {
    mocks.ctx = chatModel({ effectiveModel: ref(MINI), activeEffort: "high", activeEffortIsOverride: true });
    renderPicker();
    const panel = await openPicker();
    const line = within(panel).getByText("Thinks at High effort");
    // The 14px line around it sets a 20px height, which an 11px line would inherit.
    expect(line).toHaveClass("text-[11px]", "leading-[1.45]");
  });

  it("draws a Thinking switch for off plus one level", async () => {
    mocks.ctx = chatModel({ effectiveModel: ref(MINI), activeEffort: "high", activeEffortIsOverride: true });
    renderPicker();
    const panel = await openPicker();
    expect(panel.querySelector("[data-effort-shape]")?.getAttribute("data-effort-shape")).toBe("switch");
    const thinking = within(panel).getByRole("switch", { name: "Thinking" });
    expect(thinking).toHaveAttribute("aria-checked", "true");
    fireEvent.click(thinking);
    expect(thinking).toHaveAttribute("aria-checked", "false");
    expect(ctx().selectEffort).not.toHaveBeenCalled();
    expect(applyButton()).toBeEnabled();
    expect(within(panel).queryByRole("switch", { name: /Fast mode/ })).toBeNull();
    fireEvent.click(applyButton());
    expect(ctx().selectEffort).toHaveBeenCalledWith("off");
  });

  it("shows the one level and the row's note for a fixed model", async () => {
    mocks.ctx = chatModel({ effectiveModel: ref(THINKER) });
    renderPicker();
    const panel = await openPicker();
    const area = panel.querySelector<HTMLElement>("[data-effort-shape=fixed]")!;
    expect(area).toHaveTextContent("Auto");
    expect(area).toHaveTextContent("Always thinks.");
    expect(within(area).queryByRole("radiogroup")).toBeNull();
  });

  it("says there is nothing to set for a model without a thinking step", async () => {
    mocks.ctx = chatModel({ effectiveModel: ref(PLAN) });
    renderPicker();
    const panel = await openPicker();
    const area = panel.querySelector<HTMLElement>("[data-effort-shape=none]")!;
    expect(area).toHaveTextContent("This model answers without a thinking step");
    expect(within(area).queryByRole("radiogroup")).toBeNull();
    expect(within(area).queryByRole("switch")).toBeNull();
  });

  it("says a change applies from the next turn", async () => {
    mocks.ctx = chatModel({ pendingApply: true });
    renderPicker();
    const panel = await openPicker();
    expect(panel).toHaveTextContent("Your change applies from the next turn.");
  });
});

describe("keyboard", () => {
  it("opens on the search, moves through rows with the arrows, picks with Enter, closes with Escape back to the trigger", async () => {
    renderPicker();
    act(() => trigger().focus());
    await openPicker();
    const search = screen.getByRole("textbox", { name: "Search all models" });
    expect(document.activeElement).toBe(search);

    fireEvent.keyDown(search, { key: "ArrowDown" });
    // The tab stop of the list is the model in use.
    expect(document.activeElement).toBe(pickButton(FLAGSHIP));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).not.toBe(pickButton(FLAGSHIP));
    const focused = document.activeElement as HTMLButtonElement;
    expect(focused).toHaveAttribute("data-picker-item");

    // ArrowRight reaches the row's chevron, ArrowLeft comes back.
    fireEvent.keyDown(focused, { key: "ArrowRight" });
    expect(document.activeElement).toHaveAttribute("data-picker-expand");
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(focused);

    // A click only highlights; Enter applies.
    fireEvent.click(focused);
    expect(ctx().selectModel).not.toHaveBeenCalled();
    fireEvent.keyDown(focused, { key: "Enter" });
    expect(ctx().selectModel).toHaveBeenCalled();

    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.querySelector("[data-model-picker-panel]")).toBeNull();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.activeElement).toBe(trigger());
  });

  it("clears the search before closing on Escape", async () => {
    renderPicker();
    await openPicker();
    const search = screen.getByRole("textbox", { name: "Search all models" });
    fireEvent.change(search, { target: { value: "plan" } });
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search).toHaveValue("");
    expect(document.querySelector("[data-model-picker-panel]")).toBeTruthy();
  });

  it("walks the provider column with the arrows, showing each provider's models", async () => {
    renderPicker();
    await openPicker();
    const providers = document.querySelector<HTMLElement>("[role=group][aria-label=Providers]")!;
    const items = [...providers.querySelectorAll<HTMLElement>("[data-provider]")];
    expect(items.length).toBeGreaterThan(1);
    act(() => items[0].focus());
    fireEvent.keyDown(items[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    expect(items[1]).toHaveAttribute("aria-current", "true");
  });
});

describe("on a phone", () => {
  it("opens the same panel as a full-height sheet: provider pills over the list, the effort area, then the sticky bar", async () => {
    mocks.mobile = true;
    renderPicker();
    act(() => trigger().focus());
    const panel = await openPicker();
    expect(panel).toHaveAttribute("data-model-picker-panel", "stacked");
    // A sheet that fills the screen, not a popover floating above the trigger.
    const dialog = screen.getByRole("dialog", { name: "Choose a model" });
    expect(dialog.className).toContain("h-[100dvh]");
    expect(dialog.className).toContain("w-full");
    expect(dialog.querySelector("[data-popup-arrow]")).toBeNull();
    // The trigger keeps the mock's 28px; a finger gets an invisible reach.
    expect(trigger()).toHaveClass("h-7");
    // A phone's keyboard would cover the sheet: it opens on the sheet, not in
    // the search field.
    expect(document.activeElement).toBe(dialog);
    const providers = within(panel).getByRole("group", { name: "Providers" });
    expect(providers.className).toContain("overflow-x-auto");
    expect(within(panel).getByText(FLAGSHIP.name, { selector: "[data-model-row] span" })).toBeInTheDocument();
    // The bar is the panel's last child; the dialog keeps the home indicator's room under it, in the bar's tone, and
    // the clock's above the panel (DialogContent's safeArea).
    const children = [...panel.children];
    const bar = children[children.length - 1];
    expect(bar).toHaveAttribute("data-model-use-bar");
    expect(bar.className).not.toContain("safe-bottom");
    const foot = dialog.querySelector("[data-dialog-foot]");
    expect(foot).toHaveClass("h-safe-bottom", "bg-popover");
    expect(dialog.className).toContain("pt-safe-top");
    expect(bar.querySelector("[data-model-use]")).toBeTruthy();
    expect(panel.querySelector("[data-effort-shape]")).toBeTruthy();
    // Account kinds are left off the pills on a phone.
    expect(within(providers).queryByText("API")).toBeNull();
  });
});

describe("on a desktop", () => {
  it("opens a big centred modal, with the bar stuck under the lists", async () => {
    renderPicker();
    const panel = await openPicker();
    const dialog = screen.getByRole("dialog", { name: "Choose a model" });
    expect(dialog.className).toContain("w-[min(980px,calc(100vw-48px))]");
    expect(dialog.className).toContain("h-[min(800px,calc(100dvh-48px))]");
    const children = [...panel.children];
    expect(children[children.length - 1]).toHaveAttribute("data-model-use-bar");
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Search all models" }));
  });

  it("has no title: the search field's placeholder says what it is for, and the dialog is still named", async () => {
    renderPicker();
    await openPicker();
    expect(screen.getByRole("textbox", { name: "Search all models" })).toHaveAttribute("placeholder", "Choose a model or search");
    const dialog = screen.getByRole("dialog", { name: "Choose a model" });
    expect(dialog).toHaveAttribute("aria-label", "Choose a model");
    // The title Radix looks for is out of sight; the close button stays.
    expect(within(dialog).getByText("Choose a model")).toHaveClass("sr-only");
    expect(within(dialog).getByRole("button", { name: "Close" })).toBeInTheDocument();
  });

  it("doesn't name the pinned model's rule beside the model routing would choose", async () => {
    mocks.ctx = chatModel({
      activeModel: ref(MINI),
      routeDecision: { source: "rule", label: "Agent model rule" },
    });
    renderPicker();
    await openPicker();
    fireEvent.click(segment("Your routing"));
    const bar = document.querySelector("[data-model-use-bar]");
    expect(bar).toHaveTextContent("Your routing settings choose the model.");
    expect(bar).not.toHaveTextContent("Agent model rule");
  });

  it("puts Use level with the segments on one row, 34px as the track is, and the line under both", async () => {
    renderPicker();
    await openPicker();
    const bar = document.querySelector<HTMLElement>("[data-model-use-bar]")!;
    const use = applyButton();
    expect(use.className).toContain("sm:h-[34px]");
    expect(use.className).toContain("sm:row-start-1");
    expect(use.className).toContain("sm:col-start-2");
    // The segmented track is 34px (segmented-track.ts), so the two match.
    expect(bar.querySelector("[role=group][aria-label]")?.className).toContain("h-[34px]");
    const line = bar.querySelector<HTMLElement>("p[id]")!;
    expect(line.className).toContain("sm:row-start-2");
    expect(line).toHaveTextContent("Your routing settings choose the model.");
    // The model's name is set in bold, and a choice the chat already has says so.
    expect(within(line).getByText(FLAGSHIP.name).tagName).toBe("B");
    expect(within(line).getByText("In use")).toBeInTheDocument();
    fireEvent.click(pickButton(THINKER));
    expect(within(bar.querySelector<HTMLElement>("p[id]")!).queryByText("In use")).toBeNull();
    expect(within(bar.querySelector<HTMLElement>("p[id]")!).getByText(THINKER.name).tagName).toBe("B");
  });
});

describe("the current provider in view", () => {
  /**
   * Lays the providers out as a browser would, one 32px item after another
   * (a 32px heading or gap before the first), in a list 40px tall or wide
   * that scrolls: every provider starts below or past the visible part.
   */
  function layOutProviders(axis: "y" | "x") {
    const isList = (el: Element) => el.getAttribute("aria-label") === "Providers";
    const box = (start: number, size: number) => {
      const [top, left, height, width] = axis === "y" ? [start, 0, size, 196] : [0, start, 34, size];
      return { top, left, bottom: top + height, right: left + width, height, width, x: left, y: top, toJSON: () => ({}) } as DOMRect;
    };
    const size = vi.spyOn(Element.prototype, axis === "y" ? "clientHeight" : "clientWidth", "get");
    size.mockImplementation(function (this: Element) {
      return isList(this) ? 40 : 0;
    });
    const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (isList(this)) return box(100, 40);
      const list = this.closest("[aria-label=Providers]");
      if (list && this.hasAttribute("data-provider")) {
        const i = [...list.querySelectorAll("[data-provider]")].indexOf(this);
        return box(100 + (i + 1) * 32 - (axis === "y" ? list.scrollTop : list.scrollLeft), 32);
      }
      return box(0, 0);
    });
    return () => {
      size.mockRestore();
      rect.mockRestore();
    };
  }

  async function expectCurrentInView(axis: "y" | "x") {
    const providers = document.querySelector<HTMLElement>("[role=group][aria-label=Providers]")!;
    const current = providers.querySelector<HTMLElement>('[data-provider][aria-current="true"]')!;
    expect(current.dataset.provider).toBe(resolveProviderFamily(PLAN.provider).id);
    const at = current.getBoundingClientRect();
    const [start, end] = axis === "y" ? [at.top, at.bottom] : [at.left, at.right];
    expect(start).toBeGreaterThanOrEqual(100);
    expect(end).toBeLessThanOrEqual(140);
    expect(axis === "y" ? providers.scrollTop : providers.scrollLeft).toBeGreaterThan(0);
  }

  it("scrolls the column to the provider in use when the panel opens", async () => {
    mocks.ctx = chatModel({ activeModel: ref(PLAN), effectiveModel: ref(PLAN) });
    const restore = layOutProviders("y");
    try {
      renderPicker();
      await openPicker();
      await expectCurrentInView("y");
    } finally {
      restore();
    }
  });

  it("scrolls the phone's pill strip to the provider in use when the panel opens", async () => {
    mocks.mobile = true;
    mocks.ctx = chatModel({ activeModel: ref(PLAN), effectiveModel: ref(PLAN) });
    const restore = layOutProviders("x");
    try {
      renderPicker();
      await openPicker();
      await expectCurrentInView("x");
    } finally {
      restore();
    }
  });
});

// Frank, 21 Nov 2026, in a Claude Code agent's chat: "i dont see the models in the dropdown for claude when i go to
// new chat". A harness chat, new or open, offers its harness's models (lib/harness-chat-models.ts).
describe("a chat with a coding harness", () => {
  const harness = (over: Partial<HarnessChatModels> = {}): HarnessChatModels => ({
    agentId: "robin",
    harness: "claude",
    models: [ref(FLAGSHIP), ref(MINI)],
    source: "arc",
    running: ref(MINI),
    agentDefault: ref(FLAGSHIP),
    ...over,
  });

  it("names the model its session runs, not routing's, and no effort", () => {
    mocks.ctx = chatModel({ activeEffort: "xhigh", activeEffortIsOverride: true });
    renderPicker({ harness: harness() });
    expect(trigger().querySelector("[data-composer-model-label]")?.textContent).toBe(MINI.name);
    expect(trigger().querySelector("[data-composer-effort-label]")).toBeNull();
  });

  it("offers its harness's models alone, ticks the one it runs, and offers no routing, Auto or effort", async () => {
    const onOpen = vi.fn();
    mocks.ctx = chatModel({ isChatStarted: () => false });
    renderPicker({ harness: harness({ models: [ref(MINI)] }), onOpen });
    await openPicker();
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll("[data-model-row]")).toHaveLength(1);
    expect(row(MINI)).toHaveAttribute("data-selected");
    expect(within(row(MINI)).queryByText("Pinned")).toBeNull();
    expect(screen.queryByRole("radio", { name: "Your routing" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "Auto" })).toBeNull();
    expect(document.querySelector("[data-effort-shape]")).toBeNull();
  });

  it("shows no Fast in a started chat on a harness, which is never told of it", async () => {
    mocks.ctx = chatModel({ activeModel: ref(FLAGSHIP), isChatStarted: () => true, activeFast: true });
    renderPicker({
      harness: harness({ running: ref(FLAGSHIP), effortLevels: ["low", "high"], efforts: { [ref(FLAGSHIP)]: ["low", "high"] } }),
    });
    await openPicker();
    expect(document.querySelector("[data-effort-shape]")).toBeTruthy();
    expect(screen.queryByRole("switch", { name: /Fast mode/ })).toBeNull();
    expect(document.querySelector("[data-fast-cost]")).toBeNull();
    expect(within(trigger()).queryByText(", fast mode on")).toBeNull();
  });

  it("lists a model of its harness that no account of Arc's connects", async () => {
    const own = withEffort("api-thinker", undefined, { connected: false });
    mocks.models = [FLAGSHIP, MINI];
    mocks.allModels = [FLAGSHIP, MINI, own];
    renderPicker({ harness: harness({ models: [ref(own)], running: ref(own) }) });
    await openPicker();
    expect(row(own)).toHaveAttribute("data-selected");
  });

  it("switches the chat through its model context with Use, naming no effort for its harness to take", async () => {
    renderPicker({ harness: harness() });
    await openPicker();
    fireEvent.click(pickButton(FLAGSHIP));
    expect(document.querySelector("[data-model-use-bar]")).toHaveTextContent(
      `${FLAGSHIP.name} answers every message in this chat.`,
    );
    fireEvent.click(applyButton());
    expect(ctx().selectModel).toHaveBeenCalledWith(ref(FLAGSHIP), undefined);
  });

  // Lane M's live check, 22 Nov 2026: a harness that keeps its model for a session offers its open chat that model
  // alone, and the bar says why.
  it("offers an open chat of a harness that keeps its model only that model, and says so", async () => {
    renderPicker({ harness: harness({ models: [ref(MINI)], modelFixed: true }) });
    await openPicker();
    expect(document.querySelectorAll("[data-model-row]")).toHaveLength(1);
    expect(document.querySelector("[data-model-use-bar]")).toHaveTextContent("keeps the model a chat starts on");
  });

  // Frank, 22 Nov 2026: "big missing part is model effort for these models". A harness chat offers the levels the
  // chosen model takes there, in its harness's words, from the runtime's answer, not the catalogue row's.
  describe("its effort", () => {
    const effortArea = () => document.querySelector<HTMLElement>("[data-effort-shape]");
    const withEfforts = (over: Partial<HarnessChatModels> = {}) =>
      harness({
        efforts: { [ref(MINI)]: ["low", "medium", "high"], [ref(FLAGSHIP)]: ["low", "max"] },
        effortLevels: ["low", "medium", "high"],
        effort: "medium",
        ...over,
      });

    it("names the level the chat runs at on the trigger, and offers its model's levels, none recommended", async () => {
      renderPicker({ harness: withEfforts() });
      expect(trigger().querySelector("[data-composer-effort-label]")?.textContent).toBe("Medium");
      await openPicker();
      expect(within(effortArea()!).getAllByRole("radio").map((r) => r.getAttribute("aria-label"))).toEqual([
        "Low",
        "Medium",
        "High",
      ]);
      expect(within(effortArea()!).getByRole("radio", { name: "Medium" })).toHaveAttribute("aria-checked", "true");
    });

    it("changes the chat's level through its model context on Use", async () => {
      renderPicker({ harness: withEfforts() });
      await openPicker();
      fireEvent.click(within(effortArea()!).getByRole("radio", { name: "High" }));
      expect(ctx().selectEffort).not.toHaveBeenCalled();
      expect(applyButton()).toBeEnabled();
      fireEvent.click(applyButton());
      expect(ctx().selectEffort).toHaveBeenCalledTimes(1);
      expect(ctx().selectEffort).toHaveBeenCalledWith("high");
      expect(ctx().selectModel).not.toHaveBeenCalled();
    });

    it("drafts a level for another model with that model's levels, and sends it with the switch", async () => {
      renderPicker({ harness: withEfforts() });
      await openPicker();
      fireEvent.click(pickButton(FLAGSHIP));
      expect(within(effortArea()!).getAllByRole("radio").map((r) => r.getAttribute("aria-label"))).toEqual([
        "Low",
        "Max",
      ]);
      fireEvent.click(within(effortArea()!).getByRole("radio", { name: "Max" }));
      expect(ctx().selectEffort).not.toHaveBeenCalled();
      fireEvent.click(applyButton());
      expect(ctx().selectModel).toHaveBeenCalledWith(ref(FLAGSHIP), "max");
    });

    it("shows the agent's default where the chat has none of its own", () => {
      renderPicker({ harness: withEfforts({ effort: undefined, agentDefaultEffort: "high" }) });
      expect(trigger().querySelector("[data-composer-effort-label]")?.textContent).toBe("High");
    });

    it("labels Automatic and says the harness decides when no effort level is in force", async () => {
      renderPicker({ harness: withEfforts({ effort: undefined, agentDefaultEffort: undefined }) });
      await openPicker();
      const area = effortArea()!;
      expect(area.querySelector("b")?.textContent).toBe("Automatic");
      expect(within(area).getAllByRole("radio").every((r) => r.getAttribute("aria-checked") === "false")).toBe(true);
      expect(area.querySelector("[data-effort-note]")?.textContent).toBe("Automatic leaves it to Claude Code.");

      fireEvent.click(within(area).getByRole("radio", { name: "High" }));
      expect(area.querySelector("b")?.textContent).toBe("High");
      expect(within(area).getByRole("radio", { name: "High" })).toHaveAttribute("aria-checked", "true");
      expect(area.querySelector("[data-effort-note]")?.textContent).not.toBe("Automatic leaves it to Claude Code.");
      expect(applyButton()).toBeEnabled();
    });

    it.each([
      ["source is unreadable", { source: "unreadable" as const, models: [] as string[], effort: undefined, agentDefaultEffort: undefined }],
      ["routeUnreadable is set on an agent-listed chat", { source: "agent" as const, routeUnreadable: true as const, effort: undefined, agentDefaultEffort: undefined }],
    ])("says nothing about Automatic when the route can't be read (%s)", async (_label, over) => {
      renderPicker({ harness: withEfforts(over) });
      await openPicker();
      const area = effortArea()!;
      expect(area.textContent).not.toContain("Automatic");
      expect(area.querySelector("b")).toBeNull();
      expect(within(area).getAllByRole("radio").every((r) => r.getAttribute("aria-checked") === "false")).toBe(true);
      expect(area.querySelector("[data-effort-note]")?.textContent).toBe(effortLevelNote(null));

      fireEvent.click(within(area).getByRole("radio", { name: "High" }));
      expect(area.querySelector("b")?.textContent).toBe("High");
      expect(applyButton()).toBeEnabled();
    });

    it("shows no effort where its model takes no level there", async () => {
      renderPicker({ harness: withEfforts({ efforts: { [ref(MINI)]: [], [ref(FLAGSHIP)]: [] }, effortLevels: [] }) });
      await openPicker();
      expect(effortArea()).toBeNull();
    });

    // Frank, 27 Nov 2026, on a new Antigravity CLI chat: "effort isnt shown here, and when i get to the model picker
    // and choose neon it doesnt start at a default model effort". The runtime names each model's starting level.
    describe("on a harness that names each model's starting level", () => {
      const agy = (over: Partial<HarnessChatModels> = {}) =>
        withEfforts({
          harness: "antigravity",
          source: "harness",
          running: undefined,
          agentDefault: ref(MINI),
          efforts: { [ref(MINI)]: ["low", "medium", "high", "xhigh"], [ref(FLAGSHIP)]: ["low", "medium", "high"] },
          effortLevels: ["low", "medium", "high", "xhigh"],
          effort: undefined,
          defaultEfforts: { [ref(MINI)]: "high", [ref(FLAGSHIP)]: "medium" },
          ...over,
        });

      it("names a new chat's model and the level it starts on, on the trigger", () => {
        mocks.ctx = chatModel({ isChatStarted: () => false });
        renderPicker({ harness: agy() });
        expect(trigger().querySelector("[data-composer-model-label]")?.textContent).toBe(MINI.name);
        expect(trigger().querySelector("[data-composer-effort-label]")?.textContent).toBe("High");
      });

      it("starts the effort of a picked model on its own level", async () => {
        renderPicker({ harness: agy() });
        await openPicker();
        // The level a model starts on is its recommended one, which the radio's name says.
        expect(within(effortArea()!).getByRole("radio", { name: /^High/ })).toHaveAttribute("aria-checked", "true");
        fireEvent.click(pickButton(FLAGSHIP));
        expect(within(effortArea()!).getByRole("radio", { name: /^Medium/ })).toHaveAttribute("aria-checked", "true");
        expect(within(effortArea()!).getByRole("radio", { name: /^Medium/ })).toHaveAccessibleName(/recommended/i);
      });

      it("starts another model on its own level, not the level the chat runs its model at", async () => {
        renderPicker({ harness: agy({ running: ref(MINI), effort: "low" }) });
        expect(trigger().querySelector("[data-composer-effort-label]")?.textContent).toBe("Low");
        await openPicker();
        fireEvent.click(pickButton(FLAGSHIP));
        expect(within(effortArea()!).getByRole("radio", { name: /^Medium/ })).toHaveAttribute("aria-checked", "true");
      });
    });
  });

  it("keeps a provider with a switched-off plan at base while confirmedModel is still on that provider during a queued switch", async () => {
    const xaiRefused: ModelChoice = {
      provider: "xai",
      id: "grok-4.7",
      name: "Grok 4.7",
      connected: true,
      contextWindow: 1_000_000,
      reasoning: true,
      releasedAt: "2026-11-01",
      billing: "pay_per_use",
      servingRefusal: {
        code: "only_when_picked",
        placedLabel: "xAI (sign-in)",
        keptOutLabel: "xAI (API key)",
        message: "xAI (sign-in) is switched off in Arc. xAI (API key) is used for chat only when you pick it.",
      },
      verdict: {
        automatic: false,
        pickable: false,
        enabled: true,
        canBill: true,
        billingPhrase: "pay_per_use",
        reason: "only_when_picked_account",
        explanation: "xAI (sign-in) is switched off in Arc. xAI (API key) is used for chat only when you pick it.",
      },
    };
    mocks.models = [FLAGSHIP, xaiRefused];
    mocks.providers = [
      {
        id: `${FLAGSHIP.provider}:default`,
        provider: FLAGSHIP.provider,
        source: "profile",
        type: "oauth",
        accountKind: "subscription",
        billing: "in_your_plan",
        place: "routable",
        routable: true,
        uses: { arc: { allowed: true, default: "on" } },
      },
      {
        id: "xai:default",
        provider: "xai",
        source: "profile",
        type: "oauth",
        accountKind: "subscription",
        billing: "in_your_plan",
        place: "routable",
        routable: false,
        uses: { arc: { allowed: false, default: "on" } },
      },
      {
        id: "xai:api-key",
        provider: "xai",
        source: "profile",
        type: "api_key",
        accountKind: "api",
        billing: "pay_per_use",
        place: "not_routable",
        routable: false,
        uses: { arc: { allowed: true, default: "on" } },
      },
    ];
    mocks.ctx = chatModel({
      activeModel: ref(FLAGSHIP),
      confirmedModel: "xai/grok-4.7",
      effectiveModel: ref(FLAGSHIP),
      pendingApply: true,
      isChatStarted: () => true,
      sessionSettingsRead: true,
    });
    renderPicker();
    await openPicker();
    const xaiBtnWhileQueued = document.querySelector<HTMLElement>('[data-provider="xai"]')!;
    expect(within(xaiBtnWhileQueued).getByText("API")).toBeTruthy();
    expect(within(xaiBtnWhileQueued).queryByText("Sub")).toBeNull();
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);

    // Once the queued switch lands and confirmedModel moves off xAI, xAI shows Sub + Off in Arc.
    cleanup();
    mocks.ctx = chatModel({
      activeModel: ref(FLAGSHIP),
      confirmedModel: ref(FLAGSHIP),
      effectiveModel: ref(FLAGSHIP),
      pendingApply: false,
      isChatStarted: () => true,
      sessionSettingsRead: true,
    });
    renderPicker();
    await openPicker();
    const xaiBtnSettled = document.querySelector<HTMLElement>('[data-provider="xai"]')!;
    expect(within(xaiBtnSettled).getByText("Sub")).toBeTruthy();
    expect(within(xaiBtnSettled).getByText("Off in Arc")).toBeTruthy();
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(1);
  });
});

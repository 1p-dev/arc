/** @vitest-environment jsdom */

// Models the catalogue doesn't know sit behind a closed "More models (n)" fold in every group of both pickers, muted and
// still selectable (Frank, 30 Nov). A group with only such models shows them directly, muted, with no fold. A model in
// use is never folded and isn't counted. A search never hides one. On a sample models.list answer.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelChoice, ModelRouterDeclaration } from "@/monitors/hooks";
import { liveRouterModelsList } from "@/test/helpers/router-models";

const mocks = vi.hoisted(() => ({
  models: [] as unknown[],
  routers: [] as unknown[],
  ctx: null as Record<string, unknown> | null,
}));

vi.mock("@/monitors/hooks", () => ({
  useConnectedModels: () => ({
    models: mocks.models,
    allModels: mocks.models,
    routers: mocks.routers,
    providers: [],
    loading: false,
    error: null,
  }),
  useSingleModelLookup: (provider: string | null, id: string | null) => ({
    model: (mocks.models as ModelChoice[]).find((m) => m.provider === provider && m.id === id) ?? null,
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
vi.mock("@/gateway/jobsApi", () => ({
  useProviderAccounts: () => ({ data: null, loading: false, refetch: vi.fn() }),
  useProviderUsage: () => ({ data: null, loading: false, refreshing: false, error: null, refetch: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const gateway = vi.hoisted(() => ({
  request: vi.fn(async () => ({ ok: true, payload: {} }) as { ok: boolean; payload?: unknown }),
  on: () => () => {},
}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway, useGatewayStatus: () => ({ status: "disconnected" }) }));

import { ModelEffortPicker } from "@/components/chat/model-picker/ModelEffortPicker";
import { ModelPickerModal } from "@/components/ModelPickerModal";
import { isCataloguedModel, splitUnclassified } from "@/components/modelProviders";

/** A provider Arc's catalogue has no rows for: everything it lists is unknown. */
const UNKNOWN_ONLY = [
  { provider: "lan-box", id: "local-model-b", name: "local-model-b", connected: true },
  { provider: "lan-box", id: "local-model-a", name: "local-model-a", connected: true },
] as ModelChoice[];

let live: { models: ModelChoice[]; routers: ModelRouterDeclaration[] };
const ref = (m: ModelChoice) => `${m.provider}/${m.id}`;
const liveRow = (id: string) => live.models.find((m) => m.id === id)!;

beforeEach(() => {
  live = liveRouterModelsList();
});
afterEach(cleanup);

describe("splitUnclassified", () => {
  it("keeps the catalogue's models first and folds the rest, each in its own order", () => {
    const anthropic = live.models.filter((m) => m.upstreams?.[0] === "anthropic");
    const { main, folded } = splitUnclassified(anthropic);
    expect(main.map((m) => m.id)).toEqual(anthropic.filter(isCataloguedModel).map((m) => m.id));
    expect(folded.map((m) => m.id)).toEqual(anthropic.filter((m) => !isCataloguedModel(m)).map((m) => m.id));
    expect([main.length, folded.length]).toEqual([6, 14]);
  });

  it("shows a group of unknown models whole, and never folds a model in use", () => {
    expect(splitUnclassified(UNKNOWN_ONLY)).toEqual({ main: UNKNOWN_ONLY, folded: [] });
    const anthropic = live.models.filter((m) => m.upstreams?.[0] === "anthropic");
    const { main, folded } = splitUnclassified(anthropic, (m) => m.id === "claude-opus-4-7");
    expect(main.map((m) => m.id)).toContain("claude-opus-4-7");
    expect(folded.map((m) => m.id)).not.toContain("claude-opus-4-7");
    expect(folded).toHaveLength(13);
  });
});

describe("the full-screen picker", () => {
  const open = (extra: ModelChoice[] = [], currentModel?: string) =>
    render(
      <ModelPickerModal
        models={[...live.models, ...extra]}
        routers={live.routers}
        currentModel={currentModel}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
  const section = (group: string) => document.querySelector<HTMLElement>(`[data-model-group="${group}"]`)!;
  const cardRefs = (el: HTMLElement) =>
    [...el.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].map((b) => b.getAttribute("aria-label"));

  it("folds a group's unknown models behind a closed More models toggle, then shows them muted and selectable", () => {
    const onSelect = vi.fn();
    render(<ModelPickerModal models={live.models} routers={live.routers} onSelect={onSelect} onClose={vi.fn()} />);
    const anthropic = section("cliproxy/anthropic");
    const toggle = within(anthropic).getByRole("button", { name: "More models (14)" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(cardRefs(anthropic)).toHaveLength(6);
    expect(anthropic.querySelector("[data-unclassified]")).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const fold = within(anthropic).getByRole("group", { name: "More models" });
    expect(fold.querySelectorAll("[data-unclassified]")).toHaveLength(14);
    expect(fold.querySelector("[data-unclassified]")?.className).toContain("opacity-70");
    // The catalogue's six stay first; the fourteen follow.
    expect(cardRefs(anthropic)).toHaveLength(20);
    expect([...anthropic.querySelectorAll("button[aria-pressed]")].slice(0, 6).every((b) => !b.closest("[data-unclassified]"))).toBe(true);
    fireEvent.click(within(fold).getByRole("button", { name: "Use Claude Opus 4.7" }));
    expect(onSelect).toHaveBeenCalledWith("cliproxy/claude-opus-4-7");
  });

  it("shows a group with only unknown models directly, muted, with no toggle", () => {
    open(UNKNOWN_ONLY);
    const lan = section("lan-box");
    expect(within(lan).queryByRole("button", { name: /^More models/ })).toBeNull();
    expect(lan.querySelectorAll("[data-unclassified]")).toHaveLength(2);
  });

  it("never folds the model in use, and leaves it out of the count", () => {
    open([], "cliproxy/claude-opus-4-7");
    const anthropic = section("cliproxy/anthropic");
    expect(within(anthropic).getByRole("button", { name: "More models (13)" })).toHaveAttribute("aria-expanded", "false");
    const inUse = within(anthropic).getByRole("button", { name: "Clear Claude Opus 4.7" });
    expect(inUse.closest("[data-unclassified-models]")).toBeNull();
    expect(inUse.closest("[data-unclassified]")).not.toBeNull();
  });

  it("never hides a search match behind the fold", () => {
    open();
    // Matches one catalogue row (Opus 4.6) and unknown ones (4.7, 4.8, ...) in the same group, so the group has a fold.
    fireEvent.change(screen.getByPlaceholderText("Search models..."), { target: { value: "claude-opus-4" } });
    const anthropic = section("cliproxy/anthropic");
    expect(within(anthropic).getByRole("button", { name: "Use Claude Opus 4.7" })).toBeInTheDocument();
    expect(within(anthropic).getByRole("button", { name: "Use Claude Opus 4.6" })).toBeInTheDocument();
    // The fold is open for the search, and its toggle, which could change nothing meanwhile, is hidden.
    expect(within(anthropic).queryByRole("button", { name: /^More models/ })).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("Search models..."), { target: { value: "" } });
    expect(within(section("cliproxy/anthropic")).getByRole("button", { name: "More models (14)" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });
});

describe("the chat picker", () => {
  async function openPicker(
    effective = ref(liveRow("claude-opus-5-5")),
    over: { active?: string; routing?: string } = {},
  ) {
    mocks.ctx = {
      activeModel: over.active ?? null,
      confirmedModel: null,
      effectiveModel: effective,
      routingModel: over.routing ?? ref(liveRow("claude-opus-5-5")),
      defaultModel: ref(liveRow("claude-opus-5-5")),
      routedModel: ref(liveRow("claude-opus-5-5")),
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
    };
    render(
      <MemoryRouter>
        <ModelEffortPicker />
      </MemoryRouter>,
    );
    await act(async () => {
      fireEvent.click(document.querySelector<HTMLButtonElement>("[data-composer-model-trigger]")!);
    });
    await screen.findByRole("dialog", { name: "Choose a model" });
  }
  const showGroup = async (group: string) => {
    await act(async () => {
      fireEvent.click(document.querySelector(`[data-provider="${group}"]`)!);
    });
  };
  const rowRefs = () => [...document.querySelectorAll("[data-model-row]")].map((el) => el.getAttribute("data-model-row"));
  beforeEach(() => {
    mocks.models = [...live.models, ...UNKNOWN_ONLY];
    mocks.routers = live.routers;
  });

  it("folds the unknown models behind More models, closed, then shows them muted and selectable", async () => {
    await openPicker();
    await showGroup("cliproxy/anthropic");
    expect(rowRefs()).toHaveLength(6);
    const toggle = screen.getByRole("button", { name: "More models (14)" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(rowRefs()).toHaveLength(20);
    const fold = screen.getByRole("group", { name: "More models" });
    const opus47 = fold.querySelector<HTMLElement>('[data-model-row="cliproxy/claude-opus-4-7"]')!;
    expect(opus47).toHaveAttribute("data-unclassified", "true");
    fireEvent.click(opus47.querySelector("[data-picker-item]")!);
    fireEvent.click(document.querySelector("[data-model-use]")!);
    expect(mocks.ctx!.selectModel).toHaveBeenLastCalledWith("cliproxy/claude-opus-4-7", null);
  });

  it("shows a group with only unknown models directly, muted, with no toggle", async () => {
    await openPicker();
    await showGroup("lan-box");
    expect(screen.queryByRole("button", { name: /^More models/ })).toBeNull();
    expect(document.querySelectorAll("[data-unclassified]")).toHaveLength(2);
  });

  it("keeps the model in use out of the fold and its count", async () => {
    await openPicker("cliproxy/claude-opus-4-7");
    await showGroup("cliproxy/anthropic");
    expect(screen.getByRole("button", { name: "More models (13)" })).toHaveAttribute("aria-expanded", "false");
    const inUse = document.querySelector<HTMLElement>('[data-model-row="cliproxy/claude-opus-4-7"]')!;
    expect(inUse).toHaveAttribute("data-unclassified", "true");
    expect(inUse.closest("[data-unclassified-models]")).toBeNull();
  });

  it("lists a search match on an unknown model, muted", async () => {
    await openPicker();
    fireEvent.change(screen.getByLabelText("Search all models"), { target: { value: "claude-opus-4-7" } });
    const row = document.querySelector<HTMLElement>('[data-model-row="cliproxy/claude-opus-4-7"]');
    expect(row).not.toBeNull();
    expect(row).toHaveAttribute("data-unclassified", "true");
  });

  // The in-use rule covers the chat's pin and the routed model too, not only the model the chat runs.
  it("keeps a pinned unknown model out of the fold and its count", async () => {
    await openPicker(ref(liveRow("claude-opus-5-5")), { active: "cliproxy/claude-opus-4-7" });
    await showGroup("cliproxy/anthropic");
    expect(screen.getByRole("button", { name: "More models (13)" })).toBeInTheDocument();
    const row = document.querySelector<HTMLElement>('[data-model-row="cliproxy/claude-opus-4-7"]')!;
    expect(row).not.toBeNull();
    expect(row.closest("[data-unclassified-models]")).toBeNull();
  });

  it("keeps a routed unknown model out of the fold and its count", async () => {
    await openPicker(ref(liveRow("claude-opus-5-5")), { routing: "cliproxy/claude-sonnet-4-6" });
    await showGroup("cliproxy/anthropic");
    expect(screen.getByRole("button", { name: "More models (13)" })).toBeInTheDocument();
    const row = document.querySelector<HTMLElement>('[data-model-row="cliproxy/claude-sonnet-4-6"]')!;
    expect(row).not.toBeNull();
    expect(row.closest("[data-unclassified-models]")).toBeNull();
  });

  it("puts the toggle in the arrow-key path between the last main row and the folded rows", async () => {
    await openPicker();
    await showGroup("cliproxy/anthropic");
    const toggle = screen.getByRole("button", { name: "More models (14)" });
    const mainItems = [...document.querySelectorAll<HTMLElement>("[data-model-row] [data-picker-item]")];
    const last = mainItems[mainItems.length - 1];
    last.focus();
    fireEvent.keyDown(last, { key: "ArrowDown" });
    expect(document.activeElement).toBe(toggle);
    fireEvent.click(toggle);
    fireEvent.keyDown(toggle, { key: "ArrowDown" });
    expect(document.activeElement?.closest("[data-unclassified-models]")).not.toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(toggle);
  });
});

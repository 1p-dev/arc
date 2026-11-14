/** @vitest-environment jsdom */

// Models kept out of automatic use (routable model lists plan, phase 3): the
// lower list on the Default tab and what moving a row writes, the chain
// editor's refusal, the marks in both pickers, the model-pin card and
// Simulate's wording. Fixture providers and models only.

import { fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/gateway/jobsApi", () => ({
  useProviderAccounts: () => ({ data: null, loading: false, refetch: vi.fn() }),
  useProviderUsage: () => ({ data: null, loading: false, refreshing: false, error: null, refetch: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const gateway = vi.hoisted(() => ({
  request: vi.fn(async () => ({ ok: true, payload: { request: {} } }) as { ok: boolean; payload?: unknown }),
}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway }));

import { ModelPickerModal } from "@/components/ModelPickerModal";
import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import { ModelRow } from "@/components/chat/model-picker/ModelRow";
import { modelRowFacts } from "@/components/chat/model-picker/pickerRows";
import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";
import { SimulateBox } from "@/components/settings/RoutingSection";
import { useRoutingApi } from "@/gateway/routing";
import { GatewayContext } from "@/gateway/store";
import { fixtureModel } from "@/test/helpers/models";

const FIRST = fixtureModel("api-flagship");
const SECOND = fixtureModel("always-default");
const KEPT = fixtureModel("api-mini");
const keyOf = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;
const MODELS = [FIRST, SECOND, KEPT];

class TestPointerEvent extends MouseEvent {
  readonly pointerId = 1;
  readonly pointerType = "touch";
}

beforeEach(() => {
  window.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
  gateway.request.mockReset();
  gateway.request.mockImplementation(async () => ({ ok: true, payload: { request: {} } }));
});

function renderDefault(params: {
  list?: string[];
  kept?: string[];
  onChange?: ReturnType<typeof vi.fn>;
  onSetNotRoutable?: (key: string, notRoutable: boolean) => Promise<boolean>;
}) {
  const onChange = params.onChange ?? vi.fn();
  const onSetNotRoutable = vi.fn(params.onSetNotRoutable ?? (async () => true));
  render(
    <ModelRoutingEditor
      label=""
      subtitle=""
      modelList={params.list ?? [keyOf(FIRST), keyOf(SECOND)]}
      onChange={onChange}
      connectedModels={MODELS}
      chainKind="default"
      notRoutableModels={params.kept ?? [keyOf(KEPT)]}
      onSetNotRoutable={onSetNotRoutable}
    />,
  );
  return { onChange, onSetNotRoutable };
}

describe("the lower Not routable list on the default chain", () => {
  it("draws the models the operator keeps out, with a plain note, under the chain", () => {
    renderDefault({});
    expect(screen.getByRole("heading", { name: "Not routable" })).toBeTruthy();
    const lower = document.querySelector('[data-list="notRoutable"]') as HTMLElement;
    expect(within(lower).getByText(KEPT.name)).toBeTruthy();
    expect(within(lower).getByText("Kept out of automatic use")).toBeTruthy();
    // The chain itself keeps its own two rows.
    expect(within(document.querySelector('[data-list="routable"]') as HTMLElement).getAllByRole("listitem")).toHaveLength(2);
  });

  it("says so when nothing is kept out", () => {
    renderDefault({ kept: [] });
    expect(screen.getByText(/Drag a model down to keep it from automatic choices/)).toBeTruthy();
  });

  it("moving a row down writes the list first, then the chain without it", async () => {
    const { onChange, onSetNotRoutable } = renderDefault({});
    fireEvent.click(screen.getByRole("button", { name: `Make not routable: ${SECOND.name}` }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith([keyOf(FIRST)]));
    expect(onSetNotRoutable).toHaveBeenCalledWith(keyOf(SECOND), true);
    expect(onSetNotRoutable.mock.invocationCallOrder[0]).toBeLessThan(onChange.mock.invocationCallOrder[0]);
  });

  it("moving a row up clears it from the list first, then appends it to the chain", async () => {
    const { onChange, onSetNotRoutable } = renderDefault({});
    fireEvent.click(screen.getByRole("button", { name: `Make routable: ${KEPT.name}` }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith([keyOf(FIRST), keyOf(SECOND), keyOf(KEPT)]));
    expect(onSetNotRoutable).toHaveBeenCalledWith(keyOf(KEPT), false);
    expect(onSetNotRoutable.mock.invocationCallOrder[0]).toBeLessThan(onChange.mock.invocationCallOrder[0]);
  });

  it("a write that fails leaves the chain as it was", async () => {
    const { onChange, onSetNotRoutable } = renderDefault({ onSetNotRoutable: async () => false });
    fireEvent.click(screen.getByRole("button", { name: `Make not routable: ${SECOND.name}` }));
    await waitFor(() => expect(onSetNotRoutable).toHaveBeenCalled());
    expect(onChange).not.toHaveBeenCalled();
  });

  it("removing a row from the lower list takes it out of the list and touches no chain", async () => {
    const { onChange, onSetNotRoutable } = renderDefault({});
    const lower = document.querySelector('[data-list="notRoutable"]') as HTMLElement;
    fireEvent.click(within(lower).getByRole("button", { name: `Remove model: ${KEPT.name}` }));
    await waitFor(() => expect(onSetNotRoutable).toHaveBeenCalledWith(keyOf(KEPT), false));
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("the chain editor's refusal of a not-routable model", () => {
  function add(name: string) {
    fireEvent.click(screen.getByRole("button", { name: /add model/i }));
    fireEvent.click(screen.getByRole("button", { name: `Use ${name}` }));
  }

  it("the default chain refuses it as a row, says so, and offers to make it routable", async () => {
    const { onChange, onSetNotRoutable } = renderDefault({ list: [] });
    add(KEPT.name);
    expect(onChange).not.toHaveBeenCalled();
    const notice = (await waitFor(() => {
      const found = document.querySelector("[data-chain-refusal]");
      expect(found).toBeTruthy();
      return found;
    })) as HTMLElement;
    expect(notice.textContent).toContain(`${KEPT.name} can't go here.`);
    fireEvent.click(within(notice).getByRole("button", { name: "Make it routable" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith([keyOf(KEPT)]));
    expect(onSetNotRoutable).toHaveBeenCalledWith(keyOf(KEPT), false);
  });

  it("a rule's chain lets it lead and refuses it as a fallback", async () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <ModelRoutingEditor
        label=""
        subtitle=""
        modelList={[]}
        onChange={onChange}
        connectedModels={[FIRST, KEPT]}
        notRoutableModels={[keyOf(KEPT)]}
      />,
    );
    add(KEPT.name);
    expect(onChange).toHaveBeenLastCalledWith([keyOf(KEPT)]);
    onChange.mockClear();
    rerender(
      <ModelRoutingEditor
        label=""
        subtitle=""
        modelList={[keyOf(FIRST)]}
        onChange={onChange}
        connectedModels={[FIRST, KEPT]}
        notRoutableModels={[keyOf(KEPT)]}
      />,
    );
    add(KEPT.name);
    expect(onChange).not.toHaveBeenCalled();
    // One alert is the refusal; with a single model the route also warns it has no failover.
    await waitFor(() =>
      expect(document.querySelector("[data-chain-refusal]")?.textContent).toContain("lead a rule but not follow it"),
    );
  });

  it("a rule's chain refuses a reorder that would make a not-routable lead a fallback, from the models.list mark alone", async () => {
    const onChange = vi.fn();
    render(
      <ModelRoutingEditor
        label=""
        subtitle=""
        modelList={[keyOf(KEPT), keyOf(FIRST)]}
        onChange={onChange}
        connectedModels={[FIRST, { ...KEPT, notRoutable: { level: "model", reason: "model_placed_not_routable" } }]}
      />,
    );
    fireEvent.click(screen.getAllByTitle("Move down (lower priority)")[0]);
    expect(onChange).not.toHaveBeenCalled();
    await waitFor(() => expect(document.querySelector("[data-chain-refusal]")).toBeTruthy());
  });
});

describe("the marks in the pickers", () => {
  it("the full-screen picker marks a model-level and an account-level one, and both stay selectable", () => {
    const onSelect = vi.fn();
    render(
      <ModelPickerModal
        models={[
          { ...FIRST, notRoutable: { level: "model", reason: "model_placed_not_routable" } },
          { ...SECOND, notRoutable: { level: "account", reason: "placed_not_routable" } },
          KEPT,
        ]}
        onSelect={onSelect}
        onClose={vi.fn()}
      />,
    );
    const chips = screen.getAllByText("Not routable");
    expect(chips).toHaveLength(2);
    expect(chips.map((chip) => chip.getAttribute("title")).slice().sort()).toEqual([
      "Its accounts are kept out of automatic use. Works when you pick it.",
      "Never chosen automatically. Works when you pick it.",
    ]);
    fireEvent.click(screen.getByRole("button", { name: `Use ${FIRST.name}` }));
    expect(onSelect).toHaveBeenCalledWith(keyOf(FIRST));
  });

  it("the chat picker's row wears the mark, and a plain row does not", () => {
    const row = (model: typeof FIRST) =>
      render(
        <ModelRow
          model={model}
          facts={modelRowFacts(model, {
            effectiveModel: null,
            activeModel: null,
            routingModel: null,
            currentRow: null,
            now: Date.now(),
          })}
          accountKind={undefined}
          expanded={false}
          onToggleExpanded={vi.fn()}
          highlighted={false}
          onPick={vi.fn()}
          onApply={vi.fn()}
          onMoreDetails={vi.fn()}
          tabStop
          onFocusItem={vi.fn()}
        />,
      );
    const { unmount } = row({ ...FIRST, notRoutable: { level: "model", reason: "model_placed_not_routable" } });
    expect(screen.getByText("Not routable").getAttribute("title")).toBe("Never chosen automatically. Works when you pick it.");
    unmount();
    row(FIRST);
    expect(screen.queryByText("Not routable")).toBeNull();
  });
});

describe("the model-pin approval card", () => {
  it("names the model, its provider and account kind, says what approving does, and answers through permission.request.resolve", async () => {
    const { container } = render(
      <MemoryRouter>
        <SystemNoticeCard
          system={{
            type: "permission-request",
            severity: "info",
            data: {
              source: "permission-request",
              event: "requested",
              requestId: "req-9",
              requesterId: "helper",
              requesterName: "Helper",
              targetId: "helper",
              targetName: "Helper",
              question: `Helper asks to use ${KEPT.name}, which is kept out of automatic use`,
              asked: `use ${KEPT.name}`,
              change: { kind: "model-pin", provider: KEPT.provider, model: KEPT.id, label: KEPT.name, accountKind: "api" },
              reason: "It needs the cheapest model for a bulk job",
              expiresAtMs: Date.now() + 30 * 60 * 1000,
            },
          }}
          text="Helper asks."
        />
      </MemoryRouter>,
    );
    expect(container.querySelector(`[data-permission-request-model="${keyOf(KEPT)}"]`)?.textContent).toBe(KEPT.name);
    expect(container.querySelector("[data-account-kind]")?.textContent).toBe("API");
    expect(container.querySelector("[data-permission-request-pin-note]")?.textContent).toContain("once, within 30 minutes");
    expect(container.querySelector("[data-permission-request-permissions-link]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /approve/i }));
    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith("permission.request.resolve", { id: "req-9", decision: "approve" }),
    );
  });
});

describe("Simulate", () => {
  it("words a model passed over because the operator keeps it out of automatic use", async () => {
    const gw = {
      status: "connected",
      on: () => () => {},
      request: async () => ({
        ok: true,
        payload: {
          route: {
            primary: { provider: FIRST.provider, model: FIRST.id },
            fallbacks: [],
            source: "default",
            dropped: [{ ref: keyOf(KEPT), reason: "model_not_routable" }],
          },
        },
      }),
    };
    render(
      <GatewayContext.Provider value={gw as never}>
        <SimulateBox agents={[]} accountKindOf={() => undefined} />
      </GatewayContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /run simulation/i }));
    await waitFor(() => expect(screen.getByText(`${keyOf(KEPT)} (Kept out of automatic use by you)`)).toBeTruthy());
  });
});

describe("the routing client's Not routable list", () => {
  const apiWith = (request: ReturnType<typeof vi.fn>) =>
    renderHook(() => useRoutingApi(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <GatewayContext.Provider value={{ request } as never}>{children}</GatewayContext.Provider>
      ),
    }).result.current;

  it("reads the list from routing.get, and an older runtime's answer without it as empty", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, payload: { table: {}, notRoutableModels: [keyOf(KEPT)] } })
      .mockResolvedValueOnce({ ok: true, payload: { table: {} } });
    const api = apiWith(request);
    await expect(api.getRouting()).resolves.toMatchObject({ notRoutableModels: [keyOf(KEPT)] });
    await expect(api.getRouting()).resolves.toMatchObject({ notRoutableModels: [] });
  });

  it("writes through routing.model.setNotRoutable and throws the runtime's refusal", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, payload: { ok: true } })
      .mockResolvedValueOnce({ ok: false, error: { message: "routing store unavailable" } });
    const api = apiWith(request);
    await api.setModelNotRoutable(keyOf(KEPT), true);
    expect(request).toHaveBeenCalledWith("routing.model.setNotRoutable", { modelKey: keyOf(KEPT), notRoutable: true });
    await expect(api.setModelNotRoutable(keyOf(KEPT), false)).rejects.toThrow("routing store unavailable");
  });
});

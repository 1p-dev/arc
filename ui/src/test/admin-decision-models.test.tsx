/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPurposes, PurposeLists } from "@/gateway/modelPurposesApi";
import { fixtureModelPurposes, kindLists, listRow } from "@/test/helpers/model-purposes";

/**
 * Admin > Decision Models: the models the decide tool answers with when a call
 * names none, as two lists (routable model lists plan, phase 4). The lists are
 * models.purposes' `judgement.lists`, and a move writes both through
 * routing.kind.set.
 */

const state = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    error: null,
    request: vi.fn(),
    on: vi.fn(() => () => {}),
    onStatus: vi.fn(() => () => {}),
  },
  purposes: null as unknown,
  // What `judge.probe` answers: the page's Test button.
  probe: null as unknown,
  // The write the runtime would make: the answer the page reads back.
  onSet: null as null | ((params: { routable: string[]; notRoutable: string[] }) => void),
}));

vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(state.gateway) };
});
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { DecisionModelsSection } from "@/components/settings/DecisionModelsSection";

const LEAD = listRow({ key: "fixture-media/judge-a", provider: "fixture-media", id: "judge-a", name: "Judge A", accountKind: "api" });
const SECOND = listRow({ key: "fixture-media/judge-b", provider: "fixture-media", id: "judge-b", name: "Judge B", accountKind: "api" });
const LIMITED = listRow({ key: "fixture-media/judge-c", provider: "fixture-media", id: "judge-c", name: "Judge C", accountKind: "api" });

function setLists(lists: PurposeLists | undefined) {
  (state.purposes as ModelPurposes).purposes.judgement.lists = lists;
}

function calls(method: string): Array<Record<string, unknown>> {
  return state.gateway.request.mock.calls.filter(([m]) => m === method).map(([, params]) => params as Record<string, unknown>);
}

function renderPage() {
  return render(
    <MemoryRouter>
      <DecisionModelsSection />
    </MemoryRouter>,
  );
}

const routable = () => screen.getByRole("list", { name: "Routable" });
const lower = () => screen.getByRole("list", { name: "Not routable" });
const rowOf = (key: string) => (document.querySelector(`[data-list-row="${key}"]`) as HTMLElement).closest('[role="listitem"]') as HTMLElement;

beforeEach(() => {
  state.purposes = fixtureModelPurposes();
  setLists(kindLists([LEAD, SECOND], [LIMITED]));
  state.probe = { ok: false, error: { message: "unexpected probe" } };
  state.onSet = null;
  state.gateway.request.mockReset().mockImplementation(async (method: string, params: Record<string, unknown>) => {
    switch (method) {
      case "models.purposes":
        return { ok: true, payload: state.purposes };
      case "routing.kind.set":
        state.onSet?.(params as { routable: string[]; notRoutable: string[] });
        return { ok: true, payload: { ok: true } };
      case "routing.kind.reset":
        return { ok: true, payload: { ok: true } };
      case "judge.probe":
        return state.probe;
      default:
        return { ok: false, error: { message: `unexpected ${method}` } };
    }
  });
});

afterEach(() => {
  cleanup();
});

describe("Admin > Decision Models", () => {
  it("draws the routable list in the order a call picks in, and the not routable list below, with each row's account kind", async () => {
    renderPage();
    await waitFor(() => routable());
    const keys = (list: HTMLElement) => [...list.querySelectorAll("[data-list-row]")].map((node) => node.getAttribute("data-list-row"));
    expect(keys(routable())).toEqual([LEAD.key, SECOND.key]);
    expect(keys(lower())).toEqual([LIMITED.key]);
    expect(within(rowOf(LEAD.key)).getByText("API")).toBeTruthy();
    // The order is the choice: there is no Automatic card.
    expect(screen.queryByRole("button", { name: /^Automatic/ })).toBeNull();
  });

  it("writes both lists, in order, when a row is moved up", async () => {
    renderPage();
    await waitFor(() => routable());
    fireEvent.click(within(rowOf(SECOND.key)).getByRole("button", { name: /^Move up \(higher priority\): Judge B/ }));
    await waitFor(() =>
      expect(calls("routing.kind.set")).toEqual([
        { kind: "judgement", routable: [SECOND.key, LEAD.key], notRoutable: [LIMITED.key] },
      ]),
    );
  });

  it("writes both lists when a row is made not routable, and when one is made routable again", async () => {
    renderPage();
    await waitFor(() => routable());
    fireEvent.click(within(rowOf(LEAD.key)).getByRole("button", { name: /^Make not routable: Judge A/ }));
    await waitFor(() =>
      expect(calls("routing.kind.set")[0]).toEqual({
        kind: "judgement",
        routable: [SECOND.key],
        notRoutable: [LIMITED.key, LEAD.key],
      }),
    );
    await waitFor(() => expect(screen.getAllByRole("button", { name: /^Make routable: Judge C/ })).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: /^Make routable: Judge C/ }));
    await waitFor(() =>
      expect(calls("routing.kind.set")[1]).toEqual({
        kind: "judgement",
        routable: [LEAD.key, SECOND.key, LIMITED.key],
        notRoutable: [],
      }),
    );
  });

  it("asks again after a write, so the page shows what the runtime answered", async () => {
    state.onSet = ({ routable: next, notRoutable }) => {
      const byKey = new Map([LEAD, SECOND, LIMITED].map((row) => [row.key, row]));
      setLists(kindLists(next.map((key) => byKey.get(key)!), notRoutable.map((key) => byKey.get(key)!), true));
    };
    renderPage();
    await waitFor(() => routable());
    fireEvent.click(within(rowOf(SECOND.key)).getByRole("button", { name: /^Move up \(higher priority\): Judge B/ }));
    await waitFor(() =>
      expect([...routable().querySelectorAll("[data-list-row]")].map((node) => node.getAttribute("data-list-row"))).toEqual([
        SECOND.key,
        LEAD.key,
      ]),
    );
    expect(calls("models.purposes").length).toBeGreaterThan(1);
  });

  it("offers Reset to the default order only when the operator has placed something, and resets through the runtime", async () => {
    const first = renderPage();
    await waitFor(() => routable());
    expect(screen.queryByRole("button", { name: "Reset to the default order" })).toBeNull();
    first.unmount();

    setLists(kindLists([LEAD, SECOND], [LIMITED], true));
    renderPage();
    const reset = await waitFor(() => screen.getByRole("button", { name: "Reset to the default order" }));
    fireEvent.click(reset);
    await waitFor(() => expect(calls("routing.kind.reset")).toEqual([{ kind: "judgement" }]));
  });

  it("greys out a row whose provider cannot serve, says why, and links to Providers; the row stays editable", async () => {
    setLists(kindLists([listRow({ ...LEAD, usable: false, reason: "switched-off" }), SECOND], [LIMITED]));
    renderPage();
    await waitFor(() => routable());
    const row = rowOf(LEAD.key);
    expect(within(row).getByText(/Switched off\./)).toBeTruthy();
    expect(within(row).getByRole("link", { name: "Providers" }).getAttribute("href")).toBe("/admin/providers");
    expect(row.className).toContain("text-muted-foreground");
    expect((within(row).getByRole("button", { name: /^Move down/ }) as HTMLButtonElement).disabled).toBe(false);
    expect(within(rowOf(SECOND.key)).queryByText(/Switched off\./)).toBeNull();
  });

  it.each([
    ["not-connected", /Not connected\./],
    ["unavailable", /Its accounts can't be used right now\./],
    ["needs-api-key", /Connected by a sign-in\. Add an API key to it on the Providers page\./],
  ] as const)("says %s in the Providers page's words", async (reason, text) => {
    setLists(kindLists([listRow({ ...LEAD, usable: false, reason })], []));
    renderPage();
    await waitFor(() => routable());
    expect(within(rowOf(LEAD.key)).getByText(text)).toBeTruthy();
  });

  it("marks an ignored model as Ignored, without blaming its provider", async () => {
    setLists(kindLists([listRow({ ...LEAD, usable: false, ignored: true }), SECOND], []));
    renderPage();
    await waitFor(() => routable());
    const row = rowOf(LEAD.key);
    expect(within(row).getByText("Ignored")).toBeTruthy();
    expect(within(row).queryByText(/Not connected\./)).toBeNull();
    expect(within(row).queryByRole("link", { name: "Providers" })).toBeNull();
  });

  it("says what it needs when no decision model provider offers a model", async () => {
    setLists(kindLists([], []));
    renderPage();
    await waitFor(() =>
      expect(screen.getByText("Needs a decision model provider connected under Admin > Providers.")).toBeTruthy(),
    );
  });

  it("says what it needs when no row in the routable list can serve", async () => {
    setLists(kindLists([listRow({ ...LEAD, usable: false, reason: "not-connected" })], [LIMITED]));
    renderPage();
    await waitFor(() =>
      expect(screen.getByText("Needs a decision model provider connected under Admin > Providers.")).toBeTruthy(),
    );
  });

  describe("Test button", () => {
    function testButtons(): HTMLButtonElement[] {
      return screen.getAllByRole("button", { name: /^Test / }) as HTMLButtonElement[];
    }

    it("puts a Test button under each model, in either list", async () => {
      renderPage();
      await waitFor(() => routable());
      expect(testButtons()).toHaveLength(3);
      expect(within(rowOf(LIMITED.key)).getByRole("button", { name: /^Test Judge C,/ })).toBeTruthy();
    });

    it("sends one probe for the model and shows its time and its answer, without moving it", async () => {
      state.probe = {
        ok: true,
        payload: { result: { ok: true, provider: LEAD.provider, model: LEAD.id, latencyMs: 212, yes: 0.98 } },
      };
      renderPage();
      await waitFor(() => routable());
      fireEvent.click(within(rowOf(LEAD.key)).getByRole("button", { name: /^Test / }));
      await waitFor(() => expect(within(rowOf(LEAD.key)).getByText(/212ms/)).toBeTruthy());
      expect(within(rowOf(LEAD.key)).getByText(/Said yes \(98%\)/)).toBeTruthy();
      expect(state.gateway.request).toHaveBeenCalledWith("judge.probe", { provider: LEAD.provider, model: LEAD.id });
      expect(calls("judge.probe")).toHaveLength(1);
      // A test checks a model; it does not change the lists.
      expect(calls("routing.kind.set")).toEqual([]);
    });

    it("says why a model failed, in words, with the provider's message", async () => {
      state.probe = {
        ok: true,
        payload: {
          result: { ok: false, provider: LEAD.provider, model: LEAD.id, kind: "auth", message: "Incorrect API key provided.", latencyMs: 88 },
        },
      };
      renderPage();
      await waitFor(() => routable());
      fireEvent.click(within(rowOf(LEAD.key)).getByRole("button", { name: /^Test / }));
      await waitFor(() => expect(within(rowOf(LEAD.key)).getByText("The key was refused")).toBeTruthy());
      expect(within(rowOf(LEAD.key)).getByText(/Incorrect API key provided\./)).toBeTruthy();
      expect(within(rowOf(LEAD.key)).queryByText(/Said yes/)).toBeNull();
    });

    it("shows a refused call as a failed test, not as a silent button", async () => {
      state.probe = { ok: false, error: { message: "missing scope: operator.write" } };
      renderPage();
      await waitFor(() => routable());
      fireEvent.click(testButtons()[0]);
      await waitFor(() => expect(screen.getByText("The test could not run")).toBeTruthy());
      expect(screen.getByText(/missing scope: operator\.write/)).toBeTruthy();
    });

    it("cannot test a row whose provider cannot serve, and says why", async () => {
      setLists(kindLists([listRow({ ...LEAD, usable: false, reason: "not-connected" })], []));
      renderPage();
      await waitFor(() => routable());
      const button = testButtons()[0];
      expect(button.disabled).toBe(true);
      expect((button.parentElement as HTMLElement).title).toMatch(/Not connected\./);
      fireEvent.click(button);
      expect(calls("judge.probe")).toEqual([]);
    });
  });
});

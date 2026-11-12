/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPurposes, PurposeProvider } from "@/gateway/modelPurposesApi";
import { fixtureModelPurposes } from "@/test/helpers/model-purposes";

/**
 * Admin > Decision Models: the model the decide tool answers with when a
 * call names none. Its rows are models.purposes' `judgement` answer on the
 * fixture catalogue, and a pick writes agents.defaults.judgementModel.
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
}));

vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(state.gateway) };
});
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { DecisionModelsSection } from "@/components/settings/DecisionModelsSection";

function judgement(): PurposeProvider {
  return (state.purposes as ModelPurposes).purposes.judgement.providers[0];
}

function patches(): Array<Record<string, unknown>> {
  return state.gateway.request.mock.calls
    .filter(([method]) => method === "config.patch")
    .map(([, params]) => JSON.parse((params as { raw: string }).raw) as Record<string, unknown>);
}

function cardFor(list: HTMLElement, provider: string, id: string): HTMLButtonElement {
  return list.querySelector(`[data-choice="${provider}/${id}"]`) as HTMLButtonElement;
}

function automatic(list: HTMLElement): HTMLButtonElement {
  return within(list).getByRole("button", { name: /^Automatic/ }) as HTMLButtonElement;
}

function renderPage() {
  return render(
    <MemoryRouter>
      <DecisionModelsSection />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.purposes = fixtureModelPurposes();
  state.probe = { ok: false, error: { message: "unexpected probe" } };
  state.gateway.request.mockReset().mockImplementation(async (method: string) => {
    switch (method) {
      case "models.purposes":
        return { ok: true, payload: state.purposes };
      case "config.get":
        return { ok: true, payload: { hash: "hash-1", config: {} } };
      case "config.patch":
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
  it("lists each decision model provider's rows, the default marked, and Automatic in use when nothing is chosen", async () => {
    const provider = judgement();
    renderPage();
    const list = await waitFor(() => screen.getByRole("group", { name: "Decision models" }));
    for (const row of provider.rows) expect(cardFor(list, provider.provider, row.id)).toBeTruthy();
    expect(within(cardFor(list, provider.provider, provider.default!)).getByText("Default")).toBeTruthy();
    expect(automatic(list).getAttribute("aria-pressed")).toBe("true");
  });

  it("writes agents.defaults.judgementModel for a pick, and clears it for Automatic", async () => {
    const provider = judgement();
    renderPage();
    const list = await waitFor(() => screen.getByRole("group", { name: "Decision models" }));
    fireEvent.click(cardFor(list, provider.provider, provider.default!));
    await waitFor(() =>
      expect(patches()).toEqual([
        { agents: { defaults: { judgementModel: `${provider.provider}/${provider.default}` } } },
      ]),
    );
    expect(state.gateway.request).toHaveBeenCalledWith("config.patch", expect.objectContaining({ baseHash: "hash-1" }));
    await waitFor(() => expect(automatic(list).disabled).toBe(false));
    fireEvent.click(automatic(list));
    await waitFor(() => expect(patches()[1]).toEqual({ agents: { defaults: { judgementModel: null } } }));
  });

  it("shows the saved choice in use", async () => {
    const provider = judgement();
    const row = provider.rows[0];
    provider.current = { saved: row.id, row: row.id, status: "current" };
    renderPage();
    const list = await waitFor(() => screen.getByRole("group", { name: "Decision models" }));
    expect(cardFor(list, provider.provider, row.id).getAttribute("aria-pressed")).toBe("true");
    expect(automatic(list).getAttribute("aria-pressed")).toBe("false");
  });

  it("says when the saved model was replaced, and shows its successor in use", async () => {
    const provider = judgement();
    const row = provider.rows[0];
    provider.current = { saved: "fixture-judge-legacy", row: row.id, status: "replaced" };
    renderPage();
    const list = await waitFor(() => screen.getByRole("group", { name: "Decision models" }));
    expect(screen.getByText(new RegExp(`The saved model fixture-judge-legacy was replaced by ${row.name}`))).toBeTruthy();
    expect(cardFor(list, provider.provider, row.id).getAttribute("aria-pressed")).toBe("true");
  });

  it("says when the saved model is one the catalogue does not list, and does not claim Automatic is in use", async () => {
    const provider = judgement();
    provider.current = { saved: "fixture-judge-unlisted", status: "not-offered" };
    renderPage();
    const list = await waitFor(() => screen.getByRole("group", { name: "Decision models" }));
    expect(screen.getByText(/fixture-judge-unlisted is not one the catalogue lists/)).toBeTruthy();
    expect(automatic(list).getAttribute("aria-pressed")).toBe("false");
  });

  it("says Automatic has nothing to use when the only usable provider is offered by choice, with no default", async () => {
    const provider = judgement();
    delete provider.default;
    renderPage();
    const list = await waitFor(() => screen.getByRole("group", { name: "Decision models" }));
    expect(
      screen.getByText(
        "Automatic has no decision model provider to use. Pick a model below to use it, or connect a decision model provider under Admin > Providers.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("Needs a decision model provider connected under Admin > Providers.")).toBeNull();
    // The model is still pickable.
    fireEvent.click(cardFor(list, provider.provider, provider.rows[0].id));
    await waitFor(() =>
      expect(patches()).toEqual([
        { agents: { defaults: { judgementModel: `${provider.provider}/${provider.rows[0].id}` } } },
      ]),
    );
  });

  it("greys out a provider that is not connected, says what it needs, and cannot pick it", async () => {
    const provider = judgement();
    Object.assign(provider, { usable: false, reason: "not-connected" });
    renderPage();
    const list = await waitFor(() => screen.getByRole("group", { name: "Decision models" }));
    const card = cardFor(list, provider.provider, provider.default!);
    expect(card.disabled).toBe(true);
    const group = card.closest("section") as HTMLElement;
    expect(within(group).getByText(/Not connected\./)).toBeTruthy();
    expect(within(group).getByRole("link", { name: "Providers" }).getAttribute("href")).toBe("/admin/providers");
    expect(screen.getByText("Needs a decision model provider connected under Admin > Providers.")).toBeTruthy();
    fireEvent.click(card);
    expect(patches()).toEqual([]);
  });

  it("greys out a provider whose accounts are switched off or cannot serve, saying which (#836)", async () => {
    const provider = judgement();
    Object.assign(provider, { usable: false, reason: "switched-off" });
    const first = renderPage();
    let list = await waitFor(() => screen.getByRole("group", { name: "Decision models" }));
    expect(cardFor(list, provider.provider, provider.default!).disabled).toBe(true);
    expect(within(list).getByText(/Switched off\./)).toBeTruthy();
    first.unmount();

    Object.assign(provider, { reason: "unavailable" });
    renderPage();
    list = await waitFor(() => screen.getByRole("group", { name: "Decision models" }));
    expect(within(list).getByText(/Its accounts can't be used right now\./)).toBeTruthy();
  });

  it("says what it needs when no decision model provider offers a model", async () => {
    (state.purposes as ModelPurposes).purposes.judgement.providers = [];
    renderPage();
    await waitFor(() =>
      expect(screen.getByText("Needs a decision model provider connected under Admin > Providers.")).toBeTruthy(),
    );
  });
  describe("Test button", () => {
    function testButtons(list: HTMLElement): HTMLButtonElement[] {
      return within(list).getAllByRole("button", { name: /^Test / }) as HTMLButtonElement[];
    }

    it("puts a Test button beside each model card, outside the card's own button", async () => {
      const provider = judgement();
      renderPage();
      const list = await waitFor(() => screen.getByRole("group", { name: "Decision models" }));
      expect(testButtons(list)).toHaveLength(provider.rows.length);
      for (const row of provider.rows) {
        const card = cardFor(list, provider.provider, row.id);
        expect(card.querySelector("button")).toBeNull();
        expect(within(card.parentElement as HTMLElement).getByRole("button", { name: new RegExp(`^Test ${row.name},`) })).toBeTruthy();
      }
    });

    it("sends one probe for the model and shows its time and its answer, without choosing it", async () => {
      const provider = judgement();
      const row = provider.rows[0];
      state.probe = {
        ok: true,
        payload: { result: { ok: true, provider: provider.provider, model: row.id, latencyMs: 212, yes: 0.98 } },
      };
      renderPage();
      const list = await waitFor(() => screen.getByRole("group", { name: "Decision models" }));
      const card = cardFor(list, provider.provider, row.id);
      fireEvent.click(within(card.parentElement as HTMLElement).getByRole("button", { name: /^Test / }));
      await waitFor(() => expect(within(list).getByText(/212ms/)).toBeTruthy());
      expect(within(list).getByText(/Said yes \(98%\)/)).toBeTruthy();
      expect(state.gateway.request).toHaveBeenCalledWith("judge.probe", { provider: provider.provider, model: row.id });
      expect(state.gateway.request.mock.calls.filter(([method]) => method === "judge.probe")).toHaveLength(1);
      // A test checks a model; it does not pick it.
      expect(patches()).toEqual([]);
      expect(card.getAttribute("aria-pressed")).toBe("false");
      expect(automatic(list).getAttribute("aria-pressed")).toBe("true");
    });

    it("gives the result a row of its own, so the card's whole width is its room and only a real overflow is cut", async () => {
      const provider = judgement();
      const row = provider.rows[0];
      state.probe = {
        ok: true,
        payload: { result: { ok: true, provider: provider.provider, model: row.id, latencyMs: 2481, yes: 1 } },
      };
      renderPage();
      const list = await waitFor(() => screen.getByRole("group", { name: "Decision models" }));
      const footer = cardFor(list, provider.provider, row.id).parentElement as HTMLElement;
      const button = within(footer).getByRole("button", { name: /^Test / });
      fireEvent.click(button);
      const line = await waitFor(() => within(footer).getByText(/Said yes \(100%\)/));
      // Beside the button it was cut at "(10…" with room to spare: it sits in a row the button does not share.
      expect(line.parentElement?.contains(button)).toBe(false);
      expect(line.className).toContain("truncate");
      expect(line.className).toContain("min-w-0");
    });

    it("says why a model failed, in words, with the provider's message", async () => {
      const provider = judgement();
      const row = provider.rows[0];
      state.probe = {
        ok: true,
        payload: {
          result: {
            ok: false,
            provider: provider.provider,
            model: row.id,
            kind: "auth",
            message: "Incorrect API key provided.",
            latencyMs: 88,
          },
        },
      };
      renderPage();
      const list = await waitFor(() => screen.getByRole("group", { name: "Decision models" }));
      const card = cardFor(list, provider.provider, row.id);
      fireEvent.click(within(card.parentElement as HTMLElement).getByRole("button", { name: /^Test / }));
      await waitFor(() => expect(within(list).getByText("The key was refused")).toBeTruthy());
      expect(within(list).getByText(/Incorrect API key provided\./)).toBeTruthy();
      expect(within(list).queryByText(/Said yes/)).toBeNull();
    });

    it("shows a refused call as a failed test, not as a silent button", async () => {
      state.probe = { ok: false, error: { message: "missing scope: operator.write" } };
      renderPage();
      const list = await waitFor(() => screen.getByRole("group", { name: "Decision models" }));
      fireEvent.click(testButtons(list)[0]);
      await waitFor(() => expect(within(list).getByText("The test could not run")).toBeTruthy());
      expect(within(list).getByText(/missing scope: operator\.write/)).toBeTruthy();
    });

    it("cannot test a provider that is not usable, and says why", async () => {
      const provider = judgement();
      Object.assign(provider, { usable: false, reason: "not-connected" });
      renderPage();
      const list = await waitFor(() => screen.getByRole("group", { name: "Decision models" }));
      for (const button of testButtons(list)) {
        expect(button.disabled).toBe(true);
        // The reason is the tooltip, on the wrapper: a disabled button takes no pointer events.
        expect((button.parentElement as HTMLElement).title).toMatch(/Not connected\./);
      }
      fireEvent.click(testButtons(list)[0]);
      expect(state.gateway.request.mock.calls.some(([method]) => method === "judge.probe")).toBe(false);
    });
  });
});

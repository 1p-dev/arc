/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPurposes } from "@/gateway/modelPurposesApi";
import { fixtureModelPurposes } from "@/test/helpers/model-purposes";

/**
 * Admin > Embedding Models (the file keeps the page's old name): this
 * installation's default embedding model, from `models.purposes`
 * (`embedding`; the fixture is the RPC's own answer on the fixture catalogue).
 * A pick writes `agents.defaults.memorySearch` at once: nothing live rebuilds
 * when it changes, so there is no dialog. `doctor.memory.status` feeds the one
 * health line.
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
  config: {} as Record<string, unknown>,
  health: { ok: true } as { ok: boolean; error?: string; unavailable?: { reason: string; provider?: string } },
  // What `embedding.probe` answers: the page's Test button.
  probe: null as unknown,
}));

vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(state.gateway) };
});
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { MemoryModelsSection } from "@/components/settings/MemoryModelsSection";
import { ADMIN_NAV } from "@/components/nav/nav-tree";

function embedding() {
  return (state.purposes as ModelPurposes).purposes.embedding;
}

// The fixture's embedding provider, its default (the saved choice) and its other row.
function rows() {
  const provider = embedding().providers[0];
  const current = provider.rows.find((row) => row.id === provider.default)!;
  const other = provider.rows.find((row) => row.id !== provider.default)!;
  return { provider, current, other };
}

function patches(): Array<Record<string, unknown>> {
  return state.gateway.request.mock.calls
    .filter(([method]) => method === "config.patch")
    .map(([, params]) => JSON.parse((params as { raw: string }).raw) as Record<string, unknown>);
}

function list() {
  return screen.getByRole("group", { name: "Embedding models" });
}

function renderPage() {
  return render(
    <MemoryRouter>
      <MemoryModelsSection />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.health = { ok: true };
  state.probe = { ok: false, error: { message: "unexpected probe" } };
  state.purposes = fixtureModelPurposes();
  const { provider, current } = rows();
  state.config = { agents: { defaults: { memorySearch: { provider: provider.settingId ?? provider.provider } } } };
  state.gateway.request.mockReset().mockImplementation(async (method: string) => {
    switch (method) {
      case "models.purposes":
        return { ok: true, payload: state.purposes };
      case "doctor.memory.status":
        return {
          ok: true,
          payload: {
            agentId: "main",
            provider: provider.provider,
            model: current.id,
            files: 12,
            chunks: 3400,
            dims: current.dimensions,
            embedding: state.health,
          },
        };
      case "config.get":
        return { ok: true, payload: { hash: "hash-1", config: state.config } };
      case "config.patch":
        return { ok: true, payload: { ok: true } };
      case "embedding.probe":
        return state.probe;
      default:
        return { ok: false, error: { message: `unexpected ${method}` } };
    }
  });
});

afterEach(cleanup);

describe("Embedding Models", () => {
  it("lists the embedding rows with their vector lengths, marks the default and the saved choice", async () => {
    const { current, other } = rows();
    renderPage();
    const currentCard = await waitFor(() => within(list()).getByRole("button", { name: new RegExp(`^${current.name},`) }));
    expect(within(currentCard).getByText("Default")).toBeTruthy();
    expect(currentCard.getAttribute("aria-pressed")).toBe("true");
    expect(within(currentCard).getByText(`${current.dimensions!.toLocaleString("en-GB")} dimensions`)).toBeTruthy();
    const otherCard = within(list()).getByRole("button", { name: new RegExp(`^${other.name},`) });
    expect(within(otherCard).getByText(/^Also /)).toBeTruthy();
  });

  it("saves a pick at once, with no dialog", async () => {
    const { provider, other } = rows();
    renderPage();
    fireEvent.click(await waitFor(() => within(list()).getByRole("button", { name: new RegExp(`^${other.name},`) })));
    await waitFor(() =>
      expect(patches()).toEqual([
        {
          agents: {
            defaults: { memorySearch: { provider: provider.settingId ?? provider.provider, model: other.id } },
          },
        },
      ]),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("clears the setting for Automatic", async () => {
    const { current } = rows();
    renderPage();
    await waitFor(() => within(list()).getByRole("button", { name: new RegExp(`^${current.name},`) }));
    fireEvent.click(within(list()).getByRole("button", { name: /^Automatic/ }));
    await waitFor(() =>
      expect(patches()).toEqual([
        { agents: { defaults: { memorySearch: { provider: null, model: null, outputDimensionality: null } } } },
      ]),
    );
  });

  it("writes nothing when the pick is the model already in use", async () => {
    const { current } = rows();
    renderPage();
    fireEvent.click(await waitFor(() => within(list()).getByRole("button", { name: new RegExp(`^${current.name},`) })));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(patches()).toEqual([]);
  });

  it("says when the chosen model can't embed right now", async () => {
    const { current } = rows();
    state.health = { ok: false, error: "the provider's quota is exhausted" };
    renderPage();
    await waitFor(() =>
      expect(screen.getByText(`${current.name} can't embed right now: the provider's quota is exhausted.`)).toBeTruthy(),
    );
  });

  it("says plainly when no embedding provider is connected, and links to Providers", async () => {
    const sentence = "No embedding provider is connected, so memory search matches by text only.";
    state.health = { ok: false, error: sentence, unavailable: { reason: "no-provider" } };
    renderPage();
    await waitFor(() => expect(screen.getByText(sentence, { exact: false })).toBeTruthy());
    expect(screen.queryByText(/can't embed right now/)).toBeNull();
    const links = screen.getAllByRole("link", { name: "Providers" }).map((link) => link.getAttribute("href"));
    expect(links).toContain("/admin/providers");
  });

  it("greys out a provider that is not connected, and cannot pick it", async () => {
    const { provider, other } = rows();
    provider.usable = false;
    provider.reason = "not-connected";
    renderPage();
    const card = (await waitFor(() =>
      within(list()).getByRole("button", { name: new RegExp(`^${other.name},`) }),
    )) as HTMLButtonElement;
    expect(card.disabled).toBe(true);
    expect(within(card.closest("section") as HTMLElement).getByText(/Not connected\./)).toBeTruthy();
  });

  it("says when the config names a model by hand, and does not call it Automatic", async () => {
    embedding().custom = true;
    for (const entry of embedding().providers) delete entry.current;
    state.config = { agents: { defaults: { memorySearch: { provider: "local" } } } };
    renderPage();
    await waitFor(() => expect(screen.getByText(/names a model by hand \(local/)).toBeTruthy());
    expect(within(list()).getByRole("button", { name: /^Automatic/ }).getAttribute("aria-pressed")).toBe("false");
  });

  it("names neither memory nor Fold, on the page or in its menu row", async () => {
    const { container } = renderPage();
    await waitFor(() => list());
    expect(container.textContent ?? "").not.toMatch(/memory|fold/i);
    const row = ADMIN_NAV.flatMap((node) => node.children ?? []).filter((node) => node.label === "Embedding Models");
    expect(row.map((node) => node.to)).toEqual(["/admin/embedding-models"]);
    expect(`${row[0]?.label} ${row[0]?.description}`).not.toMatch(/memory|fold/i);
  });
  describe("Test button", () => {
    function footerOf(modelName: string): HTMLElement {
      const card = within(list()).getByRole("button", { name: new RegExp(`^${modelName},`) });
      return card.parentElement as HTMLElement;
    }

    it("puts a Test button beside each embedding card, outside the card's own button", async () => {
      const { provider } = rows();
      renderPage();
      await waitFor(() => list());
      expect(within(list()).getAllByRole("button", { name: /^Test / })).toHaveLength(provider.rows.length);
      for (const row of provider.rows) {
        const footer = footerOf(row.name);
        expect(within(footer).getByRole("button", { name: new RegExp(`^Test ${row.name},`) })).toBeTruthy();
        expect(footer.querySelector("[data-choice] button")).toBeNull();
      }
    });

    it("sends one probe for the model and shows the model, the vector's length and the time, without choosing it", async () => {
      const { provider, other } = rows();
      state.probe = {
        ok: true,
        payload: {
          result: { ok: true, provider: provider.provider, model: other.id, dimensions: 1536, latencyMs: 187 },
        },
      };
      renderPage();
      await waitFor(() => list());
      const footer = footerOf(other.name);
      fireEvent.click(within(footer).getByRole("button", { name: /^Test / }));
      await waitFor(() => expect(within(footer).getByText(/187ms/)).toBeTruthy());
      expect(within(footer).getByText(/1,536 dimensions/)).toBeTruthy();
      expect(state.gateway.request).toHaveBeenCalledWith("embedding.probe", {
        provider: provider.provider,
        model: other.id,
      });
      expect(state.gateway.request.mock.calls.filter(([method]) => method === "embedding.probe")).toHaveLength(1);
      // A test checks a model; it does not pick it.
      expect(patches()).toEqual([]);
      expect(
        within(footer)
          .getByRole("button", { name: new RegExp(`^${other.name},`) })
          .getAttribute("aria-pressed"),
      ).toBe("false");
    });

    it("gives the result a row of its own, so the card's whole width is its room", async () => {
      const { provider, other } = rows();
      state.probe = {
        ok: true,
        payload: {
          result: { ok: true, provider: provider.provider, model: other.id, dimensions: 3072, latencyMs: 90 },
        },
      };
      renderPage();
      await waitFor(() => list());
      const footer = footerOf(other.name);
      const button = within(footer).getByRole("button", { name: /^Test / });
      fireEvent.click(button);
      // The card's own chip says "3,072 dimensions" too, so the result line is found by its own region.
      const line = await waitFor(() => {
        const found = footer.querySelector("[aria-live] .truncate");
        expect(found?.textContent).toMatch(/3,072 dimensions/);
        return found as HTMLElement;
      });
      expect(line.parentElement?.contains(button)).toBe(false);
      expect(line.className).toContain("truncate");
    });

    it("says what the connection lacks, in the runtime's words, when the provider cannot embed", async () => {
      const { provider, other } = rows();
      state.probe = {
        ok: true,
        payload: {
          result: {
            ok: false,
            provider: provider.provider,
            model: other.id,
            kind: "needs-api-key",
            message:
              "Gemini is connected by a sign-in, and embeddings need an API key. Add an API key to Gemini on the Providers page.",
            latencyMs: 3,
          },
        },
      };
      renderPage();
      await waitFor(() => list());
      const footer = footerOf(other.name);
      fireEvent.click(within(footer).getByRole("button", { name: /^Test / }));
      await waitFor(() => expect(within(footer).getByText("Can't embed right now")).toBeTruthy());
      expect(within(footer).getByText(/embeddings need an API key\. Add an API key to Gemini/)).toBeTruthy();
      expect(footer.querySelector("[aria-live]")?.textContent ?? "").not.toMatch(/dimensions/);
    });

    it("says why a model failed when the provider answered with a refusal", async () => {
      const { provider, other } = rows();
      state.probe = {
        ok: true,
        payload: {
          result: {
            ok: false,
            provider: provider.provider,
            model: other.id,
            kind: "auth",
            message: "openai embeddings failed: 401 Incorrect API key provided.",
            latencyMs: 88,
          },
        },
      };
      renderPage();
      await waitFor(() => list());
      const footer = footerOf(other.name);
      fireEvent.click(within(footer).getByRole("button", { name: /^Test / }));
      await waitFor(() => expect(within(footer).getByText("The key was refused")).toBeTruthy());
      expect(within(footer).getByText(/Incorrect API key provided\./)).toBeTruthy();
    });

    it("shows a call the runtime refused as a failed test", async () => {
      state.probe = { ok: false, error: { message: "missing scope: operator.write" } };
      renderPage();
      await waitFor(() => list());
      fireEvent.click(within(list()).getAllByRole("button", { name: /^Test / })[0]);
      await waitFor(() => expect(within(list()).getByText("The test could not run")).toBeTruthy());
      expect(within(list()).getByText(/missing scope: operator\.write/)).toBeTruthy();
    });

    it("cannot test a provider that is not connected, and says why in a tooltip on the button's wrapper", async () => {
      const { provider } = rows();
      provider.usable = false;
      provider.reason = "not-connected";
      renderPage();
      await waitFor(() => list());
      for (const button of within(list()).getAllByRole("button", { name: /^Test / }) as HTMLButtonElement[]) {
        expect(button.disabled).toBe(true);
        expect((button.parentElement as HTMLElement).title).toMatch(/Not connected\./);
      }
      fireEvent.click(within(list()).getAllByRole("button", { name: /^Test / })[0]);
      expect(state.gateway.request.mock.calls.some(([method]) => method === "embedding.probe")).toBe(false);
    });
  });
});

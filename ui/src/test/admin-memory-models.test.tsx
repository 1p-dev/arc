/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPurposes, PurposeLists } from "@/gateway/modelPurposesApi";
import { fixtureModelPurposes, kindLists, listRow } from "@/test/helpers/model-purposes";

/**
 * Admin > Embedding Models (the file keeps the page's old name): the model a new search index is built on, as two lists
 * (routable model lists plan, phase 7, the bound kinds). The lists are `models.purposes`' `embedding.lists`, and a move
 * writes both through `routing.kind.set`. An index that is built never moves by itself: moving another row to the top asks
 * first (the runtime refuses the write until the operator confirms), and what each agent's index is built on comes from
 * `memory.embedding.indexes`. `doctor.memory.status` feeds the one health line.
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
  health: { ok: true } as { ok: boolean; error?: string; unavailable?: { reason: string; provider?: string } },
  // What `embedding.probe` answers: the page's Test button.
  probe: null as unknown,
  // What `memory.embedding.indexes` answers.
  indexes: [] as unknown[],
  // The indexes the runtime says a new first row would leave on another model, until the write carries `confirmRebuild`.
  atStake: [] as unknown[],
}));

vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(state.gateway) };
});
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { MemoryModelsSection } from "@/components/settings/MemoryModelsSection";
import { ADMIN_NAV } from "@/components/nav/nav-tree";

// The fixture's embedding provider, with its default and its other row as the two rows of the lists.
function embedding() {
  return (state.purposes as ModelPurposes).purposes.embedding;
}
function rows() {
  const provider = embedding().providers[0];
  const current = provider.rows.find((row) => row.id === provider.default)!;
  const other = provider.rows.find((row) => row.id !== provider.default)!;
  return { provider, current, other };
}
const settingProvider = () => rows().provider.settingId ?? rows().provider.provider;
const key = (id: string) => `${settingProvider()}/${id}`;

function setLists(lists: PurposeLists) {
  embedding().lists = lists;
}

function calls(method: string): Array<Record<string, unknown>> {
  return state.gateway.request.mock.calls.filter(([m]) => m === method).map(([, params]) => params as Record<string, unknown>);
}

const routable = () => screen.getByRole("list", { name: "Routable" });
const lower = () => screen.getByRole("list", { name: "Not routable" });
const rowOf = (rowKey: string) =>
  (document.querySelector(`[data-list-row="${rowKey}"]`) as HTMLElement).closest('[role="listitem"]') as HTMLElement;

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
  state.indexes = [];
  state.atStake = [];
  state.purposes = fixtureModelPurposes();
  const { provider, current, other } = rows();
  const base = { provider: provider.provider, settingId: provider.settingId, accountKind: provider.accountKind };
  setLists(
    kindLists(
      [listRow({ ...base, key: key(current.id), id: current.id, name: current.name })],
      [listRow({ ...base, key: key(other.id), id: other.id, name: other.name })],
    ),
  );
  state.gateway.request.mockReset().mockImplementation(async (method: string, params: Record<string, unknown>) => {
    switch (method) {
      case "models.purposes":
        return { ok: true, payload: state.purposes };
      case "doctor.memory.status":
        return {
          ok: true,
          payload: { agentId: "main", provider: provider.provider, model: current.id, files: 12, chunks: 3400, embedding: state.health },
        };
      case "memory.embedding.indexes":
        return { ok: true, payload: { indexes: state.indexes } };
      case "memory.embedding.rebuild":
        return { ok: true, payload: { started: ["main"], skipped: [] } };
      case "routing.kind.set":
      case "routing.kind.reset":
        if (state.atStake.length > 0 && params.confirmRebuild !== true) {
          return {
            ok: false,
            error: {
              code: "INVALID_REQUEST",
              message: "Changing the first embedding model rebuilds the memory index on it.",
              details: { reason: "embedding_rebuild_needs_confirmation", indexes: state.atStake },
            },
          };
        }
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
  it("draws the routable list in the order a new index is built in, and the other models below, with no Automatic card", async () => {
    const { current, other } = rows();
    renderPage();
    await waitFor(() => routable());
    const keys = (list: HTMLElement) => [...list.querySelectorAll("[data-list-row]")].map((node) => node.getAttribute("data-list-row"));
    expect(keys(routable())).toEqual([key(current.id)]);
    expect(keys(lower())).toEqual([key(other.id)]);
    expect(screen.queryByRole("button", { name: /^Automatic/ })).toBeNull();
  });

  it("says in plain words that an index that is built stays on its model", async () => {
    renderPage();
    await waitFor(() => routable());
    expect(screen.getByText(/An index that is built stays on its model/)).toBeTruthy();
  });

  it("writes both lists, in order, when a row is moved up, with no question when no index would move", async () => {
    const { current, other } = rows();
    renderPage();
    await waitFor(() => routable());
    fireEvent.click(within(rowOf(key(other.id))).getByRole("button", { name: /^Make routable: / }));
    await waitFor(() =>
      expect(calls("routing.kind.set")).toEqual([
        { kind: "embedding", routable: [key(current.id), key(other.id)], notRoutable: [] },
      ]),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("asks before another row becomes the first when an index would move, with a plain warning, and writes nothing on No", async () => {
    const { current, other } = rows();
    state.atStake = [{ agentId: "main", built: { provider: settingProvider(), model: current.id }, wants: { provider: settingProvider(), model: other.id } }];
    setLists(
      kindLists(
        [listRow({ key: key(current.id), provider: rows().provider.provider, id: current.id, name: current.name }), listRow({ key: key(other.id), provider: rows().provider.provider, id: other.id, name: other.name })],
        [],
      ),
    );
    renderPage();
    await waitFor(() => routable());
    fireEvent.click(within(rowOf(key(other.id))).getByRole("button", { name: /^Move up \(higher priority\): / }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(`Rebuild the search index on ${other.name}?`)).toBeTruthy();
    expect(dialog.textContent).toMatch(/bills the provider/);
    expect(dialog.textContent).toMatch(/Search is blind until the rebuild\s+finishes/);
    // The first write was refused for want of a confirmation, and nothing was confirmed.
    expect(calls("routing.kind.set")).toHaveLength(1);
    expect(calls("routing.kind.set")[0]?.confirmRebuild).toBeUndefined();
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep the current model" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls("routing.kind.set")).toHaveLength(1);
  });

  it("sends the same write again with the confirmation once the operator confirms the rebuild", async () => {
    const { current, other } = rows();
    state.atStake = [{ agentId: "main", built: { provider: settingProvider(), model: current.id }, wants: { provider: settingProvider(), model: other.id } }];
    setLists(
      kindLists(
        [listRow({ key: key(current.id), provider: rows().provider.provider, id: current.id, name: current.name }), listRow({ key: key(other.id), provider: rows().provider.provider, id: other.id, name: other.name })],
        [],
      ),
    );
    renderPage();
    await waitFor(() => routable());
    fireEvent.click(within(rowOf(key(other.id))).getByRole("button", { name: /^Move up \(higher priority\): / }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: `Rebuild on ${other.name}` }));
    await waitFor(() => expect(calls("routing.kind.set")).toHaveLength(2));
    expect(calls("routing.kind.set")[1]).toEqual({
      kind: "embedding",
      routable: [key(other.id), key(current.id)],
      notRoutable: [],
      confirmRebuild: true,
    });
  });

  it("shows an index that is on another model than the list leads with, and rebuilds it only when asked and confirmed", async () => {
    const { current, other } = rows();
    state.indexes = [
      {
        agentId: "main",
        built: { provider: rows().provider.settingId ?? rows().provider.provider, model: other.id },
        wants: { provider: rows().provider.settingId ?? rows().provider.provider, model: current.id },
        own: false,
        state: "differs",
      },
    ];
    renderPage();
    const notice = await waitFor(() => {
      const found = document.querySelector('[data-index-differs="main"]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(notice.textContent).toContain(`built on ${other.name}`);
    expect(notice.textContent).toContain(`this list leads with ${current.name}`);
    expect(notice.textContent).toContain("stays on");
    expect(calls("memory.embedding.rebuild")).toEqual([]);
    fireEvent.click(within(notice).getByRole("button", { name: new RegExp(`^Rebuild on ${current.name}`) }));
    const dialog = await screen.findByRole("alertdialog");
    expect(calls("memory.embedding.rebuild")).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: `Rebuild on ${current.name}` }));
    // The index and the model the dialog showed.
    await waitFor(() =>
      expect(calls("memory.embedding.rebuild")).toEqual([
        { confirmed: true, agentId: "main", provider: settingProvider(), model: current.id },
      ]),
    );
  });

  it("says a rebuild is running, and that search is blind until it finishes", async () => {
    const { current } = rows();
    state.indexes = [
      { agentId: "main", built: { provider: "x", model: "old" }, wants: { provider: rows().provider.settingId ?? rows().provider.provider, model: current.id }, own: false, state: "rebuilding" },
    ];
    renderPage();
    await waitFor(() => expect(screen.getByText(/Rebuilding the search index of main/)).toBeTruthy());
    expect(screen.getByText(/Search\s+is blind until it finishes/)).toBeTruthy();
  });

  it("says when a rebuild failed and that the index is as it was", async () => {
    const { current, other } = rows();
    const ref = (id: string) => ({ provider: rows().provider.settingId ?? rows().provider.provider, model: id });
    state.indexes = [{ agentId: "main", built: ref(other.id), wants: ref(current.id), own: false, state: "differs", lastError: "embedding failure: rejected" }];
    renderPage();
    const notice = await waitFor(() => {
      const found = document.querySelector('[data-index-differs="main"]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(notice.textContent).toContain("The last rebuild failed: embedding failure: rejected");
  });

  it("asks again after a write, so the page shows what the runtime answered", async () => {
    renderPage();
    await waitFor(() => routable());
    const { other } = rows();
    const before = calls("models.purposes").length;
    fireEvent.click(within(rowOf(key(other.id))).getByRole("button", { name: /^Make routable: / }));
    await waitFor(() => expect(calls("models.purposes").length).toBeGreaterThan(before));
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

  it("greys out a row whose provider is not connected, with the reason, and keeps it in its list", async () => {
    const { current, provider } = rows();
    setLists(
      kindLists(
        [listRow({ key: key(current.id), provider: provider.provider, id: current.id, name: current.name, usable: false, reason: "not-connected" })],
        [],
      ),
    );
    renderPage();
    await waitFor(() => routable());
    expect(within(rowOf(key(current.id))).getByText(/Not connected\./)).toBeTruthy();
  });

  it("names neither memory nor Fold, on the page or in its menu row", async () => {
    const { container } = renderPage();
    await waitFor(() => routable());
    expect(container.textContent ?? "").not.toMatch(/memory|fold/i);
    const row = ADMIN_NAV.flatMap((node) => node.children ?? []).filter((node) => node.label === "Embedding Models");
    expect(row.map((node) => node.to)).toEqual(["/admin/embedding-models"]);
    expect(`${row[0]?.label} ${row[0]?.description}`).not.toMatch(/memory|fold/i);
  });
  describe("Test button", () => {
    // The footer sits inside the row's list item, under the row.
    const footerOf = (id: string) => rowOf(key(id));
    const probed = () => {
      const { provider } = rows();
      return provider.settingId ?? provider.provider;
    };

    it("puts a Test button on each row, in both lists", async () => {
      const { current, other } = rows();
      renderPage();
      await waitFor(() => routable());
      expect(screen.getAllByRole("button", { name: /^Test / })).toHaveLength(2);
      for (const row of [current, other]) {
        expect(within(footerOf(row.id)).getByRole("button", { name: new RegExp(`^Test ${row.name},`) })).toBeTruthy();
      }
    });

    it("sends one probe for the model and shows the model, the vector's length and the time, without moving anything", async () => {
      const { other } = rows();
      state.probe = {
        ok: true,
        payload: { result: { ok: true, provider: probed(), model: other.id, dimensions: 1536, latencyMs: 187 } },
      };
      renderPage();
      await waitFor(() => routable());
      const footer = footerOf(other.id);
      fireEvent.click(within(footer).getByRole("button", { name: /^Test / }));
      await waitFor(() => expect(within(footer).getByText(/187ms/)).toBeTruthy());
      expect(within(footer).getByText(/1,536 dimensions/)).toBeTruthy();
      expect(calls("embedding.probe")).toEqual([{ provider: probed(), model: other.id }]);
      // A test checks a model; it does not choose it.
      expect(calls("routing.kind.set")).toEqual([]);
    });

    it("says what the connection lacks, in the runtime's words, when the provider cannot embed", async () => {
      const { other } = rows();
      state.probe = {
        ok: true,
        payload: {
          result: {
            ok: false,
            provider: probed(),
            model: other.id,
            kind: "needs-api-key",
            message:
              "Gemini is connected by a sign-in, and embeddings need an API key. Add an API key to Gemini on the Providers page.",
            latencyMs: 3,
          },
        },
      };
      renderPage();
      await waitFor(() => routable());
      const footer = footerOf(other.id);
      fireEvent.click(within(footer).getByRole("button", { name: /^Test / }));
      await waitFor(() => expect(within(footer).getByText("Can't embed right now")).toBeTruthy());
      expect(within(footer).getByText(/embeddings need an API key\. Add an API key to Gemini/)).toBeTruthy();
    });

    it("says why a model failed when the provider answered with a refusal", async () => {
      const { other } = rows();
      state.probe = {
        ok: true,
        payload: {
          result: {
            ok: false,
            provider: probed(),
            model: other.id,
            kind: "auth",
            message: "openai embeddings failed: 401 Incorrect API key provided.",
            latencyMs: 88,
          },
        },
      };
      renderPage();
      await waitFor(() => routable());
      const footer = footerOf(other.id);
      fireEvent.click(within(footer).getByRole("button", { name: /^Test / }));
      await waitFor(() => expect(within(footer).getByText("The key was refused")).toBeTruthy());
      expect(within(footer).getByText(/Incorrect API key provided\./)).toBeTruthy();
    });

    it("shows a call the runtime refused as a failed test", async () => {
      state.probe = { ok: false, error: { message: "missing scope: operator.write" } };
      renderPage();
      await waitFor(() => routable());
      fireEvent.click(screen.getAllByRole("button", { name: /^Test / })[0]);
      await waitFor(() => expect(screen.getByText("The test could not run")).toBeTruthy());
      expect(screen.getByText(/missing scope: operator\.write/)).toBeTruthy();
    });

    it("cannot test a row whose provider is not connected, and says why in a tooltip on the button's wrapper", async () => {
      const { current, provider } = rows();
      setLists(
        kindLists(
          [listRow({ key: key(current.id), provider: provider.provider, id: current.id, name: current.name, usable: false, reason: "not-connected" })],
          [],
        ),
      );
      renderPage();
      await waitFor(() => routable());
      const button = screen.getAllByRole("button", { name: /^Test / })[0] as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      expect((button.parentElement as HTMLElement).title).toMatch(/Not connected\./);
      fireEvent.click(button);
      expect(calls("embedding.probe")).toEqual([]);
    });
  });
});

/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPurposes, PurposeLists } from "@/gateway/modelPurposesApi";
import { fixtureModelPurposes, kindLists, listRow } from "@/test/helpers/model-purposes";
import { hasRow, keysIn, lowerList, moveUp, openOptions, rowOf, upperList } from "@/test/helpers/kind-page";

/**
 * Admin > Embedding Models (the file keeps the page's old name): the order of the embedding models, on the routing list
 * (routable model lists plan, phase 7; the routing experience, section 05). The rows are `models.purposes`'
 * `embedding.lists`; a drag writes the order (`routing.kind.order.set`) and a move across the line one switch
 * (`routing.model.setSwitch`). The per-agent memory index, its Search indexes card, its rebuilds and the health line
 * that embedded on every load went on 2026-11-15.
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
import { expectOpensOnGroup } from "@/test/helpers/add-account";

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

const routable = () => upperList();
const lower = () => lowerList();

function renderPage() {
  return render(
    <MemoryRouter>
      <MemoryModelsSection />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.probe = { ok: false, error: { message: "unexpected probe" } };
  state.purposes = fixtureModelPurposes();
  const { provider, current, other } = rows();
  const base = { provider: provider.provider, settingId: provider.settingId, accountKind: provider.accountKind };
  setLists(
    kindLists(
      [listRow({ ...base, key: key(current.id), id: current.id, name: current.name })],
      [listRow({ ...base, key: key(other.id), id: other.id, name: other.name })],
    ),
  );
  state.gateway.request.mockReset().mockImplementation(async (method: string) => {
    switch (method) {
      case "models.purposes":
        return { ok: true, payload: state.purposes };
      case "routing.kind.order.set":
      case "routing.model.setSwitch":
      case "routing.kind.reset":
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
  it("draws the models used automatically in their order, and the other models below", async () => {
    const { current, other } = rows();
    renderPage();
    await waitFor(() => routable());
    expect(keysIn(routable())).toEqual([key(current.id)]);
    expect(keysIn(lower())).toEqual([key(other.id)]);
    expect(screen.getByRole("group", { name: "Right now" }).getAttribute("data-right-now")).toBe(key(current.id));
  });

  it("says in one line that this is the order of the embedding models, and nothing about rebuilding an index", async () => {
    renderPage();
    await waitFor(() => routable());
    expect(screen.getByText(/The order of the embedding models\./)).toBeTruthy();
    expect(document.body.textContent ?? "").not.toMatch(/rebuild|search index/i);
  });

  it("says anything already built with an embedding model keeps it whatever the order", async () => {
    renderPage();
    await waitFor(() => routable());
    expect(document.querySelector("[data-list-scope-note='embedding-models']")?.textContent).toBe(
      "Anything already built with an embedding model keeps that model, whatever this order says.",
    );
  });

  it("keeps one line about Search chats by meaning, linking to its own page, and reads nothing of it", async () => {
    renderPage();
    await waitFor(() => routable());
    const line = document.querySelector<HTMLElement>("[data-chat-meaning-link]");
    expect(line?.textContent).toContain("Search chats by meaning starts on the first model here.");
    expect(within(line!).getByRole("link", { name: "Manage it →" }).getAttribute("href")).toBe("/admin/chat-meaning");
    expect(screen.queryByRole("switch", { name: "Search chats by meaning" })).toBeNull();
    expect(calls("chatMeaning.status")).toEqual([]);
  });

  it("says before the switch is pressed that Search chats by meaning pauses, only on the model it is built on", async () => {
    const { current, other } = rows();
    const lists = embedding().lists!;
    setLists({ ...lists, routable: lists.routable.map((row) => ({ ...row, meaningIndex: true as const })) });
    renderPage();
    await waitFor(() => routable());
    expect(openOptions(rowOf(key(current.id)), current.name).querySelector("[data-turn-off-note]")?.textContent).toBe(
      "Search chats by meaning is built on this model. If you turn it off for memory search, searching by meaning pauses until you turn it back on. Until then, chat searches use words only.",
    );
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(document.querySelector("[data-turn-off-note]")).toBeNull());
    expect(openOptions(rowOf(key(other.id)), other.name).querySelector("[data-turn-off-note]")).toBeNull();
  });

  it("names a rebuild too when another model used automatically can serve", async () => {
    const { current } = rows();
    const lists = embedding().lists!;
    setLists({
      ...lists,
      routable: [{ ...lists.routable[0], meaningIndex: true as const }, ...lists.notRoutable],
      notRoutable: [],
    });
    renderPage();
    await waitFor(() => routable());
    expect(openOptions(rowOf(key(current.id)), current.name).querySelector("[data-turn-off-note]")?.textContent).toBe(
      "Search chats by meaning is built on this model. If you turn it off for memory search, searching by meaning pauses until you turn it back on or rebuild on another model. Until then, chat searches use words only.",
    );
  });

  it("says Search chats by meaning still uses a paying index model moved below the line, and drops Never used by itself", async () => {
    const { current, other, provider } = rows();
    const base = { provider: provider.provider, settingId: provider.settingId, accountKind: provider.accountKind };
    setLists(
      kindLists(
        [],
        [
          listRow({
            ...base,
            key: key(current.id),
            id: current.id,
            name: current.name,
            billing: "pay_per_use",
            decidedBy: "blocked",
            meaningIndex: true,
          }),
          listRow({ ...base, key: key(other.id), id: other.id, name: other.name, billing: "pay_per_use", decidedBy: "blocked" }),
        ],
      ),
    );
    renderPage();
    await waitFor(() => lower());
    expect(within(rowOf(key(current.id))).getByText("Search chats by meaning still uses this model.")).toBeTruthy();
    expect(within(rowOf(key(other.id))).queryByText("Search chats by meaning still uses this model.")).toBeNull();
    expect(screen.queryByText("Never used by itself.")).toBeNull();
  });

  it.each([
    ["free row", { billing: "free" as const, decidedBy: "blocked" as const }],
    ["in-plan row", { billing: "in_your_plan" as const, decidedBy: "blocked" as const }],
    ["held by its account", { billing: "pay_per_use" as const, decidedBy: "account" as const }],
    ["ignored row", { billing: "pay_per_use" as const, decidedBy: "off" as const, ignored: true as const, usable: false }],
    ["unavailable row", { billing: "pay_per_use" as const, decidedBy: "off" as const, usable: false, reason: "switched-off" as const }],
  ])("keeps Never used by itself when the lower meaning-index row is %s", async (_label, extra) => {
    const { current, provider } = rows();
    const base = { provider: provider.provider, settingId: provider.settingId, accountKind: provider.accountKind };
    setLists(
      kindLists(
        [],
        [listRow({ ...base, key: key(current.id), id: current.id, name: current.name, meaningIndex: true, ...extra })],
      ),
    );
    renderPage();
    await waitFor(() => lower());
    expect(screen.getByText("Never used by itself.")).toBeTruthy();
    expect(screen.queryByText("Search chats by meaning still uses this model.")).toBeNull();
  });

  it("keeps Never used by itself when the paying meaning-index row is turned off", async () => {
    const { current, other, provider } = rows();
    const base = { provider: provider.provider, settingId: provider.settingId, accountKind: provider.accountKind };
    setLists(
      kindLists(
        [],
        [listRow({ ...base, key: key(other.id), id: other.id, name: other.name, billing: "pay_per_use", decidedBy: "blocked" })],
        true,
        [
          listRow({
            ...base,
            key: key(current.id),
            id: current.id,
            name: current.name,
            billing: "pay_per_use",
            decidedBy: "off",
            switch: "off",
            usable: false,
            meaningIndex: true,
          }),
        ],
      ),
    );
    renderPage();
    await waitFor(() => lower());
    expect(screen.getByText("Never used by itself.")).toBeTruthy();
    expect(screen.queryByText("Search chats by meaning still uses this model.")).toBeNull();
  });

  it("asks the runtime for nothing on load but the lists: no health probe that embeds, no index list", async () => {
    renderPage();
    await waitFor(() => routable());
    const methods = state.gateway.request.mock.calls.map(([method]) => String(method));
    expect(methods).toContain("models.purposes");
    expect(methods.filter((method) => method.startsWith("doctor.") || method.startsWith("memory."))).toEqual([]);
    expect(calls("embedding.probe")).toEqual([]);
  });

  it("writes one switch and the order when a row is moved up, with no question", async () => {
    const { current, other } = rows();
    renderPage();
    await waitFor(() => routable());
    moveUp(key(other.id), other.name);
    await waitFor(() =>
      expect(calls("routing.model.setSwitch")).toEqual([{ kind: "embedding", modelKey: key(other.id), switch: "always" }]),
    );
    await waitFor(() =>
      expect(calls("routing.kind.order.set")).toEqual([{ kind: "embedding", order: [key(current.id), key(other.id)] }]),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("asks again after a write, so the page shows what the runtime answered", async () => {
    renderPage();
    await waitFor(() => routable());
    const { other } = rows();
    const before = calls("models.purposes").length;
    moveUp(key(other.id), other.name);
    await waitFor(() => expect(calls("models.purposes").length).toBeGreaterThan(before));
  });

  it("greys out a row whose account cannot serve, with the reason, and keeps it in its list", async () => {
    const { current, provider } = rows();
    setLists(
      kindLists(
        [listRow({ key: key(current.id), provider: provider.provider, id: current.id, name: current.name, usable: false, reason: "unavailable" })],
        [],
      ),
    );
    renderPage();
    await waitFor(() => routable());
    expect(within(rowOf(key(current.id))).getByText(/Its accounts can't be used right now\./)).toBeTruthy();
  });

  it("draws no row for a provider that was never connected", async () => {
    const { current, other, provider } = rows();
    setLists(
      kindLists(
        [listRow({ key: key(current.id), provider: provider.provider, id: current.id, name: current.name })],
        [listRow({ key: key(other.id), provider: provider.provider, id: other.id, name: other.name, usable: false, reason: "not-connected" })],
      ),
    );
    renderPage();
    await waitFor(() => routable());
    expect(hasRow(key(other.id))).toBe(false);
    await expectOpensOnGroup(screen.getByRole("button", { name: "Add an embedding provider" }), "embeddings");
  });

  it("names neither memory nor Fold, on the page or in its menu row", async () => {
    const { container } = renderPage();
    await waitFor(() => routable());
    expect(container.textContent ?? "").not.toMatch(/memory|fold/i);
    const row = ADMIN_NAV.flatMap((node) => node.children ?? []).filter((node) => node.key === "admin-routing");
    expect(row.map((node) => node.to)).toEqual(["/admin/routing"]);
    expect(`${row[0]?.label} ${row[0]?.description}`).not.toMatch(/memory|fold/i);
  });
  describe("Test button", () => {
    // The row itself: its controls hold Test, and its status line the answer.
    const footerOf = (id: string) => rowOf(key(id));
    /** The row's status line, under its name, where a test's answer goes. */
    const resultOf = (id: string) => rowOf(key(id)).querySelector<HTMLElement>("[data-row-status] [data-model-test-result]");
    const probed = () => {
      const { provider } = rows();
      return provider.settingId ?? provider.provider;
    };

    it("puts a quiet Test in each row's own controls, in both lists", async () => {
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
      await waitFor(() => expect(resultOf(other.id)?.textContent).toMatch(/187ms/));
      expect(resultOf(other.id)?.textContent).toMatch(/1,536 dimensions/);
      expect(within(footer).getByRole("button", { name: /^Test / })).toHaveTextContent("Test");
      expect(calls("embedding.probe")).toEqual([{ provider: probed(), model: other.id }]);
      // A test checks a model; it does not choose it.
      expect(calls("routing.kind.order.set")).toEqual([]);
      expect(calls("routing.model.setSwitch")).toEqual([]);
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
              "Gemini is connected by a sign-in, and embeddings need an API key. Add an API key to Gemini on the Accounts page.",
            latencyMs: 3,
          },
        },
      };
      renderPage();
      await waitFor(() => routable());
      const footer = footerOf(other.id);
      fireEvent.click(within(footer).getByRole("button", { name: /^Test / }));
      await waitFor(() => expect(resultOf(other.id)?.textContent).toMatch(/Can't embed right now/));
      expect(resultOf(other.id)?.textContent).toMatch(/embeddings need an API key\. Add an API key to Gemini/);
      expect(within(footer).getByRole("button", { name: /^Test / })).toBeTruthy();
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
      await waitFor(() => expect(resultOf(other.id)?.textContent).toMatch(/The key was refused/));
      expect(resultOf(other.id)?.textContent).toMatch(/Incorrect API key provided\./);
      expect(within(footer).getByRole("button", { name: /^Test / })).toBeTruthy();
    });

    it("shows a call the runtime refused as a failed test", async () => {
      state.probe = { ok: false, error: { message: "missing scope: operator.write" } };
      renderPage();
      await waitFor(() => routable());
      fireEvent.click(screen.getAllByRole("button", { name: /^Test / })[0]);
      await waitFor(() => expect(document.querySelector("[data-model-test-result]")?.textContent).toMatch(/The test could not run/));
      expect(document.querySelector("[data-model-test-result]")?.textContent).toMatch(/missing scope: operator\.write/);
    });

    it("shows no Test on a row whose provider is switched off, whose status line already says why", async () => {
      const { current, provider } = rows();
      setLists(
        kindLists(
          [listRow({ key: key(current.id), provider: provider.provider, id: current.id, name: current.name, usable: false, reason: "switched-off" })],
          [],
        ),
      );
      renderPage();
      await waitFor(() => routable());
      expect(screen.queryByRole("button", { name: /^Test / })).toBeNull();
      expect(within(rowOf(key(current.id))).getByText(/Switched off\./)).toBeTruthy();
      expect(calls("embedding.probe")).toEqual([]);
    });
  });
});

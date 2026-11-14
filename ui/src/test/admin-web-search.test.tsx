/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPurposes, PurposeLists } from "@/gateway/modelPurposesApi";
import { fixtureModelPurposes, kindLists, listRow } from "@/test/helpers/model-purposes";

/**
 * Admin > Agent Models > Web Search: the search providers the web_search tool
 * uses, as two lists (routable model lists plan, phase 4), from
 * `models.purposes` `web-search.lists`. A move writes both lists through
 * routing.kind.set; the tool tries the routable list first to last.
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
}));

vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(state.gateway) };
});
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { WebSearchSection } from "@/components/settings/WebSearchSection";

const BRAVE = listRow({ key: "brave", provider: "brave", name: "Brave Search", label: "Brave Search", accountKind: "api" });
const GEMINI = listRow({ key: "gemini", provider: "google", settingId: "gemini", name: "Gemini 3.8 Flash", accountKind: "api" });
const DDG = listRow({ key: "duckduckgo", provider: "duckduckgo", name: "DuckDuckGo", label: "DuckDuckGo" });

function setLists(lists: PurposeLists | undefined) {
  (state.purposes as ModelPurposes).purposes["web-search"].lists = lists;
}

function calls(method: string): Array<Record<string, unknown>> {
  return state.gateway.request.mock.calls.filter(([m]) => m === method).map(([, params]) => params as Record<string, unknown>);
}

const renderTab = () =>
  render(
    <MemoryRouter>
      <WebSearchSection />
    </MemoryRouter>,
  );

const routable = () => screen.getByRole("list", { name: "Routable" });
const rowOf = (key: string) => (document.querySelector(`[data-list-row="${key}"]`) as HTMLElement).closest('[role="listitem"]') as HTMLElement;

beforeEach(() => {
  state.purposes = fixtureModelPurposes();
  setLists(kindLists([BRAVE, GEMINI], [DDG]));
  state.gateway.request.mockReset().mockImplementation(async (method: string) => {
    switch (method) {
      case "models.purposes":
        return { ok: true, payload: state.purposes };
      case "routing.kind.set":
      case "routing.kind.reset":
        return { ok: true, payload: { ok: true } };
      default:
        return { ok: false, error: { message: `unexpected ${method}` } };
    }
  });
});

afterEach(cleanup);

describe("Agent Models: Web Search", () => {
  it("lists the search providers in the order the tool tries them, a keyless one with no account kind, and no Automatic card", async () => {
    renderTab();
    await waitFor(() => routable());
    expect([...routable().querySelectorAll("[data-list-row]")].map((node) => node.getAttribute("data-list-row"))).toEqual([
      "brave",
      "gemini",
    ]);
    expect(within(screen.getByRole("list", { name: "Not routable" })).getByText("DuckDuckGo")).toBeTruthy();
    expect(within(rowOf("brave")).getByText("API")).toBeTruthy();
    expect(within(rowOf("duckduckgo")).queryByText("API")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Automatic/ })).toBeNull();
  });

  // A search provider runs on its provider's one connection, so the reason it
  // cannot serve is that connection's, fixed on the Providers page.
  it.each([
    ["not-connected", /^Not connected\./],
    ["switched-off", /^Switched off\./],
    ["needs-api-key", /^Connected by a sign-in\. Add an API key to it on the Providers page\./],
  ] as const)("greys out a provider whose connection cannot serve (%s), says why and links to Providers", async (reason, text) => {
    setLists(kindLists([listRow({ ...BRAVE, usable: false, reason }), GEMINI], []));
    renderTab();
    await waitFor(() => routable());
    const row = rowOf("brave");
    expect(within(row).getByText(text)).toBeTruthy();
    expect(within(row).getByRole("link", { name: "Providers" }).getAttribute("href")).toBe("/admin/providers");
  });

  it("never says web search needs a key of its own", async () => {
    setLists(kindLists([listRow({ ...BRAVE, usable: false, reason: "not-connected" })], []));
    renderTab();
    await waitFor(() => routable());
    const text = document.body.textContent ?? "";
    expect(text).toMatch(/connection/);
    expect(text).not.toMatch(/own key|search key|with a key/i);
  });

  it("writes both lists, in order, when a provider is moved up", async () => {
    renderTab();
    await waitFor(() => routable());
    fireEvent.click(within(rowOf("gemini")).getByRole("button", { name: /^Move up \(higher priority\)/ }));
    await waitFor(() =>
      expect(calls("routing.kind.set")).toEqual([
        { kind: "web-search", routable: ["gemini", "brave"], notRoutable: ["duckduckgo"] },
      ]),
    );
  });

  it("writes both lists when a provider is made not routable", async () => {
    renderTab();
    await waitFor(() => routable());
    fireEvent.click(within(rowOf("brave")).getByRole("button", { name: /^Make not routable/ }));
    await waitFor(() =>
      expect(calls("routing.kind.set")).toEqual([
        { kind: "web-search", routable: ["gemini"], notRoutable: ["duckduckgo", "brave"] },
      ]),
    );
  });

  it("offers Reset to the default order only once the operator has placed something", async () => {
    const first = renderTab();
    await waitFor(() => routable());
    expect(screen.queryByRole("button", { name: "Reset to the default order" })).toBeNull();
    first.unmount();

    setLists(kindLists([BRAVE, GEMINI], [DDG], true));
    renderTab();
    fireEvent.click(await waitFor(() => screen.getByRole("button", { name: "Reset to the default order" })));
    await waitFor(() => expect(calls("routing.kind.reset")).toEqual([{ kind: "web-search" }]));
  });

  it("marks an ignored model on a search provider", async () => {
    setLists(kindLists([listRow({ ...GEMINI, usable: false, ignored: true }), BRAVE], []));
    renderTab();
    await waitFor(() => routable());
    expect(within(rowOf("gemini")).getByText("Ignored")).toBeTruthy();
  });
});

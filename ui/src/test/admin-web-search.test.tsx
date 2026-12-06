/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPurposes, PurposeLists } from "@/gateway/modelPurposesApi";
import { fixtureModelPurposes, kindLists, listRow } from "@/test/helpers/model-purposes";
import { hasRow, keysIn, lowerList, moveDown, moveEarlier, rightNow, rowOf, upperList } from "@/test/helpers/kind-page";

/**
 * Admin > Agent Models > Web Search: the search providers the web_search tool
 * uses, on the routing list (the routing experience, section 05), from
 * `models.purposes` `web-search.lists`. A drag writes the order and a move
 * across the line one switch; the tool tries the upper list first to last.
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
import { expectOpensOnGroup } from "@/test/helpers/add-account";

const BRAVE = listRow({ key: "brave", provider: "brave", name: "Brave Search", label: "Brave Search", accountKind: "api", billing: "pay_per_use", decidedBy: "nothing" });
const GEMINI = listRow({ key: "gemini", provider: "google", settingId: "gemini", name: "Gemini 3.8 Flash", accountKind: "api", billing: "pay_per_use", decidedBy: "nothing" });
const DDG = listRow({ key: "duckduckgo", provider: "duckduckgo", name: "DuckDuckGo", label: "DuckDuckGo", billing: "free", decidedBy: "blocked" });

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

const routable = () => upperList();

beforeEach(() => {
  state.purposes = fixtureModelPurposes();
  setLists(kindLists([BRAVE, GEMINI], [DDG]));
  state.gateway.request.mockReset().mockImplementation(async (method: string) => {
    switch (method) {
      case "models.purposes":
        return { ok: true, payload: state.purposes };
      case "providers.testAccount":
        return {
          ok: true,
          payload: {
            result: {
              ok: true,
              provider: "brave",
              account: "brave:default",
              via: "own",
              method: "Ran a 1-result Brave search",
              detail: "1 result",
              latencyMs: 412,
            },
          },
        };
      case "routing.kind.order.set":
      case "routing.model.setSwitch":
      case "routing.kind.reset":
        return { ok: true, payload: { ok: true } };
      default:
        return { ok: false, error: { message: `unexpected ${method}` } };
    }
  });
});

afterEach(cleanup);

describe("Agent Models: Web Search", () => {
  it("lists the search providers in the order the tool tries them, a keyless one with no account kind, and says which searches now", async () => {
    renderTab();
    await waitFor(() => routable());
    expect(keysIn(routable())).toEqual(["brave", "gemini"]);
    expect(within(lowerList()).getByText("DuckDuckGo")).toBeTruthy();
    expect(within(rowOf("brave")).getByText("API")).toBeTruthy();
    expect(within(rowOf("duckduckgo")).queryByText("API")).toBeNull();
    expect(within(rowOf("duckduckgo")).getByText("No account needed")).toBeTruthy();
    expect(within(rowOf("duckduckgo")).getByText("Free")).toBeTruthy();
    expect(rightNow().getAttribute("data-right-now")).toBe("brave");
  });

  // A search provider runs on its provider's one connection, so the reason it
  // cannot serve is that connection's, fixed on the Accounts page.
  it.each([
    ["switched-off", /^Switched off\./],
    ["unavailable", /^Its accounts can't be used right now\./],
    ["needs-api-key", /^Connected by a sign-in\. Add an API key to it on the Accounts page\./],
  ] as const)("greys out a provider whose connection cannot serve (%s), says why and links to Providers", async (reason, text) => {
    setLists(kindLists([listRow({ ...BRAVE, usable: false, reason }), GEMINI], []));
    renderTab();
    await waitFor(() => routable());
    const row = rowOf("brave");
    expect(within(row).getByText(text)).toBeTruthy();
    expect(within(row).getByRole("link", { name: "Open Accounts" }).getAttribute("href")).toBe("/admin/accounts");
  });

  it("says a search that names its provider, and the Tavily and Firecrawl tools, do not follow the order", async () => {
    renderTab();
    await waitFor(() => routable());
    const line = document.querySelector<HTMLElement>("[data-list-scope-note='web-search']");
    expect(line?.textContent).toContain("A search that names its provider uses that provider");
    expect(line?.textContent).toContain("the Tavily and Firecrawl tools use their own accounts");
  });

  it("draws no row for a search provider that was never connected", async () => {
    setLists(kindLists([listRow({ ...BRAVE, usable: false, reason: "not-connected" }), GEMINI], [DDG]));
    renderTab();
    await waitFor(() => routable());
    expect(hasRow("brave")).toBe(false);
    expect(keysIn(routable())).toEqual(["gemini"]);
    await expectOpensOnGroup(screen.getByRole("button", { name: "Add a search provider" }), "search");
  });

  it("never says web search needs a key of its own", async () => {
    setLists(kindLists([listRow({ ...BRAVE, usable: false, reason: "needs-api-key" })], []));
    renderTab();
    await waitFor(() => routable());
    expect(document.body.textContent ?? "").not.toMatch(/own key|search key|with a key/i);
  });

  it("writes the order and no switch when a provider is dragged up", async () => {
    renderTab();
    await waitFor(() => routable());
    moveEarlier("gemini", "Gemini 3.8 Flash");
    await waitFor(() => expect(calls("routing.kind.order.set")).toEqual([{ kind: "web-search", order: ["gemini", "brave"] }]));
    expect(calls("routing.model.setSwitch")).toEqual([]);
  });

  it("writes one switch when a provider is moved below the line", async () => {
    renderTab();
    await waitFor(() => routable());
    moveDown("brave", "Brave Search");
    await waitFor(() =>
      expect(calls("routing.model.setSwitch")).toEqual([{ kind: "web-search", modelKey: "brave", switch: "never" }]),
    );
    expect(calls("routing.kind.order.set")).toEqual([]);
  });

  it("offers Reset the order only once the operator has placed something", async () => {
    const first = renderTab();
    await waitFor(() => routable());
    expect(screen.queryByRole("button", { name: "Reset the order" })).toBeNull();
    first.unmount();

    setLists(kindLists([BRAVE, GEMINI], [DDG], true));
    renderTab();
    fireEvent.click(await waitFor(() => screen.getByRole("button", { name: "Reset the order" })));
    await waitFor(() => expect(calls("routing.kind.reset")).toEqual([{ kind: "web-search" }]));
  });

  it("marks an ignored model on a search provider", async () => {
    setLists(kindLists([listRow({ ...GEMINI, usable: false, ignored: true }), BRAVE], []));
    renderTab();
    await waitFor(() => routable());
    expect(within(rowOf("gemini")).getByText(/^You've ignored Gemini 3\.8 Flash\./)).toBeTruthy();
  });

  // The Accounts page's Test, on the account the row runs on: Brave has no chat model, so Brave's own test runs.
  it("tests a search provider's account with its provider's own test, on the row", async () => {
    renderTab();
    await waitFor(() => routable());
    fireEvent.click(within(rowOf("brave")).getByRole("button", { name: "Test Brave Search" }));
    await waitFor(() => expect(calls("providers.testAccount")).toEqual([{ provider: "brave" }]));
    await waitFor(() => expect(rowOf("brave").querySelector('[data-model-test-result="ok"]')).not.toBeNull());
    const line = rowOf("brave").querySelector('[data-model-test-result="ok"]');
    expect(line?.textContent).toContain("Ran a 1-result Brave search");
    expect(line?.textContent).toContain("1 result");
  });

  it("tests the account of the provider a search runs on, not the search's own id (Gemini runs on Google)", async () => {
    renderTab();
    await waitFor(() => routable());
    fireEvent.click(within(rowOf("gemini")).getByRole("button", { name: "Test Gemini 3.8 Flash" }));
    await waitFor(() => expect(calls("providers.testAccount")).toEqual([{ provider: "google" }]));
  });

  it("offers no Test on a provider that runs on no account", async () => {
    renderTab();
    await waitFor(() => routable());
    expect(within(rowOf("duckduckgo")).queryByRole("button", { name: /^Test / })).toBeNull();
  });
});

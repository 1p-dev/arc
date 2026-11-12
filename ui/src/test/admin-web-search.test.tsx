/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPurposes } from "@/gateway/modelPurposesApi";
import { fixtureModelPurposes } from "@/test/helpers/model-purposes";

/**
 * Admin > Agent Models > Web Search: the model the web_search tool searches
 * with, one row per search provider that runs a model, from `models.purposes`
 * (the fixture is the RPC's own answer on the fixture catalogue). A pick writes
 * `tools.web.search.provider`.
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

function answer() {
  return (state.purposes as ModelPurposes).purposes["web-search"];
}

// The fixture's search provider that runs a model, and its one row.
function searcher() {
  const provider = answer().providers.find((entry) => entry.rows.length > 0)!;
  return { provider, row: provider.rows[0] };
}

function patches(): Array<Record<string, unknown>> {
  return state.gateway.request.mock.calls
    .filter(([method]) => method === "config.patch")
    .map(([, params]) => JSON.parse((params as { raw: string }).raw) as Record<string, unknown>);
}

function list() {
  return screen.getByRole("group", { name: "Web search models" });
}

function renderTab() {
  return render(
    <MemoryRouter>
      <WebSearchSection />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.purposes = fixtureModelPurposes();
  state.gateway.request.mockReset().mockImplementation(async (method: string) => {
    switch (method) {
      case "models.purposes":
        return { ok: true, payload: state.purposes };
      case "config.get":
        return { ok: true, payload: { hash: "hash-1", config: {} } };
      case "config.patch":
        return { ok: true, payload: { ok: true } };
      default:
        return { ok: false, error: { message: `unexpected ${method}` } };
    }
  });
});

afterEach(cleanup);

describe("Agent Models: Web Search", () => {
  it("lists each search provider's model, marks the default, and shows Automatic with the provider in use", async () => {
    const { row } = searcher();
    renderTab();
    const card = await waitFor(() => within(list()).getByRole("button", { name: new RegExp(row.name) }));
    expect(within(card).getByText("Default")).toBeTruthy();
    const automatic = within(list()).getByRole("button", { name: /^Automatic/ });
    expect(automatic.getAttribute("aria-pressed")).toBe("true");
    const active = answer().providers.find((entry) => (entry.settingId ?? entry.provider) === answer().active)!;
    expect(within(automatic).getByText(new RegExp(`Now: ${active.label}`))).toBeTruthy();
  });

  // A search provider runs on its provider's one connection, so the reason it
  // cannot serve is that connection's, fixed on the Providers page.
  it.each([
    ["not-connected", /^Not connected\./],
    ["switched-off", /^Switched off\./],
    ["needs-api-key", /^Connected by a sign-in\. Add an API key to it on the Providers page\./],
  ] as const)(
    "greys out a provider whose connection cannot serve (%s), says why, links to Providers, and cannot pick it",
    async (reason, text) => {
      const { provider, row } = searcher();
      provider.usable = false;
      provider.reason = reason;
      renderTab();
      const card = (await waitFor(() =>
        within(list()).getByRole("button", { name: new RegExp(row.name) }),
      )) as HTMLButtonElement;
      expect(card.disabled).toBe(true);
      const group = card.closest("section") as HTMLElement;
      expect(within(group).getByText(text)).toBeTruthy();
      expect(within(group).getByRole("link", { name: "Providers" }).getAttribute("href")).toBe("/admin/providers");
      fireEvent.click(card);
      expect(patches()).toEqual([]);
    },
  );

  it("never says web search needs a key of its own", async () => {
    const { provider } = searcher();
    provider.usable = false;
    provider.reason = "not-connected";
    renderTab();
    await waitFor(() => list());
    const text = document.body.textContent ?? "";
    expect(text).toMatch(/connection/);
    expect(text).not.toMatch(/own key|search key|with a key/i);
  });

  it("writes tools.web.search.provider when a model is picked, and clears it for Automatic", async () => {
    const { provider, row } = searcher();
    renderTab();
    fireEvent.click(await waitFor(() => within(list()).getByRole("button", { name: new RegExp(row.name) })));
    await waitFor(() =>
      expect(patches()).toEqual([{ tools: { web: { search: { provider: provider.settingId ?? provider.provider } } } }]),
    );
    const automatic = within(list()).getByRole("button", { name: /^Automatic/ }) as HTMLButtonElement;
    await waitFor(() => expect(automatic.disabled).toBe(false));
    fireEvent.click(automatic);
    await waitFor(() => expect(patches()[1]).toEqual({ tools: { web: { search: { provider: null } } } }));
  });

  it("marks the saved choice when the config names that provider", async () => {
    const { provider, row } = searcher();
    provider.current = { saved: row.id, row: row.id, status: "current" };
    answer().configured = provider.settingId ?? provider.provider;
    renderTab();
    const card = await waitFor(() => within(list()).getByRole("button", { name: new RegExp(row.name) }));
    expect(card.getAttribute("aria-pressed")).toBe("true");
    expect(within(list()).getByRole("button", { name: /^Automatic/ }).getAttribute("aria-pressed")).toBe("false");
  });

  it("says when the configured search service runs no model, and does not call it Automatic", async () => {
    const service = answer().providers.find((entry) => entry.rows.length === 0 && entry.usable)!;
    answer().configured = service.settingId ?? service.provider;
    renderTab();
    await waitFor(() => expect(screen.getByText(/runs no model of its own/)).toBeTruthy());
    expect(within(list()).getByRole("button", { name: /^Automatic/ }).getAttribute("aria-pressed")).toBe("false");
  });
});

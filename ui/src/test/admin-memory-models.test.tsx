/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPurposes } from "@/gateway/modelPurposesApi";
import { fixtureModelPurposes } from "@/test/helpers/model-purposes";

/**
 * Admin > Memory Models: the model memory search embeds with, from
 * `models.purposes` (`embedding`; the fixture is the RPC's own answer on the
 * fixture catalogue). A change rebuilds every agent's memory index, so the
 * page asks first, with the index's size from `doctor.memory.status`, and
 * only then writes `agents.defaults.memorySearch`.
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
}));

vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(state.gateway) };
});
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { MemoryModelsSection } from "@/components/settings/MemoryModelsSection";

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
  return screen.getByRole("group", { name: "Memory embedding models" });
}

function renderPage() {
  return render(
    <MemoryRouter>
      <MemoryModelsSection />
    </MemoryRouter>,
  );
}

beforeEach(() => {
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
            embedding: { ok: true },
          },
        };
      case "config.get":
        return { ok: true, payload: { hash: "hash-1", config: state.config } };
      case "config.patch":
        return { ok: true, payload: { ok: true } };
      default:
        return { ok: false, error: { message: `unexpected ${method}` } };
    }
  });
});

afterEach(cleanup);

describe("Memory Models", () => {
  it("lists the embedding rows with their vector lengths, marks the default and the saved choice", async () => {
    const { current, other } = rows();
    renderPage();
    const currentCard = await waitFor(() => within(list()).getByRole("button", { name: new RegExp(current.name) }));
    expect(within(currentCard).getByText("Default")).toBeTruthy();
    expect(currentCard.getAttribute("aria-pressed")).toBe("true");
    expect(within(currentCard).getByText(`${current.dimensions!.toLocaleString("en-GB")} dimensions`)).toBeTruthy();
    const otherCard = within(list()).getByRole("button", { name: new RegExp(other.name) });
    expect(within(otherCard).getByText(/^Also /)).toBeTruthy();
  });

  it("asks before a change: the index is rebuilt, its size, keyword-only search meanwhile, and differing dimensions", async () => {
    const { current, other } = rows();
    renderPage();
    fireEvent.click(await waitFor(() => within(list()).getByRole("button", { name: new RegExp(other.name) })));
    const dialog = await waitFor(() => screen.getByRole("alertdialog"));
    expect(within(dialog).getByText(/memory index is rebuilt/)).toBeTruthy();
    expect(within(dialog).getByText(/3,400 chunks from 12 files/)).toBeTruthy();
    expect(within(dialog).getByText(/Large memories can take a while/)).toBeTruthy();
    expect(within(dialog).getByText(/by their words only/)).toBeTruthy();
    expect(
      within(dialog).getByText(
        new RegExp(
          `${other.dimensions!.toLocaleString("en-GB")} dimensions and the current index's have ${current.dimensions!.toLocaleString("en-GB")}`,
        ),
      ),
    ).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(patches()).toEqual([]);
  });

  it("writes agents.defaults.memorySearch only once the rebuild is confirmed", async () => {
    const { provider, other } = rows();
    renderPage();
    fireEvent.click(await waitFor(() => within(list()).getByRole("button", { name: new RegExp(other.name) })));
    fireEvent.click(await waitFor(() => screen.getByRole("button", { name: "Rebuild the index" })));
    await waitFor(() =>
      expect(patches()).toEqual([
        {
          agents: {
            defaults: { memorySearch: { provider: provider.settingId ?? provider.provider, model: other.id } },
          },
        },
      ]),
    );
  });

  it("asks nothing when the pick is the model already in use", async () => {
    const { current } = rows();
    renderPage();
    fireEvent.click(await waitFor(() => within(list()).getByRole("button", { name: new RegExp(current.name) })));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(patches()).toEqual([]);
  });

  it("greys out a provider that is not connected, and cannot pick it", async () => {
    const { provider, other } = rows();
    provider.usable = false;
    provider.reason = "not-connected";
    renderPage();
    const card = (await waitFor(() =>
      within(list()).getByRole("button", { name: new RegExp(other.name) }),
    )) as HTMLButtonElement;
    expect(card.disabled).toBe(true);
    expect(within(card.closest("section") as HTMLElement).getByText(/Not connected\./)).toBeTruthy();
  });

  it("names agents that keep their own memory search setting", async () => {
    const { provider, other } = rows();
    (state.config as { agents: Record<string, unknown> }).agents.list = [
      { id: "research", memorySearch: { provider: provider.settingId ?? provider.provider, model: other.id } },
      { id: "main" },
    ];
    renderPage();
    await waitFor(() => expect(state.gateway.request).toHaveBeenCalledWith("config.get", {}));
    fireEvent.click(await waitFor(() => within(list()).getByRole("button", { name: new RegExp(other.name) })));
    const dialog = await waitFor(() => screen.getByRole("alertdialog"));
    await waitFor(() => expect(within(dialog).getByText(/One agent has its own memory search setting/)).toBeTruthy());
  });

  it("says when memory search runs on a model set by hand, and does not call it Automatic", async () => {
    embedding().custom = true;
    for (const entry of embedding().providers) delete entry.current;
    state.config = { agents: { defaults: { memorySearch: { provider: "local" } } } };
    renderPage();
    await waitFor(() => expect(screen.getByText(/set by hand in the config \(local/)).toBeTruthy());
    expect(within(list()).getByRole("button", { name: /^Automatic/ }).getAttribute("aria-pressed")).toBe("false");
  });
});

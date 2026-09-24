/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPurposes } from "@/gateway/modelPurposesApi";
import { fixtureModelPurposes } from "@/test/helpers/model-purposes";
import { fixtureModel, fixtureModels } from "@/test/helpers/models";

/**
 * Admin > Image Models: the generation list and the image understanding list,
 * both on the admin model pages' one list. Rows come from the runtime
 * (`models.list` for generation, `models.purposes` for understanding, whose
 * fixture is the RPC's own answer on the fixture catalogue), and a pick writes
 * the setting the runtime reads.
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

import { ImagesSection } from "@/components/settings/ImagesSection";

// The generation list's rows: the fixture's image-generation specialist, connected.
const generator = fixtureModel("media-image");
const describer = fixtureModel("l2-describer");
const flagship = fixtureModel("l2-flagship");
const unconnected = fixtureModel("api-flagship");

function patches(): Array<Record<string, unknown>> {
  return state.gateway.request.mock.calls
    .filter(([method]) => method === "config.patch")
    .map(([, params]) => JSON.parse((params as { raw: string }).raw) as Record<string, unknown>);
}

function renderPage() {
  return render(
    <MemoryRouter>
      <ImagesSection />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.purposes = fixtureModelPurposes();
  state.config = {};
  state.gateway.request.mockReset().mockImplementation(async (method: string) => {
    switch (method) {
      case "models.list":
        return {
          ok: true,
          payload: {
            models: fixtureModels().map((model) => ({ ...model, connected: model.provider !== unconnected.provider })),
          },
        };
      case "models.purposes":
        return { ok: true, payload: state.purposes };
      case "config.get":
        return { ok: true, payload: { hash: "hash-1", config: state.config } };
      case "config.patch":
        return { ok: true, payload: { ok: true } };
      default:
        return { ok: false, error: { message: `unexpected ${method}` } };
    }
  });
});

afterEach(() => {
  cleanup();
});

function understanding() {
  return screen.getByRole("group", { name: "Image understanding models" });
}

describe("Image Models: image understanding", () => {
  it("lists the rows models.purposes offers, grouped by provider", async () => {
    renderPage();
    const list = await waitFor(() => understanding());
    expect(within(list).getByRole("button", { name: new RegExp(describer.name) })).toBeTruthy();
    expect(within(list).getByRole("button", { name: new RegExp(flagship.name) })).toBeTruthy();
    expect(within(list).getByRole("button", { name: new RegExp(unconnected.name) })).toBeTruthy();
  });

  it("marks the catalogue's default and the saved choice", async () => {
    renderPage();
    const list = await waitFor(() => understanding());
    const defaultCard = within(list).getByRole("button", { name: new RegExp(describer.name) });
    expect(within(defaultCard).getByText("Default")).toBeTruthy();
    expect(within(list).getByRole("button", { name: new RegExp(flagship.name) }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(within(list).getByRole("button", { name: /^Automatic/ }).getAttribute("aria-pressed")).toBe("false");
  });

  it("greys out a provider that is not connected, says why, and cannot pick it", async () => {
    renderPage();
    const list = await waitFor(() => understanding());
    const card = within(list).getByRole("button", { name: new RegExp(unconnected.name) }) as HTMLButtonElement;
    expect(card.disabled).toBe(true);
    const group = card.closest("section")!;
    expect(within(group as HTMLElement).getByText(/Not connected\./)).toBeTruthy();
    fireEvent.click(card);
    expect(patches()).toEqual([]);
  });

  it("writes agents.defaults.imageModel when a row is picked, and clears it for Automatic", async () => {
    renderPage();
    const list = await waitFor(() => understanding());
    fireEvent.click(within(list).getByRole("button", { name: new RegExp(describer.name) }));
    await waitFor(() =>
      expect(patches()).toEqual([
        { agents: { defaults: { imageModel: { primary: `${describer.provider}/${describer.id}` } } } },
      ]),
    );
    expect(state.gateway.request).toHaveBeenCalledWith("config.patch", expect.objectContaining({ baseHash: "hash-1" }));
    await waitFor(() => expect((within(list).getByRole("button", { name: /^Automatic/ }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(list).getByRole("button", { name: /^Automatic/ }));
    await waitFor(() => expect(patches()[1]).toEqual({ agents: { defaults: { imageModel: null } } }));
  });

  it("says when the saved model is no longer offered", async () => {
    const answer = (state.purposes as ModelPurposes).purposes["image-description"];
    const saved = answer.providers.find((entry) => entry.current)!;
    saved.current = { saved: saved.current!.saved, status: "not-offered" };
    renderPage();
    await waitFor(() => expect(screen.getByText(/is no longer offered for this/)).toBeTruthy());
    expect(within(understanding()).getByRole("button", { name: /^Automatic/ }).getAttribute("aria-pressed")).toBe("true");
  });

  it("says when a hand-made tools.media.image list describes chat images first", async () => {
    (state.purposes as ModelPurposes).purposes["image-description"].custom = true;
    renderPage();
    await waitFor(() => expect(screen.getByText(/tools\.media\.image/)).toBeTruthy());
  });
});

describe("Image Models: image generation on the same list", () => {
  it("lists image-generation rows and writes agents.defaults.imageGenerationModel", async () => {
    renderPage();
    const list = await waitFor(() => screen.getByRole("group", { name: "Image generation models" }));
    const card = await waitFor(() => within(list).getByRole("button", { name: new RegExp(generator.name) }));
    fireEvent.click(card);
    await waitFor(() =>
      expect(patches()).toEqual([
        { agents: { defaults: { imageGenerationModel: `${generator.provider}/${generator.id}` } } },
      ]),
    );
  });
});

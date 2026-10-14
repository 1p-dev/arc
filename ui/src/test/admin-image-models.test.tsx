/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPurposes } from "@/gateway/modelPurposesApi";
import { fixtureModelPurposes } from "@/test/helpers/model-purposes";
import { fixtureModel, fixtureModels } from "@/test/helpers/models";

/**
 * Admin > Image Models: two tabs, each its own route. Generation
 * (`/admin/images`) holds the generation list and Vision
 * (`/admin/images/vision`) the image understanding list, both on the admin
 * model pages' one list. Rows come from the runtime (`models.list` for
 * generation, `models.purposes` for understanding, whose fixture is the RPC's
 * own answer on the fixture catalogue), and a pick writes the setting the
 * runtime reads.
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
const assist = vi.hoisted(() => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: assist.useAssistDefinition,
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: null }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import AdminImages from "@/pages/admin/AdminImages";
import { IMAGES_TAB_INFO, IMAGES_TABS, imagesTabPath } from "@/components/settings/image-tabs";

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

const GENERATION_PATH = imagesTabPath("generation");
const VISION_PATH = imagesTabPath("vision");

function Where() {
  return <output data-testid="path">{useLocation().pathname}</output>;
}

/** The page at an address, routed as App.tsx routes it. */
function renderPage(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path={GENERATION_PATH} element={<AdminImages />} />
        <Route path={VISION_PATH} element={<AdminImages />} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  assist.useAssistDefinition.mockClear();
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

function generation() {
  return screen.getByRole("group", { name: "Image generation models" });
}

/** The assist definition ids registered so far, in order. */
function assistIds(): string[] {
  return assist.useAssistDefinition.mock.calls.map(([def]) => (def as { id: string } | null)?.id ?? "");
}

describe("Image Models: two tabs, Generation and Vision", () => {
  it("puts Generation at the bare route and Vision at its own, and App and Layout know both", () => {
    expect(IMAGES_TABS.map((tab) => [IMAGES_TAB_INFO[tab].label, imagesTabPath(tab)])).toEqual([
      ["Generation", "/admin/images"],
      ["Vision", "/admin/images/vision"],
    ]);
    const app = readFileSync("src/App.tsx", "utf8");
    const layout = readFileSync("src/components/Layout.tsx", "utf8");
    for (const path of [GENERATION_PATH, VISION_PATH]) {
      expect(app).toContain(`<Route path="${path}" element={<AdminImages />} />`);
      expect(layout).toContain(`"${path}": { title: "Image Models"`);
    }
  });

  it("opens Generation at /admin/images, with its explanation under the page title", async () => {
    renderPage(GENERATION_PATH);
    await waitFor(() => generation());
    expect(screen.queryByRole("group", { name: "Image understanding models" })).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "Image Models" })).toBeTruthy();
    expect(screen.getByText(IMAGES_TAB_INFO.generation.description)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Generation" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "Vision" }).getAttribute("aria-current")).toBeNull();
    expect(assistIds()).toContain("settings-images");
    expect(assistIds()).not.toContain("settings-images-vision");
  });

  it("opens Vision from a deep link to /admin/images/vision", async () => {
    renderPage(VISION_PATH);
    await waitFor(() => understanding());
    expect(screen.queryByRole("group", { name: "Image generation models" })).toBeNull();
    expect(screen.getByText(IMAGES_TAB_INFO.vision.description)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Vision" }).getAttribute("aria-current")).toBe("page");
    expect(assistIds()).toContain("settings-images-vision");
    expect(assistIds()).not.toContain("settings-images");
  });

  it("moves between the tabs by their links, each to its own address", async () => {
    renderPage(GENERATION_PATH);
    await waitFor(() => generation());
    fireEvent.click(screen.getByRole("link", { name: "Vision" }));
    await waitFor(() => understanding());
    expect(screen.getByTestId("path").textContent).toBe(VISION_PATH);
    expect(screen.queryByRole("group", { name: "Image generation models" })).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "Generation" }));
    await waitFor(() => generation());
    expect(screen.getByTestId("path").textContent).toBe(GENERATION_PATH);
  });
});

/**
 * The skills say the page's addresses again in prose, for an agent that cannot
 * read the source. Every `/admin/images...` address they name must be a tab's,
 * and the page's own skill and the Admin directory must name both. Read from
 * the repository, relative to `ui/`, where vitest runs.
 */
describe("Image Models: the skills name the tabs' routes", () => {
  const routes = [GENERATION_PATH, VISION_PATH];
  const skills = [
    "../runtime/assets/skill-data/ui-images/SKILL.md",
    "../runtime/assets/skills/admin-ui-pages/SKILL.md",
    "../runtime/assets/skills/web-ui-pages/SKILL.md",
    "../runtime/assets/skills/ui-assistant-sitemap/SKILL.md",
    "../runtime/assets/skill-data/ui-admin/SKILL.md",
    "../runtime/assets/skill-data/player-one-ui/SKILL.md",
    "../runtime/assets/skill-data/ui-models/SKILL.md",
  ];

  it.each(skills)("%s names only the tabs' routes, and names Vision's", (file) => {
    const text = readFileSync(file, "utf8");
    const named = [...text.matchAll(/`(\/admin\/images[^`\s]*)`/g)].map((match) => match[1]!);
    expect(named.filter((route) => !routes.includes(route))).toEqual([]);
    expect(named).toContain(VISION_PATH);
  });
});

describe("Image Models: image understanding, on the Vision tab", () => {
  it("lists the rows models.purposes offers, grouped by provider", async () => {
    renderPage(VISION_PATH);
    const list = await waitFor(() => understanding());
    expect(within(list).getByRole("button", { name: new RegExp(describer.name) })).toBeTruthy();
    expect(within(list).getByRole("button", { name: new RegExp(flagship.name) })).toBeTruthy();
    expect(within(list).getByRole("button", { name: new RegExp(unconnected.name) })).toBeTruthy();
  });

  it("marks the catalogue's default and the saved choice", async () => {
    renderPage(VISION_PATH);
    const list = await waitFor(() => understanding());
    const defaultCard = within(list).getByRole("button", { name: new RegExp(describer.name) });
    expect(within(defaultCard).getByText("Default")).toBeTruthy();
    expect(within(list).getByRole("button", { name: new RegExp(flagship.name) }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(within(list).getByRole("button", { name: /^Automatic/ }).getAttribute("aria-pressed")).toBe("false");
  });

  it("greys out a provider that is not connected, says why, and cannot pick it", async () => {
    renderPage(VISION_PATH);
    const list = await waitFor(() => understanding());
    const card = within(list).getByRole("button", { name: new RegExp(unconnected.name) }) as HTMLButtonElement;
    expect(card.disabled).toBe(true);
    const group = card.closest("section")!;
    expect(within(group as HTMLElement).getByText(/Not connected\./)).toBeTruthy();
    fireEvent.click(card);
    expect(patches()).toEqual([]);
  });

  it("writes agents.defaults.imageModel when a row is picked, and clears it for Automatic", async () => {
    renderPage(VISION_PATH);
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
    renderPage(VISION_PATH);
    await waitFor(() => expect(screen.getByText(/is no longer offered for this/)).toBeTruthy());
    expect(within(understanding()).getByRole("button", { name: /^Automatic/ }).getAttribute("aria-pressed")).toBe("true");
  });

  it("says when a hand-made tools.media.image list describes chat images first", async () => {
    (state.purposes as ModelPurposes).purposes["image-description"].custom = true;
    renderPage(VISION_PATH);
    await waitFor(() => expect(screen.getByText(/tools\.media\.image/)).toBeTruthy());
  });
});

describe("Image Models: image generation, on the Generation tab", () => {
  it("lists image-generation rows and writes agents.defaults.imageGenerationModel", async () => {
    renderPage(GENERATION_PATH);
    const list = await waitFor(() => generation());
    const card = await waitFor(() => within(list).getByRole("button", { name: new RegExp(generator.name) }));
    fireEvent.click(card);
    await waitFor(() =>
      expect(patches()).toEqual([
        { agents: { defaults: { imageGenerationModel: `${generator.provider}/${generator.id}` } } },
      ]),
    );
  });
});

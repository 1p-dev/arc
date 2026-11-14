/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPurposes, PurposeLists } from "@/gateway/modelPurposesApi";
import { fixtureModelPurposes, kindLists, listRow } from "@/test/helpers/model-purposes";

/**
 * Admin > Image Models: two tabs, each its own route. Generation
 * (`/admin/images`) holds the generation list and Vision
 * (`/admin/images/vision`) the lists that describe images and videos, each
 * kind on the two lists (routable model lists plan, phase 5). Rows and the
 * order come from the runtime (`models.purposes`, `lists`); a move writes
 * both lists through routing.kind.set, and no page writes a config key.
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
      case "models.purposes":
        return { ok: true, payload: state.purposes };
      case "config.get":
        return { ok: true, payload: { hash: "hash-1", config: state.config } };
      case "config.patch":
        return { ok: true, payload: { ok: true } };
      case "routing.kind.set":
      case "routing.kind.reset":
        return { ok: true, payload: { ok: true } };
      default:
        return { ok: false, error: { message: `unexpected ${method}` } };
    }
  });
});

afterEach(() => {
  cleanup();
});

// A tab is open once its lists are drawn.
function understanding() {
  return sectionOf("image-description").querySelector('[data-list="routable"]') ?? (() => { throw new Error("no list"); })();
}

function generation() {
  return sectionOf("image-generation").querySelector('[data-list="routable"]') ?? (() => { throw new Error("no list"); })();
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
    expect(document.querySelector('[data-kind="image-description"]')).toBeNull();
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
    expect(document.querySelector('[data-kind="image-generation"]')).toBeNull();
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
    expect(document.querySelector('[data-kind="image-generation"]')).toBeNull();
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

const sectionOf = (kind: string) => document.querySelector(`[data-kind="${kind}"]`) as HTMLElement;
const routableIn = (kind: string) => within(sectionOf(kind)).getByRole("list", { name: "Routable" });
const rowIn = (kind: string, key: string) =>
  (sectionOf(kind).querySelector(`[data-list-row="${key}"]`) as HTMLElement).closest('[role="listitem"]') as HTMLElement;
const keysOf = (list: HTMLElement) => [...list.querySelectorAll("[data-list-row]")].map((node) => node.getAttribute("data-list-row"));

function calls(method: string): Array<Record<string, unknown>> {
  return state.gateway.request.mock.calls.filter(([m]) => m === method).map(([, params]) => params as Record<string, unknown>);
}

function setLists(purpose: "image-generation" | "image-description" | "video-description", lists: PurposeLists) {
  (state.purposes as ModelPurposes).purposes[purpose].lists = lists;
}

const CODEX = listRow({ key: "openai-codex/gpt-image-2", provider: "openai-codex", id: "gpt-image-2", name: "ChatGPT image", accountKind: "subscription" });
const OPENAI = listRow({ key: "openai/gpt-image-2", provider: "openai", id: "gpt-image-2", name: "GPT Image 2", accountKind: "api" });
const GOOGLE = listRow({ key: "google/imagen-5", provider: "google", id: "imagen-5", name: "Imagen 5", accountKind: "api" });
const VISION_A = listRow({ key: "anthropic/claude-5-sonnet", provider: "anthropic", id: "claude-5-sonnet", name: "Claude 5 Sonnet", accountKind: "subscription" });
const VISION_B = listRow({ key: "google/gemini-3.8-flash", provider: "google", id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", accountKind: "api" });
const VIDEO_A = listRow({ key: "google/gemini-3.8-flash", provider: "google", id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", accountKind: "api" });
const VIDEO_B = listRow({ key: "moonshot/kimi-video", provider: "moonshot", id: "kimi-video", name: "Kimi video", accountKind: "api" });

describe("Image Models: image generation, on the Generation tab", () => {
  beforeEach(() => {
    setLists("image-generation", kindLists([CODEX, OPENAI], [GOOGLE]));
  });

  it("draws the models in the order a call tries them, the sign-in's image model among them, and no Automatic card", async () => {
    renderPage(GENERATION_PATH);
    await waitFor(() => routableIn("image-generation"));
    expect(keysOf(routableIn("image-generation"))).toEqual(["openai-codex/gpt-image-2", "openai/gpt-image-2"]);
    expect(within(rowIn("image-generation", CODEX.key)).getByText("Subscription")).toBeTruthy();
    expect(within(rowIn("image-generation", OPENAI.key)).getByText("API")).toBeTruthy();
    expect(within(within(sectionOf("image-generation")).getByRole("list", { name: "Not routable" })).getByText("Imagen 5")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Automatic/ })).toBeNull();
  });

  it("greys out a model whose provider cannot serve, says why and links to Providers", async () => {
    setLists("image-generation", kindLists([CODEX, listRow({ ...OPENAI, usable: false, reason: "not-connected" })], []));
    renderPage(GENERATION_PATH);
    await waitFor(() => routableIn("image-generation"));
    const row = rowIn("image-generation", OPENAI.key);
    expect(within(row).getByText(/^Not connected\./)).toBeTruthy();
    expect(within(row).getByRole("link", { name: "Providers" }).getAttribute("href")).toBe("/admin/providers");
  });

  it("writes both lists of image-generation when a model is moved, and never a config key", async () => {
    renderPage(GENERATION_PATH);
    await waitFor(() => routableIn("image-generation"));
    fireEvent.click(within(rowIn("image-generation", OPENAI.key)).getByRole("button", { name: /^Move up \(higher priority\)/ }));
    await waitFor(() =>
      expect(calls("routing.kind.set")).toEqual([
        { kind: "image-generation", routable: ["openai/gpt-image-2", "openai-codex/gpt-image-2"], notRoutable: ["google/imagen-5"] },
      ]),
    );
    expect(patches()).toEqual([]);
  });

  it("offers Reset to the default order only once the operator has placed something, and resets through routing.kind.reset", async () => {
    const first = renderPage(GENERATION_PATH);
    await waitFor(() => routableIn("image-generation"));
    expect(screen.queryByRole("button", { name: "Reset to the default order" })).toBeNull();
    first.unmount();
    setLists("image-generation", kindLists([CODEX, OPENAI], [GOOGLE], true));
    renderPage(GENERATION_PATH);
    fireEvent.click(await screen.findByRole("button", { name: "Reset to the default order" }));
    await waitFor(() => expect(calls("routing.kind.reset")).toEqual([{ kind: "image-generation" }]));
    expect(patches()).toEqual([]);
  });
});

describe("Image Models: image and video description, on the Vision tab", () => {
  beforeEach(() => {
    setLists("image-description", kindLists([VISION_A, VISION_B], []));
    setLists("video-description", kindLists([VIDEO_A], [VIDEO_B]));
  });

  it("draws a list for images and a list of its own for video, each with its heading", async () => {
    renderPage(VISION_PATH);
    await waitFor(() => routableIn("image-description"));
    expect(screen.getByRole("heading", { level: 2, name: "Images" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "Video" })).toBeTruthy();
    expect(keysOf(routableIn("image-description"))).toEqual(["anthropic/claude-5-sonnet", "google/gemini-3.8-flash"]);
    expect(keysOf(routableIn("video-description"))).toEqual(["google/gemini-3.8-flash"]);
    expect(within(within(sectionOf("video-description")).getByRole("list", { name: "Not routable" })).getByText("Kimi video")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Automatic/ })).toBeNull();
    // One read serves both lists.
    expect(calls("models.purposes")).toHaveLength(1);
  });

  it("writes each kind's own lists, and no config key", async () => {
    renderPage(VISION_PATH);
    await waitFor(() => routableIn("image-description"));
    fireEvent.click(within(rowIn("image-description", VISION_A.key)).getByRole("button", { name: /^Make not routable/ }));
    await waitFor(() =>
      expect(calls("routing.kind.set")).toEqual([
        { kind: "image-description", routable: ["google/gemini-3.8-flash"], notRoutable: ["anthropic/claude-5-sonnet"] },
      ]),
    );
    fireEvent.click(within(rowIn("video-description", VIDEO_B.key)).getByRole("button", { name: /^Make routable/ }));
    await waitFor(() =>
      expect(calls("routing.kind.set")[1]).toEqual({
        kind: "video-description",
        routable: ["google/gemini-3.8-flash", "moonshot/kimi-video"],
        notRoutable: [],
      }),
    );
    expect(patches()).toEqual([]);
  });

  it("says a model that cannot serve cannot, and an ignored one is off", async () => {
    setLists(
      "video-description",
      kindLists([listRow({ ...VIDEO_A, usable: false, reason: "needs-api-key" }), listRow({ ...VIDEO_B, usable: false, ignored: true })], []),
    );
    renderPage(VISION_PATH);
    await waitFor(() => routableIn("video-description"));
    expect(within(rowIn("video-description", VIDEO_A.key)).getByText(/^Connected by a sign-in\./)).toBeTruthy();
    expect(within(rowIn("video-description", VIDEO_B.key)).queryByText(/Providers/)).toBeNull();
  });

  it("says when the config lists command-line describers that run first", async () => {
    (state.purposes as ModelPurposes).purposes["image-description"].custom = true;
    renderPage(VISION_PATH);
    await waitFor(() => expect(screen.getByText(/tools\.media\.image/)).toBeTruthy());
  });
});

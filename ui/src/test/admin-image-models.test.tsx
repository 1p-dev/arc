/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPurposes, PurposeLists } from "@/gateway/modelPurposesApi";
import { fixtureModelPurposes, kindLists, listRow } from "@/test/helpers/model-purposes";
import { chooseOption, keysIn, lowerList, upperList } from "@/test/helpers/kind-page";

/**
 * Admin > Image Models: two tabs, each its own route. Generation
 * (`/admin/images`) holds the generation list and Vision
 * (`/admin/images/vision`) the lists that describe images, videos and PDFs,
 * each kind on the routing list (the routing experience, section 05, frames
 * 3 and 4). Rows and the order come from the runtime (`models.purposes`,
 * `lists`); a drag writes the order and a move across the line one switch,
 * and no page writes a config key.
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

import AdminRouting from "@/pages/admin/AdminRouting";
import { IMAGES_TAB_INFO, IMAGES_TABS, imagesTabPath } from "@/components/settings/image-tabs";
import { OTHER_USES_TABS } from "@/components/settings/routing-tabs";
import { adminRouteForLegacyPath } from "@/lib/legacy-routes";
import { expectOpensOnGroup } from "@/test/helpers/add-account";

function patches(): Array<Record<string, unknown>> {
  return state.gateway.request.mock.calls
    .filter(([method]) => method === "config.patch")
    .map(([, params]) => JSON.parse((params as { raw: string }).raw) as Record<string, unknown>);
}

const GENERATION_PATH = imagesTabPath("generation");
const VISION_PATH = imagesTabPath("vision");
const ROUTING_IMAGES_PATH = "/admin/routing/other/images";
const ROUTING_VISION_PATH = "/admin/routing/other/vision";

function Where() {
  return <output data-testid="path">{useLocation().pathname}</output>;
}

/** The page at an address, routed as App.tsx routes it (with legacy /admin/images* mapped onto /admin/routing/other/*). */
function renderPage(path: string) {
  const mapped = adminRouteForLegacyPath(path) ?? path;
  return render(
    <MemoryRouter initialEntries={[mapped]}>
      <Routes>
        <Route path="/admin/routing/other/:otherTab" element={<AdminRouting />} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  assist.useAssistDefinition.mockClear();
  state.purposes = fixtureModelPurposes();
  state.config = {};
  state.gateway.request.mockReset().mockImplementation(async (method: string, params?: unknown) => {
    switch (method) {
      case "models.purposes":
        return { ok: true, payload: state.purposes };
      case "providers.testAccount":
        return {
          ok: true,
          payload: {
            result: {
              ok: true,
              provider: (params as { provider: string }).provider,
              via: "own",
              method: "Checked the account's billing, no image made",
              detail: "balance available",
              latencyMs: 215,
            },
          },
        };
      case "config.get":
        return { ok: true, payload: { hash: "hash-1", config: state.config } };
      case "config.patch":
        return { ok: true, payload: { ok: true } };
      case "routing.kind.order.set":
      case "routing.model.setSwitch":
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
  return upperList(sectionOf("image-description"));
}

function generation() {
  return upperList(sectionOf("image-generation"));
}

/** The assist definition ids registered so far, in order. */
function assistIds(): string[] {
  return assist.useAssistDefinition.mock.calls.map(([def]) => (def as { id: string } | null)?.id ?? "");
}

describe("Image Models: two tabs, Generation and Vision", () => {
  it("redirects legacy /admin/images routes onto /admin/routing/other/* and App and Layout know both", () => {
    expect(IMAGES_TABS.map((tab) => [IMAGES_TAB_INFO[tab].label, imagesTabPath(tab)])).toEqual([
      ["Generation", "/admin/images"],
      ["Vision", "/admin/images/vision"],
    ]);
    expect(adminRouteForLegacyPath(GENERATION_PATH)).toBe(ROUTING_IMAGES_PATH);
    expect(adminRouteForLegacyPath(VISION_PATH)).toBe(ROUTING_VISION_PATH);
    const app = readFileSync("src/App.tsx", "utf8");
    const layout = readFileSync("src/components/Layout.tsx", "utf8");
    expect(app).toContain('<Route path="/admin/routing/other/:otherTab" element={<AdminRouting />} />');
    for (const path of [ROUTING_IMAGES_PATH, ROUTING_VISION_PATH]) {
      expect(layout).toContain(`"${path}": { title: "Routing & Models"`);
    }
  });

  it("opens Images at /admin/routing/other/images, with its explanation under the page title", async () => {
    renderPage(GENERATION_PATH);
    await waitFor(() => generation());
    expect(document.querySelector('[data-kind="image-description"]')).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "Routing & Models" })).toBeTruthy();
    const imagesMeta = OTHER_USES_TABS.find((t) => t.key === "images")!;
    expect(screen.getByText(imagesMeta.description)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Images" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "Vision & PDFs" }).getAttribute("aria-current")).toBeNull();
    expect(assistIds()).toContain("settings-images");
    expect(assistIds()).not.toContain("settings-images-vision");
  });

  it("says a model an agent names for an image makes it instead of the Generation list", async () => {
    renderPage(GENERATION_PATH);
    await waitFor(() => generation());
    expect(document.querySelector("[data-list-scope-note='image-generation']")?.textContent).toBe(
      "When an agent names a model for an image, that model makes it instead of this list.",
    );
  });

  it("opens Vision & PDFs from a deep link to /admin/images/vision", async () => {
    renderPage(VISION_PATH);
    await waitFor(() => understanding());
    expect(document.querySelector('[data-kind="image-generation"]')).toBeNull();
    const visionMeta = OTHER_USES_TABS.find((t) => t.key === "vision")!;
    expect(screen.getByText(visionMeta.description)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Vision & PDFs" }).getAttribute("aria-current")).toBe("page");
    expect(assistIds()).toContain("settings-images-vision");
    expect(assistIds()).not.toContain("settings-images");
  });

  it("moves between the tabs by their links, each to its own address", async () => {
    renderPage(GENERATION_PATH);
    await waitFor(() => generation());
    fireEvent.click(screen.getByRole("link", { name: "Vision & PDFs" }));
    await waitFor(() => understanding());
    expect(screen.getByTestId("path").textContent).toBe(ROUTING_VISION_PATH);
    expect(document.querySelector('[data-kind="image-generation"]')).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "Images" }));
    await waitFor(() => generation());
    expect(screen.getByTestId("path").textContent).toBe(ROUTING_IMAGES_PATH);
  });
});

/**
 * The skills say the page's addresses again in prose, for an agent that cannot
 * read the source. Every `/admin/routing/other/images...` or `.../vision...`
 * address they name must be a tab's, and the page's own skill and the Admin
 * directory must name both. Read from the repository, relative to `ui/`, where
 * vitest runs.
 */
describe("Image Models: the skills name the tabs' routes", () => {
  const routes = [ROUTING_IMAGES_PATH, ROUTING_VISION_PATH];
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
    const named = [...text.matchAll(/`(\/admin\/routing\/other\/(?:images|vision)[^`\s]*)`/g)].map((match) => match[1]!);
    expect(named.filter((route) => !routes.includes(route))).toEqual([]);
    expect(named).toContain(ROUTING_IMAGES_PATH);
    expect(named.includes(ROUTING_VISION_PATH) || text.includes("`.../vision`")).toBe(true);
  });
});

const sectionOf = (kind: string) => {
  const section = document.querySelector(`[data-kind="${kind}"]`);
  if (!section) throw new Error(`no ${kind} section`);
  return section as HTMLElement;
};
const routableIn = (kind: string) => upperList(sectionOf(kind));
// The same model can be on two lists of the Vision tab, so a row is found inside its kind's section.
const rowIn = (kind: string, key: string) => sectionOf(kind).querySelector(`[data-routing-row="${key}"]`) as HTMLElement;
/** Open a row's options in one kind's list and press one of them. */
const chooseIn = (kind: string, key: string, name: string, option: string) => chooseOption(rowIn(kind, key), name, option);

function calls(method: string): Array<Record<string, unknown>> {
  return state.gateway.request.mock.calls.filter(([m]) => m === method).map(([, params]) => params as Record<string, unknown>);
}

type VisionKind = "image-generation" | "image-description" | "video-description" | "pdf-reading";

function setLists(purpose: VisionKind, lists: PurposeLists) {
  const answer = state.purposes as ModelPurposes;
  // PDFs' lists come beside the purposes, as live voice's do.
  if (purpose === "pdf-reading") answer.pdfReading = { lists };
  else answer.purposes[purpose].lists = lists;
}

/** A gateway from before 4.0.29: no PDFs answer at all. */
function noPdfAnswer() {
  delete (state.purposes as ModelPurposes).pdfReading;
}

const CODEX = listRow({ key: "openai-codex/gpt-image-2", provider: "openai-codex", id: "gpt-image-2", name: "ChatGPT image", accountKind: "subscription", billing: "in_your_plan", decidedBy: "nothing" });
const OPENAI = listRow({ key: "openai/gpt-image-2", provider: "openai", id: "gpt-image-2", name: "GPT Image 2", accountKind: "api", billing: "pay_per_use", decidedBy: "nothing" });
const GOOGLE = listRow({ key: "google/imagen-5", provider: "google", id: "imagen-5", name: "Imagen 5", accountKind: "api", billing: "pay_per_use", decidedBy: "account" });
const VISION_A = listRow({ key: "anthropic/claude-5-sonnet", provider: "anthropic", id: "claude-5-sonnet", name: "Claude 5 Sonnet", accountKind: "subscription", billing: "in_your_plan" });
const VISION_B = listRow({ key: "google/gemini-3.8-flash", provider: "google", id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", accountKind: "api", billing: "pay_per_use" });
const VIDEO_A = listRow({ key: "google/gemini-3.8-flash", provider: "google", id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", accountKind: "api", billing: "pay_per_use" });
const VIDEO_B = listRow({ key: "moonshot/kimi-video", provider: "moonshot", id: "kimi-video", name: "Kimi video", accountKind: "subscription", billing: "in_your_plan", decidedBy: "blocked" });
const PDF_A = listRow({ key: "anthropic/claude-5-sonnet", provider: "anthropic", id: "claude-5-sonnet", name: "Claude 5 Sonnet", accountKind: "subscription", billing: "in_your_plan" });

describe("Image Models: image generation, on the Generation tab", () => {
  beforeEach(() => {
    setLists("image-generation", kindLists([CODEX, OPENAI], [GOOGLE]));
  });

  it("draws the models in the order a call tries them, the sign-in's image model among them, and says which draws now", async () => {
    renderPage(GENERATION_PATH);
    await waitFor(() => routableIn("image-generation"));
    expect(keysIn(routableIn("image-generation"))).toEqual(["openai-codex/gpt-image-2", "openai/gpt-image-2"]);
    expect(within(rowIn("image-generation", CODEX.key)).getByText("Subscription")).toBeTruthy();
    expect(within(rowIn("image-generation", CODEX.key)).getByText("In your plan")).toBeTruthy();
    expect(within(rowIn("image-generation", OPENAI.key)).getByText("API")).toBeTruthy();
    expect(within(lowerList(sectionOf("image-generation"))).getByText("Imagen 5")).toBeTruthy();
    const now = within(sectionOf("image-generation")).getByRole("group", { name: "Right now" });
    expect(now.getAttribute("data-right-now")).toBe(CODEX.key);
    expect(within(now).getByText(/If it cannot serve: GPT Image 2/)).toBeTruthy();
  });

  it("draws no row for a provider that was never connected, and greys one whose account cannot serve", async () => {
    setLists(
      "image-generation",
      kindLists([CODEX, listRow({ ...OPENAI, usable: false, reason: "unavailable" }), listRow({ ...GOOGLE, usable: false, reason: "not-connected" })], []),
    );
    renderPage(GENERATION_PATH);
    await waitFor(() => routableIn("image-generation"));
    expect(keysIn(routableIn("image-generation"))).toEqual([CODEX.key, OPENAI.key]);
    const row = rowIn("image-generation", OPENAI.key);
    expect(within(row).getByText(/^Its accounts can't be used right now\./)).toBeTruthy();
    expect(within(row).getByRole("link", { name: "Open Accounts" }).getAttribute("href")).toBe("/admin/accounts");
    await expectOpensOnGroup(within(sectionOf("image-generation")).getByRole("button", { name: "Add an image provider" }), "images");
  });

  it("says why a key's model is below the line, and asks before it is used automatically", async () => {
    renderPage(GENERATION_PATH);
    await waitFor(() => routableIn("image-generation"));
    expect(within(rowIn("image-generation", GOOGLE.key)).getByText(/Its account is used only when you pick it/)).toBeTruthy();
    chooseIn("image-generation", GOOGLE.key, "Imagen 5", "Use automatically");
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/Imagen 5, for making images/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Use it automatically" }));
    await waitFor(() =>
      expect(calls("routing.model.setSwitch")).toEqual([{ kind: "image-generation", modelKey: GOOGLE.key, switch: "always" }]),
    );
    expect(patches()).toEqual([]);
  });

  it("writes the order of image-generation and no switch when a model is dragged, and never a config key", async () => {
    renderPage(GENERATION_PATH);
    await waitFor(() => routableIn("image-generation"));
    fireEvent.keyDown(within(rowIn("image-generation", OPENAI.key)).getByRole("button", { name: "Reorder GPT Image 2, or press for options" }), {
      key: "ArrowUp",
      altKey: true,
    });
    await waitFor(() =>
      expect(calls("routing.kind.order.set")).toEqual([
        { kind: "image-generation", order: ["openai/gpt-image-2", "openai-codex/gpt-image-2"] },
      ]),
    );
    expect(calls("routing.model.setSwitch")).toEqual([]);
    expect(patches()).toEqual([]);
  });

  it("offers Reset the order only once the operator has placed something, and resets through routing.kind.reset", async () => {
    const first = renderPage(GENERATION_PATH);
    await waitFor(() => routableIn("image-generation"));
    expect(screen.queryByRole("button", { name: "Reset the order" })).toBeNull();
    first.unmount();
    setLists("image-generation", kindLists([CODEX, OPENAI], [GOOGLE], true));
    renderPage(GENERATION_PATH);
    fireEvent.click(await screen.findByRole("button", { name: "Reset the order" }));
    await waitFor(() => expect(calls("routing.kind.reset")).toEqual([{ kind: "image-generation" }]));
    expect(patches()).toEqual([]);
  });
});

describe("Image Models: images, video and PDFs, on the Vision tab", () => {
  beforeEach(() => {
    setLists("image-description", kindLists([VISION_A, VISION_B], []));
    setLists("video-description", kindLists([VIDEO_A], [VIDEO_B]));
  });

  it("draws a list for images, one for video and one for PDFs, each with its heading, from one read", async () => {
    setLists("pdf-reading", kindLists([PDF_A], []));
    renderPage(VISION_PATH);
    await waitFor(() => routableIn("image-description"));
    expect(screen.getByRole("heading", { level: 2, name: "Images" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "Video" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "PDFs" })).toBeTruthy();
    expect(keysIn(routableIn("image-description"))).toEqual(["anthropic/claude-5-sonnet", "google/gemini-3.8-flash"]);
    expect(keysIn(routableIn("video-description"))).toEqual(["google/gemini-3.8-flash"]);
    expect(keysIn(routableIn("pdf-reading"))).toEqual(["anthropic/claude-5-sonnet"]);
    expect(within(lowerList(sectionOf("video-description"))).getByText("Kimi video")).toBeTruthy();
    expect(calls("models.purposes")).toHaveLength(1);
  });

  it("draws the PDFs list from the runtime's own answer, beside the purposes", async () => {
    // The fixture is the runtime's models.purposes on the fixture catalogue: PDFs come as `pdfReading`.
    expect((state.purposes as ModelPurposes).pdfReading?.lists).toBeDefined();
    renderPage(VISION_PATH);
    await waitFor(() => routableIn("image-description"));
    expect(screen.getByRole("heading", { level: 2, name: "PDFs" })).toBeTruthy();
    expect(sectionOf("pdf-reading")).toBeTruthy();
  });

  it("draws no PDFs list while the gateway does not answer that kind", async () => {
    noPdfAnswer();
    renderPage(VISION_PATH);
    await waitFor(() => routableIn("image-description"));
    expect(screen.queryByRole("heading", { level: 2, name: "PDFs" })).toBeNull();
    expect(document.querySelector('[data-kind="pdf-reading"]')).toBeNull();
  });

  it("writes each kind's own switch, and no config key", async () => {
    setLists("pdf-reading", kindLists([PDF_A], []));
    renderPage(VISION_PATH);
    await waitFor(() => routableIn("image-description"));
    chooseIn("image-description", VISION_A.key, "Claude 5 Sonnet", "Stop using automatically");
    await waitFor(() =>
      expect(calls("routing.model.setSwitch")).toEqual([{ kind: "image-description", modelKey: VISION_A.key, switch: "never" }]),
    );
    // In the plan: nothing can bill, so nothing asks. Only the operator's block kept it down, so the block is lifted.
    chooseIn("video-description", VIDEO_B.key, "Kimi video", "Use automatically");
    await waitFor(() =>
      expect(calls("routing.model.setSwitch")[1]).toEqual({ kind: "video-description", modelKey: VIDEO_B.key, switch: null }),
    );
    chooseIn("pdf-reading", PDF_A.key, "Claude 5 Sonnet", "Stop using automatically");
    await waitFor(() =>
      expect(calls("routing.model.setSwitch")[2]).toEqual({ kind: "pdf-reading", modelKey: PDF_A.key, switch: "never" }),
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
    expect(within(rowIn("video-description", VIDEO_B.key)).getByText(/^You've ignored Kimi video\./)).toBeTruthy();
    expect(within(rowIn("video-description", VIDEO_B.key)).queryByRole("link", { name: "Open Accounts" })).toBeNull();
  });

  it("says when the config lists command-line describers that run first", async () => {
    (state.purposes as ModelPurposes).purposes["image-description"].custom = true;
    renderPage(VISION_PATH);
    await waitFor(() => expect(screen.getByText(/tools\.media\.image/)).toBeTruthy());
  });
});

describe("Image Models: Test on a row that runs on an account", () => {
  it("tests the account of an image generation row with the provider's own test, and says which test ran", async () => {
    setLists("image-generation", kindLists([CODEX, OPENAI], [GOOGLE]));
    renderPage(GENERATION_PATH);
    await waitFor(() => routableIn("image-generation"));
    fireEvent.click(within(rowIn("image-generation", OPENAI.key)).getByRole("button", { name: "Test GPT Image 2, OpenAI" }));
    await waitFor(() => expect(calls("providers.testAccount")).toEqual([{ provider: "openai" }]));
    const row = rowIn("image-generation", OPENAI.key);
    await waitFor(() => expect(row.querySelector('[data-model-test-result="ok"]')).not.toBeNull());
    const line = row.querySelector('[data-model-test-result="ok"]');
    expect(line?.textContent).toContain("Checked the account's billing, no image made");
    expect(line?.textContent).toContain("balance available");
    expect(rowIn("image-generation", CODEX.key).querySelector("[data-model-test-result]")).toBeNull();
  });

  it("offers no Test on a row whose account cannot serve, and writes no image", async () => {
    setLists("image-generation", kindLists([CODEX, listRow({ ...OPENAI, usable: false, reason: "unavailable" })], []));
    renderPage(GENERATION_PATH);
    await waitFor(() => routableIn("image-generation"));
    expect(within(rowIn("image-generation", OPENAI.key)).queryByRole("button", { name: /^Test / })).toBeNull();
    expect(within(rowIn("image-generation", CODEX.key)).getByRole("button", { name: /^Test / })).toBeTruthy();
  });

  it("carries a Test on each Vision list, to the row's own provider", async () => {
    setLists("image-description", kindLists([VISION_A], []));
    setLists("video-description", kindLists([VIDEO_A], []));
    setLists("pdf-reading", kindLists([PDF_A], []));
    renderPage(VISION_PATH);
    await waitFor(() => routableIn("video-description"));
    fireEvent.click(within(rowIn("video-description", VIDEO_A.key)).getByRole("button", { name: /^Test Gemini 3.8 Flash/ }));
    await waitFor(() => expect(calls("providers.testAccount")).toEqual([{ provider: "google" }]));
    expect(within(rowIn("image-description", VISION_A.key)).getByRole("button", { name: /^Test Claude 5 Sonnet/ })).toBeTruthy();
    expect(within(rowIn("pdf-reading", PDF_A.key)).getByRole("button", { name: /^Test Claude 5 Sonnet/ })).toBeTruthy();
    // Only the tested list's row shows an answer.
    expect(rowIn("image-description", VISION_A.key).querySelector("[data-model-test-result]")).toBeNull();
  });
});

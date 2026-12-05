/** @vitest-environment jsdom */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROVIDER_FAMILIES, resolveProviderFamily } from "@/components/modelProviders";
import { ProviderLogo } from "@/components/ProviderLogo";
import { MENU_LOGO_PLATES, PROVIDER_LOGOS, PROVIDERS_WITHOUT_LOGO } from "@/lib/providerLogos";
import { parseJsonc } from "@/test/helpers/models";
import { renderAddAccount } from "@/test/helpers/add-account";

/**
 * Every provider the UI can show has its own logo, and every logo is square.
 *
 * The providers come from where they are declared: the curated catalogue's
 * index, the model families, the provider
 * plugins' manifests and the hand-written cards on the setup screen. A
 * provider added to any of them without a logo fails here. Square matters
 * because each surface trims, rounds and rings the image itself.
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const PUBLIC_DIR = join(REPO_ROOT, "ui/public");
const LOGO_DIR = join(PUBLIC_DIR, "provider-logos");

/** Providers that show initials on purpose (one list, read by the platform test too). */
const NO_LOGO = PROVIDERS_WITHOUT_LOGO;

function curatedProviders(): string[] {
  const index = parseJsonc(readFileSync(join(REPO_ROOT, "runtime/src/catalog/models/index.jsonc"), "utf8")) as {
    providers: string[];
  };
  return index.providers;
}

/**
 * The prefix of the curated catalogue's hook providers. Each only prunes the
 * models of a provider another plugin owns: no auth, nothing dispatches to it,
 * and the providers RPC skips it, so the UI never shows one. The prefix is read
 * from its owner, runtime/src/plugins/catalogue-hook-providers.ts.
 */
function catalogueHookPrefix(): string {
  const owner = join(REPO_ROOT, "runtime/src/plugins/catalogue-hook-providers.ts");
  const prefix = /CATALOGUE_HOOK_PROVIDER_ID_PREFIX = "([^"]+)"/u.exec(readFileSync(owner, "utf8"))?.[1];
  if (!prefix) throw new Error(`${owner} no longer declares CATALOGUE_HOOK_PROVIDER_ID_PREFIX: re-point this test`);
  return prefix;
}

function pluginProviders(): string[] {
  const extensions = join(REPO_ROOT, "runtime/extensions");
  const hookPrefix = catalogueHookPrefix();
  return readdirSync(extensions).flatMap((name) => {
    const manifest = join(extensions, name, "1p.plugin.json");
    if (!existsSync(manifest)) return [];
    const { providers } = JSON.parse(readFileSync(manifest, "utf8")) as { providers?: string[] };
    return (providers ?? []).filter((id) => !id.startsWith(hookPrefix));
  });
}

/** The side of a square logo file, or a sentence saying why it is not one. */
function squareSide(file: string): number | string {
  const bytes = readFileSync(file);
  if (file.endsWith(".png")) {
    const signature = "89504e470d0a1a0a";
    if (bytes.subarray(0, 8).toString("hex") !== signature || bytes.subarray(12, 16).toString("ascii") !== "IHDR") {
      return "not a PNG";
    }
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    return width === height ? width : `${width}x${height}`;
  }
  if (file.endsWith(".svg")) {
    const root = /<svg\b[^>]*>/u.exec(bytes.toString("utf8"))?.[0];
    if (!root) return "no <svg> root";
    const viewBox = /\sviewBox="([^"]*)"/u.exec(root)?.[1]?.trim().split(/[\s,]+/u).map(Number);
    if (!viewBox || viewBox.length !== 4) return "no viewBox";
    const [, , width, height] = viewBox;
    if (width !== height) return `viewBox ${width}x${height}`;
    const w = /\swidth="([^"]*)"/u.exec(root)?.[1];
    const h = /\sheight="([^"]*)"/u.exec(root)?.[1];
    if (w !== h) return `width ${w} and height ${h}`;
    return width;
  }
  return "neither SVG nor PNG";
}

/** Where a logo path points on disk. */
const onDisk = (src: string) => join(PUBLIC_DIR, src);

describe("every provider has a logo", () => {
  // A curated provider can show initials on purpose too (Amazon Bedrock).
  it.each(curatedProviders().filter((id) => !(id in NO_LOGO)))("curated provider %s", (provider) => {
    const logo = PROVIDER_LOGOS[provider];
    expect(logo, `${provider} is curated but has no entry in PROVIDER_LOGOS`).toBeDefined();
    expect(existsSync(onDisk(logo.src)), `${logo.src} does not exist`).toBe(true);
  });

  it.each(pluginProviders().filter((id) => !(id in NO_LOGO)))("plugin provider %s", (provider) => {
    expect(PROVIDER_LOGOS[provider], `${provider} has a plugin but no entry in PROVIDER_LOGOS`).toBeDefined();
  });

  it.each(PROVIDER_FAMILIES.filter((family) => !(family.id in NO_LOGO)).map((family) => [family.id, family]))(
    "model family %s shows its providers' logo",
    (_id, family) => {
      expect(family.logo, `family ${family.id} has no logo`).toBeDefined();
      for (const provider of family.providers) {
        expect(PROVIDER_LOGOS[provider]?.src, `${provider} in family ${family.id}`).toBe(family.logo);
      }
    },
  );
});

describe("every logo file is square", () => {
  const referenced = [...new Set(Object.values(PROVIDER_LOGOS).map((logo) => logo.src))];

  it.each(referenced)("%s", (src) => {
    expect(existsSync(onDisk(src)), `${src} does not exist`).toBe(true);
    const side = squareSide(onDisk(src));
    expect(typeof side, `${src}: ${side}`).toBe("number");
  });

  it("names every file under /provider-logos/, so none is left unused", () => {
    const files = readdirSync(LOGO_DIR).map((name) => `/provider-logos/${name}`);
    expect(files.filter((src) => !referenced.includes(src))).toEqual([]);
  });

  it("keeps a raster logo at 256 pixels or more", () => {
    const small = readdirSync(LOGO_DIR)
      .filter((name) => name.endsWith(".png"))
      .filter((name) => (squareSide(join(LOGO_DIR, name)) as number) < 256);
    expect(small).toEqual([]);
  });
});

/**
 * The marks that vanish on the dark theme's bare rows (the chat model menu
 * draws a family's logo with no plate), found on the contact sheet of
 * 2026-09-24. Each family showing one gets a white plate. A new dark mark
 * goes here and in MENU_LOGO_PLATES together.
 */
const DARK_MARKS = [
  "chutes",
  "deepgram",
  "elevenlabs",
  "github-copilot",
  "openai",
  "openai-codex",
  "opencode",
  "opencode-go",
  "perplexity",
  "sglang",
  "synthetic",
  "venice",
  "vercel-ai-gateway",
  "voyage",
];

describe("a dark mark on a bare row", () => {
  const whitePlated = Object.entries(MENU_LOGO_PLATES)
    .filter(([, plate]) => plate === "bg-white")
    .map(([family]) => family)
    .sort();

  it("gets a white plate in the chat model menu, for exactly the listed marks", () => {
    expect(whitePlated).toEqual(DARK_MARKS);
  });

  it.each(DARK_MARKS)("%s's family shows a logo, so its plate is drawn", (id) => {
    expect(resolveProviderFamily(id).logo).toBeDefined();
  });

  it("is plated wherever a family shows one of those files", () => {
    const darkFiles = new Set(DARK_MARKS.map((id) => resolveProviderFamily(id).logo));
    // The menu groups a model's provider id (never a setup card's id) into its family.
    const providers = [...curatedProviders(), ...pluginProviders()];
    const families = [...PROVIDER_FAMILIES, ...providers.map(resolveProviderFamily)];
    const unplated = families.filter((family) => darkFiles.has(family.logo) && !MENU_LOGO_PLATES[family.id]);
    expect(unplated.map((family) => family.id)).toEqual([]);
  });
});

const mocks = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request, httpBaseUrl: "https://gateway.example.test", token: "test-token" }),
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    ready: true,
    allProjects: false,
    scope: { kind: "project", projectId: "test-project" },
    scopeProjectId: "test-project",
    requireProjectId: () => "test-project",
    lastProjectId: "test-project",
    selectedProjectId: "test-project",
  }),
}));

/**
 * Two providers.available rows for generic connect cards, as the gateway sends
 * them. The UI image carries no runtime, so this test cannot read the real
 * KNOWN_PROVIDERS cards; platform-tests/unit/provider-card-logos.test.ts holds
 * every real card to its logo.
 */
const cardRows = ["mistral", "deepseek"].map((id) => ({
  id,
  label: id,
  baseUrl: "https://example.invalid/v1",
  card: {
    auth: "api_key" as const,
    description: "A fixture card",
    keyPlaceholder: "key",
    keyHelp: { url: "https://example.invalid", linkText: "Get a key" },
    logo: PROVIDER_LOGOS[id]?.src.replace(/^\/provider-logos\//u, ""),
  },
}));

beforeEach(() => {
  mocks.request.mockReset();
  mocks.request.mockImplementation(async (method: string) => {
    if (method === "providers.available") return { ok: true, payload: { providers: cardRows } };
    throw new Error(`Unexpected request: ${method}`);
  });
});

afterEach(() => {
  cleanup();
});

/** Each card on screen, by id, with the logo it draws (or null when it draws initials). */
function shownCards(): Array<[string, string | null]> {
  return [...document.querySelectorAll<HTMLElement>("[data-provider-card]")]
    .map((card) => [card.dataset.providerCard ?? "", card.querySelector("img")?.getAttribute("src") ?? null] as [string, string | null])
    // The custom endpoint is no provider of its own: it draws a globe.
    .filter(([id]) => id !== "custom");
}

describe("the Add an account dialog's cards", () => {
  it("draw a logo on every card", async () => {
    renderAddAccount();
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("providers.available", {}));
    // The generic cards arrive with the connectable list, beside the hand-written ones.
    await waitFor(() =>
      expect(shownCards().map(([id]) => id)).toEqual(expect.arrayContaining(cardRows.map((row) => row.id))),
    );
    const cards = shownCards();

    // Slice 6B: Add Account renders strictly the providers offered by `providers.available` (zero unconditional static cards).
    expect(cards.length).toBe(cardRows.length);
    for (const [id, src] of cards) {
      expect(src, `the ${id} card draws initials`).not.toBeNull();
      expect(existsSync(onDisk(src as string)), `the ${id} card's ${src} does not exist`).toBe(true);
    }
  });
});

/**
 * The search-only providers web search runs on, connected from the generic
 * card like any API-key provider. Their rows are written here as the gateway
 * sends them (the UI image carries no runtime); each card draws its logo, and
 * its name is the provider's own.
 */
const SEARCH_PROVIDERS = [
  ["brave", "Brave Search"],
  ["exa", "Exa"],
  ["tavily", "Tavily"],
  ["firecrawl", "Firecrawl"],
] as const;

describe("a search provider's connect card", () => {
  it.each(SEARCH_PROVIDERS)("%s shows its logo and is named %s", (id, name) => {
    expect(NO_LOGO[id], `${id} has a logo, so it is not listed in PROVIDERS_WITHOUT_LOGO`).toBeUndefined();
    expect(PROVIDER_LOGOS[id]?.src).toBe(`/provider-logos/${id}.svg`);
    expect(resolveProviderFamily(id).label).toBe(name);
  });

  it("gives DuckDuckGo, which needs no key and has no card, its logo too", () => {
    expect(PROVIDER_LOGOS.duckduckgo?.src).toBe("/provider-logos/duckduckgo.svg");
    expect(resolveProviderFamily("duckduckgo").logo).toBe("/provider-logos/duckduckgo.svg");
  });

  it("comes from the generic card, with its logo", async () => {
    const rows = SEARCH_PROVIDERS.map(([id, name]) => ({
      id,
      label: name,
      authKinds: ["api_key"],
      card: {
        auth: "api_key" as const,
        description: "A fixture card",
        keyPlaceholder: "key",
        keyHelp: { url: "https://example.invalid", linkText: "Get a key" },
      },
    }));
    mocks.request.mockImplementation(async (method: string) => {
      if (method === "providers.available") return { ok: true, payload: { providers: rows } };
      throw new Error(`Unexpected request: ${method}`);
    });
    renderAddAccount();
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("providers.available", {}));
    await waitFor(() =>
      expect(shownCards().map(([id]) => id)).toEqual(expect.arrayContaining(SEARCH_PROVIDERS.map(([id]) => id))),
    );
    const shown = new Map(shownCards());
    for (const [id] of SEARCH_PROVIDERS) {
      expect(shown.get(id), `the ${id} card draws its logo`).toBe(`/provider-logos/${id}.svg`);
    }
  });
});

describe("CLIProxyAPI and Player One Provider logos", () => {
  it("gives CLIProxyAPI its own logo in PROVIDER_LOGOS, ProviderLogo, and its model family", () => {
    expect(NO_LOGO.cliproxy, "cliproxy has a logo, so it is not listed in PROVIDERS_WITHOUT_LOGO").toBeUndefined();
    expect(PROVIDER_LOGOS.cliproxy?.src).toBe("/provider-logos/cliproxy.png");
    expect(resolveProviderFamily("cliproxy")).toMatchObject({
      id: "cliproxy",
      label: "CLIProxyAPI",
      logo: "/provider-logos/cliproxy.png",
    });
    const { container } = render(<ProviderLogo providerId="cliproxy" name="CLIProxyAPI" />);
    expect(container.querySelector("img")?.getAttribute("src")).toBe("/provider-logos/cliproxy.png");
  });

  it.each(["player-one-provider", "1p-provider", "1p-provider-openai"] as const)(
    "maps %s to the approved Player One mark in PROVIDER_LOGOS, ProviderLogo, and model pickers",
    (provider) => {
      expect(PROVIDER_LOGOS[provider]?.src).toBe("/icon-192.png");
      expect(resolveProviderFamily(provider).logo).toBe("/icon-192.png");
      const { container } = render(<ProviderLogo providerId={provider} name={provider} />);
      expect(container.querySelector("img")?.getAttribute("src")).toBe("/icon-192.png");
    },
  );
});

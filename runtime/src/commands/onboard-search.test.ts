import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderAccessReason } from "../agents/providers/provider-access.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { RuntimeEnv } from "../runtime.js";
import type { WizardPrompter } from "../wizard/prompts.js";
import { SEARCH_PROVIDER_OPTIONS, setupSearch } from "./onboard-search.js";

/**
 * `1p onboard`'s web search step. A search provider runs on its provider's
 * connection, made once on the Accounts page, so the step only chooses a
 * provider: it never asks for a key, never reads one from the environment and
 * never writes one (plan one-provider-connection, phase 4). After the choice
 * it says what the provider runs on and, when that connection cannot serve,
 * what to do on the Accounts page.
 */

// The provider access seam, as each test connects it. Unlisted means not connected.
const access = vi.hoisted(() => ({ state: new Map<string, ProviderAccessReason | "ok">() }));

vi.mock("../agents/providers/provider-access.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/providers/provider-access.js")>();
  return {
    ...actual,
    providerAccessStatus: ({ provider }: { provider: string }) => {
      const state = access.state.get(provider) ?? "not-connected";
      return state === "ok"
        ? { ok: true, provider, profileId: `${provider}:default` }
        : { ok: false, provider, reason: state };
    },
  };
});

const runtime: RuntimeEnv = {
  log: vi.fn(),
  error: vi.fn(),
  exit: ((code: number) => {
    throw new Error(`unexpected exit ${code}`);
  }) as RuntimeEnv["exit"],
};

type SelectParams = { options: Array<{ value: string; hint?: string }>; initialValue?: string };

function createPrompter(selectValue: string): {
  prompter: WizardPrompter;
  notes: Array<{ title?: string; message: string }>;
  selected: () => SelectParams;
} {
  const notes: Array<{ title?: string; message: string }> = [];
  const select = vi.fn(async () => selectValue);
  const prompter: WizardPrompter = {
    intro: vi.fn(async () => {}),
    outro: vi.fn(async () => {}),
    note: vi.fn(async (message: string, title?: string) => {
      notes.push({ title, message });
    }),
    select: select as unknown as WizardPrompter["select"],
    multiselect: vi.fn(async () => []) as unknown as WizardPrompter["multiselect"],
    text: vi.fn(async () => {
      throw new Error("web search setup must never ask for text (a key)");
    }),
    confirm: vi.fn(async () => true),
    progress: vi.fn(() => ({ update: vi.fn(), stop: vi.fn() })),
  };
  return { prompter, notes, selected: () => (select.mock.calls.at(0) as unknown as [SelectParams])[0] };
}

/** Every value under `plugins.entries.*.config.webSearch` and `tools.web.search` that could hold a key. */
function writtenKeys(config: PlayerOneConfig): unknown[] {
  const entries = Object.values(
    (config.plugins?.entries ?? {}) as Record<string, { config?: { webSearch?: Record<string, unknown> } }>,
  );
  const search = (config.tools?.web?.search ?? {}) as Record<string, unknown>;
  return [
    ...entries.map((entry) => entry.config?.webSearch?.apiKey),
    search.apiKey,
    ...Object.values(search).map((value) =>
      value && typeof value === "object" ? (value as Record<string, unknown>).apiKey : undefined,
    ),
  ].filter((value) => value !== undefined);
}

beforeEach(() => {
  access.state.clear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("setupSearch", () => {
  it("returns config unchanged when the operator skips", async () => {
    const cfg: PlayerOneConfig = {};
    const { prompter } = createPrompter("__skip__");
    const result = await setupSearch(cfg, runtime, prompter);
    expect(result).toBe(cfg);
  });

  it.each([
    ["brave", "brave"],
    ["exa", "exa"],
    ["firecrawl", "firecrawl"],
    ["gemini", "google"],
    ["kimi", "moonshot"],
    ["openrouter", "openrouter"],
    ["perplexity", "perplexity"],
    ["tavily", "tavily"],
  ])("choosing %s selects it and enables its plugin, with no key prompt and no key written", async (id, pluginId) => {
    const { prompter } = createPrompter(id);
    const result = await setupSearch({}, runtime, prompter);
    expect(result.tools?.web?.search?.provider).toBe(id);
    expect(result.tools?.web?.search?.enabled).toBe(true);
    expect(result.plugins?.entries?.[pluginId]?.enabled).toBe(true);
    expect(prompter.text).not.toHaveBeenCalled();
    expect(writtenKeys(result)).toEqual([]);
  });

  it("says a provider that is not connected runs on its connection, and to connect it on the Accounts page", async () => {
    const { prompter, notes } = createPrompter("brave");
    await setupSearch({}, runtime, prompter);
    const note = notes.at(-1)?.message ?? "";
    expect(note).toContain("Brave Search runs on your Brave Search connection.");
    expect(note).toContain(
      "Brave Search is not connected. Connect Brave Search on the Accounts page (Admin → Accounts & Pools).",
    );
  });

  it("names the connection a provider runs on by the provider's name (Gemini on Google)", async () => {
    const { prompter, notes } = createPrompter("gemini");
    await setupSearch({}, runtime, prompter);
    expect(notes.at(-1)?.message).toContain("Gemini (Google Search) runs on your Google Gemini connection.");
  });

  it("says a connected provider runs on its connection and nothing more, and marks it connected in the list", async () => {
    access.state.set("tavily", "ok");
    const { prompter, notes, selected } = createPrompter("tavily");
    await setupSearch({}, runtime, prompter);
    const note = notes.at(-1)?.message ?? "";
    expect(note).toContain("Tavily Search runs on your Tavily connection.");
    expect(note).not.toContain("not connected");
    expect(selected().options.find((option) => option.value === "tavily")?.hint).toMatch(/· connected$/);
    expect(selected().options.find((option) => option.value === "brave")?.hint).not.toMatch(/connected/);
  });

  it("gives the connection's own reason when it cannot serve (a sign-in only)", async () => {
    access.state.set("perplexity", "needs-api-key");
    const { prompter, notes } = createPrompter("perplexity");
    await setupSearch({}, runtime, prompter);
    expect(notes.at(-1)?.message).toContain("Perplexity is connected by a sign-in, and this needs an API key.");
  });

  it("offers first the provider auto would use: a connected one, else the keyless one", async () => {
    const first = createPrompter("__skip__");
    await setupSearch({}, runtime, first.prompter);
    expect(first.selected().initialValue).toBe("duckduckgo");

    access.state.set("exa", "ok");
    const second = createPrompter("__skip__");
    await setupSearch({}, runtime, second.prompter);
    expect(second.selected().initialValue).toBe("exa");
  });

  it("an environment key changes nothing: no prompt, no key, not marked connected, still told to connect", async () => {
    vi.stubEnv("BRAVE_API_KEY", "env-brave-fixture"); // secret-scan-ok: inert fixture
    vi.stubEnv("EXA_API_KEY", "env-exa-fixture"); // secret-scan-ok: inert fixture
    const { prompter, notes, selected } = createPrompter("brave");
    const result = await setupSearch({}, runtime, prompter);
    expect(prompter.text).not.toHaveBeenCalled();
    expect(writtenKeys(result)).toEqual([]);
    expect(selected().initialValue).toBe("duckduckgo");
    expect(selected().options.find((option) => option.value === "brave")?.hint).not.toMatch(/connected/);
    expect(notes.at(-1)?.message).toContain("Brave Search is not connected.");
  });

  it("says a keyless provider works without an API key", async () => {
    const { prompter, notes, selected } = createPrompter("duckduckgo");
    const result = await setupSearch({}, runtime, prompter);
    expect(result.tools?.web?.search?.provider).toBe("duckduckgo");
    expect(result.plugins?.entries?.duckduckgo?.enabled).toBe(true);
    expect(notes.at(-1)?.message).toContain("works without an API key");
    expect(selected().options.find((option) => option.value === "duckduckgo")?.hint).toMatch(/· key-free$/);
  });

  it("re-enables a disabled firecrawl plugin when it is chosen", async () => {
    const cfg: PlayerOneConfig = {
      tools: { web: { search: { provider: "firecrawl" } } },
      plugins: { entries: { firecrawl: { enabled: false } } },
    };
    const { prompter } = createPrompter("firecrawl");
    const result = await setupSearch(cfg, runtime, prompter);
    expect(result.tools?.web?.search?.provider).toBe("firecrawl");
    expect(result.tools?.web?.search?.enabled).toBe(true);
    expect(result.plugins?.entries?.firecrawl?.enabled).toBe(true);
  });

  it("keeps search, its plugin's state and the allowlist as they were when search is switched off", async () => {
    const cfg: PlayerOneConfig = {
      tools: { web: { search: { provider: "firecrawl", enabled: false } } },
      plugins: { allow: ["google"], entries: { firecrawl: { enabled: false } } },
    };
    const { prompter } = createPrompter("firecrawl");
    const result = await setupSearch(cfg, runtime, prompter);
    expect(result.tools?.web?.search?.provider).toBe("firecrawl");
    expect(result.tools?.web?.search?.enabled).toBe(false);
    expect(result.plugins?.entries?.firecrawl?.enabled).toBe(false);
    expect(result.plugins?.allow).toEqual(["google"]);
  });

  it("offers every bundled search provider, in alphabetical order", () => {
    expect(SEARCH_PROVIDER_OPTIONS.map((entry) => entry.id)).toEqual([
      "brave",
      "duckduckgo",
      "exa",
      "firecrawl",
      "gemini",
      "kimi",
      "openrouter",
      "perplexity",
      "tavily",
    ]);
  });
});

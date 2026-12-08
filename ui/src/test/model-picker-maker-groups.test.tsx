/** @vitest-environment jsdom */

// T-1207 step 5: key-only router rows (Player One Provider, unpinned CLIProxyAPI, or any named router) group by their
// discovered maker (`canonicalRef` prefix) with a "via <account>" second line in both pickers and the full-screen
// filter. Direct provider families and synced `:via:` virtual router accounts stay unchanged.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";

const mocks = vi.hoisted(() => ({
  models: [] as ModelChoice[],
  providers: [] as ProviderMeta[],
  providerOrder: ["anthropic", "player-one-provider", "cliproxy", "google-antigravity"] as string[],
  ctx: null as Record<string, unknown> | null,
}));

vi.mock("@/monitors/hooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/monitors/hooks")>();
  return {
    ...actual,
    useConnectedModels: () => ({
      models: mocks.models,
      allModels: mocks.models,
      routers: [],
      providers: mocks.providers,
      loading: false,
      error: null,
    }),
    useSingleModelLookup: (provider: string | null, id: string | null) => ({
      model: mocks.models.find((m) => m.provider === provider && m.id === id) ?? null,
      settled: true,
      loading: false,
      error: null,
    }),
  };
});
vi.mock("@/hooks/useOperatorProviderOrder", () => ({
  useOperatorProviderOrder: () => mocks.providerOrder,
}));
vi.mock("@/gateway/modelPurposesApi", () => ({ useModelPurposes: () => ({ purposes: null }) }));
vi.mock("@/contexts/ChatModelContext", () => ({ useChatModelOptional: () => mocks.ctx }));
vi.mock("@/hooks/use-surface", () => ({ useSurface: () => ({ mobile: false, sidekickPanel: false }) }));
vi.mock("@/components/ModelInfoModal", () => ({ ModelInfoModal: () => null }));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderAccounts: () => ({ data: null, loading: false, refetch: vi.fn() }),
  useProviderUsage: () => ({ data: null, loading: false, refreshing: false, error: null, refetch: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ModelEffortPicker } from "@/components/chat/model-picker/ModelEffortPicker";
import { buildPickerFamilies, modelCostLine, providerQueryRank } from "@/components/chat/model-picker/pickerRows";
import { ModelPickerModal } from "@/components/ModelPickerModal";
import { groupModelsByFamily } from "@/components/modelProviders";

function makeModel(
  provider: string,
  id: string,
  name: string,
  extra: Partial<ModelChoice> = {},
): ModelChoice {
  return {
    provider,
    id,
    name,
    connected: true,
    contextWindow: 1_000_000,
    reasoning: true,
    input: ["text", "image"],
    releasedAt: "2026-11-15",
    capabilities: { agentic: "native", coding: "native" },
    ...extra,
  };
}

/** A sample `/v1/models` list after Step 4 enrichment: Anthropic, OpenAI, Google; no Grok. */
const PLAYER_ONE_PROVIDER_LIVE_FIXTURE: ModelChoice[] = [
  makeModel("player-one-provider", "claude-opus-5-5", "Claude Opus 5.5", {
    canonicalRef: "anthropic/claude-opus-5-5",
    releasedAt: "2026-11-15",
  }),
  makeModel("player-one-provider", "claude-sonnet-5-5", "Claude Sonnet 5.5", {
    canonicalRef: "anthropic/claude-sonnet-5-5",
    releasedAt: "2026-10-10",
  }),
  makeModel("player-one-provider", "gpt-6.2-sol", "GPT-6.2 Sol", {
    canonicalRef: "openai/gpt-6.2-sol",
    releasedAt: "2026-11-10",
  }),
  makeModel("player-one-provider", "gemini-4-neon", "Gemini 4 Neon", {
    canonicalRef: "google/gemini-4-neon",
    releasedAt: "2026-11-05",
  }),
];

const DIRECT_ANTHROPIC: ModelChoice[] = [
  makeModel("anthropic", "claude-opus-5-5", "Claude Opus 5.5", {
    releasedAt: "2026-11-15",
    billing: "in_your_plan",
  }),
];

const SYNCED_VIRTUAL_ACCOUNTS_MODELS: ModelChoice[] = [
  makeModel("google-antigravity", "claude-opus-5-5", "Claude Opus 5.5", {
    canonicalRef: "anthropic/claude-opus-5-5",
    billing: "in_your_plan",
  }),
  makeModel("google-antigravity", "gemini-4-neon", "Gemini 4 Neon", {
    canonicalRef: "google/gemini-4-neon",
    billing: "in_your_plan",
  }),
];

const KEY_ONLY_CLIPROXY_ROWS: ModelChoice[] = [
  makeModel("cliproxy", "claude-opus-5-5", "Claude Opus 5.5", {
    canonicalRef: "anthropic/claude-opus-5-5",
  }),
  makeModel("cliproxy", "gpt-6.2-sol", "GPT-6.2 Sol", {
    canonicalRef: "openai/gpt-6.2-sol",
  }),
];

const PROVIDERS: ProviderMeta[] = [
  { id: "anthropic:default", provider: "anthropic", source: "profile", type: "oauth", accountKind: "subscription" },
  { id: "player-one-provider:default", provider: "player-one-provider", source: "profile", type: "api_key", accountKind: "api" },
  { id: "cliproxy:default", provider: "cliproxy", source: "profile", type: "api_key", accountKind: "api" },
  {
    id: "google-antigravity:via:cliproxy:a4",
    provider: "google-antigravity",
    source: "profile",
    type: "oauth",
    accountKind: "subscription",
    via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a4", ref: "a4", label: "CLIProxyAPI" },
  },
];

beforeEach(() => {
  mocks.models = [...DIRECT_ANTHROPIC, ...PLAYER_ONE_PROVIDER_LIVE_FIXTURE, ...KEY_ONLY_CLIPROXY_ROWS, ...SYNCED_VIRTUAL_ACCOUNTS_MODELS];
  mocks.providers = PROVIDERS;
  mocks.providerOrder = ["anthropic", "player-one-provider", "cliproxy", "google-antigravity"];
  mocks.ctx = {
    activeModel: null,
    confirmedModel: null,
    effectiveModel: "anthropic/claude-opus-5-5",
    routingModel: "anthropic/claude-opus-5-5",
    defaultModel: "anthropic/claude-opus-5-5",
    routedModel: "anthropic/claude-opus-5-5",
    modelReady: true,
    activeEffort: null,
    activeEffortIsOverride: null,
    activeEffortSource: null,
    routeThinking: null,
    routedEffort: null,
    routedEntryEfforts: null,
    activeFast: null,
    pendingApply: false,
    modelFallback: null,
    selectModel: vi.fn(),
    selectEffort: vi.fn(),
    selectFast: vi.fn(),
    cancelQueuedModelChange: vi.fn(() => false),
  };
});

afterEach(() => {
  cleanup();
});

describe("groupModelsByFamily & buildPickerFamilies maker grouping (T-1207 step 5)", () => {
  it("splits a real /v1/models Player One Provider fixture into three maker groups, each with its via line", () => {
    const families = buildPickerFamilies({
      models: PLAYER_ONE_PROVIDER_LIVE_FIXTURE,
      providerOrder: ["player-one-provider"],
      isSubscriptionProvider: () => false,
      accountKindOf: () => "api",
    });

    expect(families.map((f) => ({ id: f.id, label: f.label, via: f.via, logoId: f.logoId, count: f.models.length }))).toEqual([
      { id: "player-one-provider/anthropic", label: "Claude", via: "Player One Provider", logoId: "anthropic", count: 2 },
      { id: "player-one-provider/openai", label: "OpenAI", via: "Player One Provider", logoId: "openai", count: 1 },
      { id: "player-one-provider/google", label: "Gemini", via: "Player One Provider", logoId: "google", count: 1 },
    ]);
    expect(families.map((f) => f.logo)).toEqual(["/claude-logo.png", "/chatgpt-logo.png", "/google-logo.png"]);
  });

  it("keeps direct provider families and synced CLIProxyAPI virtual accounts unchanged", () => {
    const families = buildPickerFamilies({
      models: [...DIRECT_ANTHROPIC, ...SYNCED_VIRTUAL_ACCOUNTS_MODELS],
      providerOrder: ["anthropic", "google-antigravity"],
      isSubscriptionProvider: () => true,
      accountKindOf: () => "subscription",
    });

    expect(families.map((f) => ({ id: f.id, label: f.label, via: f.via, count: f.models.length }))).toEqual([
      { id: "anthropic", label: "Claude", via: undefined, count: 1 },
      { id: "google-antigravity", label: "Google Antigravity", via: undefined, count: 2 },
    ]);
  });

  it("splits unpinned key-only CLIProxyAPI rows by maker apart from direct Anthropic and Player One Provider", () => {
    const groups = groupModelsByFamily(
      [...DIRECT_ANTHROPIC, ...PLAYER_ONE_PROVIDER_LIVE_FIXTURE, ...KEY_ONLY_CLIPROXY_ROWS],
      {
        providerOrder: ["anthropic", "player-one-provider", "cliproxy"],
        isSubscriptionProvider: (p) => p === "anthropic",
      },
    );

    expect(groups.map((g) => ({ id: g.family.id, label: g.family.label, via: g.family.router?.label }))).toEqual([
      { id: "anthropic", label: "Claude", via: undefined },
      { id: "player-one-provider/anthropic", label: "Claude", via: "Player One Provider" },
      { id: "player-one-provider/openai", label: "OpenAI", via: "Player One Provider" },
      { id: "player-one-provider/google", label: "Gemini", via: "Player One Provider" },
      { id: "cliproxy/anthropic", label: "Claude", via: "CLIProxyAPI" },
      { id: "cliproxy/openai", label: "OpenAI", via: "CLIProxyAPI" },
    ]);
  });

  it("keeps unmapped router rows and trial rows (no canonicalRef) in their own provider group with no via line", () => {
    const groups = groupModelsByFamily([
      ...PLAYER_ONE_PROVIDER_LIVE_FIXTURE,
      makeModel("player-one-provider", "custom-unmapped-model", "custom-unmapped-model", { capabilities: undefined }),
      makeModel("player-one-provider", "player-one-ai", "Player One AI"),
    ]);

    expect(groups.map((g) => ({ id: g.family.id, label: g.family.label, via: g.family.router?.label }))).toEqual([
      { id: "player-one-provider/anthropic", label: "Claude", via: "Player One Provider" },
      { id: "player-one-provider/openai", label: "OpenAI", via: "Player One Provider" },
      { id: "player-one-provider/google", label: "Gemini", via: "Player One Provider" },
      { id: "player-one-provider", label: "Player One", via: undefined },
    ]);
    expect(groups.at(-1)?.models.map((m) => m.id)).toEqual(["custom-unmapped-model", "player-one-ai"]);
  });

  it("groups unmapped router rows by display-only maker alongside catalogued rows, keeping unknown ownedBy ungrouped", () => {
    const keyALive: ModelChoice[] = [
      makeModel("player-one-provider", "claude-opus-5-5", "Claude Opus 5.5", {
        canonicalRef: "anthropic/claude-opus-5-5",
      }),
      makeModel("player-one-provider", "claude-opus-4-8", "claude-opus-4-8", {
        maker: "anthropic",
        capabilities: undefined,
      }),
      makeModel("player-one-provider", "gpt-6.2-sol", "GPT-6.2 Sol", {
        canonicalRef: "openai/gpt-6.2-sol",
      }),
      makeModel("player-one-provider", "codex-auto-review", "codex-auto-review", {
        maker: "openai",
        capabilities: undefined,
      }),
      makeModel("player-one-provider", "mystery-custom", "mystery-custom", {
        capabilities: undefined,
      }),
      // Malformed maker with slash must be ignored rather than creating a broken group id.
      makeModel("player-one-provider", "malformed-maker", "malformed-maker", {
        maker: "anthropic/claude-opus-5-5",
        capabilities: undefined,
      }),
      // Key-only CLIProxyAPI shares the exact same display-only maker path.
      makeModel("cliproxy", "claude-3-7-sonnet-20250219", "claude-3-7-sonnet-20250219", {
        maker: "anthropic",
        capabilities: undefined,
      }),
      // Direct/single-service families stay unsplit even if a row carries maker.
      makeModel("google-antigravity", "claude-opus-9-high", "claude-opus-9-high", {
        maker: "anthropic",
        capabilities: undefined,
      }),
    ];

    const groups = groupModelsByFamily(keyALive);
    expect(groups.map((g) => ({ id: g.family.id, label: g.family.label, via: g.family.router?.label, ids: g.models.map((m) => m.id) }))).toEqual([
      {
        id: "google-antigravity",
        label: "Google Antigravity",
        via: undefined,
        ids: ["claude-opus-9-high"],
      },
      {
        id: "cliproxy/anthropic",
        label: "Claude",
        via: "CLIProxyAPI",
        ids: ["claude-3-7-sonnet-20250219"],
      },
      {
        id: "player-one-provider/anthropic",
        label: "Claude",
        via: "Player One Provider",
        ids: ["claude-opus-5-5", "claude-opus-4-8"],
      },
      {
        id: "player-one-provider/openai",
        label: "OpenAI",
        via: "Player One Provider",
        ids: ["gpt-6.2-sol", "codex-auto-review"],
      },
      {
        id: "player-one-provider",
        label: "Player One",
        via: undefined,
        ids: ["mystery-custom", "malformed-maker"],
      },
    ]);
  });

  it("uses the operator custom account name on the via line when set, and matches it in search rank", () => {
    const families = buildPickerFamilies({
      models: KEY_ONLY_CLIPROXY_ROWS,
      providerOrder: ["cliproxy"],
      isSubscriptionProvider: () => false,
      accountKindOf: () => "api",
      routerLabelOf: (provider) => (provider === "cliproxy" ? "Office Router" : undefined),
    });

    expect(families[0]?.via).toBe("Office Router");
    expect(providerQueryRank(families[0]!, "Office Router")).toBe(0);
    expect(providerQueryRank(families[0]!, "office")).toBe(1);
  });
});

describe("chat picker (ModelEffortPicker) with maker-grouped router rows", () => {
  it("renders maker groups with their via second line and keeps direct Anthropic and synced Antigravity separate", async () => {
    render(
      <MemoryRouter>
        <ModelEffortPicker />
      </MemoryRouter>,
    );
    await act(async () => {
      fireEvent.click(document.querySelector<HTMLButtonElement>("[data-composer-model-trigger]")!);
    });
    const dialog = await screen.findByRole("dialog", { name: "Choose a model" });

    const directAnthropic = dialog.querySelector<HTMLElement>('[data-provider="anthropic"]')!;
    const p1Claude = dialog.querySelector<HTMLElement>('[data-provider="player-one-provider/anthropic"]')!;
    const p1OpenAi = dialog.querySelector<HTMLElement>('[data-provider="player-one-provider/openai"]')!;
    const p1Google = dialog.querySelector<HTMLElement>('[data-provider="player-one-provider/google"]')!;
    const cliproxyClaude = dialog.querySelector<HTMLElement>('[data-provider="cliproxy/anthropic"]')!;
    const antigravity = dialog.querySelector<HTMLElement>('[data-provider="google-antigravity"]')!;

    expect(directAnthropic.querySelector("[data-router-group]")).toBeNull();
    expect(antigravity.querySelector("[data-router-group]")).toBeNull();
    expect(p1Claude.textContent).toContain("Claude");
    expect(p1Claude.textContent).toContain("via Player One Provider");
    expect(p1Claude.textContent).toContain("API");
    expect(p1Claude.textContent).not.toContain("Sub");
    expect(directAnthropic.textContent).toContain("Sub");
    expect(p1OpenAi.textContent).toContain("OpenAI");
    expect(p1OpenAi.textContent).toContain("via Player One Provider");
    expect(p1Google.textContent).toContain("Gemini");
    expect(p1Google.textContent).toContain("via Player One Provider");
    expect(cliproxyClaude.textContent).toContain("Claude");
    expect(cliproxyClaude.textContent).toContain("via CLIProxyAPI");

    fireEvent.click(p1Claude);
    const modelRows = [...dialog.querySelectorAll<HTMLElement>("[data-model-row]")].map((el) =>
      el.getAttribute("data-model-row"),
    );
    expect(modelRows).toEqual(["player-one-provider/claude-opus-5-5", "player-one-provider/claude-sonnet-5-5"]);
    expect(within(dialog).getByText(/Claude · via Player One Provider/)).toBeInTheDocument();
    expect(
      modelCostLine(
        makeModel("player-one-provider", "claude-opus-5-5", "Claude Opus 5.5", {
          canonicalRef: "anthropic/claude-opus-5-5",
          billing: "in_your_plan",
          cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
        }),
        "subscription",
      ),
    ).toBe("In your plan");
    expect(
      modelCostLine(
        makeModel("player-one-provider", "codex-auto-review", "codex-auto-review", {
          billing: "pay_per_use",
          cost: undefined,
        }),
        "api",
      ),
    ).toBeNull();
  });
});

describe("full-screen picker (ModelPickerModal) with maker-grouped router rows", () => {
  it("keys filter chips and sections on (provider, maker) so direct Anthropic and Player One Provider Claude never merge", () => {
    render(
      <ModelPickerModal
        models={mocks.models}
        connectedProviders={PROVIDERS}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const chips = [...document.querySelectorAll<HTMLElement>("[data-provider-filter]")].map((el) => ({
      id: el.getAttribute("data-provider-filter"),
      text: el.textContent?.trim(),
    }));
    expect(chips).toEqual([
      { id: "anthropic", text: "Claude" },
      { id: "player-one-provider/anthropic", text: "Claude · Player One Provider" },
      { id: "player-one-provider/openai", text: "OpenAI · Player One Provider" },
      { id: "player-one-provider/google", text: "Gemini · Player One Provider" },
      { id: "cliproxy/anthropic", text: "Claude · CLIProxyAPI" },
      { id: "cliproxy/openai", text: "OpenAI · CLIProxyAPI" },
      { id: "google-antigravity", text: "Google Antigravity" },
    ]);

    const p1ClaudeSection = document.querySelector<HTMLElement>('[data-model-group="player-one-provider/anthropic"]')!;
    expect(within(p1ClaudeSection).getByRole("heading", { level: 3, name: "Claude via Player One Provider" })).toBeInTheDocument();
    expect(p1ClaudeSection.querySelector("[data-router-via]")?.textContent).toBe("via Player One Provider");
    expect(document.querySelector('[data-model-group="anthropic"] [data-router-via]')).toBeNull();
    expect(document.querySelector('[data-model-group="google-antigravity"] [data-router-via]')).toBeNull();

    // Filtering to direct Anthropic shows only direct Anthropic, never Player One Provider's Claude.
    fireEvent.click(document.querySelector('[data-provider-filter="anthropic"]')!);
    expect([...document.querySelectorAll("[data-model-group]")].map((el) => el.getAttribute("data-model-group"))).toEqual([
      "anthropic",
    ]);

    // Filtering to Player One Provider's Claude shows only Player One Provider's Claude rows.
    fireEvent.click(document.querySelector('[data-provider-filter="player-one-provider/anthropic"]')!);
    expect([...document.querySelectorAll("[data-model-group]")].map((el) => el.getAttribute("data-model-group"))).toEqual([
      "player-one-provider/anthropic",
    ]);
    const p1Buttons = [...document.querySelectorAll("button[aria-pressed]")].map((b) => b.getAttribute("aria-label"));
    expect(p1Buttons).toEqual(["Use Claude Opus 5.5", "Use Claude Sonnet 5.5"]);
  });

  it("folds unmapped maker-grouped rows behind More models in both pickers and leaves no ungrouped Player One group", async () => {
    const keyAModels: ModelChoice[] = [
      makeModel("player-one-provider", "claude-opus-5-5", "Claude Opus 5.5", {
        canonicalRef: "anthropic/claude-opus-5-5",
      }),
      makeModel("player-one-provider", "claude-opus-4-8", "claude-opus-4-8", {
        maker: "anthropic",
        capabilities: undefined,
        releasedAt: undefined,
      }),
      makeModel("player-one-provider", "claude-3-7-sonnet-20250219", "claude-3-7-sonnet-20250219", {
        maker: "anthropic",
        capabilities: undefined,
        releasedAt: undefined,
      }),
      makeModel("player-one-provider", "gpt-6.2-sol", "GPT-6.2 Sol", {
        canonicalRef: "openai/gpt-6.2-sol",
      }),
      makeModel("player-one-provider", "codex-auto-review", "codex-auto-review", {
        maker: "openai",
        capabilities: undefined,
        releasedAt: undefined,
      }),
    ];
    mocks.models = keyAModels;
    mocks.providers = [
      { id: "player-one-provider:default", provider: "player-one-provider", source: "profile", type: "api_key", accountKind: "api" },
    ];
    mocks.providerOrder = ["player-one-provider"];

    // Full-screen picker: only Claude and OpenAI via Player One Provider, each folding unmapped rows behind More models.
    const modal = render(
      <ModelPickerModal
        models={keyAModels}
        connectedProviders={mocks.providers}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect([...document.querySelectorAll("[data-model-group]")].map((el) => el.getAttribute("data-model-group"))).toEqual([
      "player-one-provider/anthropic",
      "player-one-provider/openai",
    ]);
    const claudeSection = document.querySelector<HTMLElement>('[data-model-group="player-one-provider/anthropic"]')!;
    const moreBtn = within(claudeSection).getByRole("button", { name: "More models (2)" });
    expect(moreBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(moreBtn);
    expect(within(claudeSection).getByRole("button", { name: "Use Claude Opus 4.8" })).toBeInTheDocument();
    modal.unmount();

    // Chat picker: same two maker groups, closed More models (2) fold under Claude via Player One Provider.
    render(
      <MemoryRouter>
        <ModelEffortPicker />
      </MemoryRouter>,
    );
    await act(async () => {
      fireEvent.click(document.querySelector<HTMLButtonElement>("[data-composer-model-trigger]")!);
    });
    const dialog = await screen.findByRole("dialog", { name: "Choose a model" });
    expect([...dialog.querySelectorAll<HTMLElement>("[data-provider]")].map((el) => el.getAttribute("data-provider"))).toEqual([
      "player-one-provider/anthropic",
      "player-one-provider/openai",
    ]);
    fireEvent.click(dialog.querySelector<HTMLElement>('[data-provider="player-one-provider/anthropic"]')!);
    const chatMore = within(dialog).getByRole("button", { name: /More models.*2/i });
    expect(chatMore).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(chatMore);
    expect(dialog.querySelector('[data-model-row="player-one-provider/claude-opus-4-8"]')).not.toBeNull();
  });
});

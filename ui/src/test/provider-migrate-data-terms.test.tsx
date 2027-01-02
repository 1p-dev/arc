/** @vitest-environment jsdom */

/**
 * Migrate on the Accounts page puts a provider into use through the UI, so it
 * asks the data terms question as every connect does (operator, 2026-09-24:
 * "the data privacy notice we have - that should be standard"). The key moves
 * from the environment into the store, where it is used and managed, and the
 * Migrate action waits for the tick. The tick is kept under the id of the
 * provider's API-key card, so one answer covers the card and Migrate alike.
 *
 * The connect paths are guarded in provider-data-terms.test.tsx; this file is
 * the same guard for the Accounts page's own path.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiKeyDataTermsId } from "@/components/setup/provider-defs";
import { PROVIDER_DATA_TERMS_STORAGE_KEY, providerDataTermsId, setProviderDataTermsConfirmed } from "@/lib/provider-data-terms";
import { fixtureModel } from "@/test/helpers/models";

type EnvRow = { envVar: string; provider: string; canonicalProvider: string };

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    rows: [] as Array<{ envVar: string; provider: string; canonicalProvider: string }>,
    // ONE object for the whole file: the page's effects depend on the gateway,
    // and a new one on every render re-runs them for ever.
    gateway: { status: "connected", request, on: () => () => {} },
    cooldowns: {},
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: [] })),
      setTable: vi.fn(async () => undefined),
    },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/routing", () => ({
  useRoutingApi: () => state.routing,
}));
vi.mock("@/gateway/providerUsage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/providerUsage")>()),
  invalidateProviderUsage: vi.fn(),
  clearAccountCooldown: vi.fn(async () => undefined),
}));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderCooldowns: () => state.cooldowns,
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: [] }, loading: false }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: ({ name }: { name: string }) => <span>{name} logo</span> }));
vi.mock("@/components/ProviderDetailModal", async () => {
  const { AccountActionBar } = await import("@/components/provider-detail/AccountActionBar");
  return {
    ProviderDetailModal: ({ actions }: { actions?: Parameters<typeof AccountActionBar>[0]["actions"] }) =>
      actions ? <div data-test-modal><AccountActionBar actions={actions} /></div> : null,
  };
});
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true }));

import { ProvidersSection } from "@/components/settings/ProvidersSection";
import { setupIdForProvider } from "@/components/setup/provider-defs";

/** The five environment keys the runtime can migrate, as onboard.status reports them. */
const ENV_ROWS: EnvRow[] = [
  { envVar: "ANTHROPIC_API_KEY", provider: "anthropic", canonicalProvider: "anthropic" },
  { envVar: "OPENAI_API_KEY", provider: "openai", canonicalProvider: "openai" },
  { envVar: "OPENROUTER_API_KEY", provider: "openrouter", canonicalProvider: "openrouter" },
  { envVar: "GEMINI_API_KEY", provider: "gemini", canonicalProvider: "google" },
  { envVar: "XAI_API_KEY", provider: "xai", canonicalProvider: "xai" },
];
/** A provider with no hand-written card: a generic catalogue card's id is its own. */
const GENERIC = fixtureModel("plan-default").provider;
const GENERIC_ROW: EnvRow = { envVar: "FIXTURE_PLAN_KEY", provider: GENERIC, canonicalProvider: GENERIC };

function onboardRow(row: EnvRow) {
  return {
    id: `env:${row.envVar}`,
    provider: row.provider,
    canonicalProvider: row.canonicalProvider,
    source: "env",
    preview: "key-...abcd",
    envSource: "config",
    migratable: true,
  };
}

beforeEach(() => {
  window.localStorage.clear();
  state.rows = [ENV_ROWS[1]];
  state.request.mockReset();
  state.request.mockImplementation(async (method: string) => {
    if (method === "onboard.status") return { ok: true, payload: { providers: state.rows.map(onboardRow) } };
    if (method === "config.get") return { ok: true, payload: { config: {} } };
    if (method === "providers.migrateFromEnv") return { ok: true, payload: {} };
    return { ok: true, payload: {} };
  });
});

afterEach(cleanup);

const migrateCalls = () => state.request.mock.calls.filter(([method]) => method === "providers.migrateFromEnv");

async function pressMigrate(): Promise<HTMLElement> {
  render(<ProvidersSection />);
  fireEvent.click(await screen.findByRole("button", { name: /: details$/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Migrate" }));
  return screen.findByRole("dialog");
}

describe("Migrate asks the data terms question before a key goes into use", () => {
  it("names the provider, sends nothing and holds Migrate until the tick, then migrates", async () => {
    const dialog = await pressMigrate();

    const box = within(dialog).getByRole("checkbox") as HTMLInputElement;
    expect(box).toHaveAccessibleName(/OpenAI handles my data under its own terms, not Player One's/);
    expect(box.checked).toBe(false);
    const migrate = within(dialog).getByRole("button", { name: "Migrate" });
    expect(migrate).toBeDisabled();
    expect(migrateCalls()).toEqual([]);

    fireEvent.click(box);
    expect(migrate).toBeEnabled();
    const stored = JSON.parse(window.localStorage.getItem(PROVIDER_DATA_TERMS_STORAGE_KEY) ?? "{}");
    // Under the provider's API-key card, as that card's own connect keeps it.
    expect(Object.keys(stored)).toEqual(["openai-api:api_key"]);

    fireEvent.click(migrate);
    await waitFor(() => expect(migrateCalls()).toEqual([["providers.migrateFromEnv", { provider: "openai" }]]));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("takes a tick already given on the provider's API-key card, and still shows the box", async () => {
    setProviderDataTermsConfirmed(providerDataTermsId("openai-api", "api_key"), true);
    const dialog = await pressMigrate();

    expect((within(dialog).getByRole("checkbox") as HTMLInputElement).checked).toBe(true);
    expect(within(dialog).getByRole("button", { name: "Migrate" })).toBeEnabled();
  });

  it("names the company, not the product label, when migrating an Anthropic key", async () => {
    state.rows = [ENV_ROWS[0]];
    const dialog = await pressMigrate();

    const box = within(dialog).getByRole("checkbox") as HTMLInputElement;
    expect(box).toHaveAccessibleName(/Anthropic handles my data under its own terms, not Player One's/);
    expect(box).toHaveAccessibleDescription(/is processed by Anthropic\./);
    fireEvent.click(box);
    const stored = JSON.parse(window.localStorage.getItem(PROVIDER_DATA_TERMS_STORAGE_KEY) ?? "{}");
    expect(Object.keys(stored)).toEqual(["anthropic-api:api_key"]);
  });

  it("migrates nothing when cancelled", async () => {
    const dialog = await pressMigrate();
    fireEvent.click(within(dialog).getByRole("checkbox"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(migrateCalls()).toEqual([]);
  });
});

describe("no Migrate on the Accounts page skips the data terms box", () => {
  it("holds for every environment key the runtime migrates, and for a provider with no hand-written card", async () => {
    for (const row of [...ENV_ROWS, GENERIC_ROW]) {
      window.localStorage.clear();
      state.request.mockClear();
      state.rows = [row];
      const dialog = await pressMigrate();

      const box = within(dialog).queryByRole("checkbox") as HTMLInputElement | null;
      expect(box, `${row.envVar}: Migrate with no data terms box`).not.toBeNull();
      expect(box?.checked, `${row.envVar}: the box arrived ticked on a clean browser`).toBe(false);
      const migrate = within(dialog).getByRole("button", { name: "Migrate" });
      expect(migrate, `${row.envVar}: Migrate is live before the tick`).toBeDisabled();
      fireEvent.click(migrate);
      expect(migrateCalls(), `${row.envVar}: a key migrated before the tick`).toEqual([]);

      fireEvent.click(box as HTMLInputElement);
      const stored = Object.keys(JSON.parse(window.localStorage.getItem(PROVIDER_DATA_TERMS_STORAGE_KEY) ?? "{}"));
      expect(stored, `${row.envVar}: kept under another id than its API-key card's`).toEqual([
        apiKeyDataTermsId(row.canonicalProvider),
      ]);
      fireEvent.click(migrate);
      await waitFor(() =>
        expect(migrateCalls()).toEqual([["providers.migrateFromEnv", { provider: row.canonicalProvider }]]),
      );
      cleanup();
    }
  });

  it("keeps each migratable provider's tick under its API-key card's id", () => {
    expect(ENV_ROWS.map((row) => apiKeyDataTermsId(row.canonicalProvider))).toEqual([
      "anthropic-api:api_key",
      "openai-api:api_key",
      "openrouter:api_key",
      "google-api:api_key",
      "xai-api:api_key",
    ]);
    // A generic card's id is its provider's, so its tick is `<provider id>:api_key`.
    expect(apiKeyDataTermsId(GENERIC)).toBe(`${GENERIC}:api_key`);
  });
});

describe("reopening an account's setup card", () => {
  it("opens a generic provider's card, and Z.AI's, under the provider's own id", () => {
    expect(setupIdForProvider({ provider: GENERIC, type: "api_key" })).toBe(GENERIC);
    expect(setupIdForProvider({ provider: "zai", type: "api_key" })).toBe("zai");
    // The table still answers for the providers whose card id differs.
    expect(setupIdForProvider({ provider: "anthropic", type: "oauth" })).toBe("claude-code");
    expect(setupIdForProvider({ provider: "xai", type: "api_key" })).toBe("xai-api");
    expect(setupIdForProvider({ provider: "xai", type: "oauth" })).toBe("xai");
  });
});

/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MEANING_INDEX_STILL_USES, MEANING_INDEX_STILL_USES_PROVIDER } from "@/components/routing-list/copy";
import { USED_FOR_WORDS } from "@/components/settings/used-for/usedForWords";
import type { UsedForRow } from "@/gateway/accountUsedFor";
import type { PurposeListRow, PurposeLists } from "@/gateway/modelPurposesApi";
import { kindLists, listRow } from "@/test/helpers/model-purposes";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}), onStatus: vi.fn(() => () => {}) },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: ["google", "openai"], rules: [], lists: [] })),
      setTable: vi.fn(async () => undefined),
    },
    toast: { success: vi.fn(), error: vi.fn() },
  };
});

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => state.routing }));
vi.mock("@/gateway/providerUsage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/providerUsage")>()),
  invalidateProviderUsage: vi.fn(),
  clearAccountCooldown: vi.fn(async () => undefined),
}));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderCooldowns: () => ({}),
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: [] }, loading: false }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/setup/ProviderSetupScreen", () => ({ ProviderSetupScreen: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ProviderDetailModal", async () => {
  const { UsedForSection } = await import("@/components/provider-detail/UsedForSection");
  return {
    ProviderDetailModal: (props: { profileId?: string; usedFor?: Parameters<typeof UsedForSection>[0] }) => (
      <div data-test-modal={props.profileId}>{props.usedFor ? <UsedForSection {...props.usedFor} /> : null}</div>
    ),
  };
});
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

import { ConnectedProviderDetailModal } from "@/components/provider-detail/ConnectedProviderDetailModal";
import { PlanUsesPanel } from "@/components/provider-detail/PlanUsesPanel";
import { ProvidersSection } from "@/components/settings/ProvidersSection";

const GOOGLE = { id: "google:default", provider: "google", source: "profile", type: "api_key", routable: true };
const OPENAI = { id: "openai:default", provider: "openai", source: "profile", type: "api_key", routable: true };

const INDEX_ROW: PurposeListRow = listRow({
  key: "gemini/gemini-embedding-001",
  provider: "google",
  settingId: "gemini",
  id: "gemini-embedding-001",
  name: "Gemini Embedding",
  billing: "pay_per_use",
  decidedBy: "blocked",
  meaningIndex: true,
});

let embeddingLists: PurposeLists = kindLists([], [INDEX_ROW]);
let includeChatRow = true;

function wireEmbedding(modelsOff = true): UsedForRow {
  return {
    kind: "embedding",
    place: "routable",
    routable: true,
    phrase: "pay_per_use",
    canBill: true,
    ...(modelsOff ? { modelsOff: true as const } : {}),
  };
}

function clearStorage() {
  try {
    window.localStorage?.clear?.();
  } catch {
    // Node 26 jsdom without --localstorage-file leaves localStorage unavailable.
  }
}

beforeEach(() => {
  clearStorage();
  embeddingLists = kindLists([], [INDEX_ROW]);
  includeChatRow = true;
  state.request.mockReset().mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "onboard.status") return { ok: true, payload: { providers: [GOOGLE, OPENAI] } };
    if (method === "config.get") return { ok: true, payload: { config: {} } };
    if (method === "providers.usedFor") {
      return {
        ok: true,
        payload: {
          ok: true,
          profileId: params.profileId,
          stepOpen: false,
          rows: [
            ...(includeChatRow
              ? [{ kind: "chat", place: "routable", routable: true, phrase: "pay_per_use", canBill: true }]
              : []),
            wireEmbedding(true),
          ],
        },
      };
    }
    if (method === "models.purposes") {
      return {
        ok: true,
        payload: {
          revision: 1,
          purposes: { embedding: { providers: [], lists: embeddingLists } },
          pdfReading: { lists: kindLists([], []) },
        },
      };
    }
    return { ok: true, payload: {} };
  });
});

afterEach(cleanup);

async function openRowWindow(profileId: string) {
  const row = document.querySelector(`[data-routing-row="${profileId}"]`) as HTMLElement;
  fireEvent.click(within(row).getByRole("button", { name: /: details$/ }));
  return waitFor(() => {
    const section = document.querySelector<HTMLElement>(`[data-used-for="${profileId}"]`);
    if (!section) throw new Error(`modal for ${profileId} not open`);
    return section;
  });
}

describe("Accounts page and account windows with an active billing meaning-index model below the line", () => {
  it("counts and names the index use in the warning, omits Memory search from Nothing is used automatically, and shows the provider note only on its window", async () => {
    render(<ProvidersSection />);
    await waitFor(() => expect(document.querySelectorAll("[data-routing-row]").length).toBe(2));
    await waitFor(() => expect(screen.getByText("3 uses can add to a bill")).toBeTruthy());
    expect(document.querySelector("[data-quiet-kinds]")?.textContent ?? "").not.toContain("Memory search");

    fireEvent.click(document.querySelector("[data-bill-line-toggle]") as HTMLElement);
    const billLine = document.querySelector("[data-bill-line='bills']") as HTMLElement;
    expect(billLine.textContent).toContain("Chat and Memory search, on Google.");
    expect(billLine.textContent).toContain("Chat, on OpenAI.");

    const googleWindow = await openRowWindow("google:default");
    expect(within(googleWindow).getByText(MEANING_INDEX_STILL_USES_PROVIDER)).toBeTruthy();
    expect(within(googleWindow).queryByText(MEANING_INDEX_STILL_USES)).toBeNull();
    expect(within(googleWindow).queryByText(USED_FOR_WORDS.modelsOff)).toBeNull();

    const openaiWindow = await openRowWindow("openai:default");
    expect(within(openaiWindow).getByText(USED_FOR_WORDS.modelsOff)).toBeTruthy();
    expect(within(openaiWindow).queryByText(MEANING_INDEX_STILL_USES_PROVIDER)).toBeNull();
  });

  it("counts Memory search as 1 use when it is the only billing use on the Accounts page, and drops it when the index cannot bill", async () => {
    includeChatRow = false;
    render(<ProvidersSection />);
    await waitFor(() => expect(screen.getByText("1 use can add to a bill")).toBeTruthy());
    fireEvent.click(document.querySelector("[data-bill-line-toggle]") as HTMLElement);
    const billLine = document.querySelector("[data-bill-line='bills']") as HTMLElement;
    expect(billLine.textContent).toContain("Memory search, on Google.");
    expect(billLine.textContent).not.toContain("OpenAI");

    cleanup();
    clearStorage();
    embeddingLists = kindLists([], [{ ...INDEX_ROW, billing: "free" }]);
    render(<ProvidersSection />);
    await waitFor(() => expect(document.querySelectorAll("[data-routing-row]").length).toBe(2));
    await waitFor(() => expect(document.querySelector("[data-quiet-kinds]")?.textContent).toContain("Memory search"));
    expect(document.querySelector("[data-bill-line='bills']")).toBeNull();
  });

  it("keeps Memory search out of the warning count, in Nothing is used automatically, and with modelsOff when the index row is held by its account", async () => {
    embeddingLists = kindLists([], [{ ...INDEX_ROW, decidedBy: "account" }]);
    render(<ProvidersSection />);
    await waitFor(() => expect(document.querySelectorAll("[data-routing-row]").length).toBe(2));
    await waitFor(() => expect(document.querySelector("[data-quiet-kinds]")?.textContent).toContain("Memory search"));
    expect(screen.getByText("2 uses can add to a bill")).toBeTruthy();
    fireEvent.click(document.querySelector("[data-bill-line-toggle]") as HTMLElement);
    const billLine = document.querySelector("[data-bill-line='bills']") as HTMLElement;
    expect(within(billLine).getByText("Chat, on Google.")).toBeTruthy();
    expect(within(billLine).queryByText(/Memory search, on Google/)).toBeNull();

    const googleWindow = await openRowWindow("google:default");
    expect(within(googleWindow).getByText(USED_FOR_WORDS.modelsOff)).toBeTruthy();
    expect(within(googleWindow).queryByText(MEANING_INDEX_STILL_USES_PROVIDER)).toBeNull();
  });

  it("shows the provider note when opening the account window from ConnectedProviderDetailModal", async () => {
    render(<ConnectedProviderDetailModal open onOpenChange={() => {}} providerId="google" profileId="google:default" title="Gemini" />);
    await waitFor(() => expect(screen.getByText(MEANING_INDEX_STILL_USES_PROVIDER)).toBeTruthy());
    expect(screen.queryByText(MEANING_INDEX_STILL_USES)).toBeNull();
    expect(screen.queryByText(USED_FOR_WORDS.modelsOff)).toBeNull();
  });

  it("keeps the provider note in PlanUsesPanel when correcting a plan answer", () => {
    render(
      <PlanUsesPanel
        answer={{
          profileId: "google:default",
          stepOpen: false,
          rows: [wireEmbedding(true)],
          planAnswer: {
            onPlan: false,
            answered: true,
            on: "in_your_plan",
            off: "pay_per_use",
            coveredBy: {},
          },
        }}
        onNow={["embedding"]}
        accountName="Gemini"
        providerName="Gemini"
        nameOf={() => undefined}
        meaningIndexUsesEmbedding
      />,
    );
    expect(screen.getByText(MEANING_INDEX_STILL_USES_PROVIDER)).toBeTruthy();
    expect(screen.queryByText(MEANING_INDEX_STILL_USES)).toBeNull();
    expect(screen.queryByText(USED_FOR_WORDS.modelsOff)).toBeNull();
  });
});

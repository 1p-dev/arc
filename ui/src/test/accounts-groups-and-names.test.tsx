/** @vitest-environment jsdom */

/**
 * The Accounts & Pools page names every account cleanly and shows one flat,
 * draggable priority list with zero forced provider/router groups.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    providerOrder: [] as string[],
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: [] as string[] })),
      setTable: vi.fn(async () => undefined),
    },
  };
});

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
    ProviderDetailModal: (props: {
      profileId?: string;
      usedFor?: Parameters<typeof UsedForSection>[0];
    }) => (
      <div data-test-modal={props.profileId}>
        {props.usedFor ? <UsedForSection {...props.usedFor} /> : null}
      </div>
    ),
  };
});
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { ProvidersSection } from "@/components/settings/ProvidersSection";

type Row = Record<string, unknown>;

const oauth = (id: string, provider: string, extra: Row = {}): Row => ({
  id,
  provider,
  source: "profile",
  type: "oauth",
  accountKind: "subscription",
  ...extra,
});
const key = (id: string, provider: string, extra: Row = {}): Row => ({
  id,
  provider,
  source: "profile",
  type: "api_key",
  accountKind: "api",
  ...extra,
});
const account = (provider: string, extra: Row): Row => ({ provider, profileSource: "oauth", fetchedAt: 1, ...extra });

const usedRow = (kind: string, routable: boolean, phrase = "in_your_plan") => ({
  kind,
  place: routable ? "routable" : "not_routable",
  routable,
  phrase,
  canBill: phrase === "pay_per_use" || phrase === "plan_can_cost_extra",
});
const PLAN_USES = [usedRow("chat", true), usedRow("image-description", true), usedRow("pdf-reading", true)];

function serve(providers: Row[], providerOrder: string[] = [], usedFor: Record<string, Row[]> = {}) {
  state.routing.getTable.mockResolvedValue({ providerOrder });
  state.request.mockReset();
  state.request.mockImplementation(async (method: string, ...arguments_: unknown[]) => {
    if (method === "onboard.status") return { ok: true, payload: { providers } };
    if (method === "config.get") return { ok: true, payload: { config: {} } };
    if (method === "routing.flagships") return { ok: true, payload: { flagships: {} } };
    if (method === "providers.usedFor") {
      const params = (arguments_ as unknown[])[0] as { profileId: string } | undefined;
      const rows = usedFor[params?.profileId ?? ""];
      return rows
        ? { ok: true, payload: { ok: true, profileId: params?.profileId, stepOpen: false, rows } }
        : { ok: false, error: { message: "unknown" } };
    }
    if (method === "pools.list") {
      return { ok: false, error: { message: "unknown method: pools.list" } };
    }
    return { ok: true, payload: {} };
  });
}

const rows = () => [...document.querySelectorAll<HTMLElement>("[data-routing-row]")];
const rowOf = (id: string) => document.querySelector<HTMLElement>(`[data-routing-row="${id}"]`)!;
const headers = () => [...document.querySelectorAll<HTMLElement>("[data-account-group]")];
const titleOf = (id: string) => rowOf(id).querySelector("p")?.textContent;
const secondLine = (id: string) => rowOf(id).querySelector("p.text-xs")?.textContent ?? "";

beforeEach(() => {
  state.routing.getTable.mockClear();
  state.routing.setTable.mockClear();
});

describe("what an account is called", () => {
  it("is the connection's name when it has one, whatever else it holds", async () => {
    serve([oauth("anthropic:a", "anthropic", { customName: "Work", account: account("anthropic", { email: "ada@example.com", planLabel: "Claude Pro" }) })]);
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(titleOf("anthropic:a")).toBe("Work");
  });

  it("is the email, in full, when there is no name", async () => {
    serve([oauth("anthropic:a", "anthropic", { account: account("anthropic", { email: "ada@example.com", planLabel: "Claude Pro" }) })]);
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(titleOf("anthropic:a")).toBe("ada@example.com");
  });

  it("is the provider's name when there is neither, as an API key reads", async () => {
    serve([key("openai:default", "openai"), key("xai:default", "xai")]);
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(titleOf("openai:default")).toBe("OpenAI");
    expect(titleOf("xai:default")).toBe("xAI");
  });

  it("keeps the email off the second line and shows concise service + Direct + plan tag", async () => {
    serve([oauth("anthropic:a", "anthropic", { account: account("anthropic", { email: "ada@example.com", planLabel: "Claude Pro" }) })]);
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(1));
    const line = secondLine("anthropic:a");
    expect(line).not.toContain("ada@");
    expect(line).toContain("Direct");
    expect(line).toContain("Claude Pro");
    expect(rowOf("anthropic:a").querySelector("[data-account-kind]")?.textContent).toBe("Subscription");
  });
});

describe("renaming belongs to the account window, not the row", () => {
  it("renders a plain row name with no inline hover-pencil rename control", async () => {
    serve([oauth("anthropic:a", "anthropic", { customName: "Work" })]);
    render(<ProvidersSection />);
    await waitFor(() => expect(titleOf("anthropic:a")).toBe("Work"));
    expect(rowOf("anthropic:a").querySelector("[data-rename-account]")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Connection name" })).toBeNull();
  });
});

describe("flat draggable accounts without forced provider groups", () => {
  it("renders every account as an independent flat row with zero forced group headers or group links", async () => {
    serve([oauth("anthropic:a", "anthropic"), oauth("anthropic:b", "anthropic"), oauth("anthropic:c", "anthropic")]);
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(headers()).toHaveLength(0);
    expect(document.querySelector("[data-group-link]")).toBeNull();
    expect(document.querySelector("[data-group-card]")).toBeNull();
    for (const row of rows()) {
      expect(row.querySelector("[data-account-kind]")?.textContent).toBe("Subscription");
    }
  });

  it("allows moving a row one slot at a time between accounts of another provider without group snapping", async () => {
    serve(
      [
        oauth("openai-codex:sent", "openai-codex", { customName: "SENT" }),
        oauth("anthropic:a", "anthropic", { customName: "Claude A" }),
        oauth("anthropic:b", "anthropic", { customName: "Claude B" }),
      ],
      ["openai-codex", "anthropic"],
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(rows().map((row) => row.getAttribute("data-routing-row"))).toEqual([
      "openai-codex:sent",
      "anthropic:a",
      "anthropic:b",
    ]);
    fireEvent.keyDown(screen.getByRole("button", { name: "Reorder SENT, or press for options" }), { key: "ArrowDown", altKey: true });
    await waitFor(() =>
      expect(rows().map((row) => row.getAttribute("data-routing-row"))).toEqual([
        "anthropic:a",
        "openai-codex:sent",
        "anthropic:b",
      ]),
    );
  });
});

describe("Used for lives in the account window, not inline on rows", () => {
  const claudeThree = () => [oauth("anthropic:a", "anthropic"), oauth("anthropic:b", "anthropic"), oauth("anthropic:c", "anthropic")];

  it("keeps rows slim with no inline Used for footer until opened", async () => {
    serve(claudeThree(), [], { "anthropic:a": PLAN_USES, "anthropic:b": PLAN_USES, "anthropic:c": PLAN_USES });
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(document.querySelector("[data-used-for]")).toBeNull();
    fireEvent.click(rowOf("anthropic:b").querySelector('[role="button"][aria-label$=": details"]')!);
    await waitFor(() => expect(document.querySelector('[data-used-for="anthropic:b"]')).not.toBeNull());
    const switches = document.querySelectorAll('[data-used-for="anthropic:b"] [role="switch"]');
    expect(switches.length).toBeGreaterThan(0);
    expect(switches[0].getAttribute("aria-label")).toContain("Claude");
  });
});

describe("Billing chip on every flat account row", () => {
  const PER_USE = [usedRow("chat", false, "pay_per_use"), usedRow("embedding", true, "pay_per_use")];
  const kindTag = (id: string) => rowOf(id).querySelector("[data-account-kind]");

  it("shows uniform billing chips (Pay per use / In your plan) from the runtime's Used for answer", async () => {
    serve(
      [key("xai:default", "xai"), oauth("anthropic:a", "anthropic", { customName: "Work" })],
      ["xai", "anthropic"],
      { "xai:default": PER_USE, "anthropic:a": PLAN_USES },
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(2));
    await waitFor(() => expect(rowOf("xai:default").querySelector("[data-billing]")).not.toBeNull());
    expect(rowOf("xai:default").querySelector("[data-billing]")?.textContent).toBe("Pay per use");
    expect(kindTag("xai:default")?.textContent).toBe("API");

    expect(rowOf("anthropic:a").querySelector("[data-billing]")?.textContent).toBe("In your plan");
    expect(kindTag("anthropic:a")?.textContent).toBe("Subscription");
  });

  it("prefers Pay per use over Plan, can cost extra and In your plan on a mixed-phrase account", async () => {
    serve(
      [oauth("mixed:a", "anthropic", { customName: "Mixed Extra" }), oauth("mixed:b", "openai", { customName: "Mixed PerUse" })],
      ["anthropic", "openai"],
      {
        "mixed:a": [usedRow("chat", true, "in_your_plan"), usedRow("web-search", true, "plan_can_cost_extra")],
        "mixed:b": [usedRow("chat", true, "plan_can_cost_extra"), usedRow("embedding", true, "pay_per_use")],
      },
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(2));
    await waitFor(() => expect(rowOf("mixed:a").querySelector("[data-billing]")).not.toBeNull());
    expect(rowOf("mixed:a").querySelector("[data-billing]")?.getAttribute("data-billing")).toBe("plan_can_cost_extra");
    expect(rowOf("mixed:b").querySelector("[data-billing]")?.getAttribute("data-billing")).toBe("pay_per_use");
  });
});

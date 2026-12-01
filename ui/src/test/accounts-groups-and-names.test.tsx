/** @vitest-environment jsdom */

/**
 * The Accounts page names an account one way and groups accounts by type.
 *
 * Name (Frank, 2026-11-14): the operator's name for the connection, else the
 * account's email, else the provider's name. The second line drops the email and
 * keeps the plan. The name is renamed where it stands, through the same call as
 * the account window's title.
 *
 * Groups: accounts of the same TYPE (provider and kind) that sit next to each
 * other, two or more, make a group with a header naming the type and carrying the
 * kind once. An account alone in its type has no header and is not drawn inside a
 * group. "xAI subscription" beside "xAI API" is two rows, not xAI's group.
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
    return { ok: true, payload: {} };
  });
}

const rows = () => [...document.querySelectorAll<HTMLElement>("[data-routing-row]")];
const rowOf = (id: string) => document.querySelector<HTMLElement>(`[data-routing-row="${id}"]`)!;
const headers = () => [...document.querySelectorAll<HTMLElement>("[data-account-group]")];
const titleOf = (id: string) => rowOf(id).querySelector("p")?.textContent;
/** The row's second line: the account line under the name. */
const secondLine = (id: string) => rowOf(id).querySelector("p.text-xs")?.textContent ?? "";

beforeEach(() => {
  state.routing.getTable.mockClear();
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

  it("keeps the email off the second line, which holds the plan and the kind", async () => {
    serve([oauth("anthropic:a", "anthropic", { account: account("anthropic", { email: "ada@example.com", planLabel: "Claude Pro" }) })]);
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(1));
    const line = secondLine("anthropic:a");
    expect(line).not.toContain("ada@");
    expect(line).not.toContain("**");
    expect(line).toContain("Claude Pro");
    expect(rowOf("anthropic:a").querySelector("[data-account-kind]")?.textContent).toBe("Subscription");
  });

  it("names the provider on a lone row's second line when the title is not the provider", async () => {
    serve([oauth("xai:me", "xai", { customName: "ME", account: account("xai", { planLabel: "SuperGrok" }) })]);
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(secondLine("xai:me")).toContain("xAI");
    expect(secondLine("xai:me")).toContain("SuperGrok");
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

describe("groups of accounts", () => {
  it("gives a type with two accounts one header that carries the kind, and none of its rows repeat it", async () => {
    serve([oauth("anthropic:a", "anthropic"), oauth("anthropic:b", "anthropic"), oauth("anthropic:c", "anthropic")]);
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(headers()).toHaveLength(1);
    expect(headers()[0].textContent).toContain("Claude");
    expect(headers()[0].querySelector("[data-account-kind]")?.textContent).toBe("Subscription");
    for (const row of rows()) {
      const own = [...row.querySelectorAll("[data-account-kind]")].filter((tag) => !tag.closest("[data-group-header]"));
      expect(own).toHaveLength(0);
    }
    // The header is the first row's band, and the dotted link is under it, between the rows.
    expect(rowOf("anthropic:a").contains(headers()[0])).toBe(true);
    expect(rowOf("anthropic:a").querySelector("[data-group-link]")).toBeNull();
    expect(rowOf("anthropic:b").querySelector("[data-group-link]")).not.toBeNull();
    expect(rowOf("anthropic:c").querySelector("[data-group-link]")).not.toBeNull();
    expect(rowOf("anthropic:b").querySelector("[data-group-link]")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("gives a lone account no header and does not draw it inside the group above", async () => {
    // A single ChatGPT account between two multi-account types.
    serve([
      oauth("anthropic:a", "anthropic"),
      oauth("anthropic:b", "anthropic"),
      oauth("openai-codex:sent", "openai-codex", { customName: "SENT" }),
      key("openai:g1", "openai"),
      key("openai:g2", "openai"),
    ], ["anthropic", "openai-codex", "openai"]);
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(5));
    expect(headers().map((header) => header.getAttribute("data-account-group"))).toEqual(["anthropic", "openai"]);
    const lone = rowOf("openai-codex:sent");
    expect(lone.querySelector("[data-account-group]")).toBeNull();
    expect(lone.querySelector("[data-group-link]")).toBeNull();
    // It carries its own provider and kind, since no header says them for it.
    expect(lone.querySelector("[data-account-kind]")?.textContent).toBe("Subscription");
    expect(secondLine("openai-codex:sent")).toContain("ChatGPT");
    // Neither group's header sits on it, and the next group starts fresh below it.
    expect(rowOf("openai:g1").contains(headers()[1])).toBe(true);
    expect(rowOf("openai:g1").querySelector("[data-group-link]")).toBeNull();
    // Each linked group sits in its own bounded card separate from standalone rows between them.
    const cards = [...document.querySelectorAll<HTMLElement>("[data-group-card]")];
    expect(cards.map((c) => c.getAttribute("data-group-card"))).toEqual(["group", "standalone", "group"]);
  });

  it("keeps xAI's subscription and API key as two rows of their own, not xAI's group", async () => {
    serve([
      oauth("xai:me", "xai", { customName: "ME", account: account("xai", { planLabel: "SuperGrok" }) }),
      key("xai:default", "xai"),
    ]);
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(headers()).toHaveLength(0);
    expect(document.querySelector("[data-group-link]")).toBeNull();
    expect(rowOf("xai:me").querySelector("[data-account-kind]")?.textContent).toBe("Subscription");
    expect(rowOf("xai:default").querySelector("[data-account-kind]")?.textContent).toBe("API");
    expect(titleOf("xai:default")).toBe("xAI");
  });

  it("never re-sorts the order to make a group: two of a type with another between them are not grouped", async () => {
    serve(
      [oauth("anthropic:a", "anthropic"), key("anthropic:k", "anthropic"), oauth("anthropic:b", "anthropic")],
      ["anthropic"],
    );
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [oauth("anthropic:a", "anthropic"), key("anthropic:k", "anthropic"), oauth("anthropic:b", "anthropic")],
            accountOrder: { anthropic: ["anthropic:a", "anthropic:k", "anthropic:b"] },
          },
        };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      return { ok: true, payload: {} };
    });
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(rows().map((row) => row.getAttribute("data-routing-row"))).toEqual(["anthropic:a", "anthropic:k", "anthropic:b"]);
    expect(headers()).toHaveLength(0);
    expect(document.querySelector("[data-group-link]")).toBeNull();
  });
});

describe("Used for lives in the account window, not inline on rows", () => {
  const claudeThree = () => [oauth("anthropic:a", "anthropic"), oauth("anthropic:b", "anthropic"), oauth("anthropic:c", "anthropic")];

  it("keeps group and standalone rows slim with no inline Used for footer until opened", async () => {
    serve(claudeThree(), [], { "anthropic:a": PLAN_USES, "anthropic:b": PLAN_USES, "anthropic:c": PLAN_USES });
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(document.querySelector("[data-group-used-for]")).toBeNull();
    expect(document.querySelector("[data-used-for]")).toBeNull();
    // Clicking any member opens its own Used for switches inside the account window.
    fireEvent.click(rowOf("anthropic:b").querySelector('[role="button"][aria-label$=": details"]')!);
    await waitFor(() => expect(document.querySelector('[data-used-for="anthropic:b"]')).not.toBeNull());
    const switches = document.querySelectorAll('[data-used-for="anthropic:b"] [role="switch"]');
    expect(switches.length).toBeGreaterThan(0);
    expect(switches[0].getAttribute("aria-label")).toContain("Claude");
  });
});

describe("moving a row past a group", () => {
  it("takes a lone row below the whole group on Move later, never into it", async () => {
    serve(
      [oauth("openai-codex:sent", "openai-codex", { customName: "SENT" }), oauth("anthropic:a", "anthropic"), oauth("anthropic:b", "anthropic"), oauth("anthropic:c", "anthropic")],
      ["openai-codex", "anthropic"],
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(rows()[0].getAttribute("data-routing-row")).toBe("openai-codex:sent");
    fireEvent.keyDown(screen.getByRole("button", { name: "Reorder SENT, or press for options" }), { key: "ArrowDown", altKey: true });
    await waitFor(() =>
      expect(state.routing.setTable).toHaveBeenCalledWith(expect.objectContaining({ providerOrder: ["anthropic", "openai-codex"] })),
    );
  });

  it("takes a lone row above the whole group on Move earlier", async () => {
    serve(
      [oauth("anthropic:a", "anthropic"), oauth("anthropic:b", "anthropic"), oauth("anthropic:c", "anthropic"), oauth("openai-codex:sent", "openai-codex", { customName: "SENT" })],
      ["anthropic", "openai-codex"],
    );
    state.routing.setTable.mockClear();
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(4));
    fireEvent.keyDown(screen.getByRole("button", { name: "Reorder SENT, or press for options" }), { key: "ArrowUp", altKey: true });
    await waitFor(() =>
      expect(state.routing.setTable).toHaveBeenCalledWith(expect.objectContaining({ providerOrder: ["openai-codex", "anthropic"] })),
    );
  });

  it("moves a member inside its group by one place, writing the account order", async () => {
    serve(
      [oauth("anthropic:a", "anthropic"), oauth("anthropic:b", "anthropic"), oauth("anthropic:c", "anthropic")],
      ["anthropic"],
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    const grip = rowOf("anthropic:b").querySelector("[data-routing-grip]")!;
    fireEvent.keyDown(grip, { key: "ArrowUp", altKey: true });
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("providers.setAccountOrder", {
        provider: "anthropic",
        order: ["anthropic:b", "anthropic:a", "anthropic:c"],
      }),
    );
  });
});

describe("Billing chip on standalone rows and group headers", () => {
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
    const keyChip = rowOf("xai:default").querySelector("[data-billing]")!;
    expect(keyChip.getAttribute("data-billing")).toBe("pay_per_use");
    expect(keyChip.textContent).toBe("Pay per use");
    expect(kindTag("xai:default")?.textContent).toBe("API");

    const subChip = rowOf("anthropic:a").querySelector("[data-billing]")!;
    expect(subChip.getAttribute("data-billing")).toBe("in_your_plan");
    expect(subChip.textContent).toBe("In your plan");
    expect(kindTag("anthropic:a")?.textContent).toBe("Subscription");
  });

  it("takes the phrase from the runtime's answer, not from the kind tag", async () => {
    serve([key("xai:default", "xai")], [], { "xai:default": [usedRow("chat", true, "in_your_plan"), usedRow("embedding", true, "pay_per_use")] });
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(1));
    await waitFor(() => expect(rowOf("xai:default").querySelector("[data-billing]")).not.toBeNull());
    expect(kindTag("xai:default")?.textContent).toBe("API");
    expect(rowOf("xai:default").querySelector("[data-billing]")?.getAttribute("data-billing")).toBe("pay_per_use");
  });

  it("puts the shared billing chip once on the group's header and not on its rows", async () => {
    serve(
      [key("openai:a", "openai"), key("openai:b", "openai")],
      ["openai"],
      { "openai:a": PER_USE, "openai:b": PER_USE },
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(2));
    await waitFor(() => expect(headers()[0]?.querySelector("[data-billing]")).not.toBeNull());
    const header = headers()[0];
    expect(header.querySelector("[data-account-kind]")?.nextElementSibling?.getAttribute("data-billing")).toBe("pay_per_use");
    expect(header.querySelector("[data-group-count]")?.textContent).toBe("2");
    for (const id of ["openai:a", "openai:b"]) {
      const own = [...rowOf(id).querySelectorAll("[data-billing]")].filter((chip) => !chip.closest("[data-group-header]"));
      expect(own).toHaveLength(0);
    }
  });

  it("shows Subscription and In your plan for a flat-rate router connection", async () => {
    serve(
      [
        {
          id: "cliproxy:default",
          provider: "cliproxy",
          source: "profile",
          type: "api_key",
          customName: "CLI Proxy Test",
          accountKind: "subscription",
          ownerBilling: {
            configurable: true,
            default: { mode: "flat_rate", by: "agent", at: "2026-12-01T12:00:00Z", session: "main", allowedBy: "operator" },
            models: {},
          },
        },
      ],
      ["cliproxy"],
      { "cliproxy:default": [usedRow("chat", true, "in_your_plan"), usedRow("image-generation", true, "in_your_plan")] },
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(1));
    await waitFor(() => expect(rowOf("cliproxy:default").querySelector("[data-billing]")).not.toBeNull());
    expect(titleOf("cliproxy:default")).toBe("CLI Proxy Test");
    expect(kindTag("cliproxy:default")?.textContent).toBe("Subscription");
    expect(rowOf("cliproxy:default").querySelector("[data-billing]")?.getAttribute("data-billing")).toBe("in_your_plan");
    expect(rowOf("cliproxy:default").querySelector("[data-billing]")?.textContent).toBe("In your plan");
  });

  it("shows API and Pay per use for an API key with no plan", async () => {
    serve(
      [
        key("player-one-provider:default", "player-one-provider", {
          account: { provider: "player-one-provider", profileSource: "api_key", planLabel: "No plan", fetchedAt: 1 },
        }),
      ],
      ["player-one-provider"],
      {
        "player-one-provider:default": [
          usedRow("chat", true, "pay_per_use"),
          usedRow("image-description", false, "pay_per_use"),
        ],
      },
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(1));
    await waitFor(() => expect(rowOf("player-one-provider:default").querySelector("[data-billing]")).not.toBeNull());
    expect(kindTag("player-one-provider:default")?.textContent).toBe("API");
    expect(rowOf("player-one-provider:default").querySelector("[data-billing]")?.getAttribute("data-billing")).toBe("pay_per_use");
    expect(rowOf("player-one-provider:default").querySelector("[data-billing]")?.textContent).toBe("Pay per use");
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

  it("never shows In your plan on a flat-rate account or its group header when a per-model Pay per use override exists", async () => {
    const flatDefault = {
      mode: "flat_rate",
      by: "operator",
      at: "2026-12-01T12:00:00Z",
    };
    serve(
      [
        {
          id: "cliproxy:a",
          provider: "cliproxy",
          source: "profile",
          type: "api_key",
          customName: "Router Plain",
          accountKind: "subscription",
          ownerBilling: { configurable: true, default: flatDefault, models: {} },
        },
        {
          id: "cliproxy:b",
          provider: "cliproxy",
          source: "profile",
          type: "api_key",
          customName: "Router With Override",
          accountKind: "subscription",
          ownerBilling: {
            configurable: true,
            default: flatDefault,
            models: {
              "claude-opus-4-5": { mode: "pay_per_use", by: "operator", at: "2026-12-01T12:05:00Z" },
            },
          },
        },
      ],
      ["cliproxy"],
      {
        "cliproxy:a": [usedRow("chat", true, "in_your_plan")],
        "cliproxy:b": [usedRow("chat", true, "in_your_plan")],
      },
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(2));
    await waitFor(() => expect(rowOf("cliproxy:b").querySelector("[data-billing]")).not.toBeNull());
    // Group header must NOT claim In your plan because one member has a Pay per use model override.
    expect(headers()[0]?.querySelector("[data-billing]")).toBeNull();
    // Plain member shows In your plan; member with per-model override shows Pay per use.
    expect(rowOf("cliproxy:a").querySelector("[data-billing]")?.getAttribute("data-billing")).toBe("in_your_plan");
    expect(rowOf("cliproxy:b").querySelector("[data-billing]")?.getAttribute("data-billing")).toBe("pay_per_use");
    expect(rowOf("cliproxy:b").querySelector("[data-billing]")?.textContent).toBe("Pay per use");
  });
});

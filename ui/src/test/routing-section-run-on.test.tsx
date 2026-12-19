/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoutingSection } from "@/components/settings/RoutingSection";
import type { RoutingTable } from "@/gateway/routing";
import { GatewayContext } from "@/gateway/store";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";

const MODELS: ModelChoice[] = [
  {
    id: "claude-fable-5",
    name: "Claude Fable",
    provider: "anthropic",
    effort: { levels: ["low", "medium", "high"], native: "low", default: "high" },
  },
  {
    id: "gpt-5.6-terra",
    name: "GPT Terra",
    provider: "openai-codex",
    effort: { levels: ["medium", "high"], native: "medium", default: "high" },
  },
];

const PROVIDERS: ProviderMeta[] = [
  {
    id: "anthropic:default",
    provider: "anthropic",
    source: "profile",
    type: "oauth",
    accountKind: "subscription",
  },
  {
    id: "openai-codex:default",
    provider: "openai-codex",
    source: "profile",
    type: "oauth",
    accountKind: "subscription",
  },
];

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "main", name: "Main" }],
  useConnectedModels: () => ({ models: MODELS, providers: PROVIDERS }),
  refreshConnectedModels: vi.fn(),
}));

vi.mock("@/gateway/accountPools", () => ({
  DEFAULT_POOL_ID: "default",
  DEFAULT_POOL_NAME: "Default Pool",
  useAccountPools: () => ({ pools: [] }),
}));

vi.mock("@/gateway/modelPurposesApi", () => ({
  useModelPurposes: () => ({
    purposes: {
      purposes: {
        judgement: {
          providers: [{ usable: true, default: "anthropic/claude-fable-5" }],
        },
      },
      auto: { routable: true },
    },
  }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinitions: vi.fn(),
  useSiteAssist: () => ({ isOpen: false }),
}));

vi.mock("@/site-assist/AssistPrompt", () => ({
  AssistPromptButton: ({ children }: { children?: React.ReactNode }) => <button type="button">{children}</button>,
}));

function makeGateway(initialTable: RoutingTable) {
  let savedTable: RoutingTable = JSON.parse(JSON.stringify(initialTable)) as RoutingTable;
  const setCalls: RoutingTable[] = [];
  const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "routing.get") {
      return {
        ok: true,
        payload: {
          table: JSON.parse(JSON.stringify(savedTable)),
          unavailable: [],
          diagnostics: [],
          defaultRules: [],
          notRoutableModels: [],
          allowedModels: [],
          agentsMayAskOutsideRouting: false,
        },
      };
    }
    if (method === "routing.providers") {
      return {
        ok: true,
        payload: {
          providers: [{ id: "agent", label: "Agent", options: "agents" }],
          roles: ["coding", "general"],
        },
      };
    }
    if (method === "routing.set") {
      const next = (params?.table ?? {}) as RoutingTable;
      savedTable = JSON.parse(JSON.stringify(next)) as RoutingTable;
      setCalls.push(JSON.parse(JSON.stringify(next)) as RoutingTable);
      return { ok: true, payload: { diagnostics: [] } };
    }
    if (method === "routing.test") {
      return {
        ok: true,
        payload: {
          route: {
            primary: { provider: "anthropic", model: "claude-fable-5" },
            fallbacks: [],
            source: "default",
          },
        },
      };
    }
    return { ok: true, payload: {} };
  });

  return {
    gw: {
      status: "connected",
      on: () => () => {},
      onStatus: (cb: (status: string, err?: string | null) => void) => {
        cb("connected", null);
        return () => {};
      },
      request,
    },
    setCalls,
    getSavedTable: () => savedTable,
  };
}

describe("RoutingSection Run on rule editor and collapsed list", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows no Run on badge on rules where every entry is Auto, and shows Run on badges only where set", async () => {
    const { gw } = makeGateway({
      default: { models: ["anthropic/claude-fable-5[high]"] },
      rules: [
        {
          id: "plain-rule",
          when: [{ provider: "agent", value: "main" }],
          use: { models: ["anthropic/claude-fable-5[high]"] },
        },
        {
          id: "single-harness-rule",
          when: [{ provider: "agent", value: "coder" }],
          role: "coding",
          use: { models: ["anthropic/claude-fable-5[high,harness=claude]"] },
        },
        {
          id: "mixed-harness-rule",
          when: [{ provider: "agent", value: "reviewer" }],
          use: {
            models: ["anthropic/claude-fable-5[harness=claude]", "anthropic/claude-fable-5[harness=arc]"],
          },
        },
      ],
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/routing"]}>
        <GatewayContext.Provider value={gw as never}>
          <RoutingSection viewMode="chat-and-rules" />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText(/Agent is Main/i)).toBeInTheDocument());

    // Default strategy section does NOT show Run on buttons (rule entries only).
    const defaultSection = container.querySelector('[data-routing-section="default-strategy"]') as HTMLElement;
    expect(within(defaultSection).queryByRole("button", { name: /^Run on / })).toBeNull();

    // Collapsed rules list: plain rule has zero Run on badges.
    const rulesSection = container.querySelector('[data-routing-section="rules"]') as HTMLElement;
    const badges = [...rulesSection.querySelectorAll<HTMLElement>("[data-rule-run-on-badge]")];
    // single-harness-rule contributes 1 (claude); mixed-harness-rule contributes 2 (claude, arc).
    expect(badges.map((b) => b.getAttribute("data-rule-run-on-badge"))).toEqual(["claude", "claude", "arc"]);
    expect(badges[0]).toHaveTextContent("Run on: Claude Code");
    expect(badges[0]).not.toHaveAttribute("title");
    expect(badges[2]).toHaveTextContent("Run on: Arc");

    // Plain rule stays unchanged; mixed-harness rule shows per-entry harness labels in ChainRefs;
    // single-harness rule strips duplicate raw harness=claude syntax.
    expect(rulesSection.textContent).not.toContain("harness=claude");
    expect(rulesSection.textContent).not.toContain("harness=arc");
    expect(rulesSection.textContent).toContain("· Claude Code");
    expect(rulesSection.textContent).toContain("· Arc");
  });

  it("keeps Choose a model and Choose where to run distinct, and round-trips Run on through routing.set and routing.get", async () => {
    const initial: RoutingTable = {
      default: { models: ["anthropic/claude-fable-5"] },
      rules: [
        {
          id: "coding-rule",
          when: [{ provider: "agent", value: "main" }],
          role: "coding",
          use: { models: ["anthropic/claude-fable-5[high]"] },
        },
      ],
    };
    const { gw, setCalls, getSavedTable } = makeGateway(initial);

    const { unmount } = render(
      <MemoryRouter initialEntries={["/admin/routing"]}>
        <GatewayContext.Provider value={gw as never}>
          <RoutingSection viewMode="chat-and-rules" />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByTitle("Edit rule")).toBeInTheDocument());

    // Open Edit Rule modal.
    fireEvent.click(screen.getByTitle("Edit rule"));

    // Distinct "Choose a model" and "Choose where to run" framing, with no stale placeholder note.
    expect(screen.getByText("Choose a model")).toBeInTheDocument();
    expect(screen.getByText("Choose where to run")).toBeInTheDocument();
    expect(document.querySelector("[data-run-on-not-active-notice]")).toBeNull();

    // Pick Codex on the model row.
    fireEvent.click(screen.getByRole("button", { name: "Run on Auto for Claude Fable" }));
    const group = screen.getByRole("radiogroup", { name: "Choose where to run Claude Fable" });
    fireEvent.click(within(group).getByRole("radio", { name: /^Codex/ }));

    // Trigger updates in place before saving.
    expect(screen.getByRole("button", { name: "Run on Codex for Claude Fable" })).toBeInTheDocument();

    // Click Done -> debounced autosave writes routing.set with [high,harness=codex].
    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    // Collapsed list immediately displays Run on: Codex badge.
    await waitFor(() => {
      const badge = document.querySelector('[data-rule-run-on-badge="codex"]');
      expect(badge).toHaveTextContent("Run on: Codex");
    });

    // Wait for the 600ms autosave to write routing.set.
    await waitFor(
      () => {
        expect(setCalls).toHaveLength(1);
      },
      { timeout: 2500 },
    );
    expect(setCalls[0].rules?.[0]?.use).toEqual({
      models: ["anthropic/claude-fable-5[high,harness=codex]"],
    });
    expect(getSavedTable().rules?.[0]?.use).toEqual({
      models: ["anthropic/claude-fable-5[high,harness=codex]"],
    });

    // Unmount and remount to prove full routing.get -> UI read-back round trip.
    unmount();
    render(
      <MemoryRouter initialEntries={["/admin/routing"]}>
        <GatewayContext.Provider value={gw as never}>
          <RoutingSection viewMode="chat-and-rules" />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(document.querySelector('[data-rule-run-on-badge="codex"]')).toHaveTextContent("Run on: Codex");
    });

    fireEvent.click(screen.getByTitle("Edit rule"));
    expect(screen.getByRole("button", { name: "Run on Codex for Claude Fable" })).toBeInTheDocument();
  });

  it("pressing Escape while the Run on popover is open closes only the popover and keeps RuleEditModal open", async () => {
    const { gw } = makeGateway({
      default: { models: ["anthropic/claude-fable-5"] },
      rules: [
        {
          id: "escape-rule",
          when: [{ provider: "agent", value: "main" }],
          use: { models: ["anthropic/claude-fable-5[high]"] },
        },
      ],
    });

    render(
      <MemoryRouter initialEntries={["/admin/routing"]}>
        <GatewayContext.Provider value={gw as never}>
          <RoutingSection viewMode="chat-and-rules" />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByTitle("Edit rule")).toBeInTheDocument());
    fireEvent.click(screen.getByTitle("Edit rule"));

    // Open Run on popover inside RuleEditModal.
    const runOnTrigger = screen.getByRole("button", { name: "Run on Auto for Claude Fable" });
    fireEvent.click(runOnTrigger);
    expect(screen.getByRole("radiogroup", { name: "Choose where to run Claude Fable" })).toBeInTheDocument();

    // Pressing Escape dismisses the popover (preventing default) while RuleEditModal stays open.
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("radiogroup", { name: "Choose where to run Claude Fable" })).toBeNull(),
    );
    expect(screen.getByText("Edit Rule")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Done" })).toBeInTheDocument();

    // A second Escape (now with no popover open) closes RuleEditModal.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByText("Edit Rule")).toBeNull());
  });
});

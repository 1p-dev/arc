/** @vitest-environment jsdom */

/**
 * An account's "Let my agents use it" switch on Accounts (A-1127-11): beside its Used for, on a row a coding harness
 * can use (the row's `agentUse` from onboard.status), off unless the account says on, with the provider's note and
 * links word for word, what it stands on ("On since ...", "Off by default"), and the operator's RPC behind it. A row
 * without `agentUse` has no switch.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: ["anthropic", "google-antigravity"], rules: [], lists: [] })),
      setTable: vi.fn(async (_table: unknown) => undefined),
    },
    toast: { success: vi.fn(), error: vi.fn() },
    startChat: vi.fn(async (_options: unknown) => undefined),
    usage: [] as unknown[],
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
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: state.usage }, loading: false }),
}));
vi.mock("@/hooks/useStartChat", () => ({ useStartChat: () => state.startChat }));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/setup/ProviderSetupScreen", () => ({ ProviderSetupScreen: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ProviderDetailModal", async () => {
  const { AccountAgentUse } = await import("@/components/settings/agent-use/AccountAgentUse");
  const { UsedForSection } = await import("@/components/provider-detail/UsedForSection");
  return {
    ProviderDetailModal: (props: {
      profileId?: string;
      title?: string;
      defaultName?: string;
      customName?: string;
      usedFor?: Parameters<typeof UsedForSection>[0];
      agentUse?: Parameters<typeof AccountAgentUse>[0]["agentUse"];
      onSetAgentUse?: (allowed: boolean) => void;
      settingAgentUse?: boolean;
    }) => (
      <div data-test-modal>
        {props.usedFor ? <UsedForSection {...props.usedFor} /> : null}
        {props.agentUse && props.profileId ? (
          <AccountAgentUse
            profileId={props.profileId}
            accountName={props.customName ?? props.defaultName ?? props.title ?? ""}
            agentUse={props.agentUse}
            busy={props.settingAgentUse}
            onChange={props.onSetAgentUse}
          />
        ) : null}
      </div>
    ),
  };
});
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));


import { ProvidersSection } from "@/components/settings/ProvidersSection";

const NOW = Date.now();
const CLAUDE = {
  id: "anthropic:max",
  provider: "anthropic",
  source: "profile",
  type: "oauth",
  routable: true,
  accountKind: "subscription",
  account: { provider: "anthropic", profileSource: "oauth", email: "sam@example.com", planLabel: "Claude Max 20x", fetchedAt: NOW },
};
const machineRow = (status: string, extra: Record<string, unknown> = {}, agentUse?: unknown) => ({
  ...(agentUse ? { agentUse } : {}),
  id: "google-antigravity:node-1",
  provider: "google-antigravity",
  source: "profile",
  type: "machine",
  routable: false,
  billing: "in_your_plan",
  accountKind: "subscription",
  machineSignIn: {
    nodeId: "node-1",
    computerName: "studio-laptop",
    email: "sam@example.com",
    emailUnchecked: true,
    status,
    statusAt: NOW - 60_000,
    plan: "Pro or Ultra (inferred)",
    onlyHarness: "antigravity",
    ...extra,
  },
});


const GOOGLE_NOTE =
  "Google's terms say this subscription is for you driving Antigravity yourself. If your agents hand it work, Google may suspend Antigravity access on this account (not your account). Other widely used coding tools allow it, and Google's exact terms aren't fully clear, so it's your own risk.";
const OFF_BY_DEFAULT = {
  allowed: false,
  default: "off",
  note: GOOGLE_NOTE,
  noteLinks: {
    label: "Google's answers",
    urls: ["https://discuss.ai.google.dev/t/197826", "https://discuss.ai.google.dev/t/200697"],
  },
};

function answer(rows: unknown[]) {
  state.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "onboard.status") return { ok: true, payload: { providers: rows, accountOrder: {} } };
    if (method === "config.get") return { ok: true, payload: { config: {} } };
    if (method === "providers.usedFor") {
      if (params.profileId === "google-antigravity:node-1") {
        return { ok: true, payload: { ok: true, profileId: params.profileId, stepOpen: false, rows: [], onlyHarness: "antigravity" } };
      }
      return {
        ok: true,
        payload: {
          ok: true,
          profileId: params.profileId,
          stepOpen: false,
          rows: [{ kind: "chat", place: "routable", routable: true, phrase: "in_your_plan", canBill: false }],
        },
      };
    }
    if (method === "providers.setAgentUse") {
      return {
        ok: true,
        payload: {
          ok: true,
          profileId: params.profileId,
          agentUse: { allowed: params.allowed, by: "operator", at: "2026-11-27T10:00:00.000Z" },
        },
      };
    }
    if (method === "models.purposes") return { ok: true, payload: {} };
    return { ok: true, payload: {} };
  });
}

beforeEach(() => {
  cleanup();
  window.localStorage.clear();
  state.request.mockReset();
  state.usage = [];
});

async function openRow(profileId: string): Promise<void> {
  const row = await waitFor(() => {
    const found = document.querySelector(`[data-routing-row="${profileId}"]`);
    if (!found) throw new Error(`no row for ${profileId}`);
    return found as HTMLElement;
  });
  fireEvent.click(within(row).getByRole("button", { name: /: details$/ }));
}

async function agentUseOf(profileId: string): Promise<HTMLElement> {
  await openRow(profileId);
  return waitFor(() => {
    const found = document.querySelector(`[data-agent-use="${profileId}"]`);
    if (!found) throw new Error(`no agent-use switch for ${profileId}`);
    return found as HTMLElement;
  });
}

describe("an account's Let my agents use it switch", () => {
  it("is off by default, with the note and Google's answers word for word", async () => {
    answer([machineRow("signed-in", {}, OFF_BY_DEFAULT)]);
    render(<ProvidersSection />);
    const panel = await agentUseOf("google-antigravity:node-1");
    const toggle = within(panel).getByRole("switch", { name: /^Let my agents use it: / });
    expect(toggle).not.toBeChecked();
    expect(panel).toHaveTextContent("Let my agents use it");
    expect(panel.querySelector("[data-agent-use-status]")).toHaveTextContent("Off by default");
    expect(panel.querySelector("[data-agent-use-note]")?.textContent).toBe(GOOGLE_NOTE);
    const links = panel.querySelector("[data-agent-use-links]") as HTMLElement;
    expect(links).toHaveTextContent("Google's answers:");
    expect([...links.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([
      "https://discuss.ai.google.dev/t/197826",
      "https://discuss.ai.google.dev/t/200697",
    ]);
  });

  it("says who switched it on and since when", async () => {
    answer([
      machineRow("signed-in", {}, {
        ...OFF_BY_DEFAULT,
        allowed: true,
        setting: { allowed: true, by: "operator", at: "2026-11-27T10:00:00.000Z" },
      }),
    ]);
    render(<ProvidersSection />);
    const panel = await agentUseOf("google-antigravity:node-1");
    expect(within(panel).getByRole("switch")).toBeChecked();
    expect(panel.querySelector("[data-agent-use-status]")).toHaveTextContent("On since 27 Nov 2026, by you.");
  });

  it("names the agent that switched it on, never its session key or its why", async () => {
    const by = "agent:main:aa:2fc3bbe1-d0af-4d1f-a577-9d9ebdaf2a96: Frank's decision in his own chat";
    answer([
      machineRow("signed-in", {}, {
        ...OFF_BY_DEFAULT,
        allowed: true,
        setting: { allowed: true, by, at: "2026-11-27T11:45:57.000Z" },
        setterName: "Mai",
      }),
    ]);
    render(<ProvidersSection />);
    const panel = await agentUseOf("google-antigravity:node-1");
    const line = panel.querySelector("[data-agent-use-status]");
    expect(line?.textContent).toBe("On since 27 Nov 2026, by Mai.");
    expect(panel.textContent).not.toContain("agent:main");
    expect(panel.textContent).not.toContain("Frank's decision");
  });

  it("names an agent the runtime gave no name by its id, not its session key", async () => {
    answer([
      machineRow("signed-in", {}, {
        ...OFF_BY_DEFAULT,
        allowed: true,
        setting: { allowed: true, by: "agent:scout:aa:0b1c: a why", at: "2026-11-27T11:45:57.000Z" },
      }),
    ]);
    render(<ProvidersSection />);
    const panel = await agentUseOf("google-antigravity:node-1");
    expect(panel.querySelector("[data-agent-use-status]")?.textContent).toBe("On since 27 Nov 2026, by scout.");
  });

  it("says you once the operator switches it after an agent did", async () => {
    answer([
      machineRow("signed-in", {}, {
        ...OFF_BY_DEFAULT,
        allowed: true,
        setting: { allowed: true, by: "agent:main:aa:2fc3: a why", at: "2026-11-27T11:45:57.000Z" },
        setterName: "Mai",
      }),
    ]);
    render(<ProvidersSection />);
    const panel = await agentUseOf("google-antigravity:node-1");
    fireEvent.click(within(panel).getByRole("switch"));
    await waitFor(() => expect(within(panel).getByRole("switch")).not.toBeChecked());
    expect(panel.querySelector("[data-agent-use-status]")).toHaveTextContent("Off since 27 Nov 2026, by you.");
  });

  it("calls the operator's RPC when switched, and shows what it recorded", async () => {
    answer([machineRow("signed-in", {}, OFF_BY_DEFAULT)]);
    render(<ProvidersSection />);
    const panel = await agentUseOf("google-antigravity:node-1");
    fireEvent.click(within(panel).getByRole("switch"));
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("providers.setAgentUse", {
        profileId: "google-antigravity:node-1",
        allowed: true,
      }),
    );
    await waitFor(() => expect(within(panel).getByRole("switch")).toBeChecked());
    expect(panel.querySelector("[data-agent-use-status]")).toHaveTextContent("On since 27 Nov 2026, by you.");
  });

  it("is on by default for an account whose provider says so, with no note", async () => {
    answer([{ ...CLAUDE, agentUse: { allowed: true, default: "on" } }]);
    render(<ProvidersSection />);
    const panel = await agentUseOf("anthropic:max");
    expect(within(panel).getByRole("switch")).toBeChecked();
    expect(panel.querySelector("[data-agent-use-status]")).toHaveTextContent("On by default");
    expect(panel.querySelector("[data-agent-use-note]")).toBeNull();
  });

  it("is not on a row that carries no agentUse: nothing there would honour it", async () => {
    answer([CLAUDE]);
    render(<ProvidersSection />);
    await openRow("anthropic:max");
    await waitFor(() => expect(document.querySelector('[data-used-for="anthropic:max"]')).not.toBeNull());
    expect(document.querySelector("[data-agent-use]")).toBeNull();
  });
});

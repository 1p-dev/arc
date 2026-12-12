/** @vitest-environment jsdom */

/**
 * The Accounts row of a Google Antigravity sign-in held on a computer (plan
 * A-1126-42, the sketch Frank approved on 26 Nov 2026): the Subscription tag,
 * the status chip, the address marked as told and not checked, the plan and the
 * computer, the usage by group with reset times under the row with every bar
 * saying what is LEFT (Frank's correction), Sign in again (a chat on the
 * antigravity-setup skill) and one fixed Used for row, "Use Antigravity". The
 * other rows are drawn as before.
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
  const { UsedForSection } = await import("@/components/provider-detail/UsedForSection");
  return {
    ProviderDetailModal: (props: { usedFor?: Parameters<typeof UsedForSection>[0] }) =>
      props.usedFor ? <div data-test-modal><UsedForSection {...props.usedFor} /></div> : null,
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
const machineRow = (status: string, extra: Record<string, unknown> = {}) => ({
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

/** The usage entry read on the computer, as `usage.status` sends it: no profile id yet, matched by the node. */
const USAGE = {
  provider: "antigravity",
  displayName: "Google · studio-laptop",
  windows: [
    { label: "Gemini Models · Week", usedPercent: 1, resetAt: NOW + 6 * 86_400_000, accountWide: false },
    { label: "Claude and GPT models · 5h", usedPercent: 65, resetAt: NOW + 4 * 3_600_000, accountWide: false },
    { label: "Claude and GPT models · Week", usedPercent: 38, resetAt: NOW + 3 * 86_400_000, accountWide: false },
  ],
  plan: "Pro or Ultra (inferred)",
  signIn: { harness: "antigravity", nodeId: "node-1", computerName: "studio-laptop", agentIds: ["robin"] },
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
    if (method === "models.purposes") return { ok: true, payload: {} };
    return { ok: true, payload: {} };
  });
}

beforeEach(() => {
  cleanup();
  window.localStorage.clear();
  state.startChat.mockClear();
  state.usage = [USAGE];
});

const rowOf = (id: string) => document.querySelector(`[data-routing-row="${id}"]`);

async function machineFooter(): Promise<HTMLElement> {
  const row = await waitFor(() => {
    const found = rowOf("google-antigravity:node-1");
    if (!found) throw new Error("no antigravity row");
    return found as HTMLElement;
  });
  fireEvent.click(within(row).getByRole("button", { name: /: details$/ }));
  return waitFor(() => {
    const found = document.querySelector("[data-machine-sign-in-footer]");
    if (!found) throw new Error("no machine sign-in footer");
    return found as HTMLElement;
  });
}

describe("a Google Antigravity account on the Accounts page", () => {
  it("shows the Subscription tag, Signed in, the address told and not checked, the plan and the computer", async () => {
    answer([CLAUDE, machineRow("signed-in")]);
    render(<ProvidersSection />);
    await machineFooter();
    const chip = document.querySelector("[data-machine-sign-in-status]") as HTMLElement;
    expect(chip).toHaveTextContent("Signed in");
    expect(chip).toHaveAttribute("data-machine-sign-in-status", "signed-in");
    const identity = document.querySelector("[data-machine-identity]") as HTMLElement;
    expect(identity).toHaveTextContent("sam@example.com");
    expect(identity.querySelector("[data-email-unchecked]")).toHaveTextContent("told by you, not checked");
    expect(identity.querySelector("[data-machine-plan]")).toHaveTextContent("Pro or Ultra (inferred)");
    expect(identity.querySelector("[data-machine-computer]")).toHaveTextContent("studio-laptop");
    expect(screen.getAllByText("Google Antigravity").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Subscription").length).toBeGreaterThan(0);
  });

  it("says nothing was checked only when the address was only told", async () => {
    answer([machineRow("signed-in", { emailUnchecked: undefined })]);
    render(<ProvidersSection />);
    await machineFooter();
    expect(document.querySelector("[data-machine-identity]")).toHaveTextContent("sam@example.com");
    expect(document.querySelector("[data-email-unchecked]")).toBeNull();
  });

  it("draws Needs verifying and Expired from the computer's last read", async () => {
    answer([machineRow("needs-verifying")]);
    render(<ProvidersSection />);
    await machineFooter();
    expect(document.querySelector("[data-machine-sign-in-status]")).toHaveTextContent("Needs verifying");
    cleanup();
    answer([machineRow("expired")]);
    render(<ProvidersSection />);
    await machineFooter();
    expect(document.querySelector("[data-machine-sign-in-status]")).toHaveTextContent("Expired");
    expect(document.querySelector("[data-machine-sign-in-footer]")).toHaveTextContent("Google's sign-in has expired.");
  });

  it("shows each group's windows under the row, every bar saying what is left", async () => {
    answer([machineRow("signed-in")]);
    render(<ProvidersSection />);
    const footer = await machineFooter();
    const gemini = footer.querySelector('[data-machine-usage-group="Gemini Models"]') as HTMLElement;
    const other = footer.querySelector('[data-machine-usage-group="Claude and GPT models"]') as HTMLElement;
    expect(gemini).toHaveTextContent("Week");
    expect(gemini).toHaveTextContent("99% left");
    const geminiBar = within(gemini).getByRole("meter");
    expect(geminiBar.getAttribute("aria-label")).toMatch(/^Week: 99% left\. Resets in /);
    expect((geminiBar.firstElementChild as HTMLElement).style.width).toBe("99%");
    const otherBars = within(other).getAllByRole("meter");
    expect(otherBars.map((bar) => bar.getAttribute("aria-label")?.split(".")[0])).toEqual(["5 hours: 35% left", "Week: 62% left"]);
    // The short bar beside the row says the same: the week's fill is what is left.
    const short = document.querySelector("[data-machine-week-left]") as HTMLElement;
    expect(short).toHaveAttribute("aria-label", "Week: 99% left");
    expect((short.firstElementChild as HTMLElement).style.width).toBe("99%");
  });

  it("finds its usage by its profile id once the entry carries one", async () => {
    state.usage = [{ ...USAGE, profileId: "google-antigravity:node-1", signIn: { ...USAGE.signIn, nodeId: "other" } }];
    answer([machineRow("signed-in")]);
    render(<ProvidersSection />);
    const footer = await machineFooter();
    expect(footer.querySelector('[data-machine-usage-group="Gemini Models"]')).toHaveTextContent("99% left");
  });

  it("opens a chat on the antigravity-setup skill to sign in again on its computer", async () => {
    answer([machineRow("expired")]);
    render(<ProvidersSection />);
    const footer = await machineFooter();
    fireEvent.click(within(footer).getByRole("button", { name: "Sign in again" }));
    await waitFor(() => expect(state.startChat).toHaveBeenCalledTimes(1));
    expect(state.startChat).toHaveBeenCalledWith({
      prompt: "My Google Antigravity sign-in on studio-laptop needs signing in again. Use the antigravity-setup skill.",
      skills: ["antigravity-setup"],
    });
  });

  it("is used for Antigravity only: one row, on and not switchable", async () => {
    answer([machineRow("signed-in")]);
    render(<ProvidersSection />);
    const footer = await machineFooter();
    const line = await within(footer).findByRole("button", { name: /Used for Antigravity only/ });
    expect(line).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(line);
    const list = within(footer).getByRole("list", { name: "What Google Antigravity is used for" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("Use Antigravity");
    expect(rows[0]).toHaveTextContent(
      "Your Antigravity agents run on it, through Google's own app. Chat, images and the rest use your other accounts.",
    );
    const toggle = within(rows[0]).getByRole("switch");
    expect(toggle).toBeChecked();
    expect(toggle).toBeDisabled();
  });

  it("leaves the other accounts as they were", async () => {
    answer([CLAUDE, machineRow("signed-in")]);
    render(<ProvidersSection />);
    await machineFooter();
    // One status chip, one footer, one identity line: the Antigravity row's alone.
    expect(document.querySelectorAll("[data-machine-sign-in-status]")).toHaveLength(1);
    expect(document.querySelectorAll("[data-machine-sign-in-footer]")).toHaveLength(1);
    expect(document.querySelectorAll("[data-machine-identity]")).toHaveLength(1);
    expect(rowOf("anthropic:max")).not.toBeNull();
    expect(rowOf("anthropic:max")?.querySelector("[data-machine-sign-in-status]")).toBeNull();
    expect(rowOf("google-antigravity:node-1")?.querySelector("[data-machine-sign-in-status]")).not.toBeNull();
    // Opening Claude's window shows its Used for rows and no machine footer.
    fireEvent.click(within(rowOf("anthropic:max") as HTMLElement).getByRole("button", { name: /: details$/ }));
    await waitFor(() => expect(document.querySelector('[data-used-for="anthropic:max"]')).not.toBeNull());
    expect(document.querySelector("[data-machine-sign-in-footer]")).toBeNull();
  });

  it("shows when an Antigravity plan label was last read on both the row and detail identity, and lets a fresher live usage plan update a stale Claude router row", async () => {
    const tOld = Date.parse("2026-12-10T18:52:00Z");
    const tFresh = Date.parse("2026-12-11T10:30:00Z");
    const claudeRouter = {
      id: "anthropic:via:cliproxy:a8",
      provider: "anthropic",
      source: "profile",
      type: "api_key",
      routable: true,
      accountKind: "subscription",
      via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a8", ref: "ref-a8", label: "CLIProxyAPI" },
      account: {
        provider: "anthropic",
        profileSource: "oauth",
        email: "d3@example.com",
        planLabel: "Claude Max 5x",
        fetchedAt: tOld,
      },
    };
    state.usage = [
      USAGE,
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a8",
        viaRef: "ref-a8",
        plan: "Claude Max 20x",
        planObservedAt: tFresh,
        lastSuccessAt: tFresh,
        windows: [{ label: "5h", usedPercent: 0 }],
      },
    ];
    answer([claudeRouter, machineRow("signed-in", { plan: "Antigravity Starter Quota", planAt: tOld })]);
    render(<ProvidersSection />);
    await machineFooter();

    const agyRow = rowOf("google-antigravity:node-1") as HTMLElement;
    expect(agyRow).toHaveTextContent(/Antigravity Starter Quota \(last read /);
    expect(document.querySelector("[data-machine-plan]")).toHaveTextContent(/Antigravity Starter Quota \(last read /);

    const claudeRow = rowOf("anthropic:via:cliproxy:a8") as HTMLElement;
    expect(claudeRow).toHaveTextContent("Claude Max 20x");
    expect(claudeRow).not.toHaveTextContent("Claude Max 5x");
  });
});

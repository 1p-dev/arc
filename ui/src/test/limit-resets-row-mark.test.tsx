/** @vitest-environment jsdom */

/** The limit reset mark on an account's row, through the real accounts list over a stand-in gateway. */

import { cleanup, render, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: ["openai-codex"], rules: [], lists: [] })),
      setTable: vi.fn(async () => undefined),
    },
    usage: [] as unknown[],
    listError: null as string | null,
  };
});

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => state.routing }));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderCooldowns: () => ({}),
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({
    data: { updatedAt: Date.now(), providers: state.usage },
    loading: false,
    refreshing: false,
    error: state.listError,
  }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/setup/ProviderSetupScreen", () => ({ ProviderSetupScreen: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ProviderDetailModal", () => ({ ProviderDetailModal: () => null }));
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

import { ProvidersSection } from "@/components/settings/ProvidersSection";

const account = (name: string) => ({
  id: `openai-codex:${name}`,
  provider: "openai-codex",
  source: "profile",
  type: "oauth",
  routable: true,
  accountKind: "subscription",
  customName: name,
  account: {
    provider: "openai-codex",
    profileSource: "oauth",
    email: `${name}@example.com`,
    planLabel: "ChatGPT Pro",
    fetchedAt: Date.now(),
  },
});
const usage = (name: string, limitResets?: unknown, reading: Record<string, unknown> = {}) => ({
  provider: "openai-codex",
  displayName: "ChatGPT",
  profileId: `openai-codex:${name}`,
  windows: [{ label: "Week", usedPercent: 100 }],
  ...(limitResets === undefined ? {} : { limitResets }),
  ...reading,
});
const reset = (usableNow: boolean) => ({
  count: 1,
  use: "arc",
  resets: [{ id: "r1", left: 1, refills: [], usableNow }],
});

/** The real accounts list with these accounts, and each one's mark. */
async function show(names: string[]) {
  state.request.mockImplementation(async (method: string) => {
    if (method === "onboard.status") return { ok: true, payload: { providers: names.map(account), accountOrder: {} } };
    if (method === "pools.list") return { ok: false, error: { code: "UNKNOWN", message: "unknown" } };
    if (method === "config.get") return { ok: true, payload: { config: {} } };
    return { ok: true, payload: {} };
  });
  render(
    <MemoryRouter>
      <ProvidersSection />
    </MemoryRouter>,
  );
  const row = (name: string) => document.querySelector(`[data-routing-row="openai-codex:${name}"]`);
  await waitFor(() => names.forEach((name) => expect(row(name)).not.toBeNull()));
  return (name: string) => row(name)!.querySelector("[data-limit-reset-mark]");
}

afterEach(() => {
  cleanup();
  state.listError = null;
});

describe("the limit reset mark on an account's row", () => {
  it("is green when one can be used, neutral when not yet, and absent without one", async () => {
    const names = ["ready", "waiting", "counted", "none", "odd"];
    state.usage = [
      usage("ready", reset(true)),
      usage("waiting", reset(false)),
      usage("counted", { count: 2, use: "link", resets: [] }),
      usage("none"),
      usage("odd", { count: 0 }),
    ];
    const mark = await show(names);

    expect(mark("ready")).toHaveAttribute("data-limit-reset-mark", "ready");
    expect(mark("ready")).toHaveTextContent("1 reset ready");
    expect(mark("waiting")).toHaveAttribute("data-limit-reset-mark", "not-yet");
    expect(mark("waiting")?.textContent).toBe("1 reset");
    // Only a count: nothing says whether one can be used, so the mark doesn't either.
    expect(mark("waiting")).toHaveAttribute("title", "This account has a limit reset.");
    expect(mark("counted")?.textContent).toBe("2 resets");
    expect(mark("counted")).toHaveAttribute("title", "This account has a limit reset.");
    expect(mark("none")).toBeNull();
    expect(mark("odd")).toBeNull();
  });

  it("keeps the count but doesn't say ready from an old or failed reading, and stays green while one refreshes", async () => {
    const issue = { refreshIssue: { message: "timed out", observedAt: 1 }, stale: true };
    state.usage = [
      usage("failed", reset(true), issue),
      usage("retrying", reset(true), { ...issue, refreshing: true }),
      usage("faulty", reset(true), { error: "timed out" }),
      usage("old", { ...reset(true), count: 3 }, { stale: true }),
      usage("refreshing", reset(true), { stale: true, refreshing: true }),
    ];
    const mark = await show(["failed", "retrying", "faulty", "old", "refreshing"]);
    for (const name of ["failed", "retrying", "faulty", "old"]) {
      expect(mark(name)).toHaveAttribute("data-limit-reset-mark", "last-known");
      expect(mark(name)?.textContent).toBe(name === "old" ? "3 resets" : "1 reset");
      expect(mark(name)).toHaveAttribute("title", "This account had a limit reset when its usage was last read.");
    }
    expect(mark("refreshing")?.textContent).toBe("1 reset ready");
  });

  it("leaves the account's plan whole beside it: the line wraps, and nothing cuts it short", async () => {
    state.usage = [usage("ready", reset(true))];
    const mark = await show(["ready"]);
    expect(mark("ready")).toHaveTextContent("1 reset ready");
    const line = within(mark("ready")!.closest<HTMLElement>("[data-routing-row]")!).getByText("ChatGPT · Direct · ChatGPT Pro");
    expect(line.closest(".truncate, .whitespace-nowrap")).toBeNull();
    expect(line).toHaveTextContent("Subscription");
  });

  it("doesn't say ready when the whole usage list couldn't be read again", async () => {
    state.listError = "usage.status failed";
    state.usage = [usage("listed", reset(true))];
    const mark = await show(["listed"]);
    expect(mark("listed")?.textContent).toBe("1 reset");
  });
});

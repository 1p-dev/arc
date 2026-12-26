/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PoolUsedByProjectRef } from "@/components/settings/pools/poolProjects";
import type { AccountPool } from "@/gateway/accountPools";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: [] as string[], rules: [], lists: [] })),
      setTable: vi.fn(async () => undefined),
    },
    project: {
      projects: [] as unknown[],
      projectsReadFailed: false,
      setSelectedProjectId: vi.fn(),
    },
  };
});

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/contexts/ProjectContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/ProjectContext")>()),
  useProjectOptional: () => state.project,
}));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => state.routing }));
vi.mock("@/gateway/providerUsage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/providerUsage")>()),
  invalidateProviderUsage: vi.fn(),
  clearAccountCooldown: vi.fn(async () => undefined),
  subscribeProviderUsageRefresh: vi.fn(() => () => {}),
}));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderCooldowns: () => ({}),
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: [] }, loading: false }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({
  ASSIST_PILL_CLASS: "",
  AssistPromptButton: () => null,
}));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ModelPickerModal", () => ({
  isModelFresh: () => true,
  modelVersion: () => 1,
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/add-account/AddAccountDialog", () => ({ AddAccountDialog: () => null }));

import { ProvidersSection } from "@/components/settings/ProvidersSection";

const ACCOUNT = {
  id: "anthropic:studio",
  provider: "anthropic",
  source: "profile",
  type: "oauth",
  accountKind: "subscription",
  customName: "Studio",
};

function makePool(id: string, name: string, accountOrder = [ACCOUNT.id]): AccountPool {
  return {
    id,
    name,
    isDefault: id === "default",
    revision: "rev-1",
    accountOrder,
    accountCount: accountOrder.length,
    strategy: { kind: "inherit" },
    allowedHarnessesPolicy: { mode: "all-compatible" },
  };
}

const DEFAULT_POOL = makePool("default", "Default Pool");
const WORK_POOL = makePool("work", "Work Pool");

function onWorkPool(...names: string[]): PoolUsedByProjectRef[] {
  return names.map((name) => ({ id: name.toLowerCase(), name, defaultPoolId: "work" }));
}

function answerRequests(pools: AccountPool[], keys: unknown[] = []) {
  const payloads: Record<string, unknown> = {
    "onboard.status": { providers: [ACCOUNT] },
    "config.get": { config: {} },
    "providers.available": { providers: [] },
    "routing.profiles.list": { profiles: [] },
    "models.purposes": { revision: 1, purposes: {} },
    "apikeys.list": { keys },
    "harnesses.signIns.list": { now: Date.now(), harness: "antigravity", signIns: [] },
    "harnesses.quota.get": {
      harness: "antigravity",
      now: Date.now(),
      hold: { thresholdPercent: 3 },
      machines: [],
    },
    "harnesses.pool.get": { transportMode: "endpoint-routed", poolId: "default" },
    "pools.list": { defaultPoolId: "default", agentPools: {}, unpooledProfileIds: [], pools },
  };
  state.request.mockImplementation(async (method: string) => ({
    type: "res",
    id: method,
    ok: true,
    payload: payloads[method] ?? {},
  }));
}

async function openWorkPool(): Promise<HTMLElement> {
  const { container } = render(
    <MemoryRouter>
      <ProvidersSection />
    </MemoryRouter>,
  );
  await waitFor(() => expect(container.querySelector('[data-pool-tab="work"]')).not.toBeNull());
  fireEvent.click(container.querySelector('[data-pool-tab="work"]')!);
  await waitFor(() => expect(container.querySelector('[data-pool-editor="work"]')).not.toBeNull());
  return container;
}

const LINE = "[data-pool-shared-projects]";

function lines(container: HTMLElement): string[] {
  return [...container.querySelectorAll(LINE)].map((el) => el.textContent ?? "");
}

function comesBefore(first: Element, second: Element): boolean {
  return Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
}

beforeEach(() => {
  state.request.mockReset();
  state.project.projects = [];
  state.project.projectsReadFailed = false;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  answerRequests([DEFAULT_POOL, WORK_POOL]);
});

afterEach(() => cleanup());

describe("a pool several projects share names them where it is changed", () => {
  it("stands above the accounts, the Allowed harnesses switches and the Advanced settings", async () => {
    state.project.projects = onWorkPool("Corner Shop", "Wholesale");
    const container = await openWorkPool();
    const words = "Corner Shop and Wholesale share this pool. A change here applies to both.";

    expect(lines(container)).toEqual([words]);
    expect(
      comesBefore(
        container.querySelector(LINE)!,
        container.querySelector('[data-row-remove-from-pool="anthropic:studio"]')!,
      ),
    ).toBe(true);

    fireEvent.click(container.querySelector("[data-allowed-harnesses-trigger]")!);
    const harnesses = container.querySelector("[data-pool-allowed-harnesses]")!;
    await waitFor(() => expect(harnesses.querySelector(LINE)?.textContent).toBe(words));
    expect(
      comesBefore(
        harnesses.querySelector(LINE)!,
        harnesses.querySelector("[data-allowed-harness-switch]")!,
      ),
    ).toBe(true);

    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    const advanced = container.querySelector("[data-pool-advanced]")!;
    await waitFor(() => expect(advanced.querySelector(LINE)?.textContent).toBe(words));
    expect(
      comesBefore(
        advanced.querySelector(LINE)!,
        advanced.querySelector("[data-pool-advanced-name]")!,
      ),
    ).toBe(true);
  });

  it("stands above a shared pool that has no accounts yet", async () => {
    answerRequests([DEFAULT_POOL, makePool("work", "Work Pool", [])]);
    state.project.projects = onWorkPool("Corner Shop", "Wholesale");
    const container = await openWorkPool();
    expect(
      comesBefore(
        container.querySelector(LINE)!,
        container.querySelector('[data-empty-custom-pool="work"]')!,
      ),
    ).toBe(true);
  });

  it("names all three of three, and the first two of more with the rest counted", async () => {
    state.project.projects = onWorkPool("Alpha", "Beta", "Gamma");
    expect(lines(await openWorkPool())).toEqual([
      "Alpha, Beta and Gamma share this pool. A change here applies to all three.",
    ]);
    cleanup();

    state.project.projects = onWorkPool("A", "B", "C", "D", "E", "F", "G", "H", "I", "J");
    expect(lines(await openWorkPool())).toEqual([
      "A, B and 8 other projects share this pool. A change here applies to all 10.",
    ]);
  });

  it("takes its names, order and count from the projects Used by lists", async () => {
    state.project.projects = [
      { id: "z", name: "Zeta", allowedPools: ["default", "work"] },
      { id: "other", name: "Elsewhere", defaultPoolId: "default" },
      { id: "none", name: "No Settings" },
      { id: "a", name: "Alpha", allowedPools: ["work"] },
    ];
    const container = await openWorkPool();
    const listed = [...container.querySelectorAll("[data-used-by-project]")].map((el) =>
      el.getAttribute("data-used-by-project"),
    );
    expect(listed).toEqual(["z", "a"]);
    expect(lines(container)).toEqual([
      "Zeta and Alpha share this pool. A change here applies to both.",
    ]);
  });

  it("replaces the count under Used by", async () => {
    state.project.projects = onWorkPool("Corner Shop", "Wholesale");
    const container = await openWorkPool();
    expect(container.querySelector("[data-pool-used-by]")).not.toBeNull();
    expect(container.querySelector("[data-pool-shared-projects-note]")).toBeNull();
  });

  it("adds nothing to a pool one project uses, and keeps what Used by said", async () => {
    answerRequests(
      [DEFAULT_POOL, WORK_POOL],
      [
        {
          id: "key-1",
          name: "Till",
          keyPrefix: "p1_till",
          scopes: ["completions"],
          allowedModels: null,
          createdAt: 1,
          expiresAt: null,
          revokedAt: null,
          lastUsedAt: null,
          useCount: 0,
          poolId: "work",
        },
      ],
    );
    state.project.projects = onWorkPool("Market Stall");
    const container = await openWorkPool();
    fireEvent.click(container.querySelector("[data-allowed-harnesses-trigger]")!);
    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    await waitFor(() =>
      expect(container.querySelector("[data-pool-shared-projects-note]")?.textContent).toContain(
        "1 project and 1 API key",
      ),
    );
    expect(lines(container)).toEqual([]);
  });

  it("gives no names and no number when the project list couldn't be read", async () => {
    const words =
      "Couldn't read which projects use this pool. A change here may apply to more than one.";
    state.project.projectsReadFailed = true;
    expect(lines(await openWorkPool())).toEqual([words]);
    cleanup();

    // A failed refresh leaves the earlier list in place, which may be out of date.
    state.project.projects = onWorkPool("Corner Shop", "Wholesale");
    const container = await openWorkPool();
    expect(lines(container)).toEqual([words]);
    expect(container.querySelector("[data-pool-shared-projects-note]")).toBeNull();
  });
});

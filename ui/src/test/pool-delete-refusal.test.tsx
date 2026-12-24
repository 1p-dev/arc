/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteAccountPool, type AccountPool } from "@/gateway/accountPools";
import type { ResponseFrame } from "@/gateway/types";
import { PROJECT_ADVANCED_ROUTE } from "@/lib/project-routes";
import { splitPoolDeleteRefusalUsers } from "@/lib/pool-delete-refusal";

const state = vi.hoisted(() => {
  const request = vi.fn();
  const setSelectedProjectId = vi.fn();
  return {
    request,
    setSelectedProjectId,
    gateway: {
      status: "connected",
      request,
      on: vi.fn(() => () => {}),
      onStatus: vi.fn(() => () => {}),
    },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: [], rules: [], lists: [] })),
      setTable: vi.fn(async (_table: unknown) => undefined),
    },
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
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
  subscribeProviderUsageRefresh: vi.fn(() => () => {}),
}));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderCooldowns: () => ({}),
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: [] }, loading: false }),
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProjectOptional: () => ({
    projects: [
      { id: "proj-beta", name: "Beta Project", defaultPoolId: "alpha-pool" },
      { id: "proj-north", name: "North Project", allowedPools: ["alpha-pool"] },
    ],
    setSelectedProjectId: state.setSelectedProjectId,
  }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/add-account/AddAccountDialog", () => ({ AddAccountDialog: () => null }));
vi.mock("@/components/ProviderDetailModal", () => ({
  ProviderDetailModal: ({ open, profileId }: { open?: boolean; profileId?: string }) =>
    open ? <div data-test-provider-detail={profileId ?? ""} /> : null,
}));

import { ProvidersSection } from "@/components/settings/ProvidersSection";

type TestProviderAccount = {
  id: string;
  provider: string;
  source: string;
  type: string;
  accountKind: string;
  customName: string;
};

const ACCOUNT_ALPHA: TestProviderAccount = {
  id: "anthropic:acct-alpha",
  provider: "anthropic",
  source: "profile",
  type: "oauth",
  accountKind: "subscription",
  customName: "Account Alpha",
};

const ACCOUNT_SOLO: TestProviderAccount = {
  id: "anthropic:acct-3",
  provider: "anthropic",
  source: "profile",
  type: "oauth",
  accountKind: "subscription",
  customName: "Account 3",
};

const ACCOUNT_SOLO_TWO: TestProviderAccount = {
  id: "anthropic:acct-4",
  provider: "anthropic",
  source: "profile",
  type: "oauth",
  accountKind: "subscription",
  customName: "Account 4",
};

function countOccurrences(haystack: string | null | undefined, needle: string): number {
  if (typeof haystack !== "string" || needle.length === 0) return 0;
  return haystack.split(needle).length - 1;
}

function requireElement(root: ParentNode, selector: string): HTMLElement {
  const el = root.querySelector(selector);
  if (!(el instanceof HTMLElement)) {
    throw new Error(`Expected element matching ${selector}`);
  }
  return el;
}

function makePool(overrides: Partial<AccountPool> & Pick<AccountPool, "id" | "name">): AccountPool {
  const accountOrder = overrides.accountOrder ?? [];
  return {
    isDefault: overrides.id === "default",
    accountOrder,
    strategy: { kind: "inherit" },
    accountCount: overrides.accountCount ?? accountOrder.length,
    ...overrides,
  };
}

beforeEach(() => {
  state.request.mockReset();
  state.setSelectedProjectId.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  state.toast.info.mockReset();
});

afterEach(() => {
  cleanup();
});

/** A gateway reply as the client hands it back; extra fields (a flat refusal) ride along as sent. */
const frame = (body: Record<string, unknown>): ResponseFrame =>
  ({ type: "res", id: "test", ...body }) as unknown as ResponseFrame;

describe("deleteAccountPool wire contract", () => {
  it("reads a gateway-envelope pool_in_use refusal and sends only { id }", async () => {
    const req = vi.fn(async () => frame({
      ok: false,
      error: {
        code: "pool_in_use",
        message: "Alpha Pool is still used by Beta Project. Move them to another pool first.",
        details: {
          poolId: "alpha-pool",
          poolName: "Alpha Pool",
          users: [
            { kind: "project", id: "proj-beta", name: "Beta Project" },
            { kind: "account", id: "anthropic:acct-3", name: "Account 3" },
          ],
        },
      },
    }));

    const refusal = await deleteAccountPool({ request: req }, "alpha-pool", "Alpha Pool");
    expect(req).toHaveBeenCalledWith("pools.delete", { id: "alpha-pool" });
    expect(refusal).toEqual({
      ok: false,
      code: "pool_in_use",
      poolId: "alpha-pool",
      poolName: "Alpha Pool",
      users: [
        { kind: "project", id: "proj-beta", name: "Beta Project" },
        { kind: "account", id: "anthropic:acct-3", name: "Account 3" },
      ],
      message: "Alpha Pool is still used by Beta Project. Move them to another pool first.",
    });
  });

  it("reads a flat pool_in_use refusal payload too", async () => {
    const req = vi.fn(async () => frame({
      ok: false,
      code: "pool_in_use",
      poolId: "alpha-pool",
      poolName: "Alpha Pool",
      users: [{ kind: "agent", id: "helper-bot", name: "Helper Bot" }],
      message: "Alpha Pool is still used by Helper Bot. Move them to another pool first.",
    }));

    const refusal = await deleteAccountPool({ request: req }, "alpha-pool");
    expect(refusal).toMatchObject({
      ok: false,
      code: "pool_in_use",
      poolId: "alpha-pool",
      poolName: "Alpha Pool",
      users: [{ kind: "agent", id: "helper-bot", name: "Helper Bot" }],
    });
  });

  it("preserves harness users on the wire and does not count them as accounts", async () => {
    const req = vi.fn(async () =>
      frame({
        ok: false,
        error: {
          code: "pool_in_use",
          message: "Alpha Pool is still used by Claude Code. Move them to another pool first.",
          details: {
            poolId: "alpha-pool",
            poolName: "Alpha Pool",
            users: [{ kind: "harness", id: "claude", name: "Claude Code" }],
          },
        },
      }),
    );

    const refusal = await deleteAccountPool({ request: req }, "alpha-pool", "Alpha Pool");
    expect(refusal).toEqual({
      ok: false,
      code: "pool_in_use",
      poolId: "alpha-pool",
      poolName: "Alpha Pool",
      users: [{ kind: "harness", id: "claude", name: "Claude Code" }],
      message: "Alpha Pool is still used by Claude Code. Move them to another pool first.",
    });
    expect(splitPoolDeleteRefusalUsers(refusal!.users)).toEqual({
      usedBy: [{ kind: "harness", id: "claude", name: "Claude Code" }],
      onlyInPoolAccounts: [],
    });
  });

  it("reads the gateway's real frame carrying both payload and error with details", async () => {
    const req = vi.fn(async () =>
      frame({
        ok: false,
        payload: {
          ok: false,
          code: "pool_in_use",
          poolId: "alpha-pool",
          poolName: "Alpha Pool",
          users: [
            { kind: "project", id: "proj-beta", name: "Beta Project" },
            { kind: "harness", id: "claude", name: "Claude Code" },
          ],
          message: "Alpha Pool is still used by Beta Project and Claude Code. Move them to another pool first.",
        },
        error: {
          code: "pool_in_use",
          message: "Alpha Pool is still used by Beta Project and Claude Code. Move them to another pool first.",
          details: {
            poolId: "alpha-pool",
            poolName: "Alpha Pool",
            users: [
              { kind: "project", id: "proj-beta", name: "Beta Project" },
              { kind: "harness", id: "claude", name: "Claude Code" },
            ],
          },
        },
      }),
    );

    const refusal = await deleteAccountPool({ request: req }, "alpha-pool", "Alpha Pool");
    expect(refusal).toEqual({
      ok: false,
      code: "pool_in_use",
      poolId: "alpha-pool",
      poolName: "Alpha Pool",
      users: [
        { kind: "project", id: "proj-beta", name: "Beta Project" },
        { kind: "harness", id: "claude", name: "Claude Code" },
      ],
      message: "Alpha Pool is still used by Beta Project and Claude Code. Move them to another pool first.",
    });
  });

  it("keeps unknown user kinds on the wire and counts them as non-account users", async () => {
    const req = vi.fn(async () =>
      frame({
        ok: false,
        error: {
          code: "pool_in_use",
          message: "Alpha Pool is still used by Nightly deploy. Move them to another pool first.",
          details: {
            poolId: "alpha-pool",
            poolName: "Alpha Pool",
            users: [{ kind: "workflow", id: "wf-deploy", name: "Nightly deploy" }],
          },
        },
      }),
    );

    const refusal = await deleteAccountPool({ request: req }, "alpha-pool", "Alpha Pool");
    expect(refusal?.users).toEqual([{ kind: "workflow", id: "wf-deploy", name: "Nightly deploy" }]);
    expect(splitPoolDeleteRefusalUsers(refusal!.users)).toEqual({
      usedBy: [{ kind: "workflow", id: "wf-deploy", name: "Nightly deploy" }],
      onlyInPoolAccounts: [],
    });
  });

  it("resolves undefined for an unused pool delete and rejects Default Pool refusal as sent", async () => {
    const okReq = vi.fn(async () => frame({ ok: true, payload: { ok: true } }));
    await expect(deleteAccountPool({ request: okReq }, "alpha-pool")).resolves.toBeUndefined();

    const defaultRefuseReq = vi.fn(async () => frame({
      ok: false,
      error: { code: "INVALID_REQUEST", message: "Default Pool cannot be deleted." },
    }));
    await expect(deleteAccountPool({ request: defaultRefuseReq }, "default")).rejects.toThrow(
      "Default Pool cannot be deleted.",
    );
  });
});

describe("pool delete refusal UI in ProvidersSection", () => {
  function mountSection(
    initialPools: AccountPool[],
    onDelete: (params?: Record<string, unknown>) => unknown,
    providers: readonly TestProviderAccount[] = [ACCOUNT_ALPHA, ACCOUNT_SOLO],
  ) {
    let pools = [...initialPools];
    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "onboard.status") {
        return frame({ ok: true, payload: { providers } });
      }
      if (method === "config.get") return frame({ ok: true, payload: { config: {} } });
      if (method === "pools.list") {
        return frame({ ok: true, payload: { defaultPoolId: "default", pools } });
      }
      if (method === "pools.delete") {
        const res = onDelete(params);
        if (res && typeof res === "object" && "ok" in res && (res as { ok?: boolean }).ok === true) {
          pools = pools.filter((p) => p.id !== params?.id);
        }
        return res;
      }
      if (method === "routing.profiles.list") return frame({ ok: true, payload: { profiles: [] } });
      return frame({ ok: false, error: { message: "unknown" } });
    });

    return render(
      <MemoryRouter initialEntries={["/admin/accounts"]}>
        <ProvidersSection />
      </MemoryRouter>,
    );
  }

  it("a project uses the pool: delete is refused, shown, and nothing changes", async () => {
    const pools: AccountPool[] = [
      makePool({ id: "default", name: "Default Pool", isDefault: true, accountOrder: [ACCOUNT_ALPHA.id] }),
      makePool({ id: "alpha-pool", name: "Alpha Pool", accountOrder: [ACCOUNT_ALPHA.id] }),
    ];

    const { container } = mountSection(pools, () =>
      frame({
        ok: false,
        error: {
          code: "pool_in_use",
          message: "Alpha Pool is still used by Beta Project. Move them to another pool first.",
          details: {
            poolId: "alpha-pool",
            poolName: "Alpha Pool",
            users: [{ kind: "project", id: "proj-beta", name: "Beta Project" }],
          },
        },
      }),
    );

    await waitFor(() => expect(container.querySelector('[data-pool-tab="alpha-pool"]')).not.toBeNull());
    fireEvent.click(requireElement(container, '[data-pool-tab="alpha-pool"]'));
    await waitFor(() => expect(container.querySelector('[data-pool-advanced="alpha-pool"]')).not.toBeNull());

    fireEvent.click(requireElement(container, "[data-pool-advanced-trigger]"));
    expect(document.body.textContent).not.toContain("falls back to Default Pool");

    fireEvent.click(requireElement(container, "[data-pool-delete-trigger]"));
    const confirmDialog = await screen.findByRole("alertdialog");
    expect(confirmDialog.textContent).not.toContain("falls back to Default Pool");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete pool" }));

    const refusedDialog = await waitFor(() =>
      requireElement(document, '[data-pool-delete-confirm][data-pool-delete-refused="true"]'),
    );

    expect(within(refusedDialog).getByText("Can't delete Alpha Pool")).toBeInTheDocument();
    expect(requireElement(refusedDialog, "[data-pool-delete-refusal-message]").textContent).toBe(
      "Alpha Pool is still used by Beta Project. Move them to another pool first.",
    );

    const betaLink = requireElement(refusedDialog, '[data-pool-refusal-user="project:proj-beta"]');
    expect(betaLink.tagName).toBe("A");
    expect(betaLink.textContent).toContain("Beta Project");
    expect(betaLink.getAttribute("href")).toBe(PROJECT_ADVANCED_ROUTE);
    expect(document.body.textContent).not.toContain("falls back to Default Pool");

    fireEvent.click(within(refusedDialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    const alphaTab = requireElement(container, '[data-pool-tab="alpha-pool"]');
    expect(alphaTab.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector('[data-pool-advanced="alpha-pool"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain("falls back to Default Pool");

    const deleteCalls = state.request.mock.calls.filter(([method]) => method === "pools.delete");
    expect(deleteCalls).toEqual([["pools.delete", { id: "alpha-pool" }]]);

    const otherWriteMethods = new Set([
      "pools.update",
      "pools.assignProject",
      "pools.removeAccount",
      "onboard.auth.remove",
    ]);
    const otherWriteCalls = state.request.mock.calls.filter(([method]) =>
      otherWriteMethods.has(String(method)),
    );
    expect(otherWriteCalls).toEqual([]);
    expect(state.toast.success).not.toHaveBeenCalled();
  });

  it("a harness uses the pool: shown in the Harnesses group with link, not counted as an account", async () => {
    const pools: AccountPool[] = [
      makePool({ id: "default", name: "Default Pool", isDefault: true, accountOrder: [ACCOUNT_ALPHA.id] }),
      makePool({ id: "alpha-pool", name: "Alpha Pool", accountOrder: [ACCOUNT_ALPHA.id] }),
    ];

    const { container } = mountSection(pools, () =>
      frame({
        ok: false,
        error: {
          code: "pool_in_use",
          message:
            "Alpha Pool is still used by Helper Bot, Claude Code and Release check. Move them to another pool first.",
          details: {
            poolId: "alpha-pool",
            poolName: "Alpha Pool",
            users: [
              { kind: "agent", id: "helper-bot", name: "Helper Bot" },
              { kind: "harness", id: "claude", name: "Claude Code" },
              { kind: "session", id: "sess-1", name: "Release check" },
            ],
          },
        },
      }),
    );

    await waitFor(() => expect(container.querySelector('[data-pool-tab="alpha-pool"]')).not.toBeNull());
    fireEvent.click(requireElement(container, '[data-pool-tab="alpha-pool"]'));
    await waitFor(() => expect(container.querySelector('[data-pool-advanced="alpha-pool"]')).not.toBeNull());

    fireEvent.click(requireElement(container, "[data-pool-advanced-trigger]"));
    fireEvent.click(requireElement(container, "[data-pool-delete-trigger]"));
    const confirmDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete pool" }));

    const refusedDialog = await waitFor(() =>
      requireElement(document, '[data-pool-delete-confirm][data-pool-delete-refused="true"]'),
    );

    expect(requireElement(refusedDialog, "[data-pool-delete-refusal-message]").textContent).toBe(
      "Alpha Pool is still used by Helper Bot, Claude Code and Release check. Move them to another pool first.",
    );

    const usedByList = requireElement(refusedDialog, "[data-pool-delete-refusal-list]");
    const groupOrder = Array.from(usedByList.querySelectorAll("[data-pool-refusal-group]")).map(
      (el) => el.getAttribute("data-pool-refusal-group"),
    );
    expect(groupOrder).toEqual(["agent", "harness", "session"]);

    const harnessGroup = requireElement(usedByList, '[data-pool-refusal-group="harness"]');
    expect(requireElement(harnessGroup, "p").textContent).toBe("Harnesses");

    const harnessLink = requireElement(harnessGroup, '[data-pool-refusal-user="harness:claude"]');
    expect(harnessLink.tagName).toBe("A");
    expect(harnessLink.getAttribute("href")).toBe("/admin/harnesses/claude");
    expect(harnessLink.textContent).toContain("Claude Code");
    expect(harnessLink.textContent).toContain("Harnesses");

    expect(refusedDialog.querySelector("[data-pool-delete-refusal-accounts]")).toBeNull();
    expect(usedByList.querySelector('[data-pool-refusal-group="account"]')).toBeNull();
  });

  it("falls back to /admin/harnesses?tab=harnesses when a harness id is not a valid harness name", async () => {
    const pools: AccountPool[] = [
      makePool({ id: "default", name: "Default Pool", isDefault: true, accountOrder: [ACCOUNT_ALPHA.id] }),
      makePool({ id: "alpha-pool", name: "Alpha Pool", accountOrder: [ACCOUNT_ALPHA.id] }),
    ];

    const { container } = mountSection(pools, () =>
      frame({
        ok: false,
        error: {
          code: "pool_in_use",
          message: "Alpha Pool is still used by Custom harness. Move them to another pool first.",
          details: {
            poolId: "alpha-pool",
            poolName: "Alpha Pool",
            users: [{ kind: "harness", id: "../Bad Harness", name: "Custom harness" }],
          },
        },
      }),
    );

    await waitFor(() => expect(container.querySelector('[data-pool-tab="alpha-pool"]')).not.toBeNull());
    fireEvent.click(requireElement(container, '[data-pool-tab="alpha-pool"]'));
    await waitFor(() => expect(container.querySelector('[data-pool-advanced="alpha-pool"]')).not.toBeNull());

    fireEvent.click(requireElement(container, "[data-pool-advanced-trigger]"));
    fireEvent.click(requireElement(container, "[data-pool-delete-trigger]"));
    const confirmDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete pool" }));

    const refusedDialog = await waitFor(() =>
      requireElement(document, '[data-pool-delete-confirm][data-pool-delete-refused="true"]'),
    );

    const harnessLink = requireElement(refusedDialog, '[data-pool-refusal-user="harness:../Bad Harness"]');
    expect(harnessLink.tagName).toBe("A");
    expect(harnessLink.getAttribute("href")).toBe("/admin/harnesses?tab=harnesses");
  });

  it("shows unknown user kinds in both the heading and an unlinked Other group at the end", async () => {
    const pools: AccountPool[] = [
      makePool({ id: "default", name: "Default Pool", isDefault: true, accountOrder: [ACCOUNT_ALPHA.id] }),
      makePool({ id: "alpha-pool", name: "Alpha Pool", accountOrder: [ACCOUNT_ALPHA.id] }),
    ];

    const { container } = mountSection(pools, () =>
      frame({
        ok: false,
        payload: {
          ok: false,
          code: "pool_in_use",
          poolId: "alpha-pool",
          poolName: "Alpha Pool",
          users: [
            { kind: "project", id: "proj-beta", name: "Beta Project" },
            { kind: "workflow", id: "wf-deploy", name: "Nightly deploy" },
          ],
          message:
            "Alpha Pool is still used by Beta Project and Nightly deploy. Move them to another pool first.",
        },
        error: {
          code: "pool_in_use",
          message:
            "Alpha Pool is still used by Beta Project and Nightly deploy. Move them to another pool first.",
          details: {
            poolId: "alpha-pool",
            poolName: "Alpha Pool",
            users: [
              { kind: "project", id: "proj-beta", name: "Beta Project" },
              { kind: "workflow", id: "wf-deploy", name: "Nightly deploy" },
            ],
          },
        },
      }),
    );

    await waitFor(() => expect(container.querySelector('[data-pool-tab="alpha-pool"]')).not.toBeNull());
    fireEvent.click(requireElement(container, '[data-pool-tab="alpha-pool"]'));
    await waitFor(() => expect(container.querySelector('[data-pool-advanced="alpha-pool"]')).not.toBeNull());

    fireEvent.click(requireElement(container, "[data-pool-advanced-trigger]"));
    fireEvent.click(requireElement(container, "[data-pool-delete-trigger]"));
    const confirmDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete pool" }));

    const refusedDialog = await waitFor(() =>
      requireElement(document, '[data-pool-delete-confirm][data-pool-delete-refused="true"]'),
    );

    expect(requireElement(refusedDialog, "[data-pool-delete-refusal-message]").textContent).toBe(
      "Alpha Pool is still used by Beta Project and Nightly deploy. Move them to another pool first.",
    );

    const usedByList = requireElement(refusedDialog, "[data-pool-delete-refusal-list]");
    const groupOrder = Array.from(usedByList.querySelectorAll("[data-pool-refusal-group]")).map(
      (el) => el.getAttribute("data-pool-refusal-group"),
    );
    expect(groupOrder).toEqual(["project", "other"]);

    const otherGroup = requireElement(usedByList, '[data-pool-refusal-group="other"]');
    expect(requireElement(otherGroup, "p").textContent).toBe("Other");
    const otherRow = requireElement(otherGroup, '[data-pool-refusal-user="workflow:wf-deploy"]');
    expect(otherRow.tagName).not.toBe("A");
    expect(otherRow.textContent).toContain("Nightly deploy");
    expect(usedByList.querySelector('[data-pool-refusal-user="session:wf-deploy"]')).toBeNull();
  });

  it("shows the refusal message, grouped non-account users with links, accounts on their own line, and Cancel only", async () => {
    const pools: AccountPool[] = [
      makePool({ id: "default", name: "Default Pool", isDefault: true, accountOrder: [ACCOUNT_ALPHA.id] }),
      makePool({ id: "alpha-pool", name: "Alpha Pool", accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_SOLO.id] }),
    ];

    const { container } = mountSection(pools, () =>
      frame({
        ok: false,
        error: {
          code: "pool_in_use",
          message:
            "Alpha Pool is still used by Beta Project, North Project, Helper Bot, Release check and CI key. Move them to another pool first.",
          details: {
            poolId: "alpha-pool",
            poolName: "Alpha Pool",
            users: [
              { kind: "project", id: "proj-beta", name: "Beta Project" },
              { kind: "project", id: "proj-north", name: "North Project" },
              { kind: "agent", id: "helper-bot", name: "Helper Bot" },
              { kind: "session", id: "sess-1", name: "Release check" },
              { kind: "apiKey", id: "key-ci", name: "CI key" },
              { kind: "account", id: "anthropic:acct-3", name: "Account 3" },
            ],
          },
        },
      }),
    );

    await waitFor(() => expect(container.querySelector('[data-pool-tab="alpha-pool"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="alpha-pool"]')!);
    await waitFor(() => expect(container.querySelector('[data-pool-advanced="alpha-pool"]')).not.toBeNull());

    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);

    // Delete row wording has no "falls back to Default Pool".
    const rowDescription = container.querySelector("[data-pool-delete-row-description]");
    expect(rowDescription?.textContent).toBe("Arc refuses while anything still uses it.");
    expect(container.textContent).not.toContain("falls back to Default Pool");

    fireEvent.click(container.querySelector("[data-pool-delete-trigger]")!);
    const confirmDialog = await screen.findByRole("alertdialog");
    expect(confirmDialog.textContent).not.toContain("falls back to Default Pool");
    expect(confirmDialog.textContent).toContain(
      "Arc refuses if any project, agent, harness, session or API key still uses Alpha Pool, or if an account is only in this pool.",
    );
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete pool" }));

    const refusedDialog = await waitFor(() => {
      const el = document.querySelector('[data-pool-delete-confirm][data-pool-delete-refused="true"]') as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });

    expect(within(refusedDialog).getByText("Can't delete Alpha Pool")).toBeInTheDocument();
    expect(
      within(refusedDialog).getByText(
        "Alpha Pool is still used by Beta Project, North Project, Helper Bot, Release check and CI key. Move them to another pool first.",
      ),
    ).toBeInTheDocument();

    // Grouped non-account users with links.
    const usedByList = refusedDialog.querySelector("[data-pool-delete-refusal-list]") as HTMLElement;
    expect(usedByList).not.toBeNull();
    expect(usedByList.querySelector('[data-pool-refusal-group="project"]')).not.toBeNull();
    expect(usedByList.querySelector('[data-pool-refusal-group="agent"]')).not.toBeNull();
    expect(usedByList.querySelector('[data-pool-refusal-group="session"]')).not.toBeNull();
    expect(usedByList.querySelector('[data-pool-refusal-group="apiKey"]')).not.toBeNull();
    // Accounts do NOT appear in the "still used by" grouped list.
    expect(usedByList.querySelector('[data-pool-refusal-group="account"]')).toBeNull();

    const betaLink = usedByList.querySelector('[data-pool-refusal-user="project:proj-beta"]') as HTMLAnchorElement;
    expect(betaLink.getAttribute("href")).toBe(PROJECT_ADVANCED_ROUTE);

    const agentLink = usedByList.querySelector('[data-pool-refusal-user="agent:helper-bot"]') as HTMLAnchorElement;
    expect(agentLink.getAttribute("href")).toBe("/agents/helper-bot/settings/models");

    const apiKeyLink = usedByList.querySelector('[data-pool-refusal-user="apiKey:key-ci"]') as HTMLAnchorElement;
    expect(apiKeyLink.getAttribute("href")).toBe("/admin/api-keys");

    const sessionRow = usedByList.querySelector('[data-pool-refusal-user="session:sess-1"]') as HTMLElement;
    expect(sessionRow.tagName).not.toBe("A");
    expect(sessionRow.textContent).toContain("Release check");

    // Account only in this pool gets its own refusal line with a ?account= link to Accounts.
    const accountsBlock = refusedDialog.querySelector("[data-pool-delete-refusal-accounts]") as HTMLElement;
    expect(accountsBlock).not.toBeNull();
    const accountLink = accountsBlock.querySelector('[data-pool-refusal-account="anthropic:acct-3"]') as HTMLAnchorElement;
    expect(accountLink).not.toBeNull();
    expect(accountLink.getAttribute("href")).toBe("/admin/accounts?account=anthropic%3Aacct-3");
    expect(accountLink.textContent).toContain(
      "Account 3 is only in this pool: add it to another pool or disconnect it first.",
    );

    // Cancel only: no move or disconnect button, and PoolMembershipDialog never opens.
    const buttons = within(refusedDialog).getAllByRole("button").map((b) => b.textContent?.trim());
    expect(buttons).toEqual(["Cancel"]);
    expect(refusedDialog.textContent).not.toContain("Move them to Default");
    expect(refusedDialog.textContent).not.toContain("Disconnect and delete");
    expect(document.querySelector("[data-pool-membership-dialog]")).toBeNull();

    // Clicking a project link selects that project.
    fireEvent.click(betaLink);
    expect(state.setSelectedProjectId).toHaveBeenCalledWith("proj-beta");
  });

  it("shows single-account heading and opens that account's detail window on click", async () => {
    const pools: AccountPool[] = [
      makePool({ id: "default", name: "Default Pool", isDefault: true, accountOrder: [ACCOUNT_ALPHA.id] }),
      makePool({ id: "alpha-pool", name: "Alpha Pool", accountOrder: [ACCOUNT_SOLO.id] }),
    ];

    const { container } = mountSection(pools, () =>
      frame({
        ok: false,
        error: {
          code: "pool_in_use",
          message: "Account 3 is only in this pool: add it to another pool or disconnect it first.",
          details: {
            poolId: "alpha-pool",
            poolName: "Alpha Pool",
            users: [{ kind: "account", id: "anthropic:acct-3", name: "Account 3" }],
          },
        },
      }),
    );

    await waitFor(() => expect(container.querySelector('[data-pool-tab="alpha-pool"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="alpha-pool"]')!);
    await waitFor(() => expect(container.querySelector('[data-pool-advanced="alpha-pool"]')).not.toBeNull());

    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    fireEvent.click(container.querySelector("[data-pool-delete-trigger]")!);
    const confirmDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete pool" }));

    const refusedDialog = await waitFor(() => {
      const el = document.querySelector('[data-pool-delete-confirm][data-pool-delete-refused="true"]') as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });

    expect(requireElement(refusedDialog, "[data-pool-delete-refusal-message]").textContent).toBe(
      "This account is only in Alpha Pool.",
    );
    expect(refusedDialog.querySelector("[data-pool-delete-refusal-list]")).toBeNull();
    const accountLink = refusedDialog.querySelector('[data-pool-refusal-account="anthropic:acct-3"]') as HTMLAnchorElement;
    expect(accountLink).not.toBeNull();
    expect(accountLink.getAttribute("href")).toBe("/admin/accounts?account=anthropic%3Aacct-3");
    const buttons = within(refusedDialog).getAllByRole("button").map((b) => b.textContent?.trim());
    expect(buttons).toEqual(["Cancel"]);

    // Clicking the account row closes the refusal dialog and opens that account's detail modal.
    fireEvent.click(accountLink);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(document.querySelector('[data-test-provider-detail="anthropic:acct-3"]')).not.toBeNull();
  });

  it("deduplicates accounts when the runtime combines still-used-by and orphaned-account sentences", async () => {
    const pools: AccountPool[] = [
      makePool({ id: "default", name: "Default Pool", isDefault: true, accountOrder: [ACCOUNT_ALPHA.id] }),
      makePool({
        id: "alpha-pool",
        name: "Alpha Pool",
        accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_SOLO.id, ACCOUNT_SOLO_TWO.id],
      }),
    ];

    const { container } = mountSection(
      pools,
      () =>
        frame({
          ok: false,
          error: {
            code: "pool_in_use",
            message:
              "Alpha Pool is still used by Beta Project and Helper Bot. Move them to another pool first. Account 3 is only in this pool: add it to another pool or disconnect it first. Account 4 is only in this pool: add it to another pool or disconnect it first.",
            details: {
              poolId: "alpha-pool",
              poolName: "Alpha Pool",
              users: [
                { kind: "project", id: "proj-beta", name: "Beta Project" },
                { kind: "agent", id: "helper-bot", name: "Helper Bot" },
                { kind: "account", id: "anthropic:acct-3", name: "Account 3" },
                { kind: "account", id: "anthropic:acct-4", name: "Account 4" },
              ],
            },
          },
        }),
      [ACCOUNT_ALPHA, ACCOUNT_SOLO, ACCOUNT_SOLO_TWO],
    );

    await waitFor(() => expect(container.querySelector('[data-pool-tab="alpha-pool"]')).not.toBeNull());
    fireEvent.click(requireElement(container, '[data-pool-tab="alpha-pool"]'));
    await waitFor(() => expect(container.querySelector('[data-pool-advanced="alpha-pool"]')).not.toBeNull());

    fireEvent.click(requireElement(container, "[data-pool-advanced-trigger]"));
    fireEvent.click(requireElement(container, "[data-pool-delete-trigger]"));
    const confirmDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete pool" }));

    const refusedDialog = await waitFor(() =>
      requireElement(document, '[data-pool-delete-confirm][data-pool-delete-refused="true"]'),
    );

    const heading = requireElement(refusedDialog, "[data-pool-delete-refusal-message]");
    expect(heading.textContent).toBe(
      "Alpha Pool is still used by Beta Project and Helper Bot. Move them to another pool first.",
    );
    expect(heading.textContent).not.toContain("Account 3");
    expect(heading.textContent).not.toContain("Account 4");

    expect(countOccurrences(refusedDialog.textContent, "Account 3")).toBe(1);
    expect(countOccurrences(refusedDialog.textContent, "Account 4")).toBe(1);
    expect(refusedDialog.querySelector('[data-pool-refusal-account="anthropic:acct-3"]')).not.toBeNull();
    expect(refusedDialog.querySelector('[data-pool-refusal-account="anthropic:acct-4"]')).not.toBeNull();
  });

  it("shows the accounts-only heading without repeating account lines when only accounts block delete", async () => {
    const pools: AccountPool[] = [
      makePool({ id: "default", name: "Default Pool", isDefault: true, accountOrder: [ACCOUNT_ALPHA.id] }),
      makePool({
        id: "alpha-pool",
        name: "Alpha Pool",
        accountOrder: [ACCOUNT_SOLO.id, ACCOUNT_SOLO_TWO.id],
      }),
    ];

    const { container } = mountSection(
      pools,
      () =>
        frame({
          ok: false,
          error: {
            code: "pool_in_use",
            message:
              "Account 3 is only in this pool: add it to another pool or disconnect it first. Account 4 is only in this pool: add it to another pool or disconnect it first.",
            details: {
              poolId: "alpha-pool",
              poolName: "Alpha Pool",
              users: [
                { kind: "account", id: "anthropic:acct-3", name: "Account 3" },
                { kind: "account", id: "anthropic:acct-4", name: "Account 4" },
              ],
            },
          },
        }),
      [ACCOUNT_ALPHA, ACCOUNT_SOLO, ACCOUNT_SOLO_TWO],
    );

    await waitFor(() => expect(container.querySelector('[data-pool-tab="alpha-pool"]')).not.toBeNull());
    fireEvent.click(requireElement(container, '[data-pool-tab="alpha-pool"]'));
    await waitFor(() => expect(container.querySelector('[data-pool-advanced="alpha-pool"]')).not.toBeNull());

    fireEvent.click(requireElement(container, "[data-pool-advanced-trigger]"));
    fireEvent.click(requireElement(container, "[data-pool-delete-trigger]"));
    const confirmDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete pool" }));

    const refusedDialog = await waitFor(() =>
      requireElement(document, '[data-pool-delete-confirm][data-pool-delete-refused="true"]'),
    );

    const heading = requireElement(refusedDialog, "[data-pool-delete-refusal-message]");
    expect(heading.textContent).toBe("These accounts are only in Alpha Pool.");
    expect(refusedDialog.querySelector("[data-pool-delete-refusal-list]")).toBeNull();
    expect(countOccurrences(refusedDialog.textContent, "Account 3")).toBe(1);
    expect(countOccurrences(refusedDialog.textContent, "Account 4")).toBe(1);
    expect(refusedDialog.querySelector('[data-pool-refusal-account="anthropic:acct-3"]')).not.toBeNull();
    expect(refusedDialog.querySelector('[data-pool-refusal-account="anthropic:acct-4"]')).not.toBeNull();
  });

  it("keeps the runtime refusal message as sent when users is empty", async () => {
    const pools: AccountPool[] = [
      makePool({ id: "default", name: "Default Pool", isDefault: true, accountOrder: [ACCOUNT_ALPHA.id] }),
      makePool({ id: "alpha-pool", name: "Alpha Pool", accountOrder: [ACCOUNT_ALPHA.id] }),
    ];

    const { container } = mountSection(pools, () =>
      frame({
        ok: false,
        error: {
          code: "pool_in_use",
          message: "Alpha Pool is still referenced by an active run.",
          details: {
            poolId: "alpha-pool",
            poolName: "Alpha Pool",
            users: [],
          },
        },
      }),
    );

    await waitFor(() => expect(container.querySelector('[data-pool-tab="alpha-pool"]')).not.toBeNull());
    fireEvent.click(requireElement(container, '[data-pool-tab="alpha-pool"]'));
    await waitFor(() => expect(container.querySelector('[data-pool-advanced="alpha-pool"]')).not.toBeNull());

    fireEvent.click(requireElement(container, "[data-pool-advanced-trigger]"));
    fireEvent.click(requireElement(container, "[data-pool-delete-trigger]"));
    const confirmDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete pool" }));

    const refusedDialog = await waitFor(() =>
      requireElement(document, '[data-pool-delete-confirm][data-pool-delete-refused="true"]'),
    );

    const heading = requireElement(refusedDialog, "[data-pool-delete-refusal-message]");
    expect(heading.textContent).toBe("Alpha Pool is still referenced by an active run.");
    expect(refusedDialog.querySelector("[data-pool-delete-refusal-scroll]")).toBeNull();
  });

  it("deletes an unused pool as today", async () => {
    const pools: AccountPool[] = [
      makePool({ id: "default", name: "Default Pool", isDefault: true, accountOrder: [ACCOUNT_ALPHA.id] }),
      makePool({ id: "spare-pool", name: "Spare Pool", accountOrder: [ACCOUNT_ALPHA.id] }),
    ];
    const deleteCalls: Array<Record<string, unknown>> = [];

    const { container } = mountSection(pools, (params) => {
      deleteCalls.push(params ?? {});
      return frame({ ok: true, payload: { ok: true } });
    });

    await waitFor(() => expect(container.querySelector('[data-pool-tab="spare-pool"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="spare-pool"]')!);
    await waitFor(() => expect(container.querySelector('[data-pool-advanced="spare-pool"]')).not.toBeNull());

    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    fireEvent.click(container.querySelector("[data-pool-delete-trigger]")!);
    const confirmDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete pool" }));

    await waitFor(() => expect(deleteCalls).toEqual([{ id: "spare-pool" }]));
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith("Deleted Spare Pool."));
    expect(container.querySelector('[data-pool-tab="spare-pool"]')).toBeNull();
  });

  it("keeps Default Pool undeletable in the UI and shows other refusal messages as sent", async () => {
    const pools: AccountPool[] = [
      makePool({ id: "default", name: "Default Pool", isDefault: true, accountOrder: [ACCOUNT_ALPHA.id] }),
      makePool({ id: "alpha-pool", name: "Alpha Pool", accountOrder: [ACCOUNT_ALPHA.id] }),
    ];

    const { container } = mountSection(pools, () =>
      frame({
        ok: false,
        error: { code: "INVALID_REQUEST", message: "Pool store is busy. Try again." },
      }),
    );

    // Default Pool exposes no Delete pool trigger.
    await waitFor(() => expect(container.querySelector('[data-pool-advanced="default"]')).not.toBeNull());
    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    expect(container.querySelector("[data-pool-delete-trigger]")).toBeNull();

    // Another refusal message from pools.delete is shown as sent.
    fireEvent.click(container.querySelector('[data-pool-tab="alpha-pool"]')!);
    await waitFor(() => expect(container.querySelector('[data-pool-advanced="alpha-pool"]')).not.toBeNull());
    if (!container.querySelector("[data-pool-delete-trigger]")) {
      fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    }
    fireEvent.click(container.querySelector("[data-pool-delete-trigger]")!);
    const confirmDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete pool" }));

    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith("Pool store is busy. Try again."),
    );
    expect(document.querySelector("[data-pool-membership-dialog]")).toBeNull();
  });
});

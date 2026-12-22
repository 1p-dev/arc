/** @vitest-environment jsdom */

/**
 * Removing any account while things depend on it: `onboard.auth.remove` answers `account_dependents_left`
 * before any other ask. When anything but chats depends on it (`refuses`), the page shows the list and how to fix it
 * with "Close" only, and nothing is sent again. When only chats are pinned to it, "Remove" sends the same removal with
 * `acknowledgeDependents`, and that answer is carried through the later asks of the same removal.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountDependentsLeftOf } from "@/gateway/disconnectReferences";
import { clearSessionIndexReadCache } from "@/gateway/sessionIndexReadCache";
import type { GatewayClient } from "@/gateway/client";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}), onStatus: vi.fn(() => () => {}) },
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
}));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderCooldowns: () => ({}),
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: [] }, loading: false }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/add-account/AddAccountDialog", () => ({ AddAccountDialog: () => null }));
vi.mock("@/components/ProviderDetailModal", async () => {
  const { AccountActionBar } = await import("@/components/provider-detail/AccountActionBar");
  return {
    ProviderDetailModal: ({ actions }: { actions?: Parameters<typeof AccountActionBar>[0]["actions"] }) =>
      actions ? (
        <div data-test-modal>
          <AccountActionBar actions={actions} />
        </div>
      ) : null,
  };
});

import { ProvidersSection } from "@/components/settings/ProvidersSection";
import { ConnectedProviderDetailModal } from "@/components/provider-detail/ConnectedProviderDetailModal";

const WORK = { id: "anthropic:work", provider: "anthropic", source: "profile", type: "oauth", customName: "Claude Work" };
const HOME = { id: "anthropic:home", provider: "anthropic", source: "profile", type: "oauth", customName: "Claude Home" };

const counts = (over: Record<string, number>) => ({
  chats: 0,
  spawnedChats: 0,
  harnessAgents: 0,
  cronJobs: 0,
  routing: 0,
  settings: 0,
  authOrder: 0,
  pools: 0,
  emptiedPools: 0,
  ...over,
});

const REFUSED = {
  ok: false,
  payload: {
    error: "account_dependents_left",
    message:
      "anthropic:work is still used by 1 chat pinned to it, 1 routing chain or fallback and 1 account pool it would leave empty, so it was not removed. Change each one listed to another account first, then remove it.",
    refuses: true,
    check: {
      accounts: ["anthropic:work"],
      references: [
        { group: "chats", where: "chat agent:main:aa:1 authProfileOverride", sessionKey: "agent:main:aa:1" },
        { group: "routing", where: "routing rule night" },
        { group: "pools", where: "account pool Night shift (p-night)" },
      ],
      more: 0,
      spawnedBy: [],
      counts: counts({ chats: 1, routing: 1, pools: 1 }),
      total: 3,
      unread: [],
      fingerprint: "fp-refused",
    },
  },
};

const CHATS_ONLY = {
  ok: false,
  payload: {
    error: "account_dependents_left",
    message: "1 chat pinned to it and 3 spawned chats pinned to it. Confirm to remove anthropic:work.",
    refuses: false,
    check: {
      accounts: ["anthropic:work"],
      references: [{ group: "chats", where: "chat agent:main:aa:1 authProfileOverride", sessionKey: "agent:main:aa:1" }],
      more: 0,
      spawnedBy: [
        { agentId: "coder", chats: 2 },
        { agentId: "main", chats: 1 },
      ],
      counts: counts({ chats: 1, spawnedChats: 3 }),
      total: 4,
      unread: [],
      fingerprint: "fp-chats",
    },
  },
};

const PLAN_ASK = {
  ok: false,
  error: { code: "player_one_plan_remove_confirm", message: "This may be your only AI.", details: { planProfiles: [WORK.id] } },
};

const answer: { first: unknown } = { first: REFUSED };

const removals = () => state.request.mock.calls.filter(([method]) => method === "onboard.auth.remove");

beforeEach(() => {
  state.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  state.toast.info.mockReset();
  clearSessionIndexReadCache(state.gateway as unknown as GatewayClient);
  answer.first = REFUSED;
  state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    if (method === "onboard.status") return { ok: true, payload: { providers: [WORK, HOME] } };
    if (method === "config.get") return { ok: true, payload: { config: {} } };
    if (method === "session_index.get") {
      return { ok: true, payload: { session: { sessionKey: "agent:main:aa:1", title: "Weekly plan" } } };
    }
    if (method === "onboard.auth.remove") {
      return params?.acknowledgeDependents === "fp-chats" ? { ok: true, payload: { ok: true } } : answer.first;
    }
    return { ok: true, payload: {} };
  });
});

afterEach(cleanup);

async function disconnectWorkOnAccounts(): Promise<HTMLElement> {
  render(<ProvidersSection />);
  const details = await screen.findAllByRole("button", { name: /: details$/ });
  const work = details.find((button) => button.getAttribute("aria-label")?.includes("Claude Work")) ?? details[0];
  fireEvent.click(work);
  fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
  const confirmDialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(confirmDialog).getByRole("button", { name: "Disconnect" }));
  await waitFor(() => expect(removals()).toHaveLength(1));
  return await screen.findByRole("alertdialog", { name: /remove Claude Work/i });
}

describe("Removing one of several accounts on Accounts", () => {
  it("refuses with the list and the fix, offers no Remove, and sends nothing again", async () => {
    const dialog = await disconnectWorkOnAccounts();
    expect(removals()[0]?.[1]).toEqual({ profileId: WORK.id });
    expect(within(dialog).getByRole("heading").textContent).toBe("Can't remove Claude Work yet");
    const items = within(dialog).getAllByRole("listitem").map((item) => item.textContent);
    expect(items).toEqual(
      expect.arrayContaining([
        "1 chat",
        "1 routing chain or fallback",
        "1 account pool it would leave empty",
        "Routing rule “night”",
        "Account pool Night shift",
      ]),
    );
    expect(await within(dialog).findByRole("link", { name: "Weekly plan" })).toBeTruthy();
    expect(dialog.textContent).toContain("Change each one listed to another account first, then remove it.");
    expect(within(dialog).getAllByRole("button").map((b) => b.textContent)).toEqual(["Close"]);

    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(removals()).toHaveLength(1);
  });

  it("asks once when only chats are pinned to it, and Remove re-sends with acknowledgeDependents", async () => {
    answer.first = CHATS_ONLY;
    const dialog = await disconnectWorkOnAccounts();
    expect(within(dialog).getByRole("heading").textContent).toBe("Remove Claude Work?");
    const items = within(dialog).getAllByRole("listitem").map((item) => item.textContent);
    expect(items).toEqual(
      expect.arrayContaining(["1 chat", "3 spawned chats", "2 chats started by coder", "1 chat started by main"]),
    );
    expect(items).not.toContain("and 3 more");

    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(removals()).toHaveLength(2));
    expect(removals()[1]?.[1]).toEqual({ profileId: WORK.id, acknowledgeDependents: "fp-chats" });
  });
});

describe("Removing an account from its details window", () => {
  function renderWork() {
    render(
      <ConnectedProviderDetailModal open onOpenChange={vi.fn()} providerId="anthropic" profileId={WORK.id} title="Claude" />,
    );
  }

  async function pressDisconnect(): Promise<HTMLElement> {
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
    const confirmDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(removals().length).toBeGreaterThan(0));
    return await screen.findByRole("alertdialog", { name: /remove/i });
  }

  it("refuses with Close only", async () => {
    renderWork();
    const dialog = await pressDisconnect();
    expect(within(dialog).getByRole("heading").textContent).toMatch(/^Can't remove .+ yet$/);
    expect(within(dialog).getAllByRole("button").map((b) => b.textContent)).toEqual(["Close"]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(removals()).toHaveLength(1);
  });

  it("carries acknowledgeDependents through a later ask of the same removal", async () => {
    answer.first = CHATS_ONLY;
    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "onboard.status") return { ok: true, payload: { providers: [WORK, HOME] } };
      if (method === "pools.list") return { ok: true, payload: { pools: [], defaultPoolId: "default" } };
      if (method === "onboard.auth.remove") {
        if (params?.acknowledgeDependents !== "fp-chats") return CHATS_ONLY;
        return params?.confirmPlayerOnePlanRemove === true ? { ok: true, payload: { ok: true } } : PLAN_ASK;
      }
      return { ok: true, payload: {} };
    });
    renderWork();
    const dialog = await pressDisconnect();
    expect(within(dialog).getByRole("heading").textContent).toMatch(/^Remove .+\?$/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(removals()).toHaveLength(2));
    expect(removals()[1]?.[1]).toEqual({ profileId: WORK.id, acknowledgeDependents: "fp-chats" });

    const planDialog = await screen.findByRole("alertdialog");
    const confirm = within(planDialog)
      .getAllByRole("button")
      .find((b) => b.textContent !== "Cancel" && b.textContent !== "Keep it" && b.textContent !== "Keep");
    fireEvent.click(confirm as HTMLElement);
    await waitFor(() => expect(removals()).toHaveLength(3));
    expect(removals()[2]?.[1]).toEqual({
      profileId: WORK.id,
      acknowledgeDependents: "fp-chats",
      confirmPlayerOnePlanRemove: true,
    });
  });
});

describe("accountDependentsLeftOf", () => {
  it("reads the answer, keeps spawned chats out of the named list, and reads a missing refuses as refusing", () => {
    const left = accountDependentsLeftOf(CHATS_ONLY);
    expect(left).toMatchObject({ refuses: false, total: 4, fingerprint: "fp-chats", accounts: [WORK.id] });
    expect(left?.spawnedBy).toEqual([
      { agentId: "coder", chats: 2 },
      { agentId: "main", chats: 1 },
    ]);
    expect(
      accountDependentsLeftOf({
        ok: false,
        payload: {
          ...CHATS_ONLY.payload,
          refuses: undefined,
          check: {
            ...CHATS_ONLY.payload.check,
            references: [{ group: "spawnedChats", where: "chat agent:coder:sub:1 model", sessionKey: "agent:coder:sub:1" }],
          },
        },
      }),
    ).toMatchObject({ refuses: true, references: [] });
    expect(accountDependentsLeftOf({ ok: true, payload: CHATS_ONLY.payload })).toBeUndefined();
    expect(accountDependentsLeftOf({ ok: false, payload: { error: "references_left", check: { fingerprint: "x" } } })).toBeUndefined();
  });
});

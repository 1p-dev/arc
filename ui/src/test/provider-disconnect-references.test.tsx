/** @vitest-environment jsdom */

/**
 * Removing a provider's last account on Accounts disconnects it (T-763d03a052cd). When harness agents, cron jobs,
 * chats, routing chains or settings still name it, the runtime removes nothing and answers the counted list; the page
 * asks once with that list, and only "Disconnect anyway" sends the removal again with the list's fingerprint. "Keep
 * it" removes nothing.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { referencesCountLines, referencesLeftOf } from "@/gateway/disconnectReferences";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: () => () => {} },
    cooldowns: {},
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: [] })),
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
  useProviderCooldowns: () => state.cooldowns,
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: [] }, loading: false }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: ({ name }: { name: string }) => <span>{name} logo</span> }));
vi.mock("@/components/ProviderDetailModal", async () => {
  const { AccountActionBar } = await import("@/components/provider-detail/AccountActionBar");
  return {
    ProviderDetailModal: ({ actions }: { actions?: Parameters<typeof AccountActionBar>[0]["actions"] }) =>
      actions ? <div data-test-modal><AccountActionBar actions={actions} /></div> : null,
  };
});
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true }));

import { ProvidersSection } from "@/components/settings/ProvidersSection";

const REFUSAL = {
  ok: false,
  payload: {
    error: "references_left",
    message: "1 harness agent, 2 chats and 3 routing chains and fallbacks still name cliproxy.",
    check: {
      from: "cliproxy",
      counts: { harnessAgents: 1, cronJobs: 0, chats: 2, routing: 3, settings: 0 },
      total: 6,
      references: [
        { group: "harnessAgents", where: "harness agent coder (cliproxy/gpt-x)" },
        { group: "chats", where: "chat agent:main:aa:1" },
      ],
      more: 4,
      unread: [],
      fingerprint: "fp-1",
    },
  },
};

const removals = () => state.request.mock.calls.filter(([method]) => method === "onboard.auth.remove");

beforeEach(() => {
  state.request.mockReset();
  state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    if (method === "onboard.status") {
      return {
        ok: true,
        payload: { providers: [{ id: "cliproxy:default", provider: "cliproxy", source: "profile", type: "api_key" }] },
      };
    }
    if (method === "config.get") return { ok: true, payload: { config: {} } };
    if (method === "onboard.auth.remove") {
      return params?.acknowledgeReferences === "fp-1" ? { ok: true, payload: { ok: true } } : REFUSAL;
    }
    return { ok: true, payload: {} };
  });
});

afterEach(cleanup);

async function pressRemoveTwice(): Promise<HTMLElement> {
  render(<ProvidersSection />);
  fireEvent.click(await screen.findByRole("button", { name: /: details$/ }));
  fireEvent.click(await screen.findByRole("button", { name: /^Remove/ }));
  fireEvent.click(await screen.findByRole("button", { name: /^Confirm remove/ }));
  return await screen.findByRole("alertdialog");
}

describe("Disconnecting a provider that things still name", () => {
  it("asks with the counted list, and removes it only on Disconnect anyway, with the list's fingerprint", async () => {
    const dialog = await pressRemoveTwice();
    expect(removals()).toHaveLength(1);
    expect(removals()[0]?.[1]).toEqual({ profileId: "cliproxy:default" });
    const counts = within(dialog).getAllByRole("listitem").map((item) => item.textContent);
    expect(counts).toEqual(
      expect.arrayContaining(["1 harness agent", "2 chats", "3 routing chains and fallbacks", "and 4 more"]),
    );

    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect anyway" }));
    await waitFor(() => expect(removals()).toHaveLength(2));
    expect(removals()[1]?.[1]).toEqual({ profileId: "cliproxy:default", acknowledgeReferences: "fp-1" });
  });

  it("removes nothing on Keep it", async () => {
    const dialog = await pressRemoveTwice();
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep it" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(removals()).toHaveLength(1);
  });
});

describe("referencesLeftOf", () => {
  it("reads a references_left answer and nothing else", () => {
    const left = referencesLeftOf(REFUSAL);
    expect(left).toMatchObject({ from: "cliproxy", total: 6, more: 4, fingerprint: "fp-1" });
    expect(referencesCountLines(left).map((line) => line.text)).toEqual([
      "1 harness agent",
      "2 chats",
      "3 routing chains and fallbacks",
    ]);
    expect(referencesLeftOf({ ok: true, payload: REFUSAL.payload })).toBeUndefined();
    expect(referencesLeftOf({ ok: false, payload: { error: "other", message: "x" } })).toBeUndefined();
    expect(referencesLeftOf({ ok: false, payload: { error: "references_left", check: {} } })).toBeUndefined();
  });

  it("drops what it cannot read rather than showing it", () => {
    const left = referencesLeftOf({
      ok: false,
      payload: {
        error: "references_left",
        check: {
          fingerprint: "f",
          counts: { chats: -2, routing: "3", cronJobs: 1, bogus: 9 },
          references: [{ group: "bogus", where: "x" }, { group: "cronJobs", where: "cron job a" }, null],
          unread: ["the routing store cannot be opened", 5],
        },
      },
    });
    expect(left?.counts).toEqual({ harnessAgents: 0, cronJobs: 1, chats: 0, routing: 0, settings: 0 });
    expect(left?.references).toEqual([{ group: "cronJobs", where: "cron job a" }]);
    expect(left?.unread).toEqual(["the routing store cannot be opened"]);
  });
});

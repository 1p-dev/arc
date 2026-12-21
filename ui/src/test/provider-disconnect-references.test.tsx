/** @vitest-environment jsdom */

/**
 * Removing a provider's last account on Accounts disconnects it (T-763d03a052cd). When harness agents, cron jobs,
 * chats, routing chains or settings still name it, the runtime removes nothing and answers the counted list. When only
 * chats name it the page asks once, and only "Disconnect anyway" sends the removal again with the list's fingerprint;
 * "Keep it" removes nothing. When anything else does (`refuses`, D-1221) the page shows the list with "Close" only.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatSessionKeyOf, referencesCountLines, referencesLeftOf } from "@/gateway/disconnectReferences";
import { clearSessionIndexReadCache } from "@/gateway/sessionIndexReadCache";
import type { GatewayClient } from "@/gateway/client";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: () => () => {}, onStatus: () => () => {} },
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
    message: "1 harness agent, 2 chats and 3 routing chains and fallbacks still name cliproxy, so it was not disconnected.",
    refuses: true,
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

const CHATS_ONLY = {
  ok: false,
  payload: {
    error: "references_left",
    message: "2 chats still name cliproxy.",
    refuses: false,
    check: {
      from: "cliproxy",
      counts: { harnessAgents: 0, cronJobs: 0, chats: 2, routing: 0, settings: 0 },
      total: 2,
      references: [{ group: "chats", where: "chat agent:main:aa:1" }],
      more: 1,
      unread: [],
      fingerprint: "fp-1",
    },
  },
};

const answer: { current: unknown } = { current: CHATS_ONLY };

const removals = () => state.request.mock.calls.filter(([method]) => method === "onboard.auth.remove");

beforeEach(() => {
  state.request.mockReset();
  answer.current = CHATS_ONLY;
  clearSessionIndexReadCache(state.gateway as unknown as GatewayClient);
  state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    if (method === "onboard.status") {
      return {
        ok: true,
        payload: { providers: [{ id: "cliproxy:default", provider: "cliproxy", source: "profile", type: "api_key" }] },
      };
    }
    if (method === "config.get") return { ok: true, payload: { config: {} } };
    if (method === "onboard.auth.remove") {
      return params?.acknowledgeReferences === "fp-1" ? { ok: true, payload: { ok: true } } : answer.current;
    }
    if (method === "session_index.get") {
      return { ok: true, payload: { session: null } };
    }
    return { ok: true, payload: {} };
  });
});

afterEach(cleanup);

async function pressRemoveTwice(): Promise<HTMLElement> {
  render(<ProvidersSection />);
  fireEvent.click(await screen.findByRole("button", { name: /: details$/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
  const confirmDialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(confirmDialog).getByRole("button", { name: "Disconnect" }));
  return await screen.findByRole("alertdialog");
}

describe("Disconnecting a provider that things still name", () => {
  it("asks with the counted list when only chats name it, and removes it only on Disconnect anyway", async () => {
    const dialog = await pressRemoveTwice();
    expect(removals()).toHaveLength(1);
    expect(removals()[0]?.[1]).toEqual({ profileId: "cliproxy:default" });
    expect(within(dialog).getByRole("heading").textContent).toBe("Disconnect CLIProxyAPI? Some things still use it");
    const counts = within(dialog).getAllByRole("listitem").map((item) => item.textContent);
    expect(counts).toEqual(expect.arrayContaining(["2 chats", "and 1 more"]));

    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect anyway" }));
    await waitFor(() => expect(removals()).toHaveLength(2));
    expect(removals()[1]?.[1]).toEqual({ profileId: "cliproxy:default", acknowledgeReferences: "fp-1" });
  });

  it("refuses with the list and the fix, offers no way through, and removes nothing", async () => {
    answer.current = REFUSAL;
    const dialog = await pressRemoveTwice();
    expect(within(dialog).getByRole("heading").textContent).toBe("Can't disconnect CLIProxyAPI yet");
    const counts = within(dialog).getAllByRole("listitem").map((item) => item.textContent);
    expect(counts).toEqual(
      expect.arrayContaining(["1 harness agent", "2 chats", "3 routing chains and fallbacks", "and 4 more"]),
    );
    expect(dialog.textContent).toContain("so it was not disconnected");
    expect(within(dialog).getAllByRole("button").map((b) => b.textContent)).toEqual(["Close"]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(removals()).toHaveLength(1);
  });

  it("removes nothing on Keep it", async () => {
    const dialog = await pressRemoveTwice();
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep it" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(removals()).toHaveLength(1);
  });

  it("shows each chat once as a linked title with no raw session keys or field names", async () => {
    const chatA = "agent:main:aa:9667e2bd-1111-4444-8888-aaaaaaaaaaaa";
    const chatB = "agent:main:aa:44a1c0de-2222-4444-8888-bbbbbbbbbbbb";
    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              { id: "cliproxy:default", provider: "cliproxy", customName: "CLI Proxy Test", source: "profile", type: "api_key" },
            ],
          },
        };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "onboard.auth.remove") {
        return {
          ok: false,
          payload: {
            error: "references_left",
            message: "2 chats still name cliproxy.",
            check: {
              from: "cliproxy",
              counts: { harnessAgents: 0, cronJobs: 0, chats: 2, routing: 0, settings: 0 },
              total: 2,
              references: [
                { group: "chats", where: `chat ${chatA} providerOverride` },
                { group: "chats", where: `chat ${chatA} authProfileOverride` },
                { group: "chats", where: `chat ${chatB} providerOverride` },
                { group: "chats", where: `chat route ${chatB}` },
              ],
              more: 0,
              unread: [],
              fingerprint: "fp-chats",
            },
          },
        };
      }
      if (method === "session_index.get") {
        if (params?.sessionKey === chatA) {
          return { ok: true, payload: { session: { sessionKey: chatA, title: "Router migration plan" } } };
        }
        if (params?.sessionKey === chatB) {
          return { ok: true, payload: { session: { sessionKey: chatB, title: "[Mon 2026-12-01] Accounts relook" } } };
        }
        return { ok: true, payload: { session: null } };
      }
      return { ok: true, payload: {} };
    });

    const dialog = await pressRemoveTwice();
    const linkA = await within(dialog).findByRole("link", { name: "Router migration plan" });
    const linkB = await within(dialog).findByRole("link", { name: "Accounts relook" });
    expect(linkA).toHaveAttribute("href", `/chat/agent/main/aa/${encodeURIComponent("9667e2bd-1111-4444-8888-aaaaaaaaaaaa")}`);
    expect(linkB).toHaveAttribute("href", `/chat/agent/main/aa/${encodeURIComponent("44a1c0de-2222-4444-8888-bbbbbbbbbbbb")}`);

    const places = dialog.querySelector("[data-disconnect-places]") as HTMLElement;
    expect(within(places).getAllByRole("listitem")).toHaveLength(2);
    expect(dialog.textContent).not.toContain("agent:main:aa:");
    expect(dialog.textContent).not.toContain("9667e2bd");
    expect(dialog.textContent).not.toContain("44a1c0de");
    expect(dialog.textContent).not.toContain("providerOverride");
    expect(dialog.textContent).not.toContain("authProfileOverride");
    expect(dialog.textContent).not.toContain("chat route");
    expect(dialog.textContent).not.toContain("more");
  });
});

describe("referencesLeftOf", () => {
  it("reads a references_left answer and deduplicates chat references by session key", () => {
    const left = referencesLeftOf(REFUSAL);
    expect(left).toMatchObject({ from: "cliproxy", total: 6, more: 4, fingerprint: "fp-1", refuses: true });
    expect(referencesLeftOf(CHATS_ONLY)?.refuses).toBe(false);
    // An answer that does not say (an older runtime) is read as refusing, so it never offers a way through.
    expect(referencesLeftOf({ ok: false, payload: { ...REFUSAL.payload, refuses: undefined } })?.refuses).toBe(true);
    expect(left?.references).toEqual([
      { group: "harnessAgents", where: "harness agent coder (cliproxy/gpt-x)" },
      { group: "chats", where: "chat agent:main:aa:1", sessionKey: "agent:main:aa:1" },
    ]);
    expect(chatSessionKeyOf("chat agent:main:aa:1 providerOverride")).toBe("agent:main:aa:1");
    expect(chatSessionKeyOf("chat route agent:main:aa:2")).toBe("agent:main:aa:2");
    expect(chatSessionKeyOf("route activation agent:main:aa:3")).toBe("agent:main:aa:3");

    const deduped = referencesLeftOf({
      ok: false,
      payload: {
        error: "references_left",
        check: {
          fingerprint: "fp-dedup",
          counts: { chats: 2 },
          references: [
            { group: "chats", where: "chat agent:main:aa:1 providerOverride" },
            { group: "chats", where: "chat agent:main:aa:1 authProfileOverride" },
            { group: "chats", where: "route activation agent:main:aa:1" },
            { group: "chats", where: "chat route agent:main:aa:2" },
          ],
        },
      },
    });
    expect(deduped?.references.map((r) => r.sessionKey)).toEqual(["agent:main:aa:1", "agent:main:aa:2"]);

    expect(referencesCountLines(left!).map((line) => line.text)).toEqual([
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

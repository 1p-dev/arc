/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  accessRequests: vi.fn(
    async (_status?: string, _opts?: { allProjects?: boolean }) => [] as Array<Record<string, unknown>>,
  ),
  capabilityRequests: vi.fn(
    async (_status?: string) => ({ capabilities: [], requests: [] as Array<Record<string, unknown>> }),
  ),
  play: vi.fn(async (_tone?: string) => undefined),
  navigate: vi.fn(),
  claimOperatorRequestAction: vi.fn(),
  finaliseOperatorRequestAction: vi.fn(),
  releaseOperatorRequestAction: vi.fn(),
}));

const stableGateway = vi.hoisted(() => ({
  id: "gateway",
  status: "connected",
  httpBaseUrl: "https://gateway.example.test",
  token: "t",
  request: vi.fn(
    async (
      _method: string,
      _params?: Record<string, unknown>,
    ): Promise<{ ok: boolean; payload?: Record<string, unknown>; error?: { code?: string; message?: string } }> => ({
      ok: true,
      payload: { marked: 0 },
    }),
  ),
  on: vi.fn(() => () => {}),
}));

vi.mock("react-router-dom", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-router-dom")>()),
  useNavigate: () => mocks.navigate,
}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => stableGateway }));
vi.mock("@/gateway/vaultApi", () => ({
  createVaultApi: () => ({
    accessRequests: mocks.accessRequests,
    capabilityRequests: mocks.capabilityRequests,
  }),
}));
vi.mock("@/gateway/execApprovals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/execApprovals")>()),
  useExecApprovals: () => ({ approvals: [], overdue: [], expired: [], resolvingId: null, resolve: vi.fn() }),
}));
vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentsMonitor: () => ({ data: { agents: [{ id: "worker-a", name: "Worker A" }] }, loading: false, error: null }),
}));
vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useJobsApi: () => ({
    getJob: vi.fn(async () => null),
    claimOperatorRequestAction: mocks.claimOperatorRequestAction,
    finaliseOperatorRequestAction: mocks.finaliseOperatorRequestAction,
    releaseOperatorRequestAction: mocks.releaseOperatorRequestAction,
    restoreSwappedSettings: vi.fn(),
  }),
  useOperatorInbox: () => ({ messages: [], markRead: vi.fn(async () => true) }),
}));
vi.mock("@/gateway/notificationsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/notificationsApi")>()),
  useActiveContactMode: () => ({ active: null, modes: [], refresh: vi.fn(async () => undefined) }),
}));
vi.mock("@/components/sharing/useChatShares", () => ({
  useShareJoinRequests: () => ({ loaded: true, requests: [] }),
  useRefreshShares: () => vi.fn(),
}));
vi.mock("@/hooks/useProjectAwareNavigate", () => ({
  useProjectAwareNavigate: () => vi.fn(),
  useSelectProjectForNavigation: () => vi.fn(),
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: false, ready: true, allProjects: false, scopeProjectId: undefined, lastProjectId: undefined }),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: vi.fn() }),
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/inbox-unified/InboxEntryView", () => ({
  InboxEntryView: ({ entryId }: { entryId: string }) => <div data-testid="inbox-entry-view" data-entry-id={entryId} />,
}));
vi.mock("@/components/inbox-unified/inbox-sound", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/inbox-unified/inbox-sound")>()),
  playAlertSound: mocks.play,
}));
vi.mock("@/lib/inbox/useInboxList", async () => ({
  useInboxList: (await import("./helpers/inbox-fake-list")).useFakeInboxList,
}));

import { openPanel, renderInboxApp, resetFakeInboxList, section, setInboxEntries, tray } from "./helpers/inbox-unified";

type InboxRequest = Parameters<typeof setInboxEntries>[0][number];

const VAULT_FIXTURES = JSON.parse(
  readFileSync(path.resolve(__dirname, "../../../runtime/test/fixtures/operator-inbox-vault-requests.json"), "utf8"),
) as Record<
  "accessPending" | "capabilityPending" | "accessApprovedHistory" | "capabilityDeniedHistory",
  InboxRequest
>;

function fixtureEntry(
  kind: "access" | "capability",
  overrides: { id?: string; vaultId?: string; status?: string } = {},
): InboxRequest {
  const base = kind === "access" ? VAULT_FIXTURES.accessPending : VAULT_FIXTURES.capabilityPending;
  const clone = JSON.parse(JSON.stringify(base)) as InboxRequest;
  if (overrides.id) clone.id = overrides.id;
  if (overrides.status) clone.status = overrides.status;
  if (overrides.vaultId) {
    const oldId = (clone.vaultRequest as { id: string }).id;
    clone.vaultRequest = { kind, id: overrides.vaultId };
    clone.question = String(clone.question).replaceAll(oldId, overrides.vaultId);
    clone.action = { ...(clone.action as Record<string, unknown>), path: `/manage/vault?request=${overrides.vaultId}` };
  }
  return clone;
}

function vaultAccessRecord(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    itemId: "item-1",
    itemTitle: "Stripe key",
    requester: { principalType: "agent", principalId: "worker-a" },
    target: { principalType: "agent", principalId: "worker-a" },
    effect: "allow",
    actions: ["discover", "use"],
    status: "pending",
    createdAt: Date.now() - 60_000,
    expiresAt: Date.now() + 3_600_000,
    ...extra,
  };
}

function vaultCapabilityRecord(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    capabilityId: "capability:process-inspection",
    requester: { principalType: "agent", principalId: "worker-a" },
    target: { principalType: "agent", principalId: "worker-a" },
    effect: "allow",
    reason: "Reads another process's /proc entry",
    status: "pending",
    createdAt: Date.now() - 60_000,
    expiresAt: Date.now() + 3_600_000,
    ...extra,
  };
}

function questionEntry(id: string) {
  return {
    id,
    token: `token-${id}`,
    question: `Plain question ${id}?`,
    source: { kind: "agent", agentId: "worker-a", sessionKey: "agent:worker-a:main" },
    urgency: "normal",
    channels: ["web-ui"],
    status: "pending",
    expectReply: true,
    createdAt: new Date(Date.now() - 60_000).toISOString(),
  };
}

function mockAccessRecords(records: Array<Record<string, unknown>>) {
  mocks.accessRequests.mockImplementation(async (status?: string) =>
    status ? records.filter((record) => record.status === status) : records,
  );
}

function mockCapabilityRecords(records: Array<Record<string, unknown>>) {
  mocks.capabilityRequests.mockImplementation(async (status?: string) => ({
    capabilities: [],
    requests: status ? records.filter((record) => record.status === status) : records,
  }));
}

beforeEach(() => {
  resetFakeInboxList();
  mocks.accessRequests.mockReset();
  mocks.capabilityRequests.mockReset();
  mockAccessRecords([]);
  mockCapabilityRecords([]);
  mocks.play.mockClear();
  mocks.navigate.mockClear();
  mocks.claimOperatorRequestAction.mockClear();
  mocks.finaliseOperatorRequestAction.mockClear();
  mocks.releaseOperatorRequestAction.mockClear();
  stableGateway.request.mockReset();
  stableGateway.request.mockResolvedValue({ ok: true, payload: { marked: 0 } });
});

afterEach(() => {
  cleanup();
});

describe("Vault access and capability requests under Needs you", () => {
  it("lists both pending access and capability requests under Needs you with clean text, counts them, and pressing opens the Vault page without claiming/finalising", async () => {
    mockAccessRecords([vaultAccessRecord("vreq-access-1")]);
    mockCapabilityRecords([vaultCapabilityRecord("vreq-cap-1")]);
    const entries = [fixtureEntry("access"), fixtureEntry("capability")];
    const readIds = new Set<string>();
    stableGateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "operator.markNoticesRead") {
        for (const id of (params?.requestIds as string[] | undefined) ?? []) readIds.add(id);
        setInboxEntries(
          entries.map((entry) =>
            readIds.has(entry.id) ? { ...entry, unread: false, readAt: "2026-12-27T22:00:00.000Z" } : entry,
          ),
        );
        return { ok: true, payload: { marked: 1 } };
      }
      return { ok: true, payload: {} };
    });
    setInboxEntries(entries);
    renderInboxApp();

    await waitFor(() => expect(mocks.accessRequests).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.capabilityRequests).toHaveBeenCalledTimes(1));
    expect(mocks.accessRequests).toHaveBeenCalledWith(undefined, { allProjects: true });
    expect(mocks.capabilityRequests).toHaveBeenCalledWith(undefined);
    expect(tray()).toHaveAccessibleName("Inbox, 2 unread, 2 waiting for you");

    openPanel();
    const needsYou = section("Needs you");
    const accessRow = needsYou.querySelector<HTMLElement>('[data-inbox-row="entry:op-vault-access-1"]')!;
    const capRow = needsYou.querySelector<HTMLElement>('[data-inbox-row="entry:op-vault-cap-1"]')!;
    expect(accessRow.textContent).toContain("Stripe key");
    expect(accessRow.textContent).toContain("Approve or deny it in the Vault.");
    expect(accessRow.textContent).not.toContain("https://");
    expect(accessRow.textContent).not.toContain("principalType");

    expect(capRow.textContent).toContain("Process inspection");
    expect(capRow.textContent).toContain("Approve or deny it in the Vault.");
    expect(capRow.textContent).not.toContain("https://");
    expect(capRow.textContent).not.toContain("capabilityId");

    // Pressing the access request opens the Vault page, closes the Inbox, never claims/finalises, never opens
    // VaultRequestDetail, marks it read, and keeps it under Needs you.
    fireEvent.click(within(accessRow).getByRole("button"));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith("/manage/vault?request=vreq-access-1"));
    expect(mocks.claimOperatorRequestAction).not.toHaveBeenCalled();
    expect(mocks.finaliseOperatorRequestAction).not.toHaveBeenCalled();
    expect(document.querySelector("[data-vault-request-detail]")).toBeNull();
    expect(stableGateway.request).toHaveBeenCalledWith("operator.markNoticesRead", { requestIds: ["op-vault-access-1"] });
    await waitFor(() => expect(tray()).toHaveAccessibleName("Inbox, 1 unread, 2 waiting for you"));

    // Pressing the capability request marks it read too: both stay under Needs you, badge turns regular colour.
    openPanel();
    const capRowAgain = section("Needs you").querySelector<HTMLElement>('[data-inbox-row="entry:op-vault-cap-1"]')!;
    fireEvent.click(within(capRowAgain).getByRole("button"));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith("/manage/vault?request=vreq-cap-1"));
    expect(mocks.claimOperatorRequestAction).not.toHaveBeenCalled();
    expect(mocks.finaliseOperatorRequestAction).not.toHaveBeenCalled();
    expect(document.querySelector("[data-vault-request-detail]")).toBeNull();
    expect(stableGateway.request).toHaveBeenCalledWith("operator.markNoticesRead", { requestIds: ["op-vault-cap-1"] });
    await waitFor(() => expect(tray()).toHaveAccessibleName("Inbox, 2 waiting for you"));
    expect(tray().querySelector("[data-inbox-badge]")).not.toHaveClass("bg-destructive");
  });

  it("does not show a clicked Vault request as read when markRead fails, and persists read state from server across reload when it succeeds", async () => {
    mockAccessRecords([vaultAccessRecord("vreq-access-1")]);
    const entry = fixtureEntry("access");
    setInboxEntries([entry]);
    let failMarkRead = true;
    stableGateway.request.mockImplementation(async (method: string) => {
      if (method === "operator.markNoticesRead") {
        if (failMarkRead) return { ok: false, error: { code: "error", message: "offline" } };
        setInboxEntries([{ ...entry, unread: false, readAt: "2026-12-27T22:00:00.000Z" }]);
        return { ok: true, payload: { marked: 1 } };
      }
      return { ok: true, payload: {} };
    });
    const first = renderInboxApp();

    await waitFor(() => expect(mocks.accessRequests).toHaveBeenCalledTimes(1));
    expect(tray()).toHaveAccessibleName("Inbox, 1 unread, 1 waiting for you");

    openPanel();
    const rowEl = section("Needs you").querySelector<HTMLElement>('[data-inbox-row="entry:op-vault-access-1"]')!;
    fireEvent.click(within(rowEl).getByRole("button"));
    await waitFor(() => expect(stableGateway.request).toHaveBeenCalledWith("operator.markNoticesRead", { requestIds: ["op-vault-access-1"] }));
    // Failed markRead must leave the row and badge unread.
    expect(tray()).toHaveAccessibleName("Inbox, 1 unread, 1 waiting for you");
    openPanel();
    expect(section("Needs you").querySelector('[data-inbox-row="entry:op-vault-access-1"] button[aria-label^="Unread: "]')).not.toBeNull();

    // Now markRead succeeds: server stamps readAt and clears unread; stays read across a fresh browser/reload.
    failMarkRead = false;
    fireEvent.click(within(section("Needs you").querySelector<HTMLElement>('[data-inbox-row="entry:op-vault-access-1"]')!).getByRole("button"));
    await waitFor(() => expect(tray()).toHaveAccessibleName("Inbox, 1 waiting for you"));

    first.unmount();
    renderInboxApp();
    await waitFor(() => expect(mocks.accessRequests).toHaveBeenCalledTimes(2));
    expect(tray()).toHaveAccessibleName("Inbox, 1 waiting for you");
    openPanel();
    expect(section("Needs you").querySelector('[data-inbox-row="entry:op-vault-access-1"] button[aria-label^="Unread: "]')).toBeNull();
  });

  it("marks an unread Vault request under Updates read on click via operator.markNoticesRead", async () => {
    // Vault record gone -> sits under Updates, while server still reports unread: true.
    mockAccessRecords([]);
    const unreadUpdate = { ...fixtureEntry("access"), unread: true };
    setInboxEntries([unreadUpdate]);
    renderInboxApp();

    await waitFor(() => expect(mocks.accessRequests).toHaveBeenCalledTimes(1));
    openPanel();
    const updateRow = section("Updates").querySelector<HTMLElement>('[data-inbox-row="entry:op-vault-access-1"]')!;
    expect(updateRow.querySelector('button[aria-label^="Unread: "]')).not.toBeNull();

    fireEvent.click(within(updateRow).getByRole("button"));
    await waitFor(() => expect(stableGateway.request).toHaveBeenCalledWith("operator.markNoticesRead", { requestIds: ["op-vault-access-1"] }));
  });

  it("excludes expired and decided access and capability requests from Needs you and shows expired rows in Updates with expired text", async () => {
    mockAccessRecords([
      vaultAccessRecord("vreq-exp-a", { status: "expired" }),
      vaultAccessRecord("vreq-app-a", { status: "approved" }),
    ]);
    mockCapabilityRecords([
      vaultCapabilityRecord("vreq-exp-c", { status: "pending", expiresAt: Date.now() - 1_000 }),
      vaultCapabilityRecord("vreq-den-c", { status: "denied" }),
    ]);
    setInboxEntries([
      fixtureEntry("access", { id: "op-exp-a", vaultId: "vreq-exp-a" }),
      fixtureEntry("access", { id: "op-app-a", vaultId: "vreq-app-a" }),
      fixtureEntry("capability", { id: "op-exp-c", vaultId: "vreq-exp-c" }),
      fixtureEntry("capability", { id: "op-den-c", vaultId: "vreq-den-c" }),
      fixtureEntry("access", { id: "op-cancelled", vaultId: "vreq-cancelled", status: "cancelled" }),
    ]);
    renderInboxApp();

    await waitFor(() => expect(mocks.accessRequests).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.capabilityRequests).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(tray()).toHaveAccessibleName("Inbox"));
    openPanel();
    expect(within(section("Needs you")).getByText("Nothing needs you right now.")).toBeInTheDocument();

    const updates = section("Updates");
    const expAccessRow = updates.querySelector<HTMLElement>('[data-inbox-row="entry:op-exp-a"]')!;
    expect(expAccessRow.textContent).toContain("Expired");
    expect(expAccessRow.textContent).toContain("It expired before anyone decided it.");
    const expCapRow = updates.querySelector<HTMLElement>('[data-inbox-row="entry:op-exp-c"]')!;
    expect(expCapRow.textContent).toContain("Expired");
    expect(expCapRow.textContent).toContain("It expired before anyone decided it.");
  });

  it("shows both kinds under Needs you if the Vault cannot be read", async () => {
    mocks.accessRequests.mockRejectedValue(new Error("vault locked"));
    mocks.capabilityRequests.mockRejectedValue(new Error("vault locked"));
    setInboxEntries([fixtureEntry("access"), fixtureEntry("capability")]);
    renderInboxApp();

    await waitFor(() => expect(mocks.accessRequests).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.capabilityRequests).toHaveBeenCalledTimes(1));
    expect(tray()).toHaveAccessibleName("Inbox, 2 unread, 2 waiting for you");
    openPanel();
    expect(section("Needs you").querySelector('[data-inbox-row="entry:op-vault-access-1"]')).not.toBeNull();
    expect(section("Needs you").querySelector('[data-inbox-row="entry:op-vault-cap-1"]')).not.toBeNull();
  });

  it("reads the Vault again after a failed read, and stops after a few tries", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.accessRequests.mockRejectedValueOnce(new Error("vault locked"));
      mocks.accessRequests.mockResolvedValue([vaultAccessRecord("vreq-access-1", { status: "expired" })]);
      mocks.capabilityRequests.mockRejectedValue(new Error("vault locked"));
      setInboxEntries([fixtureEntry("access"), fixtureEntry("capability")]);
      renderInboxApp();
      await waitFor(() => expect(mocks.accessRequests).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(mocks.capabilityRequests).toHaveBeenCalledTimes(1));
      expect(tray()).toHaveAccessibleName("Inbox, 2 unread, 2 waiting for you");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      // The request that had expired leaves; the one that still can't be read stays.
      await waitFor(() => expect(tray()).toHaveAccessibleName("Inbox, 1 unread, 1 waiting for you"));
      expect(mocks.accessRequests).toHaveBeenCalledTimes(2);

      for (const wait of [31_000, 121_000, 600_000]) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(wait);
        });
      }
      expect(mocks.accessRequests).toHaveBeenCalledTimes(2);
      expect(mocks.capabilityRequests).toHaveBeenCalledTimes(4);
      expect(tray()).toHaveAccessibleName("Inbox, 1 unread, 1 waiting for you");
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops either kind from Needs you and the badge when it expires while open, without reloading or re-reading the Vault", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mockAccessRecords([vaultAccessRecord("vreq-access-1", { expiresAt: Date.now() + 5_000 })]);
      mockCapabilityRecords([vaultCapabilityRecord("vreq-cap-1", { expiresAt: Date.now() + 8_000 })]);
      setInboxEntries([fixtureEntry("access"), fixtureEntry("capability")]);
      renderInboxApp();

      await waitFor(() => expect(mocks.accessRequests).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(mocks.capabilityRequests).toHaveBeenCalledTimes(1));
      expect(tray()).toHaveAccessibleName("Inbox, 2 unread, 2 waiting for you");

      await act(async () => {
        vi.advanceTimersByTime(6_000);
      });
      await waitFor(() => expect(tray()).toHaveAccessibleName("Inbox, 1 unread, 1 waiting for you"));

      await act(async () => {
        vi.advanceTimersByTime(3_000);
      });
      await waitFor(() => expect(tray()).toHaveAccessibleName("Inbox"));
      expect(mocks.accessRequests).toHaveBeenCalledTimes(1);
      expect(mocks.capabilityRequests).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads only the listed kind, never reads when no Vault request is listed, and does not re-read on unrelated refreshes", async () => {
    setInboxEntries([questionEntry("q-1")]);
    renderInboxApp();
    await act(async () => {});
    expect(mocks.accessRequests).not.toHaveBeenCalled();
    expect(mocks.capabilityRequests).not.toHaveBeenCalled();

    // Only a capability request arrives -> reads capabilityRequests once, never accessRequests.
    mockCapabilityRecords([vaultCapabilityRecord("vreq-cap-1")]);
    act(() => setInboxEntries([questionEntry("q-1"), fixtureEntry("capability")]));
    await waitFor(() => expect(mocks.capabilityRequests).toHaveBeenCalledTimes(1));
    expect(mocks.accessRequests).not.toHaveBeenCalled();
    expect(tray()).toHaveAccessibleName("Inbox, 2 unread, 2 waiting for you");

    // Unrelated refresh adds another question -> no Vault re-read.
    act(() => setInboxEntries([questionEntry("q-1"), questionEntry("q-2"), fixtureEntry("capability")]));
    await act(async () => {});
    expect(mocks.capabilityRequests).toHaveBeenCalledTimes(1);
    expect(mocks.accessRequests).not.toHaveBeenCalled();

    // Now an access request arrives -> reads accessRequests once, no extra capabilityRequests read.
    mockAccessRecords([vaultAccessRecord("vreq-access-1")]);
    act(() => setInboxEntries([questionEntry("q-1"), fixtureEntry("capability"), fixtureEntry("access")]));
    await waitFor(() => expect(mocks.accessRequests).toHaveBeenCalledTimes(1));
    expect(mocks.capabilityRequests).toHaveBeenCalledTimes(1);
    expect(tray()).toHaveAccessibleName("Inbox, 3 unread, 3 waiting for you");
  });

  it("rings and updates the tray when a new pending Vault request arrives", async () => {
    mockAccessRecords([vaultAccessRecord("vreq-access-1")]);
    setInboxEntries([]);
    renderInboxApp();
    expect(tray()).toHaveAccessibleName("Inbox");

    act(() => setInboxEntries([fixtureEntry("access")]));
    await waitFor(() => expect(mocks.accessRequests).toHaveBeenCalledTimes(1));
    expect(tray()).toHaveAccessibleName("Inbox, 1 unread, 1 waiting for you");
    expect(mocks.play).toHaveBeenCalledWith("negative");
  });
});

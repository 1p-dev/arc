/** @vitest-environment jsdom */

// The Vault's record rows (Sharing changes, the Audit log, an item's Current
// access), redone on 2026-11-15 after Frank's "human readable time ... lots of
// repeated data and long ids that are probably no use - it can have an expand
// ability": a relative time with the exact one in a tooltip, names for ids
// (a short form where the page has no name), each fact once, and every id in
// full behind Details.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GrantHistoryPanel } from "@/components/settings/VaultAccessPanels";
import { VaultActivity } from "@/components/settings/vault/VaultActivity";
import { VaultAuditSection } from "@/components/settings/vault/VaultAuditSection";
import { VaultGrantRow } from "@/components/settings/vault/VaultGrantRow";
import { VAULT_RECORD_LIST_CLASS } from "@/components/settings/vault/VaultRecordRow";
import { useVaultNames } from "@/components/settings/vault/useVaultNames";
import { shortVaultId, vaultIntegrationName, type VaultNames } from "@/components/settings/vault/vault-names";
import type { VaultAccessEvent, VaultAuditRecord, VaultGrant } from "@/gateway/vaultApi";
import { formatExactInstant } from "@/lib/duration";

const HOME = "00000000-0000-0000-0000-000000000000";
const DOCS_KEY = "6028f977-3c1e-4b9a-9d2f-8e1a2b3c4d5e";
const OTHER_KEY = "9b2e4c61-7d3a-4f8e-a1b2-c3d4e5f6a7b8";
const DOCS_SOURCE = "fold-source:manual-fold:e183c789-5a2b-4c3d-8e9f-0a1b2c3d4e5f";
const GONE_SOURCE = "fold-source:manual-fold:4c1d2e3f-6a7b-4c8d-9e0f-1a2b3c4d5e6f";
const WORK_ACCOUNT = "fold-cloud:1af4103d-2b3c-4d5e-9f6a-7b8c9d0e1f2a";
const GRANT = "7d95a232-1b2c-4d3e-8f4a-5b6c7d8e9f0a";

const mocks = vi.hoisted(() => ({
  accessHistory: vi.fn(),
  items: vi.fn(),
  gateway: { request: () => undefined },
  project: { projects: [{ id: "00000000-0000-0000-0000-000000000000", name: "Default Project" }], selectedProjectId: "00000000-0000-0000-0000-000000000000", loading: false },
  agents: { data: { agents: [{ id: "scout", name: "Scout" }] }, loading: false, error: null },
  memoryAccounts: { data: undefined as unknown },
  foldSources: { data: undefined as unknown },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
  useGatewayStatus: () => ({ status: "disconnected" }),
}));
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => mocks.project }));
vi.mock("@/monitors/hooks", () => ({ useAgentsMonitor: () => mocks.agents }));
vi.mock("@/gateway/memoryAccountsApi", () => ({ useMemoryAccounts: () => mocks.memoryAccounts }));
vi.mock("@/gateway/foldSourcesApi", () => ({ useFoldSources: () => mocks.foldSources }));
vi.mock("@/gateway/vaultApi", async () => {
  const actual = await vi.importActual<typeof import("@/gateway/vaultApi")>("@/gateway/vaultApi");
  return { ...actual, createVaultApi: () => ({ accessHistory: mocks.accessHistory, items: mocks.items }) };
});

const NAMES: VaultNames = {
  items: new Map([[DOCS_KEY, "Docs Fold key"]]),
  integrations: new Map([
    [DOCS_SOURCE, "Fold source: Docs"],
    [`fold-source:memory-account:${WORK_ACCOUNT}`, "Fold memory account: Work"],
  ]),
};

const DIRECTORY = { agents: [{ id: "scout", name: "Scout" }], projects: mocks.project.projects, agentsReady: true, projectsReady: true };

function renderWithProviders(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={client}>{node}</QueryClientProvider>
    </MemoryRouter>,
  );
}

/** Frank's row: the Fold sources setup, acting for the operator, let the Docs source use its key. */
function docsGrant(timestamp: number): VaultAccessEvent {
  return {
    id: "event-docs",
    itemId: DOCS_KEY,
    type: "grant-created",
    actor: { principalType: "operator", principalId: "fold-sources", projectId: HOME },
    target: { principalType: "integration", principalId: DOCS_SOURCE },
    effect: "allow",
    actions: ["use"],
    grantId: GRANT,
    timestamp,
  };
}

function rows(): HTMLElement[] {
  return screen.getAllByRole("listitem");
}

beforeEach(() => {
  mocks.accessHistory.mockReset().mockResolvedValue([]);
  mocks.memoryAccounts = { data: undefined };
  mocks.foldSources = { data: undefined };
  Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
});

afterEach(() => {
  cleanup();
});

describe("Vault record rows", () => {
  it("says when as words, with the exact time in a tooltip and in datetime", async () => {
    const timestamp = Date.now() - 2 * 60_000 - 5_000;
    mocks.accessHistory.mockResolvedValue([docsGrant(timestamp)]);
    renderWithProviders(<GrantHistoryPanel names={NAMES} />);

    const time = await screen.findByText("2 minutes ago");
    expect(time.tagName).toBe("TIME");
    expect(time).toHaveAttribute("dateTime", new Date(timestamp).toISOString());
    fireEvent.focus(time);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(formatExactInstant(timestamp));
  });

  it("names the item and the Fold source, and cuts an id it cannot name short", async () => {
    mocks.accessHistory.mockResolvedValue([
      docsGrant(Date.now() - 60_000),
      {
        id: "event-gone",
        itemId: OTHER_KEY,
        type: "grant-revoked",
        actor: { principalType: "operator", principalId: "fold-sources" },
        target: { principalType: "integration", principalId: GONE_SOURCE },
        grantId: "0f1e2d3c-4b5a-4968-8776-655443322110",
        timestamp: Date.now() - 3_600_000 * 30,
      },
    ] satisfies VaultAccessEvent[]);
    renderWithProviders(<GrantHistoryPanel names={NAMES} />);

    const [named, unnamed] = await screen.findAllByRole("listitem");
    expect(within(named).getByText("Fold source: Docs")).toBeVisible();
    expect(within(named).getByRole("link", { name: "Docs Fold key" })).toHaveAttribute(
      "href",
      `/admin/vault/${DOCS_KEY}?grant=${GRANT}`,
    );
    expect(within(named).getByText("All projects")).toBeVisible();
    expect(within(named).getByText("Can use")).toBeVisible();
    expect(within(unnamed).getByText("Fold source 4c1d2e3f…")).toBeVisible();
    expect(within(unnamed).getByRole("link", { name: "Item 9b2e4c61…" })).toBeVisible();
    expect(within(unnamed).getByText("Revoked")).toBeVisible();
  });

  it("says each fact once, with no id in the collapsed row", async () => {
    mocks.accessHistory.mockResolvedValue([docsGrant(Date.now() - 60_000)]);
    renderWithProviders(<GrantHistoryPanel names={NAMES} />);

    const [row] = await screen.findAllByRole("listitem");
    const summary = [...row.children].filter((child) => !child.hasAttribute("data-vault-record-details"));
    const text = summary.map((child) => child.textContent ?? "").join(" ");
    expect(text).not.toMatch(/fold-source:|vault:|operator:|e183c789|6028f977|7d95a232/);
    expect(text).not.toContain("Player One operator");
    expect(text.match(/Operator/g)).toHaveLength(1);
    expect(text.match(/Fold source: Docs/g)).toHaveLength(1);
    expect(within(row).getByText("by Operator")).toBeVisible();
  });

  it("opens a row in place on Details to show every id in full, each with Copy", async () => {
    const timestamp = Date.now() - 60_000;
    mocks.accessHistory.mockResolvedValue([docsGrant(timestamp)]);
    renderWithProviders(<GrantHistoryPanel names={NAMES} />);

    const [row] = await screen.findAllByRole("listitem");
    const toggle = within(row).getByRole("button", { name: "Details" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(within(row).queryByText(`integration:${DOCS_SOURCE}`)).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const details = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
    expect(details).not.toBeNull();
    const panel = within(details!);
    expect(panel.getByText(`vault:${DOCS_KEY}`)).toBeInTheDocument();
    expect(panel.getByText(`integration:${DOCS_SOURCE}`)).toBeInTheDocument();
    expect(panel.getByText("operator:fold-sources")).toBeInTheDocument();
    expect(panel.getByText(HOME)).toBeInTheDocument();
    expect(panel.getByText(GRANT)).toBeInTheDocument();
    expect(panel.getByText("Default Project")).toBeInTheDocument();
    expect(panel.getByText(formatExactInstant(timestamp))).toBeInTheDocument();
    expect(panel.getByRole("link", { name: "Review access" })).toHaveAttribute("href", `/admin/vault/${DOCS_KEY}?grant=${GRANT}`);

    fireEvent.click(panel.getByRole("button", { name: "Copy grant ID" }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(GRANT);
    for (const what of ["item ID", "recipient ID", "actor ID", "record ID"]) {
      expect(panel.getByRole("button", { name: `Copy ${what}` })).toBeInTheDocument();
    }

    // A click on the row away from its controls closes it again.
    fireEvent.click(within(row).getByText("Access granted"));
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps a grant's Remove control on its row and opens a linked grant on its details", () => {
    const grant: VaultGrant = {
      id: GRANT,
      itemId: OTHER_KEY,
      principalType: "integration",
      principalId: `fold-source:memory-account:${WORK_ACCOUNT}`,
      effect: "allow",
      actions: ["use"],
      createdBy: { principalType: "operator", principalId: "fold-sources", projectId: HOME },
      createdAt: Date.now() - 5 * 60_000,
    };
    const remove = vi.fn();
    renderWithProviders(
      <ul className={VAULT_RECORD_LIST_CLASS}>
        <VaultGrantRow
          grant={grant}
          directory={DIRECTORY}
          names={NAMES}
          now={Date.now()}
          highlighted
          action={<button type="button" onClick={remove}>Remove access</button>}
        />
      </ul>,
    );

    const [row] = rows();
    expect(row).toHaveAttribute("id", `vault-grant-${GRANT}`);
    // Named on the row, and again in the Details the deep link opened.
    expect(within(row).getAllByText("Fold memory account: Work")[0]).toBeVisible();
    expect(within(row).getByText("Active")).toBeVisible();
    expect(within(row).getByText("5 minutes ago")).toBeVisible();
    fireEvent.click(within(row).getByRole("button", { name: "Remove access" }));
    expect(remove).toHaveBeenCalledOnce();
    // The deep link's grant opens on its ids; Remove did not toggle it.
    expect(within(row).getByRole("button", { name: "Details" })).toHaveAttribute("aria-expanded", "true");
    expect(within(row).getByText(`integration:fold-source:memory-account:${WORK_ACCOUNT}`)).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Copy grant ID" })).toBeInTheDocument();
  });

  it("names an integration's use once, never again as the way it came in", () => {
    const records: VaultAuditRecord[] = [
      {
        id: "audit-1",
        timestamp: Date.now() - 10 * 60_000,
        itemId: DOCS_KEY,
        action: "integration_use",
        principalType: "integration",
        principalId: DOCS_SOURCE,
        consumer: DOCS_SOURCE,
        outcome: "allowed",
      },
    ];
    renderWithProviders(<VaultAuditSection records={records} directory={DIRECTORY} names={NAMES} />);

    const [row] = rows();
    expect(within(row).getByText("Used")).toBeVisible();
    expect(within(row).getByRole("link", { name: "Docs Fold key" })).toBeVisible();
    expect(within(row).getAllByText(/Fold source: Docs/)).toHaveLength(1);
    expect(within(row).queryByText(/^via /)).not.toBeInTheDocument();
    expect(within(row).getByText("Allowed")).toBeVisible();
  });

  it("shows allowed and refused backup code reveal audit rows with plain labels and refusal reasons", () => {
    const records: VaultAuditRecord[] = [
      {
        id: "audit-reveal-denied",
        timestamp: Date.now() - 2 * 60_000,
        itemId: DOCS_KEY,
        action: "backup_code_reveal",
        principalType: "integration",
        principalId: "local-host-operator",
        consumer: "backup-code-reveal",
        outcome: "denied",
        detailCode: "browser_operator_required",
      },
      {
        id: "audit-reveal-missing-id",
        timestamp: Date.now() - 3 * 60_000,
        action: "backup_code_reveal",
        principalType: "operator",
        principalId: "admin-1",
        consumer: "backup-code-reveal",
        outcome: "denied",
        detailCode: "invalid_request",
      },
      {
        id: "audit-reveal-allowed",
        timestamp: Date.now() - 4 * 60_000,
        itemId: DOCS_KEY,
        action: "backup_code_reveal",
        principalType: "operator",
        principalId: "admin-1",
        consumer: "backup-code-reveal",
        outcome: "allowed",
      },
    ];
    renderWithProviders(<VaultAuditSection records={records} directory={DIRECTORY} names={NAMES} />);

    const [deniedRow, missingIdRow, allowedRow] = rows();
    expect(within(deniedRow).getByText("Backup code reveal")).toBeVisible();
    expect(within(deniedRow).getByText("local-host-operator")).toBeVisible();
    expect(within(deniedRow).getByText("Browser operator required")).toBeVisible();
    expect(within(deniedRow).getByText("Denied")).toBeVisible();

    expect(within(missingIdRow).getByText("Backup code reveal")).toBeVisible();
    expect(within(missingIdRow).getByText("No item")).toBeVisible();
    expect(within(missingIdRow).getByText("Invalid request")).toBeVisible();
    expect(within(missingIdRow).getByText("Denied")).toBeVisible();

    expect(within(allowedRow).getByText("Backup code reveal")).toBeVisible();
    expect(within(allowedRow).getByText("Allowed")).toBeVisible();
  });
});

describe("Vault names", () => {
  it("names Fold sources and memory accounts from their own lists", () => {
    mocks.memoryAccounts = { data: { accounts: [{ id: WORK_ACCOUNT, providerName: "Fold", name: "Work" }] } };
    mocks.foldSources = { data: { pages: [{ items: [{ id: "manual-fold:e183c789-5a2b-4c3d-8e9f-0a1b2c3d4e5f", displayName: "Docs" }] }] } };
    const { result } = renderHook(
      () => useVaultNames({ projectId: HOME, items: [{ ref: { id: DOCS_KEY }, metadata: { title: "Docs Fold key" } }] }),
      { wrapper: ({ children }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider> },
    );
    expect(result.current.integrations.get(DOCS_SOURCE)).toBe("Fold source: Docs");
    expect(result.current.integrations.get(`fold-source:memory-account:${WORK_ACCOUNT}`)).toBe("Fold memory account: Work");
    expect(result.current.items.get(DOCS_KEY)).toBe("Docs Fold key");
  });

  it("falls back to a short form that says what the id is", () => {
    const none: VaultNames = { items: new Map(), integrations: new Map() };
    expect(vaultIntegrationName(DOCS_SOURCE, none)).toBe("Fold source e183c789…");
    expect(vaultIntegrationName(`fold-source:memory-account:${WORK_ACCOUNT}`, none)).toBe("Memory account 1af4103d…");
    expect(vaultIntegrationName("channel:slack:team", none)).toBe("channel:slack:team");
    expect(shortVaultId(`vault:${DOCS_KEY}`)).toBe("vault:6028f977…");
  });
});

describe("Vault Activity names items beyond the Items tab's page", () => {
  const BEYOND = "960de31b-4c2a-4e8f-9a1b-2c3d4e5f6a7b";
  const GONE = "0badc0de-4c2a-4e8f-9a1b-2c3d4e5f6a7b";
  const listedItem = { ref: { id: DOCS_KEY }, metadata: { title: "Docs Fold key" } };
  const use = (itemId: string): VaultAuditRecord => ({
    id: `audit-${itemId}`,
    timestamp: Date.now() - 60_000,
    itemId,
    action: "get_use",
    principalType: "operator",
    principalId: undefined,
    consumer: undefined,
    outcome: "allowed",
  });

  beforeEach(() => {
    mocks.accessHistory.mockReset().mockResolvedValue([]);
    mocks.items.mockReset();
  });

  it("looks up the names of the ids it shows that the Items tab did not load", async () => {
    mocks.items.mockResolvedValue({
      items: [{ ref: { id: BEYOND }, metadata: { title: "xai OAuth account (xai:default)" } }],
      total: 1,
    });
    renderWithProviders(
      <VaultActivity projectId={HOME} items={[listedItem] as never} audit={[use(DOCS_KEY), use(BEYOND)]} />,
    );

    expect(await screen.findByRole("link", { name: "xai OAuth account (xai:default)" })).toBeVisible();
    // One call, for the id the page did not hold; the listed item is not asked for again.
    expect(mocks.items).toHaveBeenCalledTimes(1);
    expect(mocks.items).toHaveBeenCalledWith(expect.objectContaining({ ids: [BEYOND] }));
    expect(screen.getByRole("link", { name: "Docs Fold key" })).toBeVisible();
  });

  it("names an id that only the sharing history shows", async () => {
    mocks.accessHistory.mockResolvedValue([{ ...docsGrant(Date.now() - 60_000), id: "event-beyond", itemId: BEYOND }]);
    mocks.items.mockResolvedValue({ items: [{ ref: { id: BEYOND }, metadata: { title: "xai OAuth account (xai:default)" } }], total: 1 });
    renderWithProviders(<VaultActivity projectId={HOME} items={[]} audit={[]} />);

    expect(await screen.findAllByText("xai OAuth account (xai:default)")).not.toHaveLength(0);
    expect(mocks.items).toHaveBeenCalledWith(expect.objectContaining({ ids: [BEYOND] }));
  });

  it("keeps the short form for a deleted item", async () => {
    mocks.items.mockResolvedValue({ items: [], total: 0 });
    renderWithProviders(<VaultActivity projectId={HOME} items={[]} audit={[use(GONE)]} />);

    expect(await screen.findByText("Item 0badc0de…")).toBeVisible();
    expect(mocks.items).toHaveBeenCalled();
  });
});

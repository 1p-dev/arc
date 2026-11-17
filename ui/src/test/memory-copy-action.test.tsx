/** @vitest-environment jsdom */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CopySpaceAction } from "@/components/memory-providers/copy/CopySpaceAction";

/**
 * The Copy action in an instance Memory Space's header (memory-space-providers, section 09): it is there when an
 * added account's provider declares that it takes a copy, offers to add one first when none is added and the
 * runtime lists a provider that takes a copy, comes back to the copy once the account is in, and is not shown at
 * all when nothing takes a copy. The Add an account dialog is stood in for: it has its own tests.
 */

const mocks = vi.hoisted(() => ({ request: vi.fn(), added: { onAdded: (() => {}) as () => void, opensOn: null as unknown } }));

vi.mock("@/gateway/hooks", () => {
  const gateway = { request: mocks.request, on: () => () => {}, onStatus: () => () => {} };
  return { useGateway: () => gateway, useGatewayStatus: () => ({ status: "connected" }) };
});
vi.mock("@/gateway/useVisiblePolling", () => ({ useVisiblePolling: () => {} }));
vi.mock("@/contexts/ProjectContext", () => {
  const value = { enabled: true, ready: true, allProjects: false, scopeProjectId: "p-1", projects: [{ id: "p-1", name: "Launches" }] };
  return { useProject: () => value };
});
vi.mock("@/components/add-account/AddAccountDialog", async () => {
  const { createElement } = await import("react");
  return {
    AddAccountDialog: ({ open, opensOn, onClose, onAdded }: { open: boolean; opensOn: unknown; onClose: () => void; onAdded: () => void }) => {
      mocks.added.opensOn = opensOn;
      mocks.added.onAdded = onAdded;
      return open ? createElement("div", { "data-testid": "add-account" }, createElement("button", { type: "button", onClick: onClose }, "close adding")) : null;
    },
  };
});

const TAKES = { serves: ["notes"], hitOpens: "file-lines", dateFilter: false, sleep: "provider", sharesWith: [], copiesOut: false, copiesIn: true, meters: [] };
const GIVES = { ...TAKES, copiesOut: true, copiesIn: false };
const OWN = { id: "own", provider: "fold-community", providerName: "Fold Community", name: "Fold Community on this instance", own: true, declares: GIVES };
const FOLD = { id: "acct-1", provider: "fold-cloud", providerName: "Fold", name: "Fold", own: false, runs: "outside", bills: "pay_per_use", declares: TAKES };
const CHOICE = { id: "fold-cloud", name: "Fold", declares: TAKES };

let answer: { accounts: unknown[]; providers: unknown[]; memories: unknown[] };

beforeEach(() => {
  answer = { accounts: [OWN], providers: [CHOICE], memories: [] };
  mocks.request.mockReset();
  mocks.request.mockImplementation(async (method: string) => {
    switch (method) {
      case "memory_accounts.list":
        return { ok: true, payload: answer };
      case "memory_accounts.copy_status":
        return { ok: true, payload: { copy: null } };
      case "memory_accounts.copy_plan":
        return { ok: true, payload: { plan: { space: "recipes", title: "Recipes", purpose: "", account: "acct-1", to: "Fold", files: 3, bytes: 900, left: [], target: { kind: "new", title: "Recipes", purpose: "" } } } };
      case "context_connections.entity_projects":
        return { ok: true, payload: { projectIds: ["p-1"], lockedProjectIds: [], membershipMutable: true, owner: null } };
      default:
        return { ok: false, error: { message: `unexpected ${method}` } };
    }
  });
});
afterEach(() => cleanup());

function renderAction() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <CopySpaceAction slug="recipes" name="Recipes" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return client;
}

describe("Copy to a provider, in a Memory Space's header", () => {
  it("is named for the provider the runtime says takes a copy, and opens the plan when an account does", async () => {
    answer = { accounts: [OWN, FOLD], providers: [CHOICE], memories: [] };
    renderAction();
    fireEvent.click(await screen.findByRole("button", { name: "Copy to Fold" }));
    await screen.findByText("Copy Recipes to Fold");
  });

  it("offers to add an account first when none takes a copy, on the Memory group", async () => {
    renderAction();
    fireEvent.click(await screen.findByRole("button", { name: "Copy to Fold" }));
    await screen.findByTestId("add-account");
    expect(mocks.added.opensOn).toEqual({ step: "choose", group: "memory" });
    // Nothing was planned or sent: the copy waits for the account.
    expect(mocks.request.mock.calls.some(([name]) => String(name).startsWith("memory_accounts.copy_"))).toBe(false);
  });

  it("comes back to the copy once an account that takes one has been added", async () => {
    renderAction();
    fireEvent.click(await screen.findByRole("button", { name: "Copy to Fold" }));
    await screen.findByTestId("add-account");
    // The operator adds Fold in the dialog; closing it announces the add.
    answer = { accounts: [OWN, FOLD], providers: [CHOICE], memories: [] };
    fireEvent.click(screen.getByRole("button", { name: "close adding" }));
    mocks.added.onAdded();
    await screen.findByText("Copy Recipes to Fold");
  });

  it("does not open the copy when the account added takes none", async () => {
    renderAction();
    fireEvent.click(await screen.findByRole("button", { name: "Copy to Fold" }));
    await screen.findByTestId("add-account");
    mocks.added.onAdded();
    await waitFor(() => expect(mocks.request.mock.calls.filter(([name]) => name === "memory_accounts.list").length).toBeGreaterThan(1));
    expect(screen.queryByText("Copy Recipes to Fold")).toBeNull();
  });

  it("is not shown when nothing takes a copy", async () => {
    answer = { accounts: [OWN], providers: [{ ...CHOICE, declares: GIVES }], memories: [] };
    renderAction();
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("memory_accounts.list", {}));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.querySelector("[data-copy-action]")).toBeNull();
  });
});

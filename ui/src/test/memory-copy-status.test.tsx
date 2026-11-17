/** @vitest-environment jsdom */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CopySpaceStatus } from "@/components/memory-providers/copy/CopySpaceStatus";

/**
 * The pill on a Memory Space's page saying how its latest copy to another provider stands (memory-space-providers,
 * section 07). Read-only: it reads copy_status, again every few seconds only while the copy runs, and reads the
 * accounts again when a copy it watched ends, so the new connected memory joins the list.
 */

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  polling: { enabled: false, refetch: (() => {}) as () => void },
}));

vi.mock("@/gateway/hooks", () => {
  const gateway = { request: mocks.request, on: () => () => {}, onStatus: () => () => {} };
  return { useGateway: () => gateway, useGatewayStatus: () => ({ status: "connected" }) };
});
vi.mock("@/gateway/useVisiblePolling", () => ({
  useVisiblePolling: (refetch: () => void, enabled: boolean) => {
    mocks.polling.refetch = refetch;
    mocks.polling.enabled = enabled;
  },
}));

const TAKES = { serves: ["notes"], hitOpens: "file-lines", dateFilter: false, sleep: "provider", sharesWith: [], copiesOut: false, copiesIn: true, meters: [] };
const ACCOUNTS = { accounts: [{ id: "acct-1", provider: "fold-cloud", providerName: "Fold", name: "Fold", own: false, declares: TAKES }], providers: [], memories: [] };

let latest: Record<string, unknown> | null;

function copy(over: Record<string, unknown>) {
  return { id: "c-1", space: "recipes", account: "acct-1", state: "running", sent: 3, skipped: 5, received: 0, total: 12, refused: [], left: [], startedAt: 1, ...over };
}

beforeEach(() => {
  latest = null;
  mocks.polling.enabled = false;
  mocks.request.mockReset();
  mocks.request.mockImplementation(async (method: string) => {
    if (method === "memory_accounts.list") return { ok: true, payload: ACCOUNTS };
    if (method === "memory_accounts.copy_status") return { ok: true, payload: { copy: latest } };
    return { ok: false, error: { message: `unexpected ${method}` } };
  });
});
afterEach(() => cleanup());

function renderStatus() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CopySpaceStatus slug="recipes" />
    </QueryClientProvider>,
  );
}

const lists = () => mocks.request.mock.calls.filter(([method]) => method === "memory_accounts.list").length;

describe("a Memory Space's copy status", () => {
  it("shows nothing for a space never copied, and does not poll", async () => {
    renderStatus();
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("memory_accounts.copy_status", { space: "recipes" }));
    expect(document.querySelector("[data-copy-status]")).toBeNull();
    expect(mocks.polling.enabled).toBe(false);
  });

  it("shows a running copy's count, the files already there among them, polls it and reads the accounts again when it ends", async () => {
    latest = copy({});
    renderStatus();
    expect(await screen.findByText("Copying to Fold: 8 of 12")).toBeInTheDocument();
    expect(screen.getByText("3 of 12 files sent to Fold, 5 already there.")).toHaveClass("sr-only");
    expect(mocks.polling.enabled).toBe(true);
    await waitFor(() => expect(lists()).toBeGreaterThan(0));
    const before = lists();

    latest = copy({ state: "done", sent: 7, received: 12, sourceId: "src-1" });
    await act(async () => mocks.polling.refetch());
    expect(await screen.findByText("Copied to Fold")).toBeInTheDocument();
    expect(mocks.polling.enabled).toBe(false);
    await waitFor(() => expect(lists()).toBeGreaterThan(before));
  });

  it("says a copy the restart cut off was interrupted, with how to pick it up in the tooltip", async () => {
    latest = copy({ state: "interrupted", sent: 7, skipped: 0 });
    renderStatus();
    expect(await screen.findByText("Copy to Fold interrupted")).toBeInTheDocument();
    expect(document.querySelector('[data-copy-status="interrupted"]')?.getAttribute("title")).toContain("Copy to Fold opens a chat");
    expect(mocks.polling.enabled).toBe(false);
  });
});

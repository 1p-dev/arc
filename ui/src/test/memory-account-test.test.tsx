/** @vitest-environment jsdom */

/**
 * Test on a memory account (the Accounts page's Memory group) goes through the
 * same call as every other account's Test, and its provider's own check: it
 * lists what the key can reach.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ request: vi.fn() }));

const FOLD = {
  id: "fold-cloud:1",
  provider: "fold-cloud",
  providerName: "Fold",
  name: "Fold",
  own: false,
  place: "when-picked",
  stepOpen: false,
  connected: 0,
  connectsSpaces: true,
  runs: "outside",
  bills: "pay_per_use",
  takesSaves: true,
  savesFromAgents: false,
};

vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ request: state.request }) }));
vi.mock("@/gateway/memoryAccountsApi", () => ({
  useMemoryAccounts: () => ({ data: { accounts: [FOLD] }, refresh: vi.fn() }),
  memoryAccountsApi: { setPlace: vi.fn(), remove: vi.fn() },
}));
vi.mock("@/components/add-account/AddAccountDialog", () => ({ AddAccountDialog: () => null }));
vi.mock("@/components/memory-providers/ConnectMemorySheet", () => ({ ConnectMemorySheet: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));

import { MemoryAccountsSection } from "@/components/memory-providers/MemoryAccountsSection";

describe("Test on a memory account", () => {
  beforeEach(() => state.request.mockReset());

  it("runs the account's own test and says what it found", async () => {
    state.request.mockResolvedValue({
      ok: true,
      payload: {
        result: {
          ok: true,
          provider: "fold-cloud",
          account: "fold-cloud:1",
          via: "own",
          method: "Listed the spaces its token can reach",
          detail: "2 spaces",
          latencyMs: 40,
        },
      },
    });
    render(
      <MemoryRouter>
        <MemoryAccountsSection />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Test Fold" }));
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("providers.testAccount", { provider: "fold-cloud", account: "fold-cloud:1" }),
    );
    const line = await waitFor(() => {
      const found = document.querySelector('[data-model-test-result="ok"]');
      expect(found).not.toBeNull();
      return found as Element;
    });
    expect(line.textContent).toContain("Listed the spaces its token can reach");
    expect(line.textContent).toContain("2 spaces");
  });

  it("says a refused token in the provider's words", async () => {
    state.request.mockResolvedValue({
      ok: true,
      payload: {
        result: {
          ok: false,
          provider: "fold-cloud",
          account: "fold-cloud:1",
          via: "own",
          method: "Listed the spaces its token can reach",
          latencyMs: 30,
          reason: "auth",
          message: "Fold refused the token.",
        },
      },
    });
    render(
      <MemoryRouter>
        <MemoryAccountsSection />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Test Fold" }));
    expect(await screen.findByText("The key was refused")).toBeInTheDocument();
    const line = document.querySelector('[data-model-test-result="fail"]');
    expect(line?.textContent).toContain("Fold refused the token.");
    expect(line?.textContent).toContain("Listed the spaces its token can reach");
  });
});

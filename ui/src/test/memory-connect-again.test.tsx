/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectAgainMemories } from "@/components/memory-providers/ConnectAgainMemories";
import type { ConnectAgainMemory } from "@/gateway/memoryAccountsApi";

/**
 * A connected memory kept with its places but used by nothing until it is connected again from its
 * account (after a full restore, or when its account went): the Memories page lists it under Connect
 * again with the runtime's own step, connects it again from its account naming no places (so it keeps
 * the ones it had), and removes it.
 */

const request = vi.hoisted(() => vi.fn());
vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ request }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const RESTORED: ConnectAgainMemory = {
  id: "registry-1",
  name: "Launch notes",
  space: "launch-notes",
  provider: "fold-cloud",
  providerName: "Fold",
  account: { id: "fold-cloud:1", name: "Fold" },
  reason: "not_connected_here",
  step: 'Connect it again on the Memories page, or with memory_accounts action=connect account="fold-cloud:1" space="launch-notes"; it keeps the places it had.',
  projectIds: ["p-1"],
  everyProject: true,
};
const ORPHANED: ConnectAgainMemory = {
  ...RESTORED,
  id: "registry-2",
  name: "Old notes",
  account: null,
  reason: "account_missing",
  step: "Its account is not here: add the account again on the Memory Accounts page, then connect the space from it.",
};

const names = (id: string) => (id === "p-1" ? "Launches" : id);
afterEach(() => {
  cleanup();
  request.mockReset();
});

describe("the memories to connect again", () => {
  it("lists each with its step and what it is kept for, and shows nothing when there are none", () => {
    const { container, rerender } = render(
      <ConnectAgainMemories memories={[RESTORED, ORPHANED]} projectName={names} onChanged={() => {}} />,
    );
    const restored = container.querySelector('[data-connect-again-memory="registry-1"]') as HTMLElement;
    expect(within(restored).getByText(/from Fold$/)).toBeTruthy();
    expect(within(restored).getByText(RESTORED.step)).toBeTruthy();
    expect(within(restored).getByText("Kept for: every project, Launches")).toBeTruthy();
    const orphaned = container.querySelector('[data-connect-again-memory="registry-2"]') as HTMLElement;
    expect(within(orphaned).getByText(/its account is not here/)).toBeTruthy();
    // With its account gone there is nothing to connect it again from: only Remove.
    expect(within(orphaned).queryByRole("button", { name: "Connect again" })).toBeNull();

    rerender(<ConnectAgainMemories memories={[]} projectName={names} onChanged={() => {}} />);
    expect(container.querySelector("[data-connect-again-memories]")).toBeNull();
  });

  it("connects it again from its account naming no places, and removes it by its id", async () => {
    request.mockResolvedValue({ ok: true, payload: {} });
    const onChanged = vi.fn();
    const { container } = render(
      <ConnectAgainMemories memories={[RESTORED]} projectName={names} onChanged={onChanged} />,
    );
    const card = container.querySelector('[data-connect-again-memory="registry-1"]') as HTMLElement;

    fireEvent.click(within(card).getByRole("button", { name: "Connect again" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(request).toHaveBeenCalledWith("memory_accounts.connect", { account: "fold-cloud:1", space: "launch-notes" });

    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(2));
    expect(request).toHaveBeenLastCalledWith("memory_accounts.disconnect", { source: "registry-1" });
  });
});

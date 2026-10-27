/** @vitest-environment jsdom */

/**
 * Joining from a link the person already asked with says so (the sharing log,
 * 2026-10-27): `shares.join` answers `alreadyAsked`, and the page reads
 * "Already asked" rather than reporting a fresh ask.
 */

import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const answer = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({}) }));
vi.mock("@/gateway/sharesApi", () => ({ joinShare: vi.fn(async () => answer.value) }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [{ id: "main", isDefault: true }] }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { JoinFromLinkSection } = await import("@/components/connections/JoinFromLinkSection");

async function joinWith(next: Record<string, unknown>) {
  answer.value = next;
  render(
    <MemoryRouter>
      <JoinFromLinkSection onChanged={async () => undefined} />
    </MemoryRouter>,
  );
  fireEvent.change(screen.getByLabelText("Link"), { target: { value: "https://owner.example/__a2a__/join/T" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /Join/ }));
  });
}

describe("Join from a link", () => {
  beforeEach(() => {
    answer.value = {};
  });

  it("says a repeat is already asked and still waiting", async () => {
    await joinWith({ kind: "files", alreadyAsked: true, share: { ownerHost: "owner.example" } });
    expect(
      screen.getByText("Already asked. It is still waiting for owner.example to let you in, and shows above until they do."),
    ).toBeInTheDocument();
  });

  it("reports a first ask as asked", async () => {
    await joinWith({ kind: "files", share: { ownerHost: "owner.example" } });
    expect(
      screen.getByText("Asked. It is waiting for owner.example to let you in, and shows above until they do."),
    ).toBeInTheDocument();
  });
});

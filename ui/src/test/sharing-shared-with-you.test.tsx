/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Shared with you: the shares this installation joined or asked to join. An
 * ask the owner has not answered names only the host it waits on and no share
 * name (Q3); a joined share says who shared it; Leave asks first.
 */

const h = vi.hoisted(() => {
  const request = vi.fn();
  return { request, gateway: { request, on: () => () => {} } };
});

vi.mock("@/gateway/hooks", () => ({ useGateway: () => h.gateway }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useAssistDefinitions: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: null }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [] }));

import type { ReactNode } from "react";
import { toast } from "sonner";
import Connections from "@/pages/Connections";

function memberShare(overrides: Record<string, unknown>) {
  return {
    shareId: "share_theirs",
    kind: "files",
    role: "member",
    state: "active",
    name: "Their contract",
    sessionKey: "agent:main:dashboard:theirs",
    askedFromSessionKey: "agent:main:dashboard:asked",
    agentId: "main",
    ownerDisplayName: "Dana",
    ownerInstallation: "Horizon",
    ownerHost: "horizon.example",
    expiresAt: null,
    hasLink: false,
    showPresence: true,
    members: [],
    documents: [],
    pendingRequests: 0,
    rev: 1,
    ...overrides,
  };
}

let shares: unknown[];

beforeEach(() => {
  h.request.mockReset();
  shares = [];
  h.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "shares.list") return { ok: true, payload: { ok: true, shares } };
    if (method === "shares.requests.list") return { ok: true, payload: { ok: true, requests: [] } };
    if (method === "shares.leave") return { ok: true, payload: { ok: true, share: memberShare({ ...params, state: "left" }) } };
    return { ok: true, payload: { publications: [], requests: [], peers: [], grants: [], imported: [] } };
  });
});

afterEach(() => {
  cleanup();
});

function renderTab() {
  return render(
    <MemoryRouter initialEntries={["/admin/agent-sharing/shared-with-you"]}>
      <Connections />
    </MemoryRouter>,
  );
}

describe("Shared with you", () => {
  it("reads an asked share as waiting for the owner's host and shows no share name", async () => {
    shares = [memberShare({ state: "asked", name: "A name nobody should see yet", sessionKey: null })];
    renderTab();
    await waitFor(() => expect(document.querySelector('[data-share-row="share_theirs"]')).not.toBeNull());
    const row = document.querySelector('[data-share-row="share_theirs"]') as HTMLElement;
    expect(row).toHaveTextContent("Waiting for horizon.example");
    expect(row).not.toHaveTextContent("A name nobody should see yet");
    expect(within(row).queryByRole("link", { name: /Open/ })).toBeNull();
  });

  it("says who shared a joined share and offers Open and Leave", async () => {
    shares = [memberShare({})];
    renderTab();
    await waitFor(() => expect(document.querySelector('[data-share-row="share_theirs"]')).not.toBeNull());
    const row = document.querySelector('[data-share-row="share_theirs"]') as HTMLElement;
    expect(row).toHaveTextContent("Their contract");
    expect(row).toHaveTextContent("Shared by Horizon");
    expect(within(row).getByRole("link", { name: /Open/ })).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: /Leave/ })).toBeInTheDocument();
  });

  it("leaves only after the person confirms, through shares.leave", async () => {
    shares = [memberShare({})];
    renderTab();
    await waitFor(() => expect(document.querySelector('[data-share-row="share_theirs"]')).not.toBeNull());
    fireEvent.click(within(document.querySelector('[data-share-row="share_theirs"]') as HTMLElement).getByRole("button", { name: /Leave/ }));
    const ask = await screen.findByRole("alertdialog");
    expect(h.request.mock.calls.some((call) => call[0] === "shares.leave")).toBe(false);
    fireEvent.click(within(ask).getByRole("button", { name: "Leave" }));
    await waitFor(() =>
      expect(h.request.mock.calls.find((call) => call[0] === "shares.leave")?.[1]).toEqual({ shareId: "share_theirs" }),
    );
  });

  it("an owner's share name is literal text inside bdi on the row and in the Leave dialog", async () => {
    // The owner chose the name: a right-to-left override in it must not turn
    // the question the person confirms round (sharing security review item 19).
    const name = "\u202Etcartnoc ruoY";
    shares = [memberShare({ name })];
    renderTab();
    await waitFor(() => expect(document.querySelector('[data-share-row="share_theirs"]')).not.toBeNull());
    const row = document.querySelector('[data-share-row="share_theirs"]') as HTMLElement;
    expect([...row.querySelectorAll("bdi")].map((node) => node.textContent)).toContain(name);
    fireEvent.click(within(row).getByRole("button", { name: /Leave/ }));
    const ask = await screen.findByRole("alertdialog");
    const title = within(ask).getByRole("heading");
    expect(title.querySelector("bdi")?.textContent).toBe(name);
    expect(title.textContent).toBe(`Leave ${name}?`);
    fireEvent.click(within(ask).getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(vi.mocked(toast.success)).toHaveBeenCalled());
    const said = vi.mocked(toast.success).mock.calls.at(-1)?.[0] as ReactNode;
    expect(typeof said).not.toBe("string");
    const { container } = render(<>{said}</>);
    expect(container.querySelector("bdi")?.textContent).toBe(name);
  });

  it("lists nothing it owns here", async () => {
    shares = [memberShare({ role: "owner", shareId: "share_mine" })];
    renderTab();
    await waitFor(() => expect(screen.getByText("Nothing is shared with you yet")).toBeInTheDocument());
    expect(document.querySelector('[data-share-row="share_mine"]')).toBeNull();
  });
});

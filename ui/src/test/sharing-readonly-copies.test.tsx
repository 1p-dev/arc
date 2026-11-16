/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Shared by you lists a chat's read-only copies as a kind of their own, with
 * Open chat, Copy link, New link, Update copy and End, and never the link on
 * the row.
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

import Connections from "@/pages/Connections";

const COPY_LINK = `https://ours.example/__a2a__/read/${"C".repeat(43)}`; // secret-scan-ok: a made-up token of the right shape

const COPY = {
  shareId: "44444444-4444-4444-8444-444444444444",
  kind: "readonly",
  role: "owner",
  state: "active",
  name: "Quarterly plan",
  sessionKey: "agent:main:dashboard:plan",
  askedFromSessionKey: null,
  agentId: "main",
  ownerHost: "",
  expiresAt: null,
  hasLink: true,
  showPresence: false,
  members: [],
  documents: [],
  pendingRequests: 0,
  rev: 2,
  readonlyCopy: {
    takenAt: 1_700_000_000_000,
    messages: 9,
    views: 4,
    lastViewedAt: null,
    includeToolDetails: false,
    operatorLabel: "name",
    live: false,
    includeFiles: true,
    files: null,
  },
};

function answer(method: string, params: Record<string, unknown>) {
  const lists: Record<string, unknown> = {
    "a2a.publication.list": { publications: [] },
    "a2a.pair.list": { requests: [], peers: [], publications: [] },
    "a2a.peer.list": { peers: [], grants: [] },
    "a2a.imported.list": { imported: [], peers: [], publications: [] },
    "shares.list": { ok: true, shares: [COPY] },
    "shares.requests.list": { ok: true, requests: [] },
    "shares.get": { ok: true, share: COPY, requests: [], link: COPY_LINK },
    "shares.update": { ok: true, share: COPY },
    "shares.end": { ok: true, share: { ...COPY, state: "ended" } },
  };
  void params;
  return { ok: true, payload: lists[method] ?? { ok: true } };
}

beforeEach(() => {
  h.request.mockReset();
  h.request.mockImplementation(async (method: string, params: Record<string, unknown>) => answer(method, params));
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => undefined) } });
});

afterEach(() => {
  cleanup();
});

async function renderPage() {
  render(
    <MemoryRouter initialEntries={["/admin/agent-sharing"]}>
      <Connections />
    </MemoryRouter>,
  );
  await waitFor(() => expect(document.querySelector(`[data-share-row="${COPY.shareId}"]`)).not.toBeNull());
  return document.querySelector(`[data-share-row="${COPY.shareId}"]`) as HTMLElement;
}

describe("a read-only copy on Shared by you", () => {
  it("is in its own section, says when it was taken and how often it was read, and shows no link", async () => {
    const row = await renderPage();
    expect(screen.getByRole("region", { name: "Read-only copies" })).toContainElement(row);
    expect(row).toHaveTextContent("Quarterly plan");
    expect(row).toHaveTextContent("9 messages · 4 views · No expiry");
    expect(row.textContent ?? "").not.toContain("/__a2a__/read/");
  });

  it("offers Open chat, Copy link, New link, Update copy, Make it Live and End", async () => {
    const row = await renderPage();
    expect(within(row).getByRole("link", { name: /Open chat/ })).toBeInTheDocument();
    for (const name of [/Copy link/, /New link/, /Update copy/, /Make it Live/, /^End$/]) {
      expect(within(row).getByRole("button", { name })).toBeInTheDocument();
    }
  });

  it("says whether it is Live or a Copy and that it offers files, and switches to Live", async () => {
    const row = await renderPage();
    expect(row.querySelector("[data-share-copy-follow]")).toHaveTextContent("Copy");
    expect(row.querySelector("[data-share-copy-files-included]")).toHaveTextContent("Files included");
    // Anyone with the link reads a copy: there is no sign-in choice to name (Frank, 16 Nov).
    expect(row).not.toHaveTextContent("signed in");
    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: /Make it Live/ }));
    });
    expect(h.request).toHaveBeenCalledWith("shares.update", { shareId: COPY.shareId, readonly: { live: true } });
  });

  it("Update copy takes a new snapshot through shares.update", async () => {
    const row = await renderPage();
    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: /Update copy/ }));
    });
    expect(h.request).toHaveBeenCalledWith("shares.update", { shareId: COPY.shareId, readonly: {} });
  });

  it("Copy link reads the link again for this person, and End asks first and says the copy is deleted", async () => {
    const row = await renderPage();
    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: /Copy link/ }));
    });
    expect(h.request).toHaveBeenCalledWith("shares.get", { shareId: COPY.shareId });
    fireEvent.click(within(row).getByRole("button", { name: /^End$/ }));
    const alert = await screen.findByRole("alertdialog");
    expect(alert).toHaveTextContent("the copy is deleted");
    await act(async () => {
      fireEvent.click(within(alert).getByRole("button", { name: "End copy" }));
    });
    expect(h.request).toHaveBeenCalledWith("shares.end", { shareId: COPY.shareId });
  });
});

/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Shared by you lists a chat's read-only copy among what is shared now, as one
 * tidy row: Open, Copy link and Stop sharing in sight, New link, Update copy and
 * Live or Copy in a menu, and never the link on the row.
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
    operatorLabel: "name",
    live: false,
    files: [{ id: "plan-id", name: "plan.md", excluded: false }],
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

/** Opens a row's "more" menu, the way a keyboard does. */
function openMore(row: HTMLElement) {
  fireEvent.keyDown(within(row).getByRole("button", { name: /^More for/ }), { key: "Enter" });
}

describe("a read-only copy on Shared by you", () => {
  it("is on the list of what is shared now, says what it is, when it was taken and how often it was read, and shows no link", async () => {
    const row = await renderPage();
    expect(screen.getByRole("region", { name: "Shared now" })).toContainElement(row);
    expect(row).toHaveTextContent("Quarterly plan");
    const meta = row.querySelector("[data-share-meta]") as HTMLElement;
    expect(meta).toHaveTextContent(/^Read-only copy by you · /);
    expect(meta).toHaveTextContent("9 messages · 4 views");
    expect(row.textContent ?? "").not.toContain("/__a2a__/read/");
  });

  it("says only what is not the default: no expiry and files included stay unsaid, an expiry and excluded files are said", async () => {
    let row = await renderPage();
    const meta = () => row.querySelector("[data-share-meta]") as HTMLElement;
    expect(meta().textContent ?? "").not.toMatch(/no expiry|files included|files excluded|expire/i);
    cleanup();
    const odd = {
      ...COPY,
      expiresAt: Date.now() + 3 * 24 * 60 * 60 * 1000,
      readonlyCopy: { ...COPY.readonlyCopy, files: [{ id: "plan-id", name: "plan.md", excluded: true }] },
    };
    h.request.mockImplementation(async (method: string, params: Record<string, unknown>) =>
      method === "shares.list" ? { ok: true, payload: { ok: true, shares: [odd] } } : answer(method, params),
    );
    row = await renderPage();
    expect(meta()).toHaveTextContent(/9 messages · 4 views · files excluded · expires in [23] days$/);
  });

  it("shows Open, Copy link and Stop sharing, and keeps New link, Update copy and Make it Live in the more menu", async () => {
    const row = await renderPage();
    for (const name of [/^Open copy$/, /Copy link/, /^Stop sharing$/]) {
      expect(within(row).getByRole("button", { name })).toBeInTheDocument();
    }
    // Six equal buttons gave no hierarchy (Frank, 16 Nov): the rest wait in the menu.
    for (const name of [/New link/, /Update copy/, /Make it Live/]) {
      expect(within(row).queryByRole("button", { name })).toBeNull();
    }
    openMore(row);
    for (const name of ["New link", "Update copy", "Make it Live"]) {
      expect(await screen.findByRole("menuitem", { name })).toBeInTheDocument();
    }
    // The title opens the chat now; the menu does not say it a second time.
    expect(screen.queryByRole("menuitem", { name: "Open chat" })).toBeNull();
  });

  it("wears one chip, Copy or Live, and never says Active as well", async () => {
    const row = await renderPage();
    expect(row.querySelectorAll("[data-share-state]")).toHaveLength(1);
    expect(row.querySelector("[data-share-copy-follow]")).toHaveTextContent("Copy");
    expect(row).not.toHaveTextContent("Active");
    expect(row).not.toHaveTextContent("signed in");
  });

  it("a Live copy says Live and offers Freeze as a copy", async () => {
    const live = { ...COPY, readonlyCopy: { ...COPY.readonlyCopy, live: true } };
    h.request.mockImplementation(async (method: string, params: Record<string, unknown>) =>
      method === "shares.list" ? { ok: true, payload: { ok: true, shares: [live] } } : answer(method, params),
    );
    const row = await renderPage();
    expect(row.querySelector("[data-share-copy-follow]")).toHaveTextContent("Live");
    expect(row.querySelector("[data-share-meta]")).toHaveTextContent("updated");
    openMore(row);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Freeze as a copy" }));
    await waitFor(() =>
      expect(h.request).toHaveBeenCalledWith("shares.update", { shareId: COPY.shareId, readonly: { live: false } }),
    );
  });

  it("Make it Live switches the copy to Live through shares.update", async () => {
    const row = await renderPage();
    openMore(row);
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Make it Live" }));
    });
    expect(h.request).toHaveBeenCalledWith("shares.update", { shareId: COPY.shareId, readonly: { live: true } });
  });

  it("Update copy takes a new snapshot through shares.update", async () => {
    const row = await renderPage();
    openMore(row);
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Update copy" }));
    });
    expect(h.request).toHaveBeenCalledWith("shares.update", { shareId: COPY.shareId, readonly: {} });
  });

  it("Open copy opens the copy at its own address, in a new tab", async () => {
    const tab = { opener: {} as unknown, location: { href: "" }, close: vi.fn() };
    vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    const row = await renderPage();
    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: /^Open copy$/ }));
    });
    expect(h.request).toHaveBeenCalledWith("shares.get", { shareId: COPY.shareId });
    expect(tab.location.href).toBe(COPY_LINK);
    expect(tab.opener).toBeNull();
  });

  it("Copy link reads the link again for this person, and Stop sharing asks first and says the copy is deleted", async () => {
    const row = await renderPage();
    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: /Copy link/ }));
    });
    expect(h.request).toHaveBeenCalledWith("shares.get", { shareId: COPY.shareId });
    fireEvent.click(within(row).getByRole("button", { name: /^Stop sharing$/ }));
    const alert = await screen.findByRole("alertdialog");
    expect(alert).toHaveTextContent("the copy is deleted");
    expect(h.request).not.toHaveBeenCalledWith("shares.end", expect.anything());
    await act(async () => {
      fireEvent.click(within(alert).getByRole("button", { name: "Stop sharing" }));
    });
    expect(h.request).toHaveBeenCalledWith("shares.end", { shareId: COPY.shareId });
  });
});

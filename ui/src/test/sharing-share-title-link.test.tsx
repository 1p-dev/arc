/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The title of a row on Shared now opens the chat the share comes from, in the
 * app and in the same tab (Frank, 2026-11-16: "the titles should open the chat
 * ofc"). A read-only copy's title opens its source chat while Open copy opens the
 * reader's page, so the two never do the same thing. A share with no chat, or a
 * chat that is gone or in the trash, keeps a plain title: no dead link.
 */

const h = vi.hoisted(() => {
  const request = vi.fn();
  return { request, gateway: { request, on: () => () => {}, status: "connected" } };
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
import { clearSessionIndexReadCache } from "@/gateway/sessionIndexReadCache";
import { chatPathForSessionKey } from "@/lib/chat-routes";

const COPY_CHAT = "agent:main:dashboard:plan";
const FILES_CHAT = "agent:main:dashboard:contract";

const BASE = {
  role: "owner",
  state: "active",
  askedFromSessionKey: null,
  agentId: "main",
  ownerHost: "",
  expiresAt: null,
  hasLink: true,
  showPresence: false,
  members: [],
  documents: [],
  pendingRequests: 0,
  rev: 1,
};
const COPY = {
  ...BASE,
  shareId: "copy-1",
  kind: "readonly",
  name: "Quarterly plan",
  sessionKey: COPY_CHAT,
  readonlyCopy: { takenAt: 1_700_000_000_000, messages: 9, views: 4, lastViewedAt: null, operatorLabel: "name", live: false, files: [] },
};
const FILES = {
  ...BASE,
  shareId: "files-1",
  kind: "files",
  name: "Contract review",
  sessionKey: FILES_CHAT,
  documents: [{ filename: "Agreement.md", state: "on", local: null }],
};

let shares: unknown[] = [COPY, FILES];
/** What the chat catalogue answers for a chat, by key. */
let catalogue: Record<string, unknown> = {};

const chatRow = (sessionKey: string, extra: Record<string, unknown> = {}) => ({
  sessionKey,
  sessionId: sessionKey,
  title: "A chat",
  deletedAt: null,
  ...extra,
});

function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>;
}

beforeEach(() => {
  clearSessionIndexReadCache(h.gateway as never);
  h.request.mockReset();
  shares = [COPY, FILES];
  catalogue = { [COPY_CHAT]: chatRow(COPY_CHAT), [FILES_CHAT]: chatRow(FILES_CHAT) };
  h.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    const lists: Record<string, unknown> = {
      "a2a.publication.list": { publications: [] },
      "a2a.pair.list": { requests: [], peers: [], publications: [] },
      "a2a.peer.list": { peers: [], grants: [] },
      "a2a.imported.list": { imported: [], peers: [], publications: [] },
      "shares.list": { ok: true, shares },
      "shares.requests.list": { ok: true, requests: [] },
    };
    if (method === "session_index.get") return { ok: true, payload: { session: catalogue[params.sessionKey as string] ?? null } };
    return { ok: true, payload: lists[method] ?? { ok: true } };
  });
});

afterEach(() => {
  cleanup();
});

async function renderRow(shareId: string) {
  render(
    <MemoryRouter initialEntries={["/admin/agent-sharing"]}>
      <Connections />
      <Where />
    </MemoryRouter>,
  );
  await waitFor(() => expect(document.querySelector(`[data-share-row="${shareId}"]`)).not.toBeNull());
  return document.querySelector(`[data-share-row="${shareId}"]`) as HTMLElement;
}

describe("a share's title on Shared now", () => {
  it("opens a read-only copy's source chat in the app, and Open copy keeps opening the reader's page", async () => {
    const row = await renderRow(COPY.shareId);
    const title = await within(row).findByRole("link", { name: "Quarterly plan" });
    expect(title).toHaveAttribute("href", chatPathForSessionKey(COPY_CHAT));
    expect(title).not.toHaveAttribute("target");
    expect(within(row).getByRole("button", { name: "Open copy" })).toBeInTheDocument();
    // One link in the title, and nothing else on the row opens the same chat.
    expect(within(row).getAllByRole("link")).toHaveLength(1);
  });

  it("navigates in the same tab on a click", async () => {
    const row = await renderRow(COPY.shareId);
    fireEvent.click(await within(row).findByRole("link", { name: "Quarterly plan" }));
    expect(screen.getByTestId("where").textContent).toBe(chatPathForSessionKey(COPY_CHAT));
  });

  it("is a real link a keyboard reaches, drawn as the title with a focus ring and underline on hover", async () => {
    const row = await renderRow(COPY.shareId);
    const title = await within(row).findByRole("link", { name: "Quarterly plan" });
    expect(title.tabIndex).toBeGreaterThanOrEqual(0);
    title.focus();
    expect(document.activeElement).toBe(title);
    expect(title.className).toContain("hover:underline");
    expect(title.className).toContain("focus-visible:ring-2");
    // Same weight and size as before: the heading around it carries them, the link adds none.
    expect(title.closest("[data-share-title]")?.className).toContain("font-semibold");
    expect(title.className).not.toMatch(/font-|text-/);
  });

  it("opens the chat a files share belongs to", async () => {
    const row = await renderRow(FILES.shareId);
    const title = await within(row).findByRole("link", { name: "Contract review" });
    expect(title).toHaveAttribute("href", chatPathForSessionKey(FILES_CHAT));
    // The title is the one way in: no Open beside it doing the same thing.
    expect(within(row).getAllByRole("link")).toEqual([title]);
    expect(within(row).queryByRole("button", { name: /^Open/ })).toBeNull();
  });

  it("stays plain text when the source chat no longer exists", async () => {
    catalogue = { [FILES_CHAT]: chatRow(FILES_CHAT) };
    const row = await renderRow(COPY.shareId);
    await waitFor(() => expect(h.request).toHaveBeenCalledWith("session_index.get", { sessionKey: COPY_CHAT }));
    expect(row.querySelector("[data-share-title]")).toHaveTextContent("Quarterly plan");
    expect(within(row).queryByRole("link", { name: "Quarterly plan" })).toBeNull();
    // The copy itself is still there to open.
    expect(within(row).getByRole("button", { name: "Open copy" })).toBeInTheDocument();
  });

  it("stays plain text for a chat in the trash", async () => {
    catalogue = { ...catalogue, [COPY_CHAT]: chatRow(COPY_CHAT, { trashed: true }) };
    const row = await renderRow(COPY.shareId);
    await waitFor(() => expect(h.request).toHaveBeenCalledWith("session_index.get", { sessionKey: COPY_CHAT }));
    expect(within(row).queryByRole("link", { name: "Quarterly plan" })).toBeNull();
  });

  it("stays plain text for a share with no chat", async () => {
    shares = [{ ...FILES, sessionKey: null }];
    const row = await renderRow(FILES.shareId);
    expect(row.querySelector("[data-share-title]")).toHaveTextContent("Contract review");
    expect(within(row).queryByRole("link", { name: "Contract review" })).toBeNull();
    expect(h.request).not.toHaveBeenCalledWith("session_index.get", expect.anything());
  });
});

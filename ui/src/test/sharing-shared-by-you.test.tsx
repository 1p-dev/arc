/** @vitest-environment jsdom */

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Shared by you, for the shares that are not public links: a files share names
 * its documents by filename (the key a document has in a share, D4 as amended)
 * and offers no version, Go back or Changes control anywhere (LOG.md group 9).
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

const NOW = Date.now();

const FILES = {
  shareId: "share_files",
  kind: "files",
  role: "owner",
  state: "active",
  name: "Contract review",
  sessionKey: "agent:main:dashboard:contract",
  askedFromSessionKey: null,
  agentId: "main",
  ownerHost: "ours.example",
  expiresAt: NOW + 5 * 24 * 60 * 60 * 1000,
  hasLink: true,
  showPresence: true,
  members: [
    { participantId: "p-self", senderKey: "k-self", displayName: "Me", installation: "Ours", agentName: "Main", host: "ours.example", isOwner: true, isSelf: true, reached: true },
    { participantId: "p-jake", senderKey: "k-jake", displayName: "Jake", installation: "Legal", agentName: "Mai", host: "legal.example", isOwner: false, isSelf: false, reached: true },
  ],
  documents: [
    { filename: "Agreement.md", state: "on", local: { workspaceId: "ws", path: "contracts/2026/Agreement.md" } },
    { filename: "Notes.txt", state: "off", local: null },
  ],
  pendingRequests: 0,
  rev: 3,
};

beforeEach(() => {
  h.request.mockReset();
  const lists: Record<string, unknown> = {
    "a2a.publication.list": { publications: [] },
    "a2a.pair.list": { requests: [], peers: [], publications: [] },
    "a2a.peer.list": { peers: [], grants: [] },
    "a2a.imported.list": { imported: [], peers: [], publications: [] },
    "shares.list": { ok: true, shares: [FILES, { ...FILES, shareId: "share_joined", role: "member", name: "Theirs" }] },
    "shares.requests.list": { ok: true, requests: [] },
  };
  h.request.mockImplementation(async (method: string) => ({ ok: true, payload: lists[method] ?? { ok: true } }));
});

afterEach(() => {
  cleanup();
});

describe("a files share on Shared by you", () => {
  it("names its documents by filename, never by the folder they are in, and how many people are in it", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/agent-sharing"]}>
        <Connections />
      </MemoryRouter>,
    );
    await waitFor(() => expect(document.querySelector('[data-share-row="share_files"]')).not.toBeNull());
    const row = document.querySelector('[data-share-row="share_files"]') as HTMLElement;
    expect(row).toHaveTextContent("Contract review");
    // Its kind is the section it is in, not a word on every row.
    expect(screen.getByRole("region", { name: "Files" })).toContainElement(row);
    expect(row).toHaveTextContent("1 member");
    expect(row.querySelector('[data-share-document="Agreement.md"]')).not.toBeNull();
    expect(row.querySelector('[data-share-document="Notes.txt"]')).not.toBeNull();
    expect(row).not.toHaveTextContent("contracts/2026");
    // A share this installation joined is not one it shares.
    expect(document.querySelector('[data-share-row="share_joined"]')).toBeNull();
  });

  it("offers Open chat, Copy link, New link and End, and no version, Go back or Changes control", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/agent-sharing"]}>
        <Connections />
      </MemoryRouter>,
    );
    await waitFor(() => expect(document.querySelector('[data-share-row="share_files"]')).not.toBeNull());
    const row = document.querySelector('[data-share-row="share_files"]') as HTMLElement;
    expect(within(row).getByRole("link", { name: /Open chat/ })).toBeInTheDocument();
    for (const name of [/Copy link/, /New link/, /^End$/]) {
      expect(within(row).getByRole("button", { name })).toBeInTheDocument();
    }
    for (const forbidden of [/version/i, /go back/i, /changes/i, /restore/i]) {
      expect(within(row).queryByRole("button", { name: forbidden })).toBeNull();
      expect(row.textContent ?? "").not.toMatch(forbidden);
    }
  });

  it("draws an ended share with nothing to press", async () => {
    h.request.mockImplementation(async (method: string) => ({
      ok: true,
      payload:
        method === "shares.list"
          ? { ok: true, shares: [{ ...FILES, state: "ended" }] }
          : method === "shares.requests.list"
            ? { ok: true, requests: [] }
            : { publications: [], requests: [], peers: [], grants: [], imported: [] },
    }));
    render(
      <MemoryRouter initialEntries={["/admin/agent-sharing"]}>
        <Connections />
      </MemoryRouter>,
    );
    await waitFor(() => expect(document.querySelector('[data-share-row="share_files"]')).not.toBeNull());
    const row = document.querySelector('[data-share-row="share_files"]') as HTMLElement;
    expect(row).toHaveTextContent("Ended");
    expect(within(row).queryByRole("button")).toBeNull();
    expect(screen.queryByRole("button", { name: /Copy link/ })).toBeNull();
  });
});

describe("a chat invite on Shared by you", () => {
  const INVITE = {
    ...FILES,
    shareId: "share_invite",
    kind: "chat",
    name: "Advisor",
    sessionKey: "agent:advisor:a2a:0123456789abcdef",
    members: [],
    documents: [],
    chat: {
      inviteId: "share_invite",
      sessionKey: "agent:advisor:a2a:0123456789abcdef",
      publicationId: "pub-1",
      hostAgentId: "advisor",
      state: "live",
      uses: 1,
      maxUses: 3,
      expiresAtMs: NOW + 5 * 24 * 60 * 60 * 1000,
      createdAtMs: NOW,
    },
  };

  function renderWith(share: Record<string, unknown>) {
    h.request.mockImplementation(async (method: string) => ({
      ok: true,
      payload:
        method === "shares.list"
          ? { ok: true, shares: [share] }
          : method === "shares.requests.list"
            ? { ok: true, requests: [] }
            : { publications: [], requests: [], peers: [], grants: [], imported: [] },
    }));
    render(
      <MemoryRouter initialEntries={["/admin/agent-sharing"]}>
        <Connections />
      </MemoryRouter>,
    );
  }

  it("says how many joins it has admitted of how many and how long it works, with Open chat, Copy link, New link and End", async () => {
    renderWith(INVITE);
    await waitFor(() => expect(document.querySelector('[data-share-row="share_invite"]')).not.toBeNull());
    const row = document.querySelector('[data-share-row="share_invite"]') as HTMLElement;
    expect(screen.getByRole("region", { name: "Chat invites" })).toContainElement(row);
    expect(row).toHaveTextContent("1 of 3 joins used");
    expect(row).toHaveTextContent("Expires in 5 days");
    expect(within(row).getByRole("link", { name: /Open chat/ })).toBeInTheDocument();
    for (const name of [/Copy link/, /New link/, /^End$/]) {
      expect(within(row).getByRole("button", { name })).toBeInTheDocument();
    }
  });

  it("reads a used-up invite as used up, with End and nothing that would hand the link on", async () => {
    renderWith({ ...INVITE, chat: { ...INVITE.chat, state: "used_up", uses: 3 } });
    await waitFor(() => expect(document.querySelector('[data-share-row="share_invite"]')).not.toBeNull());
    const row = document.querySelector('[data-share-row="share_invite"]') as HTMLElement;
    expect(row).toHaveTextContent("Used up");
    expect(row).toHaveTextContent("3 of 3 joins used");
    expect(within(row).queryByRole("button", { name: /Copy link/ })).toBeNull();
    expect(within(row).queryByRole("button", { name: /New link/ })).toBeNull();
    expect(within(row).getByRole("button", { name: /^End$/ })).toBeInTheDocument();
  });

  it("says an invite with no limit has none", async () => {
    const { maxUses: _limit, ...unlimited } = INVITE.chat;
    renderWith({ ...INVITE, chat: { ...unlimited, uses: 2 } });
    await waitFor(() => expect(document.querySelector('[data-share-row="share_invite"]')).not.toBeNull());
    expect(document.querySelector('[data-share-row="share_invite"]')).toHaveTextContent("2 joins, no limit");
  });
});

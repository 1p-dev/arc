/** @vitest-environment jsdom */

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * No internal id is ever shown as text on the Connections page (operator,
 * 2026-09-23).
 *
 * The report was a "Who has access" block reading "host.example ·
 * c083aaac30994b22…", "Installation @open" and "eira": a key, a public link's
 * reserved grantee and an agent id standing in for names. This renders every
 * tab from fixtures shaped as the runtime sends them, with ids that LOOK like
 * the real ones (UUIDs, 64-character hex keys), and reads the page's text for
 * any of them. Attributes are not read: a `data-` marker carrying an id is how
 * the page finds a row, and nobody reads it.
 *
 * The one id a person may be shown is a contact's handle (`c-xxxx`), which is
 * made to be read.
 */

const h = vi.hoisted(() => {
  const request = vi.fn();
  return { request, gateway: { request, on: () => () => {} } };
});

vi.mock("@/gateway/hooks", () => ({ useGateway: () => h.gateway }));
vi.mock("@/contexts/HeaderSearchContext", () => ({ useHeaderSearch: () => ({ query: "" }) }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useAssistDefinitions: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: null }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));
vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

const ROSTER = [
  {
    id: "eira",
    name: "eira",
    isDefault: false,
    sessions: { count: 0 },
    executionKind: "embedded",
    sandbox: true,
    identity: { name: "Eira Lund", avatarUrl: "/__avatars__/eira?v=k1" },
  },
  {
    id: "testy",
    name: "Testy",
    isDefault: false,
    sessions: { count: 0 },
    executionKind: "embedded",
  },
  {
    id: "a2a:7d0c2a8e-3b1f-4c55-9a61-2f0e8d4b7c19:planner",
    name: "Planner",
    isDefault: false,
    sessions: { count: 0 },
    executionKind: "a2a",
  },
];
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => ROSTER }));

import Connections from "@/pages/Connections";

const NOW = Date.now();

// Ids as the runtime mints them.
const SELF_PEER = "0b8f5d0e-7a2c-4e9b-8f31-6c1d2a9e4b70";
const NAMED_PEER = "7d0c2a8e-3b1f-4c55-9a61-2f0e8d4b7c19";
const HOSTED_PEER = "5e2a9c41-0d7b-4f63-a8e2-91c3b6d0f4a8";
const BARE_PEER = "c1f47a0d-92e6-4b38-8d5a-3e7b0c9f2a61";
const KEY = (seed: string) => seed.repeat(64 / seed.length);
const SELF_KEY = KEY("0f1e2d3c");
const NAMED_KEY = KEY("9a8b7c6d");
const HOSTED_KEY = KEY("c083aaac");
const BARE_KEY = KEY("4b5c6d7e");
const ASKED_KEY = KEY("f00dfeed");

const EIRA_PUB = "3f6b2d8a-1c4e-4a90-b7d5-0e9f8c2a6b13";
const TESTY_PUB = "8c1e4f7a-2b3d-4e6f-9a0b-1c2d3e4f5a6b";
const THEIR_PUB = "a9d3e7b1-6c2f-4d85-8e0a-7b4c1f3e9d26";

const IDS = [
  SELF_PEER,
  NAMED_PEER,
  HOSTED_PEER,
  BARE_PEER,
  SELF_KEY,
  NAMED_KEY,
  HOSTED_KEY,
  BARE_KEY,
  ASKED_KEY,
  EIRA_PUB,
  TESTY_PUB,
  THEIR_PUB,
];

const peer = (peerId: string, keyId: string, extra: Record<string, unknown> = {}) => ({
  peerId,
  keyId,
  isSelf: false,
  createdAtMs: NOW - 86_400_000,
  ...extra,
});
const PEERS = [
  peer(SELF_PEER, SELF_KEY, { isSelf: true }),
  peer(NAMED_PEER, NAMED_KEY, { label: "Nordvik" }),
  peer(HOSTED_PEER, HOSTED_KEY),
  peer(BARE_PEER, BARE_KEY),
];

// Ours: one a person named for the share, one nobody named.
const OURS = [
  {
    publicationId: EIRA_PUB,
    hostPeerId: SELF_PEER,
    hostAgentId: "eira",
    isLocal: true,
    shareUrl: "https://ours.example/__a2a__/share/Zq7vN-mK2pXw_Lr4Tb9sYh3dFc6gJe1uQo5iWa8nRtX",
    createdAtMs: NOW - 3_600_000,
  },
  {
    publicationId: TESTY_PUB,
    hostPeerId: SELF_PEER,
    hostAgentId: "testy",
    isLocal: true,
    displayName: "Testy",
    createdAtMs: NOW - 3_600_000,
  },
];
// A peer's, whose private id for their agent must never show.
const THEIRS = {
  publicationId: THEIR_PUB,
  hostPeerId: NAMED_PEER,
  hostAgentId: "planner-internal",
  isLocal: false,
  displayName: "Planner",
  cardUrl: "https://theirs.example/__a2a__/agent/planner-internal",
  createdAtMs: NOW - 3_600_000,
};

const grant = (grantId: string, extra: Record<string, unknown>) => ({
  grantId,
  direction: "export",
  granteeKind: "peer",
  state: "active",
  approvedAtMs: NOW - 3_000_000,
  createdAtMs: NOW - 3_100_000,
  ...extra,
});
const GRANTS = [
  // An installation that asked us and gave its address.
  grant("e1a2b3c4-d5e6-4f70-8a9b-0c1d2e3f4a5b", {
    granteePeerId: HOSTED_PEER,
    publicationId: TESTY_PUB,
    returnOrigin: "https://asker.example",
  }),
  // One we approved that gave no address and has no name.
  grant("f2b3c4d5-e6f7-4081-9bac-1d2e3f4a5b6c", { granteePeerId: BARE_PEER, publicationId: EIRA_PUB, state: "revoked" }),
  // A public link's grant.
  grant("a3c4d5e6-f708-4192-acbd-2e3f4a5b6c7d", {
    granteePeerId: "@open",
    granteeKind: "open",
    publicationId: EIRA_PUB,
    state: "revoked",
  }),
  // Access we were given.
  grant("b4d5e6f7-0819-42a3-bdce-3f4a5b6c7d8e", {
    direction: "import",
    granteePeerId: SELF_PEER,
    publicationId: THEIR_PUB,
  }),
];

const REQUESTS = [
  {
    requestId: "c5e6f708-192a-43b4-8edf-4a5b6c7d8e9f",
    direction: "export",
    granteePeerId: BARE_PEER,
    publicationId: EIRA_PUB,
    attempts: 0,
    maxAttempts: 3,
    createdAtMs: NOW - 60_000,
    expiresAtMs: NOW + 300_000,
    holdsCode: false,
  },
  {
    requestId: "d6f70819-2a3b-44c5-9fe0-5b6c7d8e9fa0",
    direction: "import",
    granteePeerId: SELF_PEER,
    publicationId: "",
    askedOrigin: "https://elsewhere.example",
    askedKeyId: ASKED_KEY,
    attempts: 0,
    maxAttempts: 3,
    createdAtMs: NOW - 30_000,
    expiresAtMs: NOW + 240_000,
    holdsCode: true,
  },
];

const IMPORTED = {
  localAgentId: `a2a:${NAMED_PEER}:planner`,
  grantId: "b4d5e6f7-0819-42a3-bdce-3f4a5b6c7d8e",
  peerId: NAMED_PEER,
  publicationId: THEIR_PUB,
  dispatchable: true,
  createdAtMs: NOW - 1_000_000,
};

/** A public link: the `agent` slot of a share of kind `agent`, as `shares.list` answers it. */
const OPEN = {
  publicationId: EIRA_PUB,
  hostAgentId: "eira",
  state: "open",
  hasLink: true,
  caps: {
    turnsPerMinutePerConversation: 30,
    newConversationsPerHourPerAddress: 120,
    concurrentConversations: 500,
    newConversationsPerMinute: 120,
    turnsPerMinute: 600,
    concurrentStreams: 500,
    concurrentStreamsPerAddress: 8,
    roundTripCeiling: 64,
    streamDeadlineMs: 300_000,
    turnsPerConversation: null,
    dailyAllowance: null,
    retentionDays: null,
  },
  counters: { conversations: 1, turnsUsed: 2, refusals: 0 },
  originAllowlist: [],
  originAllowlistUnreadable: false,
  restoreWithheldTools: false,
  eligible: true,
  openedAtMs: NOW - 600_000,
  createdAtMs: NOW - 600_000,
  updatedAtMs: NOW - 600_000,
};

const CONTACTS = [
  {
    id: "e7081a2b-3c4d-45e6-a0f1-6c7d8e9fa0b1",
    listId: "connections",
    displayName: "Betsy",
    handle: "c-7kq2",
    isAgent: false,
    metadata: { connection: { channel: "a2a", peerId: HOSTED_PEER, peerKeyId: HOSTED_KEY, name: "asker.example" } },
    tags: [],
    channels: [{ id: "ch1", channel: "a2a", address: `${HOSTED_KEY}/s1`, verified: false }],
  },
  {
    id: "f8192b3c-4d5e-46f7-b102-7d8e9fa0b1c2",
    listId: "connections",
    displayName: "Visitor 3",
    isAgent: false,
    metadata: { connection: { channel: "open-link", publicationId: EIRA_PUB, name: "eira" } },
    tags: [],
    channels: [{ id: "ch2", channel: "open-link", address: `${EIRA_PUB}/v1`, verified: false }],
  },
];

const LISTS: Record<string, unknown> = {
  "a2a.publication.list": { publications: OURS },
  "a2a.pair.list": { requests: REQUESTS, peers: PEERS, publications: [...OURS, THEIRS] },
  "a2a.peer.list": { peers: PEERS, grants: GRANTS },
  "a2a.imported.list": { imported: [IMPORTED], peers: PEERS, publications: [THEIRS] },
  "shares.list": {
    ok: true,
    shares: [
      {
        shareId: "c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f",
        kind: "agent",
        role: "owner",
        state: "active",
        name: "Eira",
        agentId: "eira",
        ownerHost: "ours.example",
        expiresAt: null,
        hasLink: true,
        members: [],
        documents: [],
        pendingRequests: 0,
        rev: 1,
        agent: OPEN,
      },
    ],
  },
  "shares.requests.list": { ok: true, requests: [] },
  "contacts.list": { contacts: CONTACTS, total: CONTACTS.length },
};

beforeEach(() => {
  h.request.mockReset();
  h.request.mockImplementation(async (method: string) => ({ ok: true, payload: LISTS[method] ?? {} }));
});

afterEach(cleanup);

const TABS: Array<[string, string, string]> = [
  // [tab, path, a row the tab must have drawn before its text is read]
  ["Shared by you", "/admin/agent-sharing", "[data-a2a-open]"],
  ["Requests", "/admin/agent-sharing/requests", "[data-a2a-request]"],
  ["Pairing", "/admin/agent-sharing/pairing", "[data-a2a-imported]"],
  ["People & agents", "/admin/agent-sharing/people", "[data-people-contact]"],
];

describe("the Connections page shows no internal id as text", () => {
  it.each(TABS)("on %s", async (_tab, path, row) => {
    render(
      <MemoryRouter initialEntries={[path]}>
        <Connections />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled());
    await waitFor(() => expect(document.querySelector(row)).not.toBeNull());

    const text = document.body.textContent ?? "";
    expect(text).not.toContain("@open");
    // A UUID, whole or its first group, and any long run of hex (a key id).
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/i);
    expect(text).not.toMatch(/[0-9a-f]{12,}/i);
    for (const id of IDS) expect(text).not.toContain(id.slice(0, 8));
    // A peer's private word for its agent, and the id of an agent the roster names.
    expect(text).not.toContain("planner-internal");
    expect(text).not.toMatch(/\beira\b/);
    // "Installation <something>" was the id fallback's wording.
    expect(text).not.toMatch(/Installation [0-9a-f@]/);
  });
});

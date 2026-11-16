/**
 * The Sharing page's gallery (Admin › Communications › Sharing, `/admin/agent-sharing`): the real page over a fake
 * gateway shaped like a busy installation. Shared by you holds a files share with two join requests waiting, a
 * read-only copy of a chat, a chat invite, an ended files share, a public link with its limits and counters, a suspended one, and a sandboxed agent
 * that can still be opened to anyone; Requests holds those join requests and a pairing request; Shared with you a
 * share joined and one still waiting; Pairing two published agents, approvals both ways, an outgoing request and an
 * agent shared with this installation; People & agents six contacts.
 *
 * `?tab=shared-by-you|requests|shared-with-you|pairing|people`, `&state=full|empty|error|loading`, `&theme=dark`.
 * `window.__writes` lists the writes, for the shooter. Every address and code here is made up. Served by `vite` from
 * `ui/` at `/dev-cards/gallery-sharing.html`; `gallery-sharing.shoot.mjs` shoots it on a runner. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { agentsMonitor } from "../src/monitors/instances";
import Connections from "../src/pages/Connections";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const state = params.get("state") ?? "full";
const tab = params.get("tab") ?? "shared-by-you";
document.documentElement.classList.toggle("dark", theme === "dark");

const NOW = Date.now();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const AGENTS = [
  { id: "main", name: "Mai", executionKind: "embedded" },
  { id: "researcher", name: "Researcher", executionKind: "embedded" },
  { id: "greeter", name: "Website Greeter", executionKind: "embedded" },
  { id: "support", name: "Support Desk", executionKind: "embedded" },
  { id: "a2a:peer_nordvik:planner", name: "Planner", executionKind: "a2a" },
];
const SANDBOXED = ["greeter", "support"];

const SELF = { peerId: "peer_self", keyId: "key_self", isSelf: true, createdAtMs: NOW - 90 * DAY };
const NORDVIK = { peerId: "peer_nordvik", keyId: "key_nordvik_1a2b3c", label: "Nordvik Studio", isSelf: false, createdAtMs: NOW - 20 * DAY };
const HARBOUR = { peerId: "peer_harbour", keyId: "key_harbour_9f8e7d", isSelf: false, createdAtMs: NOW - 4 * DAY };

function ours(publicationId: string, hostAgentId: string, displayName: string, description?: string) {
  return {
    publicationId,
    hostPeerId: "peer_self",
    hostAgentId,
    isLocal: true,
    shared: true,
    displayName,
    ...(description ? { description } : {}),
    shareUrl: `https://ours.example/__a2a__/share/${publicationId}-made-up-token`,
    cardUrl: `https://ours.example/__a2a__/agent/${hostAgentId}`,
    createdAtMs: NOW - 10 * DAY,
  };
}
const PUB_RESEARCHER = ours("pub_researcher", "researcher", "Researcher", "Reads long documents and says what matters in them.");
const PUB_GREETER = ours("pub_greeter", "greeter", "Ask Mai", "Answers questions about the studio on the website.");
const PUB_SUPPORT = ours("pub_support", "support", "Support Desk");
const PUB_PLANNER = {
  publicationId: "pub_planner",
  hostPeerId: "peer_nordvik",
  hostAgentId: "planner",
  isLocal: false,
  displayName: "Planner",
  description: "Plans shoots, crews and travel.",
  createdAtMs: NOW - 6 * DAY,
};

const INCOMING = {
  requestId: "req_in",
  direction: "export",
  granteePeerId: "peer_harbour",
  publicationId: "pub_researcher",
  attempts: 1,
  maxAttempts: 5,
  createdAtMs: NOW - 2 * 60_000,
  expiresAtMs: NOW + 8 * 60_000,
  holdsCode: false,
  returnOrigin: "https://harbour.example",
};
const OUTGOING = {
  requestId: "req_out",
  direction: "import",
  granteePeerId: "peer_self",
  publicationId: "",
  askedOrigin: "https://fieldnotes.example",
  askedKeyId: "f00dfeedf00dfeed",
  attempts: 0,
  maxAttempts: 5,
  createdAtMs: NOW - 60_000,
  expiresAtMs: NOW + 9 * 60_000,
  holdsCode: true,
};

const GRANTS = [
  { grantId: "grant_nordvik", direction: "export", granteePeerId: "peer_nordvik", granteeKind: "peer", publicationId: "pub_researcher", state: "active", approvedAtMs: NOW - 9 * DAY, createdAtMs: NOW - 9 * DAY },
  { grantId: "grant_old", direction: "export", granteePeerId: "peer_harbour", granteeKind: "peer", publicationId: "pub_researcher", state: "revoked", approvedAtMs: NOW - 30 * DAY, revokedAtMs: NOW - 12 * DAY, createdAtMs: NOW - 30 * DAY },
  { grantId: "grant_planner", direction: "import", granteePeerId: "peer_self", granteeKind: "peer", publicationId: "pub_planner", state: "active", approvedAtMs: NOW - 6 * DAY, createdAtMs: NOW - 6 * DAY },
];
const IMPORTED = [
  { localAgentId: "a2a:peer_nordvik:planner", grantId: "grant_planner", peerId: "peer_nordvik", publicationId: "pub_planner", dispatchable: true, createdAtMs: NOW - 6 * DAY },
];

function member(id: string, displayName: string, installation: string, agentName: string, host: string, self = false) {
  return { participantId: id, senderKey: `k-${id}`, displayName, installation, agentName, host, isOwner: self, isSelf: self, reached: true };
}
const ME = member("p-self", "Frank", "Studio", "Mai", "ours.example", true);

const GUARDS = {
  turnsPerMinutePerConversation: 30,
  newConversationsPerHourPerAddress: 120,
  concurrentConversations: 500,
  newConversationsPerMinute: 120,
  turnsPerMinute: 600,
  concurrentStreams: 500,
  concurrentStreamsPerAddress: 8,
  roundTripCeiling: 64,
  streamDeadlineMs: 300_000,
};

const SHARES = [
  {
    shareId: "share_contract",
    kind: "files",
    role: "owner",
    state: "active",
    name: "Contract review",
    sessionKey: "agent:main:dashboard:contract",
    agentId: "main",
    ownerHost: "ours.example",
    expiresAt: NOW + 26 * DAY,
    hasLink: true,
    members: [ME, member("p-jake", "Jake", "Nordvik Studio", "Planner", "nordvik.example")],
    documents: [
      { filename: "Agreement.md", state: "on", local: { workspaceId: "ws", path: "contracts/Agreement.md" } },
      { filename: "Schedule A.xlsx", state: "on", local: { workspaceId: "ws", path: "contracts/Schedule A.xlsx" } },
      { filename: "Old notes.txt", state: "off", local: null },
    ],
    pendingRequests: 2,
    rev: 4,
    createdAt: NOW - 3 * DAY,
  },
  {
    shareId: "share_invite",
    kind: "chat",
    role: "owner",
    state: "active",
    name: "Launch plan with Planner",
    sessionKey: "agent:a2a:peer_nordvik:planner:launch",
    agentId: "researcher",
    ownerHost: "ours.example",
    expiresAt: NOW + 6 * DAY,
    hasLink: true,
    members: [],
    documents: [],
    pendingRequests: 0,
    rev: 1,
    chat: { inviteId: "inv_1", sessionKey: "agent:a2a:peer_nordvik:planner:launch", publicationId: "pub_researcher", state: "live", uses: 2, maxUses: 5, expiresAtMs: NOW + 6 * DAY, createdAtMs: NOW - DAY },
  },
  {
    shareId: "33333333-3333-4333-8333-333333333333",
    kind: "readonly",
    role: "owner",
    state: "active",
    name: "Planning the spring shoot",
    sessionKey: "agent:main:dashboard:spring",
    agentId: "main",
    ownerHost: "",
    expiresAt: null,
    hasLink: true,
    members: [],
    documents: [],
    pendingRequests: 0,
    rev: 2,
    readonlyCopy: {
      takenAt: NOW - 2 * HOUR,
      messages: 24,
      views: 3,
      lastViewedAt: NOW - HOUR,
      operatorLabel: "name",
      live: true,
      files: [
        { id: "lease-id", name: "lease.md", excluded: false },
        { id: "map-id", name: "site-map.png", excluded: true },
      ],
    },
  },
  {
    shareId: "share_greeter",
    kind: "agent",
    role: "owner",
    state: "active",
    name: "Ask Mai",
    ownerHost: "ours.example",
    hasLink: true,
    members: [],
    documents: [],
    pendingRequests: 0,
    rev: 2,
    agent: {
      publicationId: "pub_greeter",
      hostAgentId: "greeter",
      state: "open",
      hasLink: true,
      caps: { ...GUARDS, dailyAllowance: 400, turnsPerConversation: null, retentionDays: 30 },
      counters: { conversations: 128, turnsUsed: 912, refusals: 3, lastRefusalReason: "unknown_open_token" },
      originAllowlist: [],
      eligible: true,
      openedAtMs: NOW - 14 * DAY,
      createdAtMs: NOW - 14 * DAY,
      updatedAtMs: NOW - DAY,
    },
  },
  {
    shareId: "share_old",
    kind: "files",
    role: "owner",
    state: "ended",
    name: "September invoices",
    sessionKey: "agent:main:dashboard:invoices",
    agentId: "main",
    ownerHost: "ours.example",
    expiresAt: null,
    hasLink: false,
    members: [ME],
    documents: [{ filename: "Invoices.csv", state: "on", local: null }],
    pendingRequests: 0,
    rev: 7,
  },
  {
    shareId: "share_board",
    kind: "files",
    role: "member",
    state: "active",
    name: "Q4 board pack",
    sessionKey: "agent:main:shared:board",
    ownerDisplayName: "Ingrid",
    ownerInstallation: "Nordvik Studio",
    ownerHost: "nordvik.example",
    expiresAt: NOW + 20 * DAY,
    hasLink: false,
    members: [member("p-ingrid", "Ingrid", "Nordvik Studio", "Planner", "nordvik.example"), ME],
    documents: [{ filename: "Board pack.md", state: "on", local: null }],
    pendingRequests: 0,
    rev: 2,
  },
  {
    shareId: "share_asked",
    kind: "files",
    role: "member",
    state: "asked",
    name: "",
    askedFromSessionKey: "agent:main:dashboard:legal",
    ownerHost: "legal.example",
    expiresAt: null,
    hasLink: false,
    members: [],
    documents: [],
    pendingRequests: 0,
    rev: 0,
  },
];

const SHARE_REQUESTS = [
  { requestId: "sr_1", shareId: "share_contract", shareName: "Contract review", sessionKey: "agent:main:dashboard:contract", displayName: "Priya", installation: "Harbour Legal", agentName: "Counsel", host: "harbour.example", keyFingerprint: "9f8e 7d6c 5b4a", state: "pending", createdAt: NOW - 20 * 60_000, expiresAt: NOW + 6 * DAY },
  { requestId: "sr_2", shareId: "share_contract", shareName: "Contract review", sessionKey: "agent:main:dashboard:contract", displayName: "Tom", installation: "Field Notes", agentName: "Scribe", host: "fieldnotes.example", keyFingerprint: "1a2b 3c4d 5e6f", state: "pending", createdAt: NOW - 5 * 60_000, expiresAt: NOW + 6 * DAY },
];

function contact(id: string, displayName: string, isAgent: boolean, connection: Record<string, unknown>, verified: boolean, seenHoursAgo: number) {
  return {
    id,
    listId: "list_connections",
    displayName,
    handle: `c-${id.slice(-4)}`,
    isAgent,
    metadata: { connection },
    tags: [],
    channels: [{ id: `ch-${id}`, channel: String(connection.channel), address: `addr-${id}`, verified }],
    lastSeenAt: new Date(NOW - seenHoursAgo * HOUR).toISOString(),
  };
}
const NORDVIK_LINK = { channel: "a2a", peerId: "peer_nordvik", name: "Nordvik Studio" };
const PUBLIC_LINK = { channel: "open-link", publicationId: "pub_greeter", name: "Ask Mai" };
const CONTACTS = [
  contact("contact-planner", "Planner", true, NORDVIK_LINK, true, 1),
  contact("contact-ingrid", "Ingrid Solberg", false, NORDVIK_LINK, true, 3),
  contact("contact-visitor1", "Website visitor 4821", false, PUBLIC_LINK, false, 5),
  contact("contact-visitor2", "Website visitor 4790", false, PUBLIC_LINK, false, 26),
  contact("contact-scribe", "Scribe", true, { channel: "a2a", peerId: "peer_harbour", name: "harbour.example" }, false, 50),
  contact("contact-maria", "Maria at the bakery", false, PUBLIC_LINK, false, 120),
];

const full = state === "full";
const LISTS: Record<string, unknown> = {
  "a2a.publication.list": { publications: full ? [PUB_RESEARCHER, PUB_GREETER, PUB_SUPPORT, PUB_PLANNER] : [] },
  "a2a.pair.list": full
    ? { requests: [INCOMING, OUTGOING], peers: [HARBOUR, NORDVIK], publications: [PUB_RESEARCHER, PUB_PLANNER] }
    : { requests: [], peers: [], publications: [] },
  "a2a.peer.list": { peers: full ? [SELF, NORDVIK, HARBOUR] : [SELF], grants: full ? GRANTS : [] },
  "a2a.imported.list": full ? { imported: IMPORTED, peers: [NORDVIK], publications: [PUB_PLANNER] } : { imported: [], peers: [], publications: [] },
  "shares.list": { ok: true, shares: full ? SHARES : [], wake: {} },
  "shares.requests.list": { ok: true, requests: full ? SHARE_REQUESTS : [] },
};

const writes: Array<{ method: string; params: Record<string, unknown> }> = [];
(window as unknown as { __writes: typeof writes }).__writes = writes;
const never = new Promise<never>(() => {});

/** What this gallery answers itself; undefined leaves the read to the shell's stand-in. */
function answer(method: string, p: Record<string, unknown>): unknown {
  if (method === "agents.list") return { agents: AGENTS, defaultId: "main" };
  if (method === "agent.sandbox.list") return { sandboxed: SANDBOXED };
  if (method in LISTS || method === "contacts.list") {
    if (state === "loading") return never;
    if (state === "error") return { error: true };
  }
  if (method in LISTS) return LISTS[method];
  if (method === "contacts.list") {
    const rows = full ? CONTACTS : [];
    const isAgent = p.isAgent;
    const matched = rows.filter((row) => isAgent === undefined || row.isAgent === isAgent);
    return { contacts: matched, total: matched.length };
  }
  writes.push({ method, params: p });
  if (method === "a2a.pair.code") return { requestId: p.requestId, code: "MADEU-PCODE-NOTRE-ALXXX-XXXXX-XXXXX", expiresAtMs: NOW + 9 * 60_000 };
  if (method === "a2a.pair.poll") return { state: "pending" };
  if (method === "shares.get") return { ok: true, share: SHARES[0], link: "https://ours.example/share/made-up" };
  return { ok: true };
}

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, p: Record<string, unknown> = {}): Promise<ResponseFrame> => {
  const own = answer(method, p);
  if (own === undefined) return shellRequest(method, p);
  const resolved = await own;
  if (resolved && typeof resolved === "object" && "error" in resolved && (resolved as { error: unknown }).error === true) {
    return { type: "res", id: method, ok: false, error: { code: "UNAVAILABLE", message: "The gateway did not answer." } } as ResponseFrame;
  }
  return { type: "res", id: method, ok: true, payload: resolved };
}) as GatewayClient["request"];

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const path = tab === "shared-by-you" ? "/admin/agent-sharing" : `/admin/agent-sharing/${tab}`;

function Gallery() {
  useEffect(() => {
    agentsMonitor.start(gateway);
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    // The page draws once its six lists have answered; a load shows its loader after 300 ms.
    const id = window.setTimeout(
      () => void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready))),
      state === "loading" ? 1200 : 900,
    );
    return () => {
      window.clearTimeout(id);
      agentsMonitor.stop();
    };
  }, []);
  return (
    <div data-gallery-state={state} className="h-[100dvh] bg-background text-foreground">
      <Connections />
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <SiteAssistProvider>
          <TooltipProvider>
            <HeaderSearchProvider>
              <MemoryRouter initialEntries={[path]}>
                <ProjectProvider>
                  <Gallery />
                </ProjectProvider>
              </MemoryRouter>
            </HeaderSearchProvider>
          </TooltipProvider>
        </SiteAssistProvider>
      </QueryClientProvider>
    </GatewayContext.Provider>
  </StrictMode>,
);

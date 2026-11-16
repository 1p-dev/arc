/**
 * The chat's Share dialog's gallery: the real dialog, open, over a fake gateway. `?scenario=`
 *
 * - `new`: nothing shared yet, two file tabs open (the dialog opens on the read-only copy);
 * - `copy`: a read-only copy, read three times;
 * - `live`: that copy Live, with its files;
 * - `agents`: a files share with two members and one join request waiting, and the copy too;
 * - `hosted`: a chat another installation started with a shared agent, nothing shared yet.
 *
 * `&theme=dark`. `window.__writes` lists the writes, for the shooter. Every address and token here is made up. Served
 * by `vite` from `ui/` at `/dev-cards/gallery-share-dialog.html`; `gallery-share-dialog.shoot.mjs` shoots it on a
 * runner. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import { ShareDialog } from "../src/components/sharing/ShareDialog";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const scenario = params.get("scenario") ?? "new";
document.documentElement.classList.toggle("dark", theme === "dark");

const NOW = Date.now();
const DAY = 24 * 3_600_000;
const SESSION = "agent:main:chat-1";
const LINK = "https://ours.example/__a2a__/join/MadeUpTokenOfTheRightShape01234567890abcd";
const COPY_LINK = `https://ours.example/__a2a__/read/${"M".repeat(43)}`;

const SELF = {
  participantId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  senderKey: "key-self",
  displayName: "Frank",
  installation: "Ours",
  agentName: "Mai",
  host: "ours.example",
  isOwner: true,
  isSelf: true,
  joinedAt: NOW - 3 * DAY,
  lastActiveAt: null,
  presence: "idle",
  avatarUrl: null,
  reached: true,
};
const member = (participantId: string, displayName: string, installation: string, agentName: string, host: string) => ({
  ...SELF,
  participantId,
  senderKey: `key-${displayName.toLowerCase()}`,
  displayName,
  installation,
  agentName,
  host,
  isOwner: false,
  isSelf: false,
});

const FILES_SHARE = {
  shareId: "11111111-1111-4111-8111-111111111111",
  kind: "files",
  role: "owner",
  state: "active",
  name: "Lease review",
  sessionKey: SESSION,
  askedFromSessionKey: null,
  agentId: "main",
  ownerDisplayName: "Frank",
  ownerInstallation: "Ours",
  ownerHost: "ours.example",
  expiresAt: NOW + 26 * DAY,
  linkRotatedAt: null,
  hasLink: true,
  showPresence: true,
  rosterNumber: 3,
  members: [
    SELF,
    member("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "Jake", "Nordvik Studio", "Atlas", "nordvik.example"),
    member("cccccccc-cccc-4ccc-8ccc-cccccccccccc", "Priya", "Harbour Legal", "Counsel", "harbour.example"),
  ],
  documents: [
    { filename: "lease.md", state: "on", local: { workspaceId: "ws-1", path: "docs/lease.md" }, addedBy: SELF.participantId, baseSha256: null },
    { filename: "schedule.xlsx", state: "on", local: { workspaceId: "ws-1", path: "docs/schedule.xlsx" }, addedBy: SELF.participantId, baseSha256: null },
  ],
  pendingRequests: 1,
  rev: 4,
  createdAt: NOW - 3 * DAY,
  updatedAt: NOW - DAY,
  endedAt: null,
};

const COPY = {
  ...FILES_SHARE,
  shareId: "33333333-3333-4333-8333-333333333333",
  kind: "readonly",
  name: "Planning the spring shoot",
  expiresAt: null,
  members: [],
  documents: [],
  pendingRequests: 0,
  readonlyCopy: {
    takenAt: NOW - 2 * 3_600_000,
    messages: 24,
    views: 3,
    lastViewedAt: NOW - 600_000,
    includeToolDetails: false,
    operatorLabel: "name",
    live: scenario === "live",
    includeFiles: scenario === "live",
    files: null,
  },
};

const REQUEST = {
  requestId: "r-1",
  shareId: FILES_SHARE.shareId,
  shareName: FILES_SHARE.name,
  sessionKey: SESSION,
  displayName: "Sam",
  installation: "Field Office",
  agentName: "Scout",
  host: "field.example",
  keyFingerprint: "AbCd EfGh IjKl MnOp",
  claimedSender: "Jake",
  avatarUrl: null,
  state: "pending",
  createdAt: NOW - 3_600_000,
  expiresAt: null,
};

const shares = scenario === "agents" ? [FILES_SHARE] : [];
const copies = scenario === "copy" || scenario === "agents" || scenario === "live" ? [COPY] : [];
const TABS = [
  { id: "t1", kind: "file", title: "lease.md", source: { workspaceId: "ws-1", path: "docs/lease.md" }, openedBy: "operator", openedAt: NOW },
  { id: "t2", kind: "file", title: "notes.md", source: { workspaceId: "ws-1", path: "docs/notes.md" }, openedBy: "agent", openedAt: NOW },
];

const writes: Array<{ method: string; params: Record<string, unknown> }> = [];
(window as unknown as { __writes: typeof writes }).__writes = writes;

function answer(method: string, p: Record<string, unknown>): unknown {
  if (method === "shares.list") {
    return {
      ok: true,
      shares,
      readonlyCopies: copies,
      wake: { cards: [], alwaysAnyone: [], alwaysFor: [], budget: { used: 3, limit: 100, resetsAt: null } },
    };
  }
  if (method === "shares.requests.list") return { ok: true, requests: scenario === "agents" ? [REQUEST] : [] };
  if (method === "shares.readonly.files") {
    return {
      ok: true,
      files: [
        { workspaceId: "ws-1", path: "docs/lease.md", name: "lease.md", source: "tab", inPanel: true },
        { workspaceId: "ws-1", path: "docs/notes.md", name: "notes.md", source: "tab", inPanel: true },
        { workspaceId: "ws-1", path: "uploads/site-map.png", name: "site-map.png", source: "attachment", inPanel: false },
        { workspaceId: "ws-1", path: "out/call-sheet.pdf", name: "call-sheet.pdf", source: "agent", inPanel: false },
      ],
    };
  }
  if (method === "panels.get") return { state: { v: 1, tabs: scenario === "hosted" ? [] : TABS, activeTabId: "t1", nextId: 3, rev: 1 } };
  if (method === "shares.get") {
    const copy = p.shareId === COPY.shareId;
    return { ok: true, share: copy ? COPY : FILES_SHARE, requests: [], link: copy ? COPY_LINK : LINK };
  }
  if (method.startsWith("shares.")) {
    writes.push({ method, params: p });
    // A copy made here is listed from then on, so the dialog moves to its link as it would live.
    if (method === "shares.create" && p.kind === "readonly" && !copies.includes(COPY)) copies.push(COPY);
    return { ok: true, share: p.kind === "readonly" ? COPY : FILES_SHARE, link: p.kind === "readonly" ? COPY_LINK : LINK };
  }
  return undefined;
}

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, p: Record<string, unknown> = {}): Promise<ResponseFrame> => {
  const own = answer(method, p);
  if (own === undefined) return shellRequest(method, p);
  return { type: "res", id: method, ok: true, payload: own } as ResponseFrame;
}) as GatewayClient["request"];

function Gallery() {
  useEffect(() => {
    const id = window.setTimeout(
      () => void document.fonts.ready.then(() => requestAnimationFrame(() => document.body.setAttribute("data-gallery-ready", "true"))),
      700,
    );
    return () => window.clearTimeout(id);
  }, []);
  return (
    <div className="h-[100dvh] bg-background text-foreground">
      <ShareDialog sessionKey={SESSION} open onOpenChange={() => undefined} hostedChat={scenario === "hosted"} />
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <TooltipProvider>
        <Gallery />
      </TooltipProvider>
    </GatewayContext.Provider>
  </StrictMode>,
);

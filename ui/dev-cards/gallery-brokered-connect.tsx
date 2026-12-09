/**
 * Gallery for Connect phase 3 step 4 (fake brokered client present, declined via mayOffer, and absent).
 * Renders the real ExternalConnections page, ConnectDialog, and UiSurface chat Connect cards.
 * Nothing here ships; served by `vite` from `ui/` at `/dev-cards/gallery-brokered-connect.html`.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { TooltipProvider } from "../src/components/ui/tooltip";
import UiSurface from "../src/components/ui-cards/UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../src/components/ui-cards/host/canon";
import type { CardRecord, CardSpec } from "../src/components/ui-cards/host/cardRecord";
import type { ConnectionManifest } from "../src/components/connections/connection-model";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import ExternalConnections from "../src/pages/ExternalConnections";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") ?? "present"; // "present" | "declined" | "absent" | "cards"
const openAdapter = params.get("open") ?? "";

const GOOGLE_OWN_STEPS: ConnectionManifest["setup"]["steps"] = [
  {
    id: "options",
    stage: "options",
    form: {
      title: "Connect Google Workspace",
      description: "Sign in once, and your agents can use the Google apps you choose.",
      fields: [
        {
          type: "multi-choice",
          id: "services",
          label: "What should your agents use?",
          required: true,
          min: 1,
          options: [
            { value: "gmail", label: "Gmail" },
            { value: "calendar", label: "Google Calendar" },
            { value: "drive", label: "Google Drive" },
          ],
        },
        {
          type: "choice",
          id: "access",
          label: "Access level",
          required: true,
          default: "readwrite",
          options: [
            { value: "readwrite", label: "Read and write" },
            { value: "readonly", label: "Read-only" },
          ],
        },
        {
          type: "confirm",
          id: "gmailMailbox",
          label: "Connect Gmail inbox (IMAP & SMTP)",
          description: "Allows the email channel to read and send mail directly.",
          showWhen: { field: "services", includes: "gmail" },
        },
      ],
      submitLabel: "Continue",
    },
  },
  {
    id: "credentials",
    stage: "credentials",
    form: {
      title: "Add your Google OAuth client",
      description: "Paste your Web OAuth client JSON from Google Cloud Console.",
      fields: [
        {
          type: "secret",
          id: "credentialRef",
          label: "OAuth client JSON",
          required: true,
          variant: "longText",
          persist: { name: "google-workspace-client", kind: "credential-bundle", tags: ["google-workspace"] },
        },
      ],
      submitLabel: "Save and connect",
    },
  },
];

const SIMPLE_OWN_STEPS = (label: string, keyLabel: string): ConnectionManifest["setup"]["steps"] => [
  {
    id: "options",
    stage: "options",
    form: {
      title: `Connect ${label}`,
      fields: [{ type: "text", id: "clientId", label: keyLabel, required: true }],
      submitLabel: "Continue",
    },
  },
  {
    id: "credentials",
    stage: "credentials",
    form: {
      title: "Add the client secret",
      fields: [
        {
          type: "secret",
          id: "credentialRef",
          label: "Client secret",
          required: true,
          persist: { name: `${label.toLowerCase()}-app`, kind: "credential-bundle", tags: [label.toLowerCase()] },
        },
      ],
      submitLabel: "Save and connect",
    },
  },
];

const DECLINED_REASON = "Connect your own AI provider first to enable one-click Google sign-in.";

function buildAdapters(): ConnectionManifest[] {
  const withBrokered = (
    adapter: ConnectionManifest,
    capabilities: string[],
  ): ConnectionManifest => {
    if (mode === "present") {
      return {
        ...adapter,
        brokered: { offered: true, clientId: "fake-managed-client", capabilities },
      };
    }
    if (mode === "declined" && adapter.id === "google-workspace") {
      return {
        ...adapter,
        brokered: { offered: false, reason: DECLINED_REASON },
      };
    }
    if (mode === "declined") {
      return {
        ...adapter,
        brokered: { offered: true, clientId: "fake-managed-client", capabilities },
      };
    }
    return adapter;
  };

  return [
    withBrokered(
      {
        id: "google-workspace",
        label: "Google Workspace",
        description: "Connect one Google account for selected Workspace APIs.",
        presentation: { group: "accounts", gives: ["email", "calendar", "storage"], brand: "Google", accent: "#1a73e8" },
        setup: { steps: GOOGLE_OWN_STEPS },
      },
      ["email.send", "calendar", "drive.picked"],
    ),
    withBrokered(
      {
        id: "microsoft-365",
        label: "Microsoft 365",
        description: "Connect a Microsoft 365 or Outlook account.",
        presentation: { group: "accounts", gives: ["email"], brand: "Microsoft", accent: "#0078d4" },
        setup: { steps: SIMPLE_OWN_STEPS("Microsoft 365", "Application (client) ID") },
      },
      ["email.send"],
    ),
    withBrokered(
      {
        id: "onedrive",
        label: "OneDrive",
        description: "Sync workspace folders with OneDrive.",
        presentation: { group: "storage", gives: ["storage"], brand: "OneDrive", accent: "#0078d4" },
        setup: { steps: SIMPLE_OWN_STEPS("OneDrive", "Application (client) ID") },
      },
      ["storage"],
    ),
    withBrokered(
      {
        id: "dropbox",
        label: "Dropbox",
        description: "Sync workspace folders with a Dropbox account.",
        presentation: { group: "storage", gives: ["storage"], brand: "Dropbox", accent: "#0061ff" },
        setup: { steps: SIMPLE_OWN_STEPS("Dropbox", "App key") },
      },
      ["storage"],
    ),
  ];
}

function answer(method: string): unknown {
  switch (method) {
    case "connections.catalogue":
      return {
        adapters: buildAdapters(),
        signIn: { ready: true },
        channelForms: [],
        ownerAgentId: "main",
      };
    case "connections.list":
      return {
        connections:
          mode === "present"
            ? [
                {
                  adapter: "google-workspace",
                  label: "Google Workspace",
                  clientKind: "brokered",
                  grantedCapabilities: ["email.send", "drive.picked"],
                  connectionRef: { id: "fake-google-item-1" },
                  accountEmail: "alex@example.test", // pii-ok: gallery fixture
                  enabled: true,
                  gives: ["email", "storage"],
                },
              ]
            : [],
      };
    case "connections.start":
      return {
        connectionId: "fake-intent-1",
        authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?fake=1",
        clientKind: mode === "present" ? "brokered" : undefined,
      };
    case "connections.status":
      return { status: "pending" };
    case "channels.status":
      return { channelOrder: [], channelLabels: {}, channels: {}, channelAccounts: {} };
    default:
      return undefined;
  }
}

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, request?: Record<string, unknown>): Promise<ResponseFrame> => {
  const own = answer(method);
  return own === undefined
    ? shellRequest(method, request ?? {})
    : ({ type: "res", id: method, ok: true, payload: own } as ResponseFrame);
}) as GatewayClient["request"];

function makeConnectCardRecord(id: string, title: string, lines: string[], label: string): CardRecord {
  const textIds = lines.map((_, idx) => `t${idx}`);
  const spec: CardSpec = {
    components: [
      { id: "root", component: "Column", children: [...textIds, "go"] },
      ...lines.map((text, idx) => ({ id: textIds[idx], component: "Text", text })),
      { id: "go", component: "Link", href: "/admin/connections?connect=google-workspace", label },
    ],
  };
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: id,
    sessionKey: "agent:main:gallery",
    projectId: null,
    title,
    spec,
    data: {},
    finalActions: [],
    wait: false,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function CardsView() {
  useEffect(() => {
    document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
    document.body.setAttribute("data-gallery-ready", "true");
  }, []);

  const presentCard = makeConnectCardRecord(
    "ui_connect_present",
    "Connect Google Workspace",
    ["Google Workspace is not connected yet. Sign in in your browser — no app setup needed."],
    "Connect Google Workspace",
  );
  const declinedCard = makeConnectCardRecord(
    "ui_connect_declined",
    "Connect Google Workspace",
    [
      "Google Workspace is not connected yet. You can connect it with your own app in your browser.",
      DECLINED_REASON,
    ],
    "Connect Google Workspace",
  );
  const absentCard = makeConnectCardRecord(
    "ui_connect_absent",
    "Connect Google Workspace",
    ["Google Workspace is not connected yet. It takes a minute, in your browser."],
    "Connect Google Workspace",
  );

  return (
    <div className="min-h-screen bg-background p-8 text-foreground">
      <div className="mx-auto max-w-4xl space-y-6">
        <div>
          <h1 className="text-lg font-semibold">Chat Connect Card States (Fake Client Fixture)</h1>
          <p className="text-xs text-muted-foreground">
            Rendered through UiSurface from connectCard(manifest) with a fake registered client present, declined via mayOffer, and absent.
          </p>
        </div>
        <div className="grid gap-6 md:grid-cols-3">
          <div className="space-y-2 rounded-lg border bg-card p-4">
            <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">1. Fake client present (mayOffer: true)</div>
            <UiSurface card={presentCard} readOnly />
          </div>
          <div className="space-y-2 rounded-lg border bg-card p-4">
            <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">2. Fake client declined (mayOffer: false)</div>
            <UiSurface card={declinedCard} readOnly />
          </div>
          <div className="space-y-2 rounded-lg border bg-card p-4">
            <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">3. No client registered (own-app)</div>
            <UiSurface card={absentCard} readOnly />
          </div>
        </div>
      </div>
    </div>
  );
}

function ConnectionsView() {
  useEffect(() => {
    document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
    document.body.setAttribute("data-gallery-ready", "true");
  }, []);
  const initialPath = openAdapter ? `/admin/connections?connect=${encodeURIComponent(openAdapter)}` : "/admin/connections";
  return (
    <MemoryRouter initialEntries={[initialPath]}>
      <div className="min-h-screen bg-background text-foreground">
        <ExternalConnections />
      </div>
    </MemoryRouter>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <SiteAssistProvider>
        <TooltipProvider>{mode === "cards" ? <CardsView /> : <ConnectionsView />}</TooltipProvider>
      </SiteAssistProvider>
    </GatewayContext.Provider>
  </StrictMode>,
);

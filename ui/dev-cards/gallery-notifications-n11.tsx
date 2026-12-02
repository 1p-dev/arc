/**
 * Visual verification gallery for Notifications Step 3 (N-11):
 *   ?view=alerts-mai      (Admin > Alerts: 5 modes, 4 mai-shaped rows incl. 1 unverified email, 0 phones registered)
 *   ?view=alerts-channels (Admin > Alerts > Channels & availability tab, ready for per-row Test clicks)
 *   ?view=alerts-empty    (Fresh install: 0 external channels, In-app bell only)
 *   ?view=contacts-mai    (Manage > Contacts: operator card with active mode strip, self-registered rows, per-row Test)
 *   ?view=inbox-mai       (OperatorInbox header with active-mode pill on desktop popover or mobile BellSheet)
 *
 * Served by `vite` from `ui/` at `/dev-cards/gallery-notifications-n11.html`. Never touches live `mai`.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import Alerts from "../src/pages/Alerts";
import Contacts from "../src/pages/Contacts";
import OperatorInbox from "../src/components/OperatorInbox";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const view = params.get("view") ?? "alerts-mai";
const isEmpty = view === "alerts-empty";

const DECLARATIONS = [
  {
    id: "in-app",
    label: "In-app bell",
    description: "Browser alert bell in Player One",
    addressing: { kind: "self-registered", unit: "browser" },
    payload: { content: "full", markdown: true },
    answering: { modes: ["open-item", "buttons"] },
    canUpdate: true,
    navigation: { openItem: true, openChat: true, openFreshChat: true },
    testable: true,
    availability: { ok: true },
  },
  {
    id: "push",
    label: "Phone",
    description: "Sidekick mobile push notifications",
    addressing: { kind: "self-registered", unit: "device" },
    payload: { content: "pointer-or-preview", markdown: false },
    answering: { modes: ["open-item", "buttons"], maxOptionButtons: 3 },
    canUpdate: true,
    navigation: { openItem: true, openChat: true, openFreshChat: false },
    testable: true,
    availability: { ok: false, reason: "no_phone_registered" },
  },
  {
    id: "telegram",
    label: "Telegram",
    description: "DM via configured Telegram bot",
    addressing: {
      kind: "configured",
      fields: [
        { key: "chat_id", label: "Chat ID", placeholder: "123456789" },
        { key: "account", label: "Bot account", placeholder: "optional", optional: true },
      ],
      multiple: true,
    },
    payload: { content: "full", markdown: true },
    answering: { modes: ["buttons", "native-reply", "text-reply"] },
    canUpdate: true,
    navigation: { openItem: false, openChat: false, openFreshChat: false },
    testable: true,
    availability: { ok: true },
  },
  {
    id: "email",
    label: "Email",
    description: "Send alerts by email",
    addressing: {
      kind: "configured",
      fields: [
        { key: "address", label: "Email address", placeholder: "you@example.com" },
        { key: "account", label: "Mail account", placeholder: "optional", optional: true },
      ],
      multiple: true,
    },
    payload: { content: "full", markdown: false },
    answering: { modes: ["native-reply"] },
    canUpdate: false,
    navigation: { openItem: false, openChat: false, openFreshChat: false },
    testable: true,
    availability: { ok: true },
  },
  {
    id: "whatsapp",
    label: "WhatsApp",
    description: "DM over WhatsApp",
    addressing: {
      kind: "configured",
      fields: [{ key: "jid", label: "JID", placeholder: "15550100001@s.whatsapp.net" }], // pii-ok
      multiple: true,
    },
    payload: { content: "full", markdown: false },
    answering: { modes: ["native-reply", "text-reply"] },
    canUpdate: false,
    navigation: { openItem: false, openChat: false, openFreshChat: false },
    testable: true,
    availability: { ok: true },
  },
  {
    id: "slack",
    label: "Slack",
    description: "DM via Slack workspace",
    addressing: {
      kind: "configured",
      fields: [{ key: "user_id", label: "Slack user ID", placeholder: "U01ABC" }],
      multiple: true,
    },
    payload: { content: "full", markdown: true },
    answering: { modes: ["buttons", "native-reply"] },
    canUpdate: true,
    navigation: { openItem: false, openChat: false, openFreshChat: false },
    testable: true,
    availability: { ok: false, reason: "not_configured" },
  },
];

const MAI_OPERATOR_CARD = {
  id: "contact_op",
  handle: "c-0p3r",
  listId: "list_main",
  workspaceId: "default",
  displayName: "Ada Operator",
  description: "Product & Engineering",
  kind: "operator",
  isAgent: false,
  isPrimary: true,
  operatorCard: true,
  timezone: "Europe/Malta",
  language: "en",
  agentNotes: "# Preferences\n- Concise updates\n",
  agentNotesRevision: "rev-1",
  metadata: null,
  tags: ["owner"],
  channels: isEmpty
    ? []
    : [
        {
          id: "row_wa",
          contactId: "contact_op",
          listId: "list_main",
          channel: "whatsapp",
          account: "wa-main",
          address: "15550100001@s.whatsapp.net", // pii-ok
          label: "Mobile",
          targetMetadata: { jid: "15550100001@s.whatsapp.net" }, // pii-ok
          urgencies: [],
          priority: 4,
          verified: true,
          verifiedBy: "operator",
          verifiedAt: "2026-11-30T23:59:00.000Z",
          notifyVia: null,
        },
        {
          id: "row_email_1",
          contactId: "contact_op",
          listId: "list_main",
          channel: "email",
          account: "mail-primary",
          address: "primary@example.com",
          label: "Primary",
          targetMetadata: { to: "primary@example.com" },
          urgencies: [],
          priority: 3,
          verified: true,
          verifiedBy: "operator",
          verifiedAt: "2026-11-30T23:59:00.000Z",
          notifyVia: null,
        },
        {
          id: "row_email_2",
          contactId: "contact_op",
          listId: "list_main",
          channel: "email",
          account: "mail-primary",
          address: "secondary@example.com",
          label: "Secondary",
          urgencies: [],
          priority: 2,
          verified: true,
          verifiedBy: null,
          verifiedAt: null,
          notifyVia: null,
        },
        {
          id: "row_tg",
          contactId: "contact_op",
          listId: "list_main",
          channel: "telegram",
          account: "bot-main",
          address: "123456789",
          label: "Personal",
          targetMetadata: { chat_id: "123456789" },
          urgencies: [],
          priority: 1,
          verified: true,
          verifiedBy: "operator",
          verifiedAt: "2026-11-30T23:59:00.000Z",
          notifyVia: null,
        },
      ],
};

const MODES = isEmpty
  ? [
      {
        id: "current",
        contactId: "contact_op",
        name: "Current",
        builtIn: true,
        routing: {
          urgent: { channels: ["push"], strategy: "all-at-once" },
          normal: { channels: ["in-app"], strategy: "all-at-once" },
          low: { channels: [], strategy: "all-at-once" },
        },
        instructions: "",
        createdAt: "2026-12-01T07:36:00.000Z",
        updatedAt: "2026-12-01T07:36:00.000Z",
      },
    ]
  : [
      {
        id: "current",
        contactId: "contact_op",
        name: "Current",
        builtIn: true,
        routing: {
          urgent: { channels: ["telegram", "whatsapp", "push", "in-app"], strategy: "all-at-once" },
          normal: { channels: ["telegram", "push", "in-app"], strategy: "all-at-once" },
          low: { channels: ["in-app"], strategy: "all-at-once" },
        },
        instructions: "",
        createdAt: "2026-12-01T07:36:00.000Z",
        updatedAt: "2026-12-01T07:36:00.000Z",
      },
      {
        id: "work",
        contactId: "contact_op",
        name: "Work",
        builtIn: true,
        routing: {
          urgent: { channels: ["*"], strategy: "all-at-once" },
          normal: { channels: ["in-app", "push", "telegram"], strategy: "one-after-another", stepWaitMs: 600_000 },
          low: { channels: [], strategy: "all-at-once" },
        },
        instructions: "Keep interruptions brief during deep work.",
        createdAt: "2026-12-01T07:36:00.000Z",
        updatedAt: "2026-12-01T07:36:00.000Z",
      },
      {
        id: "home",
        contactId: "contact_op",
        name: "Home",
        builtIn: true,
        routing: {
          urgent: { channels: ["push", "telegram"], strategy: "all-at-once" },
          normal: { channels: ["push"], strategy: "best-one" },
          low: { channels: [], strategy: "all-at-once" },
        },
        instructions: "",
        createdAt: "2026-12-01T07:36:00.000Z",
        updatedAt: "2026-12-01T07:36:00.000Z",
      },
      {
        id: "travelling",
        contactId: "contact_op",
        name: "Travelling",
        builtIn: true,
        routing: {
          urgent: { channels: ["push", "telegram"], strategy: "all-at-once" },
          normal: { channels: ["push"], strategy: "best-one" },
          low: { channels: [], strategy: "all-at-once" },
        },
        instructions: "Prefer short summaries while mobile.",
        createdAt: "2026-12-01T07:36:00.000Z",
        updatedAt: "2026-12-01T07:36:00.000Z",
      },
      {
        id: "sleep",
        contactId: "contact_op",
        name: "Sleep",
        builtIn: true,
        routing: {
          urgent: { channels: ["push", "telegram"], strategy: "all-at-once" },
          normal: { channels: [], strategy: "all-at-once" },
          low: { channels: [], strategy: "all-at-once" },
        },
        instructions: "Hold everything non-urgent until morning.",
        createdAt: "2026-12-01T07:36:00.000Z",
        updatedAt: "2026-12-01T07:36:00.000Z",
      },
    ];

const ACTIVE_MODE = view === "inbox-mai"
  ? {
      contactId: "contact_op",
      modeId: "sleep",
      modeName: "Sleep",
      setBy: { kind: "operator", label: "You" },
      setAt: new Date(Date.now() - 20 * 60_000).toISOString(),
      endsAt: new Date(Date.now() + 6 * 3600_000).toISOString(),
    }
  : {
      contactId: "contact_op",
      modeId: "current",
      modeName: "Current",
      setBy: { kind: "system", id: "migration", label: "Existing routing" },
      setAt: "2026-12-01T07:36:00.000Z",
    };

function answer(method: string, req: Record<string, unknown>): unknown {
  switch (method) {
    case "notifications.channels.list":
      return { channels: DECLARATIONS };
    case "contacts.operator.get":
      return { contact: MAI_OPERATOR_CARD, timezoneHint: "Europe/Malta", agentNotesMaxBytes: 32 * 1024 };
    case "contacts.modes.list":
      return { contactId: "contact_op", modes: MODES, active: ACTIVE_MODE };
    case "contacts.lists.list":
      return {
        lists: [{ id: "list_main", name: "Main", description: "Primary directory", createdAt: "", updatedAt: "" }],
      };
    case "contacts.list":
      return { contacts: [MAI_OPERATOR_CARD], total: 1 };
    case "contacts.channels.test": {
      if (req.channel === "push") {
        return { ok: false, channel: "push", availabilityReason: "no_phone_registered" };
      }
      if (req.rowId === "row_email_2") {
        return { ok: false, channel: "email", rowId: "row_email_2", error: "smtp_auth_failed" };
      }
      return { ok: true, channel: String(req.channel ?? "telegram"), rowId: req.rowId };
    }
    case "operator.listRequests":
      return { requests: [], notices: [] };
    case "jobs.inbox":
    case "operator.inbox":
      return { messages: [], total: 0 };
    case "projects.list":
      return { projects: [], enabled: false };
    case "projects.links.list":
      return { links: [] };
    default:
      return undefined;
  }
}

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, req?: Record<string, unknown>): Promise<ResponseFrame> => {
  const own = answer(method, req ?? {});
  return own === undefined
    ? shellRequest(method, req ?? {})
    : ({ type: "res", id: method, ok: true, payload: own } as ResponseFrame);
}) as GatewayClient["request"];

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});

function GalleryRoot() {
  useEffect(() => {
    document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
    document.body.setAttribute("data-gallery-ready", "true");
  }, []);

  const initialPath =
    view === "alerts-channels"
      ? "/admin/alerts/channels"
      : view === "contacts-mai"
        ? "/manage/contacts"
        : "/admin/alerts";

  return (
    <div className="min-h-screen bg-background text-foreground">
      <MemoryRouter initialEntries={[initialPath]}>
        {view === "inbox-mai" ? (
          <div className="p-6 flex justify-end">
            <OperatorInbox />
          </div>
        ) : (
          <Routes>
            <Route path="/admin/alerts" element={<Alerts />} />
            <Route path="/admin/alerts/:tab" element={<Alerts />} />
            <Route path="/manage/contacts" element={<Contacts />} />
          </Routes>
        )}
      </MemoryRouter>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <GatewayContext.Provider value={gateway}>
        <ProjectProvider>
          <HeaderSearchProvider>
            <SiteAssistProvider>
              <TooltipProvider delayDuration={0}>
                <GalleryRoot />
              </TooltipProvider>
            </SiteAssistProvider>
          </HeaderSearchProvider>
        </ProjectProvider>
      </GatewayContext.Provider>
    </QueryClientProvider>
  </StrictMode>,
);

/**
 * Memory providers over a fake gateway (private-repo plan memory-space-providers, section 03): the Accounts
 * page's Memory group (`?page=accounts`, the default), the Memories page with its connected memories and its "Add a
 * memory provider" button (`?page=memories`), and the last step of adding Fold (`?page=last-step`). The accounts are
 * the instance's own chat index and Fold Community, a Fold account still on "only when you pick it" and a Fold
 * Community server the tenant runs, each with a memory connected. Nothing here ships; it sits outside the app's entry
 * graph and is served by `vite` from `ui/` at `/dev-cards/gallery-memory-providers.html`.
 * `gallery-memory-providers.shoot.mjs` shoots it. `theme=dark` applies the app's theme class.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Plug } from "lucide-react";
import "../src/index.css";
import PageHeader from "../src/components/PageHeader";
import { AddAccountDialog } from "../src/components/add-account/AddAccountDialog";
import { MemoryAccountsSection } from "../src/components/memory-providers/MemoryAccountsSection";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { OperatorIdentityProvider } from "../src/contexts/OperatorIdentityContext";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SessionProvider } from "../src/contexts/SessionContext";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import { TrashActionProvider } from "../src/contexts/TrashActionContext";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { DEFAULT_PROJECT_ID } from "../src/monitors/projects";
import Memories from "../src/pages/Memories";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const pageName = params.get("page") ?? "accounts";
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");

const NOW = "2026-11-15T09:00:00.000Z";

const PROVIDERS = [
  {
    id: "fold-community",
    name: "Fold Community",
    description: "The open-source Fold: the one bundled with this instance, or a server you run.",
    runs: "outside",
    bills: "free",
    takesSaves: false,
    savesFromAgents: false,
    connect: "address-and-key",
  },
  {
    id: "fold-cloud",
    name: "Fold",
    description: "1p's cloud memory: fold spaces, kept in order by Fold's own sleep.",
    runs: "outside",
    bills: "pay_per_use",
    takesSaves: true,
    savesFromAgents: false,
    connect: "token",
  },
];

const FOLD = {
  id: "fold-cloud:a1",
  provider: "fold-cloud",
  providerName: "Fold",
  name: "Fold",
  own: false,
  host: "query.fold.example.com",
  runs: "outside",
  bills: "pay_per_use",
  takesSaves: true,
    savesFromAgents: false,
  place: "when-picked",
  stepOpen: false,
  connected: 1,
  connectsSpaces: true,
};

const ACCOUNTS = [
  {
    id: "instance:chat-index",
    provider: "instance-index",
    providerName: "Chat index",
    name: "This instance's chat index",
    own: true,
    runs: "instance",
    bills: "included",
    takesSaves: false,
    savesFromAgents: false,
    place: "automatic",
    stepOpen: false,
    connected: 0,
    connectsSpaces: false,
  },
  {
    id: "instance:fold-community",
    provider: "fold-community",
    providerName: "Fold Community",
    name: "Fold Community on this instance",
    own: true,
    runs: "instance",
    bills: "included",
    takesSaves: true,
    savesFromAgents: true,
    place: "automatic",
    stepOpen: false,
    connected: 0,
    connectsSpaces: false,
  },
  FOLD,
  {
    id: "fold-community:b2",
    provider: "fold-community",
    providerName: "Fold Community",
    name: "Fold Community at fold.rosebakery.example",
    own: false,
    host: "fold.rosebakery.example",
    runs: "outside",
    bills: "free",
    takesSaves: false,
    savesFromAgents: false,
    place: "automatic",
    stepOpen: false,
    connected: 1,
    connectsSpaces: true,
  },
];

const MEMORIES = [
  {
    sourceId: "manual-fold:launch",
    ref: "fold:launch-notes",
    name: "Launch notes",
    space: "launch-notes",
    account: { id: FOLD.id, name: "Fold", place: "when-picked", stepOpen: false },
    provider: "fold-cloud",
    providerName: "Fold",
    host: FOLD.host,
    runs: "outside",
    bills: "pay_per_use",
    takesSaves: true,
    savesFromAgents: false,
    projectIds: [DEFAULT_PROJECT_ID],
    everyProject: false,
    access: "update",
  },
  {
    sourceId: "manual-fold:handbook",
    ref: "fold:9f1c2d7e-6a3b-4c1d-8e2f-0a1b2c3d4e5f",
    name: "Kitchen handbook",
    space: "9f1c2d7e-6a3b-4c1d-8e2f-0a1b2c3d4e5f",
    account: { id: "fold-community:b2", name: "Fold Community at fold.rosebakery.example", place: "automatic", stepOpen: false },
    provider: "fold-community",
    providerName: "Fold Community",
    host: "fold.rosebakery.example",
    runs: "outside",
    bills: "free",
    takesSaves: false,
    savesFromAgents: false,
    projectIds: [],
    everyProject: true,
    access: "use",
  },
];

const SPACES = [
  { id: "launch-notes", title: "Launch notes", summary: "What was decided for each city's launch.", access: "edit", owner: "Rose Bakery" },
  { id: "suppliers", title: "Suppliers", summary: "Who supplies what, and the terms agreed.", access: "contribute", owner: "Rose Bakery" },
  { id: "brand-guidelines", title: "Brand guidelines", summary: "", access: "read", owner: "Acme" },
];

function memorySystem(slug: string, title: string, summary: string) {
  return {
    slug,
    workspace_path: `/workspaces/${slug}`,
    system_root: `/workspaces/${slug}/memory`,
    audience: "internal",
    purpose: `What ${title} remembers`,
    title,
    summary,
    categories: [],
    access_json: { owners: [], readers: [], writers: [] },
    fold_project: null,
    fold_project_id: null,
    fold_endpoint_url: null,
    fold_token_var: null,
    is_legacy_engram: false,
    created_at: NOW,
    updated_at: NOW,
    last_indexed: null,
    threshold_files: 10,
    threshold_minutes: 60,
    sleep_enabled: false,
    space_kind: "shared",
    owner_agent_id: null,
    global_access: null,
  };
}

const MEMORY_SYSTEMS = [
  memorySystem("recipes", "Recipes", "The bakery's recipes, with what changed and why."),
  memorySystem("events-team", "Events team", "How the events team works, its contacts and its lessons."),
];

function answer(method: string, p: Record<string, unknown>): unknown {
  switch (method) {
    case "memory_accounts.list":
      return { accounts: ACCOUNTS, providers: PROVIDERS, memories: MEMORIES };
    case "memory_accounts.spaces":
      return { spaces: SPACES };
    case "memory_accounts.set_place":
      return { account: { ...FOLD, place: p.place } };
    case "memory_systems.list":
      return { systems: MEMORY_SYSTEMS, running_slugs: [] };
    case "project.members.list":
      return p.entityType === "memory"
        ? { entityIds: ["recipes", "events-team"], linkedEntityIds: ["recipes", "events-team"] }
        : { entityIds: [], linkedEntityIds: [] };
    case "fold.status":
      return { configured: false };
    case "providers.available":
      return { providers: [] };
    case "onboard.status":
      return { providers: [], accountOrder: {} };
    case "config.get":
      return { hash: "h", config: {} };
    default:
      return undefined;
  }
}

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, p: Record<string, unknown> = {}): Promise<ResponseFrame> => {
  const own = answer(method, p);
  return own === undefined ? shellRequest(method, p) : ({ type: "res", id: method, ok: true, payload: own } as ResponseFrame);
}) as GatewayClient["request"];

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function Ready() {
  useEffect(() => {
    const id = window.setTimeout(
      () => void document.fonts.ready.then(() => requestAnimationFrame(() => document.body.setAttribute("data-gallery-ready", "true"))),
      600,
    );
    return () => window.clearTimeout(id);
  }, []);
  return null;
}

function AccountsPage() {
  return (
    <div data-gallery-page="accounts" style={{ maxWidth: 760, margin: "0 auto", padding: "24px 16px" }}>
      <div style={{ marginBottom: 20 }}>
        <PageHeader
          icon={Plug}
          title="Memory Accounts"
          description="Connected Fold and Fold Community server accounts, where agents keep and search what they remember."
        />
      </div>
      <MemoryAccountsSection showHeading={false} />
    </div>
  );
}

function Page() {
  return (
    <div className="min-h-screen bg-background text-foreground">
      <Ready />
      {pageName === "memories" ? (
        <Routes>
          <Route path="/manage/memories" element={<Memories />} />
        </Routes>
      ) : pageName === "last-step" ? (
        <AddAccountDialog open opensOn={{ step: "memory-used-for", account: { ...FOLD, stepOpen: true } as never }} onClose={() => {}} />
      ) : (
        <AccountsPage />
      )}
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <SiteAssistProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={[pageName === "memories" ? "/manage/memories" : "/admin/memory/accounts"]}>
              <SiteSettingsProvider>
                <OperatorIdentityProvider>
                  <ProjectProvider>
                    <SessionProvider>
                      <TrashActionProvider>
                        <HeaderSearchProvider>
                          <Page />
                        </HeaderSearchProvider>
                      </TrashActionProvider>
                    </SessionProvider>
                  </ProjectProvider>
                </OperatorIdentityProvider>
              </SiteSettingsProvider>
            </MemoryRouter>
          </TooltipProvider>
        </SiteAssistProvider>
      </QueryClientProvider>
    </GatewayContext.Provider>
  </StrictMode>,
);

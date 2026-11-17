/**
 * Copy to Fold on a Memory Space's page: the real Memories page at one space's route, over a fake gateway, with the
 * Copy to button in its header and the pill saying how the space's latest copy stands. The button opens a chat with
 * main (the gallery's other route shows what that chat was given). Nothing here ships; it sits outside the app's entry
 * graph and is served by `vite` from `ui/` at `/dev-cards/gallery-memory-copy.html`; `gallery-memory-copy.shoot.mjs`
 * shoots it.
 *
 * Query parameters:
 * - `copy=none|running|done|partial|failed|interrupted`: what `memory_accounts.copy_status` says about the space's latest
 *   copy. `none` (the default) says it was never copied, so no pill shows.
 * - `advance=1`: a running copy moves on by itself, two files at each read, and ends done, so the polling can be watched.
 * - `theme=dark`: the app's dark theme class.
 *
 * The space is Recipes (twelve files); the Fold account takes copies and the instance's own Fold Community does not.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { OperatorIdentityProvider } from "../src/contexts/OperatorIdentityContext";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SessionProvider } from "../src/contexts/SessionContext";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import { TrashActionProvider } from "../src/contexts/TrashActionContext";
import type { GatewayClient } from "../src/gateway/client";
import type { CopyProgress, CopyState } from "../src/gateway/memoryAccountsApi";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { agentsMonitor } from "../src/monitors/instances";
import { DEFAULT_PROJECT_ID } from "../src/monitors/projects";
import Memories from "../src/pages/Memories";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
const SCENARIO = params.get("copy") ?? "none";
const ADVANCE = params.get("advance") === "1";
const NOW = "2026-11-12T09:00:00.000Z";
const GARDEN = "project-garden";

const SYSTEM = {
  slug: "recipes",
  workspace_path: "/workspaces/recipes",
  system_root: "/workspaces/recipes/memory",
  audience: "internal",
  purpose: "What the kitchen has learned",
  title: "Recipes",
  summary: "What the kitchen has learned: recipes, suppliers and what sold.",
  categories: ["kitchen"],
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
  readme_md: "# Recipes\n\nWhat the kitchen has learned: recipes, suppliers and what sold.",
  read_md: "Read it before planning a menu.",
  write_md: "Write dated notes.",
};

const DECLARES = { serves: ["notes", "files"], hitOpens: "file-lines", dateFilter: false, sleep: "provider", sharesWith: ["person", "team", "organisation"], copiesOut: false, copiesIn: true, meters: ["search", "read", "save", "index", "sleep", "storage"] };
const COMMUNITY = { ...DECLARES, dateFilter: true, sleep: "instance", sharesWith: [], copiesOut: true, copiesIn: false, meters: [] };
const BASE = { place: "automatic", stepOpen: false, connected: 0, runs: "outside", takesSaves: false, savesFromAgents: false };
const FOLD_ACCOUNT = { id: "fold-cloud:1", name: "Fold" };

const NEW_MEMORY = {
  sourceId: "src-copy", ref: "fold:recipes", name: "Recipes", space: "recipes", account: { ...FOLD_ACCOUNT, place: "automatic", stepOpen: false },
  provider: "fold-cloud", providerName: "Fold", host: "query.fold.example", projectIds: [DEFAULT_PROJECT_ID], everyProject: false, access: "use",
  runs: "outside", bills: "pay_per_use", takesSaves: true, savesFromAgents: false, declares: DECLARES, selfRun: false,
  held: { level: "admin", levelLabel: "Admin", payer: "you", owner: "Acme Bakery" }, use: "migrated",
};

const ACCOUNTS = {
  accounts: [
    { ...BASE, id: "instance:fold-community", provider: "fold-community", providerName: "Fold Community", name: "Fold Community on this instance", own: true, connectsSpaces: false, runs: "instance", bills: "included", takesSaves: true, savesFromAgents: true, selfRun: false, declares: COMMUNITY },
    { ...BASE, ...FOLD_ACCOUNT, provider: "fold-cloud", providerName: "Fold", own: false, host: "query.fold.example", connectsSpaces: true, connected: SCENARIO === "done" ? 3 : 2, bills: "pay_per_use", takesSaves: true, selfRun: false, declares: DECLARES },
  ],
  providers: [],
  memories: SCENARIO === "done" ? [NEW_MEMORY] : [],
};

const LEFT = [
  { path: "engram/.cache/index.json", why: "A cache the provider rebuilds itself." },
  { path: "memory/private/keys.md", why: "Holds stored secrets, which never leave the instance." },
];

function copyOf(state: CopyState | "partial"): CopyProgress {
  const base = { id: "copy-1", space: "recipes", account: FOLD_ACCOUNT.id, target: "recipes", sent: 12, skipped: 0, received: 12, total: 12, refused: [], left: LEFT, startedAt: Date.parse(NOW) };
  switch (state) {
    case "running":
      return { ...base, state, sent: 3, skipped: 4, received: 0 };
    case "done":
      return { ...base, state, sourceId: "src-copy" };
    case "partial":
      return { ...base, state: "done", sent: 11, received: 11, sourceId: "src-copy", refused: [{ path: "inbox/dairy.md", why: "The file is larger than Fold takes." }] };
    case "failed":
      return { ...base, state, sent: 7, received: 0, error: "Fold refused the key: the token no longer has access to the organisation." };
    case "interrupted":
      return { ...base, state, sent: 7, received: 0 };
  }
}

let latest: CopyProgress | null = ["running", "done", "partial", "failed", "interrupted"].includes(SCENARIO) ? copyOf(SCENARIO as CopyState | "partial") : null;

function answer(method: string): unknown {
  switch (method) {
    case "memory_accounts.list":
      return ACCOUNTS;
    case "memory_accounts.copy_status":
      if (ADVANCE && latest?.state === "running") {
        latest = latest.sent + latest.skipped + 2 >= latest.total ? copyOf("done") : { ...latest, sent: latest.sent + 2 };
      }
      return { copy: latest };
    case "memory_systems.list":
      return { systems: [SYSTEM], running_slugs: [] };
    case "memory_systems.get":
      return { system: SYSTEM, inbox_count: 0, settings: { sleep: { threshold_files: 10, threshold_minutes: 60, enabled: false }, memory_write_skill: null }, sleep_running: false };
    case "context_connections.entity_projects":
      return { kind: "memory_spaces", entityId: "recipes", projectIds: [DEFAULT_PROJECT_ID, GARDEN], lockedProjectIds: [], membershipMutable: true, owner: null };
    case "workspace.list":
      return [];
    case "fold.status":
      return { configured: false };
    default:
      return undefined;
  }
}

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, p: Record<string, unknown> = {}): Promise<ResponseFrame> => {
  const own = answer(method);
  return own === undefined ? shellRequest(method, p) : { type: "res", id: method, ok: true, payload: own };
}) as GatewayClient["request"];

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** Where Copy to lands: the chat with main, here only what it was given. */
function OpenedChat() {
  const location = useLocation();
  return (
    <pre data-opened-chat className="m-8 whitespace-pre-wrap text-sm">
      {JSON.stringify({ path: location.pathname, state: location.state }, null, 2)}
    </pre>
  );
}

function Page() {
  useEffect(() => {
    agentsMonitor.start(gateway);
    return () => agentsMonitor.stop();
  }, []);
  return (
    <div className="min-h-screen bg-background text-foreground">
      <Routes>
        <Route path="/manage/memories/:slug" element={<Memories />} />
        <Route path="*" element={<OpenedChat />} />
      </Routes>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <SiteAssistProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/manage/memories/recipes"]}>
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

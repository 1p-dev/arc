import { Suspense, useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "next-themes";
import { BrowserRouter, Navigate, Route, Routes, useLocation, useParams } from "react-router-dom";
import { PlayerOneLoader } from "./components/PlayerOneLoader";
import { usePromptCaptureEnabled } from "@/hooks/usePromptCaptureEnabled";
import { dashboardHrefForAutomationsView } from "@/components/dashboard/dashboard-links";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ChatDebugPanel } from "./components/ChatDebugPanel";
import { StickyLayer } from "./components/notes/StickyLayer";
import Layout from "./components/Layout";
import { OnboardingGate, ReadinessProvider } from "./components/setup/OnboardingGate";
import { ConnectionManager } from "./components/setup/ConnectionManager";
import { BootstrapGate, TestBootstrapChat } from "./components/setup/BootstrapGate";
import { SetupGate } from "./components/setup/SetupGate";
import { UpdateGate } from "./components/setup/UpdateGate";
import { NotesProvider } from "./contexts/NotesContext";
import { PresentationProvider } from "./contexts/PresentationContext";
import { SidekickRouteGuard } from "./components/sidekick/SidekickRouteGuard";
import { SidekickFrameBridge } from "./components/sidekick/SidekickFrameBridge";
import { SidekickWindowBridge } from "./components/sidekick/SidekickWindowBridge";
import { AppWindowOpenListener } from "./components/apps/AppWindowOpenListener";
import { DocumentTitle } from "./components/shell/DocumentTitle";
import { Favicon } from "./components/shell/Favicon";
import { PageSubtitleProvider } from "./contexts/PageSubtitleContext";
import { SessionProvider } from "./contexts/SessionContext";
import { ClipboardProvider } from "./contexts/ClipboardContext";
import { DevModeProvider } from "./contexts/DevModeContext";
import { DevelopmentModeProvider } from "./contexts/DevelopmentModeContext";
import { HeaderSearchProvider } from "./contexts/HeaderSearchContext";
import { SiteSettingsProvider } from "./contexts/SiteSettingsContext";
import { OperatorIdentityProvider } from "./contexts/OperatorIdentityContext";
import { BrowserLanguageHint } from "./components/BrowserLanguageHint";
import { BrowserTimezoneHint } from "./components/BrowserTimezoneHint";
import { ProjectProvider } from "@/contexts/ProjectContext";
import { ProjectScopeRouteGuard } from "@/components/ProjectScopeRouteGuard";
import { SubagentInlineProvider } from "./contexts/SubagentInlineContext";
import { AdminSidebarProvider } from "./contexts/AdminSidebarContext";
import { TrashActionProvider } from "./contexts/TrashActionContext";
import { VoiceSessionProvider } from "./contexts/VoiceSessionContext";
import { VoiceSettingsProvider } from "./contexts/VoiceSettingsContext";
import { GatewayProvider } from "./gateway/store";
import { ChatTextSizeSync } from "./components/ChatTextSizeSync";
import { PanelsSideSync } from "./components/panels/PanelsSideSync";
import { SidebarLayoutSync } from "./components/sidebar/SidebarLayoutSync";
import { SiteAssistProvider, SiteAssistRouteSync } from "./site-assist/SiteAssistContext";
import SiteAssistButton from "./site-assist/SiteAssistButton";
import { DeferredSiteAssistPanel } from "@/site-assist/DeferredSiteAssistPanel";
import { lazyWithRetry } from "./lib/lazyWithRetry";
import { preloadRouteChunks } from "./lib/route-preload";
import { startRoutePrefetch } from "./lib/route-prefetch";
import { NEW_CHAT_PROJECT_ROUTE, PROJECT_ROUTE } from "./lib/project-routes";
import { adminRouteForLegacyPath, LEGACY_ROUTE_MAP } from "./lib/legacy-routes";
import { ADMIN_NAV } from "./components/nav/nav-tree";
import { adminSections } from "./components/nav/admin-sections";
// Route pages are lazy-loaded so each one (and its heavy deps — recharts on
// Usage, the Plate editor on notes, the xlsx/mammoth/plyr file viewers under
// workspaces) ships as its own chunk rather than bloating the initial bundle.
// The Suspense boundary lives in <Layout> around the <Outlet>, so the topbar
// and sidebar stay mounted while a page chunk downloads.
const ActiveAgents = lazyWithRetry(() => import("./pages/ActiveAgents"));
const AgentDetail = lazyWithRetry(() => import("./pages/AgentDetail"));
const Agents = lazyWithRetry(() => import("./pages/Agents"));
const AllAgentsInstructions = lazyWithRetry(() => import("./pages/agents/AllAgentsInstructions"));
const BrokeredFinish = lazyWithRetry(() => import("./pages/BrokeredFinish"));
const ConnectDevice = lazyWithRetry(() => import("./pages/ConnectDevice"));
const ConnectPhone = lazyWithRetry(() => import("./pages/ConnectPhone"));
const DashboardPage = lazyWithRetry(() => import("./pages/Dashboard"));
const InboxPage = lazyWithRetry(() => import("./pages/Inbox"));
const Index = lazyWithRetry(() => import("./pages/Index"));
const JobSelector = lazyWithRetry(() => import("./pages/JobSelector"));
const Jobs = lazyWithRetry(() => import("./pages/Jobs"));
const NotFound = lazyWithRetry(() => import("./pages/NotFound"));
const SearchPage = lazyWithRetry(() => import("./pages/Search"));
const Trash = lazyWithRetry(() => import("./pages/Trash"));
const AppPage = lazyWithRetry(() => import("./pages/AppPage"));
const AppWindowPage = lazyWithRetry(() => import("./pages/AppWindowPage"));
const PageWindowPage = lazyWithRetry(() => import("./pages/PageWindowPage"));
const ItemWindowPage = lazyWithRetry(() => import("./pages/ItemWindowPage"));
const Apps = lazyWithRetry(() => import("./pages/Apps"));
const CustomPage = lazyWithRetry(() => import("./pages/CustomPage"));
const AdminOverview = lazyWithRetry(() => import("./pages/admin/AdminOverview"));
const AdminSectionHub = lazyWithRetry(() => import("./pages/admin/AdminSectionHub"));
const AdminSite = lazyWithRetry(() => import("./pages/admin/AdminSite"));
const AdminUser = lazyWithRetry(() => import("./pages/admin/AdminUser"));
const AdminRuntime = lazyWithRetry(() => import("./pages/admin/AdminRuntime"));
const AdminBackgroundTasks = lazyWithRetry(() => import("./pages/admin/AdminBackgroundTasks"));
const AdminAccounts = lazyWithRetry(() => import("./pages/admin/AdminAccounts"));
const AdminMemoryAccounts = lazyWithRetry(() => import("./pages/admin/AdminMemoryAccounts"));
const RouterPanelOpen = lazyWithRetry(() => import("./pages/admin/RouterPanelOpen"));
const AdminHarnesses = lazyWithRetry(() => import("./pages/admin/AdminHarnesses"));
const AdminRouting = lazyWithRetry(() => import("./pages/admin/AdminRouting"));
const AdminVoice = lazyWithRetry(() => import("./pages/admin/AdminVoice"));
const AdminChatMeaning = lazyWithRetry(() => import("./pages/admin/AdminChatMeaning"));
const AdminPhoneLines = lazyWithRetry(() => import("./pages/admin/AdminPhoneLines"));
const AdminSearch = lazyWithRetry(() => import("./pages/admin/AdminSearch"));
const AdminDevelopmentTesting = lazyWithRetry(() => import("./pages/admin/AdminDevelopmentTesting"));
const Skills = lazyWithRetry(() => import("./pages/Skills"));
const Usage = lazyWithRetry(() => import("./pages/Usage"));
const Voice = lazyWithRetry(() => import("./pages/Voice"));
const TestVoice = lazyWithRetry(() => import("./pages/TestVoice"));
const WorkspaceSelector = lazyWithRetry(() => import("./pages/WorkspaceSelector"));
const WorkspaceFiles = lazyWithRetry(() => import("./pages/WorkspaceFiles"));
const DebugSessions = lazyWithRetry(() => import("./pages/DebugSessions"));
const CronJobs = lazyWithRetry(() => import("./pages/CronJobs"));
const FlowRuns = lazyWithRetry(() => import("./pages/FlowRuns"));
const FlowRunDetail = lazyWithRetry(() => import("./pages/FlowRunDetail"));
const FlowDetail = lazyWithRetry(() => import("./pages/FlowDetail"));
const Alerts = lazyWithRetry(() => import("./pages/Alerts"));
const Contacts = lazyWithRetry(() => import("./pages/Contacts"));
const Teams = lazyWithRetry(() => import("./pages/Teams"));
const TeamPage = lazyWithRetry(() => import("./pages/teams/TeamPage"));
const Webhooks = lazyWithRetry(() => import("./pages/Webhooks"));
const ApiKeys = lazyWithRetry(() => import("./pages/ApiKeys"));
const Memories = lazyWithRetry(() => import("./pages/Memories"));
const Fold = lazyWithRetry(() => import("./pages/Fold"));
const ExternalConnections = lazyWithRetry(() => import("./pages/ExternalConnections"));
const LogViewer = lazyWithRetry(() => import("./pages/LogViewer"));
const Backups = lazyWithRetry(() => import("./pages/Backups"));
const Devices = lazyWithRetry(() => import("./pages/Devices"));
const Connections = lazyWithRetry(() => import("./pages/Connections"));
const Mcp = lazyWithRetry(() => import("./pages/Mcp"));
const Observe = lazyWithRetry(() => import("./pages/Observe"));
// Carries recharts -- must stay lazy so the chart library never lands in the
// initial bundle (the topbar chip uses a hand-rolled SVG sparkline instead).
const SystemResources = lazyWithRetry(() => import("./pages/SystemResources"));
const EngramCoordinator = lazyWithRetry(() => import("./pages/EngramCoordinator"));
const Vault = lazyWithRetry(() => import("./pages/Vault"));
const Projects = lazyWithRetry(() => import("./pages/Projects"));
const NewChatProject = lazyWithRetry(() => import("./pages/NewChatProject"));
const SidekickPanel = lazyWithRetry(() => import("./pages/SidekickPanel"));
const SidekickView = lazyWithRetry(() => import("./pages/SidekickView"));
const ReadonlyCopyOpen = lazyWithRetry(() => import("./pages/ReadonlyCopyOpen"));
const queryClient = new QueryClient();

/**
 * One redirect for every path that moved into Admin. `replace` is correct here
 * and only here: a history entry for a redirect would trap the Back button
 * bouncing between the old and new URL.
 */
function LegacyRouteRedirect() {
  const location = useLocation();
  const target = adminRouteForLegacyPath(location.pathname);
  if (!target) return <NotFound />;
  const search =
    location.search && target.includes("?")
      ? `&${location.search.replace(/^\?/, "")}`
      : location.search;
  return <Navigate to={`${target}${search}${location.hash}`} replace />;
}

/**
 * The Active page was retired for the dashboard's work list (2026-10-13). Its
 * links, including ones agents have already written into chats, land on the
 * list with the matching status filter.
 */
function AutomationsRedirect() {
  const { view } = useParams<{ view?: string }>();
  return <Navigate to={dashboardHrefForAutomationsView(view)} replace />;
}

/**
 * `/admin/observe` reads prompt captures and nothing else, and prompt capture
 * is off unless an operator turns `diagnostics.promptCapture` on (2026-09-14).
 * Off, the page is not part of the site: the route answers with the same
 * not-found page any other unknown path gets, and the nav entry is gated the
 * same way (`nav-tree.ts`). The raw-transcript viewer that shares the page's
 * Conversations tab keeps its own route at `/debug/sessions`.
 */
function ObserveRoute() {
  const { enabled, loading } = usePromptCaptureEnabled();
  if (loading) {
    return (
      <div className="flex h-full w-full items-center justify-center py-16">
        <PlayerOneLoader size="3rem" label="Loading" />
      </div>
    );
  }
  return enabled ? <Observe /> : <NotFound />;
}

/**
 * The route table. It sits at module level so the boot preload below reads the
 * same table the app renders (#845). Exported for one reader:
 * src/test/known-ui-routes.test.tsx holds its top-level routes to the list the
 * gateway and the UI image's nginx use to answer a path the app has no page
 * under with 404 (#9, KNOWN_UI_ROUTE_PREFIXES in
 * runtime/src/gateway/control-ui-routing.ts). A new top-level route goes on
 * that list in the same change.
 */
// eslint-disable-next-line react-refresh/only-export-components -- the route table, read by known-ui-routes.test.tsx
export const appRoutes = (
  <Routes>
    <Route element={<Layout />}>
      <Route element={<ProjectScopeRouteGuard />}>
        <Route path="/" element={<Index />} />
        <Route path="/chat/*" element={<Index />} />
        <Route path={`${PROJECT_ROUTE}/*`} element={<Projects />} />
      </Route>
      <Route path="/dashboard" element={<DashboardPage />} />
      <Route path="/dashboard/:itemId" element={<DashboardPage />} />
      {/* The Inbox: its list, /inbox/history, /inbox/others and /inbox/<entry id>; the corner's panel is the same. */}
      <Route path="/inbox" element={<InboxPage />} />
      <Route path="/inbox/:segment" element={<InboxPage />} />
      <Route path={NEW_CHAT_PROJECT_ROUTE} element={<NewChatProject />} />
      <Route path="/agents" element={<Agents />} />
      {/* Static before the :name splat so `all` is the site-wide
          instructions tab, never an agent id. */}
      <Route path="/agents/all" element={<AllAgentsInstructions />} />
      {/* Before :name -- a tag filter is not an agent. */}
      <Route path="/agents/tag/:tag" element={<Agents />} />
      <Route path="/agents/:name/*" element={<AgentDetail />} />
      {/* /activity redirects to the Dashboard page's Activity tab; Activity.tsx stays until the inbox retires it. */}
      <Route path="/activity" element={<Navigate to="/dashboard/activity" replace />} />
      <Route path="/jobs" element={<JobSelector />} />
      {/* Job LIST views are routed, so each tab is a real
          URL with its own history entry. Nested under
          /jobs/view/ so a job id can never shadow one. */}
      <Route path="/jobs/view/:view" element={<JobSelector />} />
      {/* Splat so Jobs.tsx can parse the active tab + optional task id
          from the path: /jobs/<jobId>/{tab}/{taskId?}.
          Tabs: team (default), tasks, plan, files, messages, activity. */}
      <Route path="/jobs/:jobId/*" element={<Jobs />} />
      <Route path="/test-voice" element={<TestVoice />} />
      <Route path="/search" element={<SearchPage />} />
      <Route path="/trash" element={<Trash />} />
      {/* The list of apps (Manage > Apps), configurable Pages tab, and app/custom page routes. */}
      <Route path="/apps" element={<Apps />} />
      <Route path="/apps/pages" element={<Apps />} />
      <Route path="/apps/arc/:name" element={<AppPage />} />
      <Route path="/apps/project/:projectId/:name" element={<AppPage />} />
      <Route path="/pages/:pageId" element={<CustomPage />} />
      <Route path="/pages/:pageId/:itemId" element={<CustomPage />} />
      <Route path="/workspaces" element={<WorkspaceSelector />} />
      {/* Type filters are routes. Listed explicitly, not as a
          pattern: react-router v6 has no regex params, and these
          must be matched BEFORE :workspaceId or a filter would be
          read as a workspace id. */}
      <Route path="/workspaces/all" element={<WorkspaceSelector />} />
      <Route path="/workspaces/manual" element={<WorkspaceSelector />} />
      <Route path="/workspaces/agent" element={<WorkspaceSelector />} />
      <Route path="/workspaces/job" element={<WorkspaceSelector />} />
      <Route path="/workspaces/:workspaceId" element={<WorkspaceFiles />} />
      <Route
        path="/projects/*"
        element={<Navigate to={PROJECT_ROUTE} replace />}
      />
      <Route path="/cron" element={<CronJobs />} />
      <Route path="/cron/:jobId" element={<CronJobs />} />
      <Route path="/cron/:jobId/:runTs" element={<CronJobs />} />
      <Route path="/manage/flows" element={<FlowRuns />} />
      <Route path="/manage/flows/library" element={<FlowRuns />} />
      <Route path="/manage/flows/runs" element={<FlowRuns />} />
      <Route path="/manage/flows/providers" element={<FlowRuns />} />
      <Route path="/manage/flows/configs" element={<FlowRuns />} />
      <Route path="/manage/flows/flow/:workspaceId/:flowName" element={<FlowDetail />} />
      <Route path="/manage/flows/flow/:workspaceId/:flowName/:tab" element={<FlowDetail />} />
      <Route path="/manage/flows/:runId" element={<FlowRunDetail />} />
      <Route path="/manage/contacts" element={<Contacts />} />
      {/* A team's tab is in the path: the chart at the bare path, then
          /members and /projects. */}
      <Route path="/manage/teams" element={<Teams />} />
      <Route path="/manage/teams/:teamId" element={<TeamPage />} />
      <Route path="/manage/teams/:teamId/:tab" element={<TeamPage />} />
      <Route
        path="/manage/active-agents"
        element={<Navigate to="/manage/active-agents/by-project" replace />}
      />
      <Route path="/manage/active-agents/by-project" element={<ActiveAgents />} />
      <Route path="/manage/active-agents/by-project/:projectId" element={<ActiveAgents />} />
      <Route path="/manage/memories" element={<Memories />} />
      <Route path="/manage/memories/:slug" element={<Memories />} />
      <Route path="/manage/memories/:slug/:tab" element={<Memories />} />
      <Route path="/debug/sessions" element={<DebugSessions />} />
      <Route path="/automations" element={<AutomationsRedirect />} />
      <Route path="/automations/:view" element={<AutomationsRedirect />} />
      {/* Admin. Every page here is a real route, and every tab
          below a page is a real route too, so deep links and the
          browser Back button both work. */}
      <Route path="/admin" element={<AdminOverview />} />
      {/* Each Admin section's hub page (/admin/installation and its
          siblings), one for every group of the Admin tree, which owns
          the paths: the routes cannot drift from the menu. */}
      {adminSections(ADMIN_NAV).map((section) => (
        <Route key={section.key} path={section.to} element={<AdminSectionHub route={section.to ?? "/admin"} />} />
      ))}
      <Route path="/admin/skills" element={<Skills />} />
      <Route path="/admin/branding" element={<AdminSite />} />
      <Route path="/admin/user" element={<AdminUser />} />
      {/* The User tab became its own page. Its old path is
          referenced from platform skills and from links agents
          have already written into live transcripts, so it
          redirects rather than 404s. */}
      <Route path="/admin/branding/user" element={<Navigate to="/admin/user" replace />} />
      <Route path="/admin/gateway" element={<AdminRuntime />} />
      <Route path="/admin/background-tasks" element={<AdminBackgroundTasks />} />
      <Route path="/admin/backups" element={<Backups />} />
      <Route path="/admin/backups/:tab" element={<Backups />} />
      {/* Import chosen items is a place inside Restore. */}
      <Route path="/admin/backups/restore/chosen" element={<Backups />} />
      <Route path="/admin/resources" element={<SystemResources />} />
      <Route path="/admin/usage" element={<Usage />} />
      <Route path="/admin/usage/calls" element={<Usage />} />
      <Route path="/admin/accounts" element={<AdminAccounts />} />
      <Route path="/admin/routers/:instanceId" element={<RouterPanelOpen />} />
      <Route path="/admin/harnesses" element={<AdminHarnesses />} />
      {/* Profiles moved into Routing & Models (/admin/routing/profiles); static route wins over :harness. */}
      <Route path="/admin/harnesses/profiles" element={<LegacyRouteRedirect />} />
      <Route path="/admin/harnesses/:harness" element={<AdminHarnesses />} />
      {/* Consolidated Routing & Models (P5-1): Chat & Rules, Effort, Profiles, and Other Uses sub-tabs. */}
      <Route path="/admin/routing" element={<AdminRouting />} />
      <Route path="/admin/routing/effort" element={<AdminRouting />} />
      <Route path="/admin/routing/profiles" element={<AdminRouting />} />
      <Route path="/admin/routing/other" element={<AdminRouting />} />
      <Route path="/admin/routing/other/:otherTab" element={<AdminRouting />} />
      <Route path="/admin/voice" element={<AdminVoice />} />
      <Route path="/admin/voice/*" element={<AdminVoice />} />
      <Route path="/admin/api-keys" element={<ApiKeys />} />
      <Route path="/admin/api-keys/mcp" element={<ApiKeys />} />
      <Route path="/admin/connections" element={<ExternalConnections />} />
      <Route path="/admin/phone-lines" element={<AdminPhoneLines />} />
      <Route path="/admin/webhooks" element={<Webhooks />} />
      <Route path="/admin/alerts" element={<Alerts />} />
      <Route path="/admin/alerts/:tab" element={<Alerts />} />
      <Route path="/admin/vault/*" element={<Vault />} />
      <Route path="/admin/devices" element={<Devices />} />
      <Route path="/admin/agent-sharing" element={<Connections />} />
      <Route path="/admin/agent-sharing/:tab" element={<Connections />} />
      <Route path="/admin/mcp" element={<Mcp />} />
      <Route path="/admin/mcp/:tab" element={<Mcp />} />
      <Route path="/admin/engram" element={<EngramCoordinator />} />
      <Route path="/admin/engram/history" element={<EngramCoordinator />} />
      <Route path="/admin/engram/settings" element={<EngramCoordinator />} />
      <Route path="/admin/memory/accounts" element={<AdminMemoryAccounts />} />
      <Route path="/admin/fold" element={<Fold />} />
      <Route path="/admin/chat-meaning" element={<AdminChatMeaning />} />
      <Route path="/admin/search" element={<AdminSearch />} />
      <Route path="/admin/search/index" element={<AdminSearch />} />
      <Route path="/admin/search/runs" element={<AdminSearch />} />
      <Route path="/admin/logs" element={<LogViewer />} />
      <Route path="/admin/observe" element={<ObserveRoute />} />
      <Route path="/admin/observe/conversations" element={<ObserveRoute />} />
      <Route path="/admin/development-testing" element={<AdminDevelopmentTesting />} />
      <Route path="/admin/voice-harness" element={<Voice />} />
      {/* Legacy paths. Permanent: agents have written these into
          live transcripts and users have bookmarked them. */}
      {LEGACY_ROUTE_MAP.map(([from]) => (
        <Route key={from} path={from} element={<LegacyRouteRedirect />} />
      ))}
      {LEGACY_ROUTE_MAP.map(([from]) => (
        <Route key={`${from}/*`} path={`${from}/*`} element={<LegacyRouteRedirect />} />
      ))}
    </Route>
    {/* Sidekick's consent step. Outside <Layout> -- it is one
        card the user answers and leaves -- but inside the auth
        gate above, so an unauthenticated visit gets the login
        form at this same URL and the query survives it. */}
    <Route path="/connect-device" element={<ConnectDevice />} />
    {/* "Sign in a phone": a QR code the Sidekick phone app scans to sign in
        as this person. Inside the auth gate like the consent step. */}
    <Route path="/connect-phone" element={<ConnectPhone />} />
    {/* Confirm step for a pending brokered OAuth connection: inside the auth
        gate so the person signs in to this install first if needed, then sees
        which account is being connected and confirms via POST. */}
    <Route path="/connections/finish" element={<BrokeredFinish />} />
    {/* Where "Sign in with Player One" comes back to. Signed out, the gate
        above shows the login form at this URL and the form finishes the
        sign-in from the query; signed in, there is nothing to do here. */}
    <Route path="/login" element={<Navigate to="/" replace />} />
    {/* Sidekick's desktop side panel. Outside <Layout> because
        it IS its own shell -- header, chat list, pickers and the
        ordinary chat inside them -- and reached nowhere else in
        the site's navigation (private-repo/1p/plans/sidekick/sections/24-side-panel.md). */}
    {/* One file on its own, for the native viewer window the
        companion opens instead of handing a preview to the
        default browser (SIDEBAR.md, "Previews"). It sits before
        the panel's own splat, which would otherwise read "view"
        as an agent id. */}
    <Route path="/sidekick/view" element={<SidekickView />} />
    <Route path="/sidekick/*" element={<SidekickPanel />} />
    {/* A read-only copy open only to people signed in here: behind the app's
        sign-in, outside <Layout>, it asks for the copy's one-time code and
        leaves for the copy's own page (sharing/readonly/signin.ts). */}
    <Route path="/read/:token" element={<ReadonlyCopyOpen />} />
    {/* One of Arc's own apps in a window of its own (a panel tab's pop-out): outside <Layout>, the app alone. */}
    <Route path="/apps/window/arc/:name" element={<AppWindowPage />} />
    <Route path="/apps/window/project/:projectId/:name" element={<AppWindowPage />} />
    {/* A configurable page in a window of its own: outside <Layout>, no sidebar, following this device's theme. */}
    <Route path="/pages/window/:pageId" element={<PageWindowPage />} />
    <Route path="/pages/window/:pageId/:itemId" element={<PageWindowPage />} />
    {/* A card or a to-do list of a chat in a window of its own (lib/item-window-routes.ts): outside <Layout>, the item alone. */}
    <Route path="/items/window/card/:uiId" element={<ItemWindowPage />} />
    <Route path="/items/window/todo" element={<ItemWindowPage />} />
    <Route path="/test-bootstrap" element={<TestBootstrapChat />} />
    <Route path="*" element={<NotFound />} />
  </Routes>
);

// Start the current URL's page chunks now, while the entry is still evaluating,
// beside the Player One auth refresh and the gateway WebSocket. The routes render only
// once the gateway is connected, which on a 4G phone was about 4.6 s into a cold
// load (route-preload.ts).
preloadRouteChunks(appRoutes.props.children, window.location.pathname);

const App = () => {
  // Then the pages likely next: a link's page as it is reached, and the chat and Admin once the page has gone quiet
  // (route-prefetch.ts).
  useEffect(() => startRoutePrefetch(appRoutes.props.children), []);
  return (
  <ThemeProvider attribute="class" defaultTheme="light" storageKey="aa-theme">
  <VoiceSettingsProvider>
  <DevModeProvider>
  <DevelopmentModeProvider>
  <QueryClientProvider client={queryClient}>
    <TooltipProvider>
      <GatewayProvider>
        <SiteSettingsProvider>
        <OperatorIdentityProvider>
        {/* The chat's text size, the operator's for every chat, kept the server's (lib/chat-text-size.ts). */}
        <ChatTextSizeSync />
        {/* Which side of the chat the tabs open on, the person's for every chat, kept the server's (lib/panels-side.ts). */}
        <PanelsSideSync />
        {/* Which sidebar layout the person uses, kept the server's (lib/sidebar-layout.ts). */}
        <SidebarLayoutSync />
        {/* This browser's timezone, a hint for agents, once per connection. */}
        <BrowserTimezoneHint />
        <BrowserLanguageHint />
        <BrowserRouter future={{ v7_relativeSplatPath: true }}>
        {/* The browser tab's title, for every route and gate. */}
        <DocumentTitle />
        {/* Reads ?presentation off the chat routes and off /sidekick, so the
            layout can drop the app shell for a native Sidekick window or the
            extension side panel, the desktop panel can wear the host's face,
            and the chat can report which surface it is. */}
        <PresentationProvider>
        {/* The side panel framed by the browser extension asks its host for a
            sign in from here, above the gate that would show the login form. */}
        <SidekickFrameBridge />
        <SidekickWindowBridge />
        <ProjectProvider>
        {/* What an app's own window asks this window to open (components/apps/app-open-actions.ts). */}
        <AppWindowOpenListener />
        {/* The browser tab's icon: the open agent's face, else the project's
            icon, else Branding's, for every route and gate. */}
        <Favicon />
        <PageSubtitleProvider>
        <SiteAssistProvider>
        <ReadinessProvider>
        <ConnectionManager>
        <SetupGate>
        <Toaster />
        <Sonner />
        <OnboardingGate>
          <NotesProvider>
          <SessionProvider>
            <VoiceSessionProvider>
              <BootstrapGate>
              <UpdateGate>
              {/* Keep route updates urgent: v7_startTransition retains the old
                  page while a lazy route loads, making menu clicks feel stuck. */}
              <TrashActionProvider>
                {/* Report route changes into the assist registry that lives
                    outside the route tree. */}
                <SiteAssistRouteSync />
                {/* Pages, tabs, modals, and setup gates can register assist
                    definitions while mounted; the button + panel render as
                    siblings of the routes. */}
                <ClipboardProvider>
                <HeaderSearchProvider>
                <SubagentInlineProvider>
                {/* Above <Layout>: Layout pads the shell by the Admin menu's
                    width, so it has to read the same state the menu writes. */}
                <AdminSidebarProvider>
                {/* Outer boundary for lazy routes that render OUTSIDE <Layout>
                    (test-bootstrap, the NotFound catch-all). Layout's own
                    Suspense handles everything nested under it. */}
                <Suspense
                  fallback={
                    <div className="flex h-screen w-screen items-center justify-center">
                      <PlayerOneLoader size="3rem" label="Loading" />
                    </div>
                  }
                >
                <SidekickRouteGuard>
                {appRoutes}
                </SidekickRouteGuard>
                </Suspense>
                </AdminSidebarProvider>
                </SubagentInlineProvider>
                </HeaderSearchProvider>
                </ClipboardProvider>
                <SiteAssistButton />
                <DeferredSiteAssistPanel />
                <ChatDebugPanel />
                <StickyLayer />
              </TrashActionProvider>
              </UpdateGate>
              </BootstrapGate>
            </VoiceSessionProvider>
          </SessionProvider>
          </NotesProvider>
        </OnboardingGate>
        </SetupGate>
        </ConnectionManager>
        </ReadinessProvider>
        </SiteAssistProvider>
        </PageSubtitleProvider>
        </ProjectProvider>
        </PresentationProvider>
        </BrowserRouter>
        </OperatorIdentityProvider>
        </SiteSettingsProvider>
      </GatewayProvider>
    </TooltipProvider>
  </QueryClientProvider>
  </DevelopmentModeProvider>
  </DevModeProvider>
  </VoiceSettingsProvider>
  </ThemeProvider>
  );
};

export default App;

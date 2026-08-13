import { Suspense } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "next-themes";
import { BrowserRouter, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { EasyLoader } from "./components/EasyLoader";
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
import { PageSubtitleProvider } from "./contexts/PageSubtitleContext";
import { SessionProvider } from "./contexts/SessionContext";
import { ClipboardProvider } from "./contexts/ClipboardContext";
import { DevModeProvider } from "./contexts/DevModeContext";
import { DevelopmentModeProvider } from "./contexts/DevelopmentModeContext";
import { HeaderSearchProvider } from "./contexts/HeaderSearchContext";
import { SiteSettingsProvider } from "./contexts/SiteSettingsContext";
import { ProjectProvider } from "@/contexts/ProjectContext";
import { SubagentInlineProvider } from "./contexts/SubagentInlineContext";
import { TrashActionProvider } from "./contexts/TrashActionContext";
import { VoiceSessionProvider } from "./contexts/VoiceSessionContext";
import { VoiceSettingsProvider } from "./contexts/VoiceSettingsContext";
import { GatewayProvider } from "./gateway/store";
import { SiteAssistProvider, useSiteAssist } from "./site-assist/SiteAssistContext";
import SiteAssistButton from "./site-assist/SiteAssistButton";
import { useIsMobile } from "./hooks/use-mobile";
import { lazyWithRetry } from "./lib/lazyWithRetry";
import { PROJECT_ROUTE } from "./lib/project-routes";
// Route pages are lazy-loaded so each one (and its heavy deps — recharts on
// Usage, the Plate editor on notes, the xlsx/mammoth/plyr file viewers under
// workspaces) ships as its own chunk rather than bloating the initial bundle.
// The Suspense boundary lives in <Layout> around the <Outlet>, so the topbar
// and sidebar stay mounted while a page chunk downloads.
const Activity = lazyWithRetry(() => import("./pages/Activity"));
const ActiveAgents = lazyWithRetry(() => import("./pages/ActiveAgents"));
const AgentDetail = lazyWithRetry(() => import("./pages/AgentDetail"));
const Agents = lazyWithRetry(() => import("./pages/Agents"));
const AllAgentsInstructions = lazyWithRetry(() => import("./pages/agents/AllAgentsInstructions"));
const DashboardPage = lazyWithRetry(() => import("./pages/Dashboard"));
const Index = lazyWithRetry(() => import("./pages/Index"));
const JobSelector = lazyWithRetry(() => import("./pages/JobSelector"));
const Jobs = lazyWithRetry(() => import("./pages/Jobs"));
const NotFound = lazyWithRetry(() => import("./pages/NotFound"));
const SearchPage = lazyWithRetry(() => import("./pages/Search"));
const Trash = lazyWithRetry(() => import("./pages/Trash"));
const Settings = lazyWithRetry(() => import("./pages/Settings"));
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
const Alerts = lazyWithRetry(() => import("./pages/Alerts"));
const Contacts = lazyWithRetry(() => import("./pages/Contacts"));
const Webhooks = lazyWithRetry(() => import("./pages/Webhooks"));
const Endpoints = lazyWithRetry(() => import("./pages/Endpoints"));
const Memories = lazyWithRetry(() => import("./pages/Memories"));
const Fold = lazyWithRetry(() => import("./pages/Fold"));
const Messaging = lazyWithRetry(() => import("./pages/Messaging"));
const LogViewer = lazyWithRetry(() => import("./pages/LogViewer"));
const Backups = lazyWithRetry(() => import("./pages/Backups"));
const Devices = lazyWithRetry(() => import("./pages/Devices"));
const AutomationsHub = lazyWithRetry(() => import("./pages/AutomationsHub"));
const Observe = lazyWithRetry(() => import("./pages/Observe"));
// Carries recharts -- must stay lazy so the chart library never lands in the
// initial bundle (the topbar chip uses a hand-rolled SVG sparkline instead).
const SystemResources = lazyWithRetry(() => import("./pages/SystemResources"));
const EngramCoordinator = lazyWithRetry(() => import("./pages/EngramCoordinator"));
const Vault = lazyWithRetry(() => import("./pages/Vault"));
const Projects = lazyWithRetry(() => import("./pages/Projects"));
const SiteAssistPanel = lazyWithRetry(() => import("./site-assist/SiteAssistPanel"));

function DeferredSiteAssistPanel() {
  const { isOpen } = useSiteAssist();
  const isMobile = useIsMobile();

  if (!isOpen || isMobile) return null;

  return (
    <Suspense fallback={null}>
      <SiteAssistPanel />
    </Suspense>
  );
}

const queryClient = new QueryClient();

function LegacyFoldRedirect() {
  const location = useLocation();
  const project = new URLSearchParams(location.search).get("project");
  const target = project
    ? `/manage/fold?project=${encodeURIComponent(project)}`
    : "/manage/fold";
  return <Navigate to={target} replace />;
}

const App = () => (
  <ThemeProvider attribute="class" defaultTheme="light" storageKey="aa-theme">
  <VoiceSettingsProvider>
  <DevModeProvider>
  <DevelopmentModeProvider>
  <QueryClientProvider client={queryClient}>
    <TooltipProvider>
      <GatewayProvider>
        <SiteSettingsProvider>
        <ProjectProvider>
        <PageSubtitleProvider>
        <SiteAssistProvider>
        <ReadinessProvider>
        <ConnectionManager>
        <SetupGate>
        <OnboardingGate>
          <NotesProvider>
          <SessionProvider>
            <VoiceSessionProvider>
              <Toaster />
              <Sonner />
              <BootstrapGate>
              <UpdateGate>
              {/* Keep route updates urgent: v7_startTransition retains the old
                  page while a lazy route loads, making menu clicks feel stuck. */}
              <TrashActionProvider>
              <BrowserRouter future={{ v7_relativeSplatPath: true }}>
                {/* Pages, tabs, modals, and setup gates can register assist
                    definitions while mounted; the button + panel render as
                    siblings of the routes. */}
                <ClipboardProvider>
                <HeaderSearchProvider>
                <SubagentInlineProvider>
                {/* Outer boundary for lazy routes that render OUTSIDE <Layout>
                    (test-bootstrap, the NotFound catch-all). Layout's own
                    Suspense handles everything nested under it. */}
                <Suspense
                  fallback={
                    <div className="flex h-screen w-screen items-center justify-center">
                      <EasyLoader size="3rem" label="Loading" />
                    </div>
                  }
                >
                <Routes>
                  <Route element={<Layout />}>
                    <Route path="/" element={<Index />} />
                    <Route path="/dashboard" element={<DashboardPage />} />
                    <Route path="/chat/*" element={<Index />} />
                    <Route path="/agents" element={<Agents />} />
                    {/* Static before the :name splat so `all` is the site-wide
                        instructions tab, never an agent id. */}
                    <Route path="/agents/all" element={<AllAgentsInstructions />} />
                    <Route path="/agents/:name/*" element={<AgentDetail />} />
                    <Route path="/activity" element={<Activity />} />
                    <Route path="/jobs" element={<JobSelector />} />
                    {/* Splat so Jobs.tsx can parse the active tab + optional task id
                        from the path: /jobs/<jobId>/{tab}/{taskId?}.
                        Tabs: team (default), tasks, plan, files, messages, activity. */}
                    <Route path="/jobs/:jobId/*" element={<Jobs />} />
                    <Route path="/skills" element={<Skills />} />
                    <Route path="/usage" element={<Usage />} />
                    <Route path="/voice" element={<Voice />} />
                    <Route path="/test-voice" element={<TestVoice />} />
                    <Route path="/search" element={<SearchPage />} />
                    <Route path="/trash" element={<Trash />} />
                    <Route path="/workspaces" element={<WorkspaceSelector />} />
                    <Route path="/workspaces/:workspaceId" element={<WorkspaceFiles />} />
                    <Route path={`${PROJECT_ROUTE}/*`} element={<Projects />} />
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
                    <Route path="/manage/flows/:runId" element={<FlowRunDetail />} />
                    <Route path="/manage/alerts" element={<Alerts />} />
                    <Route path="/manage/contacts" element={<Contacts />} />
                    <Route
                      path="/manage/active-agents"
                      element={<Navigate to="/manage/active-agents/by-project" replace />}
                    />
                    <Route path="/manage/active-agents/by-project" element={<ActiveAgents />} />
                    <Route path="/manage/active-agents/by-project/:projectId" element={<ActiveAgents />} />
                    <Route path="/manage/webhooks" element={<Webhooks />} />
                    <Route path="/manage/endpoints" element={<Endpoints />} />
                    <Route path="/manage/memories" element={<Memories />} />
                    <Route path="/manage/memories/:slug" element={<Memories />} />
                    <Route path="/manage/memories/:slug/:tab" element={<Memories />} />
                    <Route path="/manage/fold" element={<Fold />} />
                    <Route path="/manage/messaging" element={<Messaging />} />
                    <Route path="/debug/sessions" element={<DebugSessions />} />
                    <Route path="/debug/logs" element={<LogViewer />} />
                    <Route path="/backups" element={<Backups />} />
                    <Route path="/devices" element={<Devices />} />
                    <Route path="/automations" element={<AutomationsHub />} />
                    <Route path="/manage/observe" element={<Observe />} />
                    <Route path="/manage/observe/conversations" element={<Observe />} />
                    <Route path="/manage/system" element={<SystemResources />} />
                    <Route path="/manage/engram" element={<EngramCoordinator />} />
                    <Route path="/manage/engram/history" element={<EngramCoordinator />} />
                    <Route path="/manage/engram/settings" element={<EngramCoordinator />} />
                    <Route path="/manage/vault/*" element={<Vault />} />
                    <Route path="/settings/vault" element={<Navigate to="/manage/vault" replace />} />
                    <Route path="/settings/fold" element={<LegacyFoldRedirect />} />
                    <Route path="/settings/*" element={<Settings />} />
                  </Route>
                  <Route path="/test-bootstrap" element={<TestBootstrapChat />} />
                  <Route path="*" element={<NotFound />} />
                </Routes>
                </Suspense>
                </SubagentInlineProvider>
                </HeaderSearchProvider>
                </ClipboardProvider>
                <SiteAssistButton />
                <DeferredSiteAssistPanel />
                <ChatDebugPanel />
                <StickyLayer />
              </BrowserRouter>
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
        </SiteSettingsProvider>
      </GatewayProvider>
    </TooltipProvider>
  </QueryClientProvider>
  </DevelopmentModeProvider>
  </DevModeProvider>
  </VoiceSettingsProvider>
  </ThemeProvider>
);

export default App;

import { lazy, Suspense } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "next-themes";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import { EasyLoader } from "./components/EasyLoader";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import ChatWidget from "./components/ChatWidget";
import { ChatDebugPanel } from "./components/ChatDebugPanel";
import { StickyLayer } from "./components/notes/StickyLayer";
import Layout from "./components/Layout";
import { OnboardingGate, ReadinessProvider } from "./components/setup/OnboardingGate";
import { ConnectionManager } from "./components/setup/ConnectionManager";
import { BootstrapGate, TestBootstrapChat } from "./components/setup/BootstrapGate";
import { SetupGate } from "./components/setup/SetupGate";
import { UpdateGate } from "./components/setup/UpdateGate";
import { ChatProvider } from "./contexts/ChatContext";
import { NotesProvider } from "./contexts/NotesContext";
import { PageSubtitleProvider } from "./contexts/PageSubtitleContext";
import { SessionProvider } from "./contexts/SessionContext";
import { ClipboardProvider } from "./contexts/ClipboardContext";
import { DevModeProvider } from "./contexts/DevModeContext";
import { DevelopmentModeProvider } from "./contexts/DevelopmentModeContext";
import { HeaderSearchProvider } from "./contexts/HeaderSearchContext";
import { SiteSettingsProvider } from "./contexts/SiteSettingsContext";
import { SubagentInlineProvider } from "./contexts/SubagentInlineContext";
import { VoiceSessionProvider } from "./contexts/VoiceSessionContext";
import { VoiceSettingsProvider } from "./contexts/VoiceSettingsContext";
import { GatewayProvider } from "./gateway/store";
// Route pages are lazy-loaded so each one (and its heavy deps — recharts on
// Usage, the Plate editor on notes, the xlsx/mammoth/plyr file viewers under
// workspaces) ships as its own chunk rather than bloating the initial bundle.
// The Suspense boundary lives in <Layout> around the <Outlet>, so the topbar
// and sidebar stay mounted while a page chunk downloads.
const Activity = lazy(() => import("./pages/Activity"));
const AgentDetail = lazy(() => import("./pages/AgentDetail"));
const Agents = lazy(() => import("./pages/Agents"));
const DashboardPage = lazy(() => import("./pages/Dashboard"));
const Index = lazy(() => import("./pages/Index"));
const JobSelector = lazy(() => import("./pages/JobSelector"));
const Jobs = lazy(() => import("./pages/Jobs"));
const NotFound = lazy(() => import("./pages/NotFound"));
const SearchPage = lazy(() => import("./pages/Search"));
const Settings = lazy(() => import("./pages/Settings"));
const Skills = lazy(() => import("./pages/Skills"));
const AgentForge = lazy(() => import("./pages/AgentForge"));
const Usage = lazy(() => import("./pages/Usage"));
const Voice = lazy(() => import("./pages/Voice"));
const TestVoice = lazy(() => import("./pages/TestVoice"));
const WorkspaceSelector = lazy(() => import("./pages/WorkspaceSelector"));
const WorkspaceFiles = lazy(() => import("./pages/WorkspaceFiles"));
const DebugSessions = lazy(() => import("./pages/DebugSessions"));
const CronJobs = lazy(() => import("./pages/CronJobs"));
const FlowRuns = lazy(() => import("./pages/FlowRuns"));
const FlowRunDetail = lazy(() => import("./pages/FlowRunDetail"));
const Alerts = lazy(() => import("./pages/Alerts"));
const Contacts = lazy(() => import("./pages/Contacts"));
const Webhooks = lazy(() => import("./pages/Webhooks"));
const Memories = lazy(() => import("./pages/Memories"));
const Messaging = lazy(() => import("./pages/Messaging"));
const LogViewer = lazy(() => import("./pages/LogViewer"));
const Backups = lazy(() => import("./pages/Backups"));
const Devices = lazy(() => import("./pages/Devices"));
const Automations = lazy(() => import("./pages/Automations"));
const AutomationsHub = lazy(() => import("./pages/AutomationsHub"));
const Observe = lazy(() => import("./pages/Observe"));
import { useAutomationsBrandSync } from "./hooks/useAutomationsBrandSync";

const queryClient = new QueryClient();

/**
 * Headless component — runs the brand-sync effect (Phase 46). Lives inside
 * both GatewayProvider + SiteSettingsProvider so the hook can pull from
 * both contexts. Renders nothing.
 */
function AutomationsBrandSync(): null {
  useAutomationsBrandSync();
  return null;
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
        {/* Phase 46: keep Node-RED's editor brand in sync with siteSettings */}
        <AutomationsBrandSync />
        <PageSubtitleProvider>
        <ReadinessProvider>
        <ConnectionManager />
        <SetupGate>
        <OnboardingGate>
          <NotesProvider>
          <SessionProvider>
            <ChatProvider>
            <VoiceSessionProvider>
              <Toaster />
              <Sonner />
              <BootstrapGate>
              <UpdateGate>
              <BrowserRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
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
                    <Route path="/agents/new" element={<AgentForge />} />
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
                    <Route path="/workspaces" element={<WorkspaceSelector />} />
                    <Route path="/workspaces/:workspaceId" element={<WorkspaceFiles />} />
                    <Route path="/cron" element={<CronJobs />} />
                    <Route path="/manage/flows" element={<FlowRuns />} />
                    <Route path="/manage/flows/library" element={<FlowRuns />} />
                    <Route path="/manage/flows/runs" element={<FlowRuns />} />
                    <Route path="/manage/flows/providers" element={<FlowRuns />} />
                    <Route path="/manage/flows/configs" element={<FlowRuns />} />
                    <Route path="/manage/flows/:runId" element={<FlowRunDetail />} />
                    <Route path="/manage/alerts" element={<Alerts />} />
                    <Route path="/manage/contacts" element={<Contacts />} />
                    <Route path="/manage/webhooks" element={<Webhooks />} />
                    <Route path="/manage/memories" element={<Memories />} />
                    <Route path="/manage/messaging" element={<Messaging />} />
                    <Route path="/debug/sessions" element={<DebugSessions />} />
                    <Route path="/debug/logs" element={<LogViewer />} />
                    <Route path="/backups" element={<Backups />} />
                    <Route path="/devices" element={<Devices />} />
                    <Route path="/manage/automations" element={<Automations />} />
                    <Route path="/automations" element={<AutomationsHub />} />
                    <Route path="/manage/observe" element={<Observe />} />
                    <Route path="/settings/*" element={<Settings />} />
                  </Route>
                  <Route path="/test-bootstrap" element={<TestBootstrapChat />} />
                  <Route path="*" element={<NotFound />} />
                </Routes>
                </Suspense>
                </SubagentInlineProvider>
                </HeaderSearchProvider>
                </ClipboardProvider>
                <ChatWidget />
                <ChatDebugPanel />
                <StickyLayer />
              </BrowserRouter>
              </UpdateGate>
              </BootstrapGate>
            </VoiceSessionProvider>
            </ChatProvider>
          </SessionProvider>
          </NotesProvider>
        </OnboardingGate>
        </SetupGate>
        </ReadinessProvider>
        </PageSubtitleProvider>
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

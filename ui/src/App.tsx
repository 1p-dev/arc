import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "next-themes";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import ChatWidget from "./components/ChatWidget";
import { ChatDebugPanel } from "./components/ChatDebugPanel";
import { StickyLayer } from "./components/notes/StickyLayer";
import Layout from "./components/Layout";
import { OnboardingGate } from "./components/setup/OnboardingGate";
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
import Activity from "./pages/Activity";
import AgentDetail from "./pages/AgentDetail";
import Agents from "./pages/Agents";
import DashboardPage from "./pages/Dashboard";
import Index from "./pages/Index";
import JobSelector from "./pages/JobSelector";
import Jobs from "./pages/Jobs";
import NotFound from "./pages/NotFound";
import SearchPage from "./pages/Search";
import Settings from "./pages/Settings";
import Skills from "./pages/Skills";
import AgentForge from "./pages/AgentForge";
import Usage from "./pages/Usage";
import Voice from "./pages/Voice";
import TestVoice from "./pages/TestVoice";
import WorkspaceSelector from "./pages/WorkspaceSelector";
import WorkspaceFiles from "./pages/WorkspaceFiles";
import DebugSessions from "./pages/DebugSessions";
import CronJobs from "./pages/CronJobs";
import FlowRuns from "./pages/FlowRuns";
import FlowRunDetail from "./pages/FlowRunDetail";
import Alerts from "./pages/Alerts";
import Contacts from "./pages/Contacts";
import Webhooks from "./pages/Webhooks";
import Memories from "./pages/Memories";
import Messaging from "./pages/Messaging";
import LogViewer from "./pages/LogViewer";
import Backups from "./pages/Backups";
import Automations from "./pages/Automations";
import AutomationsHub from "./pages/AutomationsHub";
import Observe from "./pages/Observe";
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
                    <Route path="/manage/automations" element={<Automations />} />
                    {/*
                     * New top-level Automations hub (Frank's customer feedback
                     * 2026-05-29). Single landing for Active / Flows / Jobs /
                     * Scheduled with the Active aggregator as the default.
                     * /manage/automations above stays for the Node-RED control
                     * plane so deep links keep resolving.
                     */}
                    <Route path="/automations" element={<AutomationsHub />} />
                    <Route path="/automations/flows" element={<AutomationsHub />} />
                    <Route path="/automations/jobs" element={<AutomationsHub />} />
                    <Route path="/automations/scheduled" element={<AutomationsHub />} />
                    <Route path="/manage/observe" element={<Observe />} />
                    <Route path="/settings/*" element={<Settings />} />
                  </Route>
                  <Route path="/test-bootstrap" element={<TestBootstrapChat />} />
                  <Route path="*" element={<NotFound />} />
                </Routes>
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

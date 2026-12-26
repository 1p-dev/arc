import { AudioLines } from "lucide-react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { AgentsTab } from "@/components/voice-page/agents/AgentsTab";
import { ServicesTab } from "@/components/voice-page/services/ServicesTab";
import { VOICE_PAGE_TABS, voicePageTabFromPath } from "@/components/voice-page/voice-page-tabs";
import { YouTab } from "@/components/voice-page/you/YouTab";
import { useIsMobile } from "@/hooks/use-mobile";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";

/**
 * Admin > AI Providers > Voice (`/admin/voice`): every voice setting, in tabs split by who a setting is for
 * (`voice-page-tabs.ts`).
 */
export default function AdminVoice() {
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const phone = useIsMobile();
  const active = voicePageTabFromPath(pathname);
  const tab = VOICE_PAGE_TABS.find((entry) => entry.key === active) ?? VOICE_PAGE_TABS[0];
  const agentId = active === "agents" ? params.get("agent") : null;

  return (
    <PageShell
      stickyHeader={
        <ResponsiveTabHeader>
          {VOICE_PAGE_TABS.map((entry) => (
            <ResponsiveTab key={entry.key} asChild active={entry.key === active}>
              <Link to={entry.path} aria-current={entry.key === active ? "page" : undefined} data-voice-tab={entry.key}>
                {entry.label}
              </Link>
            </ResponsiveTab>
          ))}
        </ResponsiveTabHeader>
      }
      fullBleedHeader
      // `sm:pt-10`, not `sm:py-10`: the shell takes the header's bottom padding off with `pb-0`, which `sm:py-10` outranks.
      padding="px-[var(--page-gutter)] py-6 sm:pt-10"
      // On a phone an agent's pane is the whole page, headed by the agent.
      pageHeader={
        phone && agentId ? undefined : (
          <PageHeader
            icon={AudioLines}
            title="Voice"
            titleAction={<AssistExplainButton prompt={tab.prompt} title="Help with Voice" />}
            description={tab.description}
          />
        )
      }
    >
      <div data-admin-voice-page data-assist-surface={`Admin › Voice › ${tab.label}`}>
        {active === "agents" ? <AgentsTab requestedId={agentId} /> : null}
        {active === "you" ? <YouTab /> : null}
        {active === "services" ? <ServicesTab /> : null}
      </div>
    </PageShell>
  );
}

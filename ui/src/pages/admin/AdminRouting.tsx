import { Link, useLocation } from "react-router-dom";
import { Route } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { DecisionModelsSection } from "@/components/settings/DecisionModelsSection";
import { ImagesSection } from "@/components/settings/ImagesSection";
import { MemoryModelsSection } from "@/components/settings/MemoryModelsSection";
import { RoutingSection } from "@/components/settings/RoutingSection";
import { WebSearchSection } from "@/components/settings/WebSearchSection";
import {
  OTHER_USES_TABS,
  ROUTING_TOP_TABS,
  routingRouteFromPath,
  routingTabMeta,
  type OtherUsesTab,
} from "@/components/settings/routing-tabs";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { cn } from "@/lib/utils";
import { RoutingProfilesSection } from "@/pages/admin/harnesses/RoutingProfilesSection";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

/**
 * Admin > AI Providers > Routing & Models (`/admin/routing`).
 *
 * Consolidates all model routing and non-chat capability ordering into one page
 * with four clean tabs:
 * - Chat & Rules (`/admin/routing`): Default strategy, Advanced Routing rules, Simulate & "What decides?" trace
 * - Effort (`/admin/routing/effort`): global & per-model effort defaults
 * - Profiles (`/admin/routing/profiles`): shared RoutingProfilesSection used by Pools & Harnesses
 * - Other Uses (`/admin/routing/other/...`): Images, Vision & PDFs, Decisions, Web Search, Memory search
 */

const ROUTING_PAGE_ASSIST = defineAssist({
  id: "admin-routing",
  title: "Routing & Models",
  coverage: {
    level: "full",
    notes: "Accounts, pools, and routers live on Accounts & Pools; voice has its own page, Voice; coding harnesses live on Harnesses.",
  },
  summary:
    "Admin → AI Providers → Routing & Models consolidates Chat & Rules (default strategy, Advanced Routing rules, " +
    "Simulate and the 'What decides?' resolution trace), Effort defaults, shared Routing Profiles, and Other Uses " +
    "(Images, Vision & PDFs, Decisions, Web Search, and Memory search).",
  skills: ["ui-models"],
  panel: {
    autoOpen: true,
    title: "Routing & Models",
    placeholder: "Ask about models, routing, or other uses…",
  },
});

function OtherUsesNav({ active }: { active: OtherUsesTab }) {
  return (
    <nav
      aria-label="Other model uses"
      data-other-uses-nav
      className="flex flex-wrap items-center gap-1.5 rounded-2xl bg-card p-2 shadow-surface border border-border/60"
    >
      {OTHER_USES_TABS.map((tab) => {
        const isActive = tab.key === active;
        return (
          <Link
            key={tab.key}
            to={tab.path}
            aria-current={isActive ? "page" : undefined}
            data-other-uses-tab={tab.key}
            className={cn(
              "inline-flex h-8 items-center rounded-full px-3.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-10",
              isActive
                ? "bg-primary text-primary-foreground shadow-sm"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}

function OtherUsesBody({ otherTab }: { otherTab: OtherUsesTab }) {
  return (
    <div className="space-y-6" data-other-uses-section={otherTab}>
      <OtherUsesNav active={otherTab} />
      {otherTab === "images" && <ImagesSection tab="generation" />}
      {otherTab === "vision" && <ImagesSection tab="vision" />}
      {otherTab === "decisions" && <DecisionModelsSection />}
      {otherTab === "web-search" && <WebSearchSection />}
      {otherTab === "embeddings" && <MemoryModelsSection />}
    </div>
  );
}

export default function AdminRouting() {
  useAssistDefinition(ROUTING_PAGE_ASSIST, "page");
  const { pathname } = useLocation();
  const parsed = routingRouteFromPath(pathname);
  const meta = routingTabMeta(parsed);

  const stickyHeader = (
    <ResponsiveTabHeader>
      {ROUTING_TOP_TABS.map((tab) => (
        <ResponsiveTab key={tab.key} asChild active={parsed.topTab === tab.key}>
          <Link
            to={tab.path}
            aria-current={parsed.topTab === tab.key ? "page" : undefined}
            data-routing-tab={tab.key}
          >
            {tab.label}
          </Link>
        </ResponsiveTab>
      ))}
    </ResponsiveTabHeader>
  );

  return (
    <PageShell
      stickyHeader={stickyHeader}
      fullBleedHeader
      pageHeader={
        <PageHeader
          icon={Route}
          title={meta.title}
          titleAction={<AssistExplainButton prompt={meta.prompt} title="Help with Routing & Models" />}
          description={meta.description}
        />
      }
    >
      <div
        data-admin-routing-page
        data-routing-active-tab={parsed.topTab}
        data-assist-surface={meta.assistSurface}
      >
        {parsed.topTab === "chat" && <RoutingSection viewMode="chat-and-rules" />}
        {parsed.topTab === "effort" && <RoutingSection viewMode="effort" />}
        {parsed.topTab === "profiles" && (
          <div className="max-w-4xl space-y-10" data-routing-profiles-tab>
            <RoutingProfilesSection />
          </div>
        )}
        {parsed.topTab === "other" && (
          <OtherUsesBody otherTab={parsed.otherTab} />
        )}
      </div>
    </PageShell>
  );
}

import { Link, useLocation } from "react-router-dom";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { Globe } from "lucide-react";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { AppearanceSection, BrandingSection } from "@/components/settings/BrandingSection";
import { UserSection } from "@/components/settings/UserSection";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinitions } from "@/site-assist/SiteAssistContext";

/**
 * Admin > Branding, in two routed tabs. Site is how the instance looks; User is
 * who you are in it. They were one scroll of unrelated settings.
 */
const TABS = [
  { key: "site", label: "Site", path: "/admin/branding" },
  { key: "user", label: "User", path: "/admin/branding/user" },
] as const;

type BrandingTab = (typeof TABS)[number]["key"];

export function brandingTabForPath(pathname: string): BrandingTab {
  return pathname.replace(/\/+$/, "").endsWith("/user") ? "user" : "site";
}

const ASSIST_DEFS = [
  defineAssist({
    id: "admin-branding-site",
    title: "Branding",
    coverage: {
      level: "partial",
      notes: "The name, logo and colours are config you can change with confirmation; the theme is a browser-local switch.",
    },
    summary:
      "Admin > Branding > Site: the instance name and description, the dashboard display logo and the " +
      "app icon, the topbar, accent and topbar-icon colours, and the browser-local light/dark theme.",
    skills: ["ui-site"],
    panel: { autoOpen: true, title: "Branding", placeholder: "Ask about branding…" },
  }),
  defineAssist({
    id: "admin-branding-user",
    title: "User",
    coverage: { level: "partial", notes: "The workspace name is config you can change with confirmation." },
    summary:
      "Admin > Branding > User: the operator's own name, role badge and avatar, shown in the sidebar " +
      "user card and beside their chat messages.",
    skills: ["ui-site"],
    panel: { autoOpen: true, title: "User", placeholder: "Ask about your workspace name…" },
  }),
] as const;

export default function AdminSite() {
  const { pathname } = useLocation();
  const tab = brandingTabForPath(pathname);
  useAssistDefinitions(ASSIST_DEFS, `admin-branding-${tab}`, "tab");

  return (
    <PageShell
      fullBleedHeader
      stickyHeader={(
        <ResponsiveTabHeader>
          {TABS.map(({ key, label, path }) => (
            <ResponsiveTab key={key} asChild active={tab === key}>
              <Link to={path} aria-current={tab === key ? "page" : undefined}>{label}</Link>
            </ResponsiveTab>
          ))}
        </ResponsiveTabHeader>
      )}
      pageHeader={(
        <PageHeader
          icon={Globe}
          title={TABS.find((t) => t.key === tab)?.label ?? "Branding"}
          titleAction={(
            <AssistExplainButton
              prompt={tab === "site"
                ? "Explain the Site branding: where the name, logo and colours actually show up, who sees them, and what the theme changes."
                : "Explain the User tab: where my name, role and picture appear, and who sees them."}
              title="Ask Easy Support about branding"
            />
          )}
          description={tab === "site"
            ? "The name, logo and colours this instance shows everyone, plus the light or dark theme for your own browser."
            : "Your own name, role and picture, as they appear to the people and agents you work with."}
        />
      )}
    >
      <div className="space-y-6" data-assist-surface={`Admin › Branding › ${tab === "site" ? "Site" : "User"}`}>
        {tab === "site" ? (
          <>
            <BrandingSection />
            {/* The form ends with its own rule above the save button, so the
                page adds only the gap before Theme. */}
            <div className="border-t border-border pt-6">
              <AppearanceSection />
            </div>
          </>
        ) : (
          <UserSection />
        )}
      </div>
    </PageShell>
  );
}

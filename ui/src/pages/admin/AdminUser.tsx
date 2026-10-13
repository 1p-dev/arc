import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { UserRound } from "lucide-react";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { AppearanceSection } from "@/components/settings/BrandingSection";
import { UserSection } from "@/components/settings/UserSection";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

/**
 * Admin > User: who the operator is here, and how the instance looks to them.
 *
 * It was a tab on Branding, which put "the logo everyone sees" and "your own
 * picture" under one heading. They answer different questions, so they are
 * different pages now. The theme comes with the operator rather than staying
 * on Branding: it is browser-local and changes nothing anyone else sees.
 */
const USER_ASSIST_DEF = defineAssist({
  id: "admin-user",
  title: "User",
  coverage: {
    level: "partial",
    notes: "The operator's name, line and picture are on their contact card; the theme is a browser-local switch.",
  },
  summary:
    "Admin > User: a link to the operator's own contact card in Contacts, where their name, the line under it " +
    "and their picture are edited (shown in the sidebar user card, beside their chat messages and to their " +
    "connections), plus the browser-local light/dark theme. The installation's own name, logo and app icon are " +
    "on Admin > Branding.",
  skills: ["ui-site"],
  panel: { autoOpen: true, title: "User", placeholder: "Ask about your name or theme…" },
});

export default function AdminUser() {
  useAssistDefinition(USER_ASSIST_DEF, "page");

  return (
    <PageShell>
      <div className="space-y-6" data-assist-surface="Admin › User">
        <PageHeader
          icon={UserRound}
          title="User"
          titleAction={(
            <AssistExplainButton
              prompt="Explain the User page: where my name and picture are edited, where they appear, who sees them, and what the theme changes."
              title="Help with your user settings"
            />
          )}
          description="Where your own name and picture live, and the light or dark theme for this browser."
        />

        <UserSection />

        <div className="border-t border-border pt-6">
          <AppearanceSection />
        </div>
      </div>
    </PageShell>
  );
}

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
    notes: "The workspace name is config you can change with confirmation; the theme is a browser-local switch.",
  },
  summary:
    "Admin > User: the operator's own name, role badge and avatar, shown in the sidebar user card and " +
    "beside their chat messages, plus the browser-local light/dark theme. The instance's own name, logo " +
    "and colours are on Admin > Branding.",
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
              prompt="Explain the User page: where my name, role and picture appear, who sees them, and what the theme changes."
              title="Ask Easy Support about your user settings"
            />
          )}
          description="Your own name, role and picture, as they appear to the people and agents you work with, and the light or dark theme for this browser."
        />

        <UserSection />

        {/* The form ends with its own rule above the save button, so the page
            adds only the gap before Theme. */}
        <div className="border-t border-border pt-6">
          <AppearanceSection />
        </div>
      </div>
    </PageShell>
  );
}

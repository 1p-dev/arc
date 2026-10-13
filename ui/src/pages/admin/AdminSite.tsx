import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { Globe } from "lucide-react";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { BrandingSection } from "@/components/settings/BrandingSection";
import { OperatorCardLink } from "@/components/settings/UserSection";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

/**
 * Admin > Branding: how the instance presents itself to everyone.
 *
 * The User tab moved to its own page under Instance, and the theme went with
 * it: both are about the person looking, not about the instance. With one view
 * left there is nothing to tab between, so the tab strip is gone rather than
 * standing over a single item.
 */
const BRANDING_ASSIST_DEF = defineAssist({
  id: "admin-branding-site",
  title: "Branding",
  coverage: {
    level: "partial",
    notes: "The name, description, logo and app icon are config you can change with confirmation.",
  },
  summary:
    "Admin > Branding: the installation name and description, the display logo (sign-in screen, dashboard, " +
    "link previews) and the app icon. There are no brand colours: the app keeps its own neutral theme. " +
    "The operator's own name and picture are on their contact " +
    "card in Contacts (linked from here and from Admin > User); the theme is on Admin > User.",
  skills: ["ui-site"],
  panel: { autoOpen: true, title: "Branding", placeholder: "Ask about branding…" },
});

export default function AdminSite() {
  useAssistDefinition(BRANDING_ASSIST_DEF, "page");

  return (
    <PageShell>
      <div className="space-y-6" data-assist-surface="Admin › Branding">
        <PageHeader
          icon={Globe}
          title="Branding"
          titleAction={(
            <AssistExplainButton
              prompt="Explain the Branding page: where the name, logo and app icon actually show up, and who sees them."
              title="Help with branding"
            />
          )}
          description="The name, logo and app icon this installation shows everyone."
        />

        <BrandingSection />

        {/* The operator's own profile left Branding on 2026-09-23. */}
        <div className="border-t border-border pt-6">
          <OperatorCardLink />
        </div>
      </div>
    </PageShell>
  );
}

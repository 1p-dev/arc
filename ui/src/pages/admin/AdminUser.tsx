import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { UserRound } from "lucide-react";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { UserCardSection } from "./user/UserCardSection";
import { UserThemeSection } from "./user/UserThemeSection";

/**
 * Admin > User: who the operator is here, and how the instance looks to them.
 *
 * It was a tab on Branding, which put "the logo everyone sees" and "your own
 * picture" under one heading. They answer different questions, so they are
 * different pages now. The theme comes with the operator rather than staying
 * on Branding: it is browser-local and changes nothing anyone else sees. The
 * working animation's switch, here until 2026-11-13, is in Chat settings › All
 * chats › Display with the other settings for every chat.
 *
 * Two sections: You (the operator as their contact card shows them, with the
 * way to that card) and Appearance (Theme: Light, Dark or System; and Compact Sidebar).
 */
const USER_ASSIST_DEF = defineAssist({
  id: "admin-user",
  title: "User",
  coverage: {
    level: "partial",
    notes: "The operator's name, line and picture are on their contact card; Theme is a browser-local switch and Compact Sidebar is synced across browsers. The working animation's switch moved to Chat settings › All chats › Display.",
  },
  summary:
    "Admin > User: under You, the operator as Arc shows them (their picture, name and the line under it, " +
    "read from their own contact card in Contacts) with an Open your contact card button, since the card is where " +
    "they are edited (shown in the sidebar user card, beside their chat messages and to their connections); under " +
    "Appearance, the browser-local Light, Dark or System theme choice and the Compact Sidebar toggle (single-column " +
    "sidebar without the left icon bar, kept across browsers). Whether the working animation (the cubes behind the chat " +
    "input while an agent works) plays is in a chat's Chat settings, under All chats › Display. The installation's own " +
    "name, logo and app icon are on Admin > Branding.",
  skills: ["ui-site"],
  panel: { autoOpen: true, title: "User", placeholder: "Ask about your name, theme or sidebar layout…" },
});

export default function AdminUser() {
  useAssistDefinition(USER_ASSIST_DEF, "page");

  return (
    <PageShell
      pageHeader={(
        <PageHeader
          icon={UserRound}
          title="User"
          titleAction={(
            <AssistExplainButton
              prompt="Explain the User page: where my name and picture are edited, where they appear, who sees them, and what the theme changes."
              title="Help with your user settings"
            />
          )}
          description="Your name and picture as others see them, your theme and your sidebar layout."
        />
      )}
    >
      <div className="max-w-3xl space-y-10" data-admin-user-page data-assist-surface="Admin › User">
        <UserCardSection />
        <UserThemeSection />
      </div>
    </PageShell>
  );
}

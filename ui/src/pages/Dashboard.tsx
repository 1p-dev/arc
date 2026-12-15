import { LiveArcPage } from "@/pages/AppPage";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

/**
 * Dashboard page — every install's control centre (D-1215).
 *
 * Opens the Live arc app directly at `/dashboard`, so the Dashboard sidebar row
 * (with its Flows, Jobs, Scheduled and Active Agents children) and the mobile
 * bottom bar's Home tab remain the single navigation entry.
 */
const DASHBOARD_ASSIST_DEF = defineAssist({
  id: "dashboard",
  title: "Dashboard",
  coverage: {
    level: "info",
    notes: "Live arc is the control centre: Inbox/Now, Activity and Chats for every project, plus Organization, Tasks and Decisions when the project has an arc.",
  },
  summary:
    "The Dashboard opens Live arc, every installation's home and control centre. It follows the selected project (or All projects) and shows Inbox, Activity and Chats for every project, adding Organization, Tasks and Decisions when an arc is running.",
  skills: ["arc-apps"],
  panel: {
    title: "Dashboard",
    placeholder: "Ask about anything on your dashboard…",
  },
});

export default function DashboardPage() {
  useAssistDefinition(DASHBOARD_ASSIST_DEF, "page");
  return <LiveArcPage />;
}

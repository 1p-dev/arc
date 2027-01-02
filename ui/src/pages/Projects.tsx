import PageShell from "@/components/PageShell";
import { useProject } from "@/contexts/ProjectContext";
import { ProjectDashboard } from "@/pages/projects/ProjectDashboard";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

const PROJECTS_ASSIST_DEF = defineAssist({
  id: "projects",
  title: "Manage Project",
  coverage: {
    level: "partial",
    notes:
      "Project tools can inspect and manage projects when this agent has operator access. The selected UI project " +
      "and this chat's project are separate scopes, so changing one must never be presented as changing the other. " +
      "The Advanced tab starts a logged assistant review for project deletion and requires an itemised plan " +
      "and explicit confirmation before any destructive action. " +
      "Projects can be switched off on a runtime, in which case the page and tools are unavailable.",
  },
  summary:
    "Manage the currently selected project: review recent chats and metrics, manage its details, update " +
    "agents, workspaces, memory spaces, jobs, flows, scheduled tasks, contact lists and project-owned skills. " +
    "The project entry at the top of the ribbon (the project selector in Compact Sidebar) switches " +
    "the selected project and scopes the whole app. " +
    "Advanced starts a logged, confirmation-gated assistant workflow for deleting the current project.",
  skills: ["ui-projects"],
  panel: {
    title: "Manage Project",
    placeholder: "Ask about this project…",
    greeting:
      "I can explain this project, say what's in it, or help you switch to another project.",
  },
  prompts: [
    {
      id: "describe-project",
      label: "Describe this project",
      prompt: "Summarise the current project and what it contains.",
    },
    {
      id: "switch-project",
      label: "Switch this chat's project",
      mode: "draft",
      prompt: "Switch this chat to the project: ",
    },
  ],
});

export default function Projects() {
  useAssistDefinition(PROJECTS_ASSIST_DEF, "page");
  const { enabled, loading, selectedProject } = useProject();

  if (!enabled) {
    return (
      <PageShell>
        <p className="py-12 text-center text-sm text-muted-foreground">
          Projects are not available on this runtime.
        </p>
      </PageShell>
    );
  }
  if (loading && !selectedProject) {
    return (
      <PageShell>
        <p className="py-12 text-center text-sm text-muted-foreground">
          Loading project...
        </p>
      </PageShell>
    );
  }
  if (!selectedProject) {
    return (
      <PageShell>
        <p className="py-12 text-center text-sm text-muted-foreground">
          No project is selected.
        </p>
      </PageShell>
    );
  }
  return <ProjectDashboard project={selectedProject} />;
}

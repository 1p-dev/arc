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
      "Listing projects, reading what a project contains, and switching this chat's project are fully " +
      "supported through the project tools; creating, renaming, and deleting a project and editing which " +
      "items belong to it are the operator's, done on the page or through the operator-only admin tools. " +
      "Projects can be switched off on a gateway, in which case the page and tools are unavailable.",
  },
  summary:
    "Manage the currently selected project: review recent chats and metrics, edit its details, and update " +
    "agents, workspaces, memory spaces, jobs, flows, scheduled tasks, and contact lists. The sidebar project " +
    "selector switches the active project and scopes the whole app; its menu can also create a project.",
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
          Projects are not available on this gateway.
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

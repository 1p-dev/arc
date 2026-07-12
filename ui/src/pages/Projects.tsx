import PageShell from "@/components/PageShell";
import { useProject } from "@/contexts/ProjectContext";
import { ProjectDashboard } from "@/pages/projects/ProjectDashboard";

export default function Projects() {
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

import { useProject } from "@/contexts/ProjectContext";
import { projectBreadcrumb, projectChildren } from "@/lib/project-tree";
import type { Project } from "@/monitors/projects";

/**
 * Where a project sits in the tree, under its name on the Overview: its path
 * ("Northwind Holding › Europe › Acme Ltd") when it has a parent and its
 * sub-projects ("Sub-projects: Europe, Beta GmbH") when it has children. A
 * project outside the tree shows nothing.
 */
export function ProjectTreeLine({ project }: { project: Pick<Project, "id"> }) {
  const { projects } = useProject();
  const path = projectBreadcrumb(projects, project.id, { includeSelf: true });
  const children = projectChildren(projects, project.id);
  if (!path && children.length === 0) return null;
  const subProjects = children.length > 0
    ? `Sub-projects: ${children.map((child) => child.name).join(", ")}`
    : "";
  return (
    <p data-testid="project-tree-line" className="mb-1 truncate text-xs text-muted-foreground">
      {[path, subProjects].filter(Boolean).join(" · ")}
    </p>
  );
}

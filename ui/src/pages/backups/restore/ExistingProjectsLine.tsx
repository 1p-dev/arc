import { Link } from "react-router-dom";
import { useProject } from "@/contexts/ProjectContext";
import type { ImportExistingProject } from "@/gateway/backupApi";
import { PROJECT_ADVANCED_ROUTE } from "@/lib/project-routes";
import { useAgentList } from "@/monitors/hooks";
import { joinWords } from "./restore-state";

const MAIN_AGENT_ID = "main";

/**
 * "Studio was already here, so it kept its account pool settings." for one project or several. It says what the
 * project kept, never that nothing changed: its default workspace can itself be an item the operator overwrote.
 */
function keptSentence(projects: readonly ImportExistingProject[], one: string, many: string): string | null {
  if (projects.length === 0) return null;
  const names = joinWords(projects.map((project) => project.name));
  return projects.length === 1
    ? `${names} was already here, so it kept its ${one}.`
    : `${names} were already here, so they kept their ${many}.`;
}

/**
 * What importing chosen items left alone on the projects that were already
 * here, and where to change it: their account pools decide who pays, so the
 * result says it rather than leaving it to be found out. No page changes a
 * default workspace, so for that it names the main agent.
 */
export function ExistingProjectsLine({
  projects,
  preAccount = false,
}: {
  projects: readonly ImportExistingProject[];
  preAccount?: boolean;
}) {
  const { setSelectedProjectId } = useProject();
  const mainName = useAgentList().find((agent) => agent.id === MAIN_AGENT_ID)?.name?.trim();
  const mainAgent = mainName && mainName !== MAIN_AGENT_ID ? mainName : "your main agent";
  const only = projects.length === 1 ? projects[0] : null;
  const change = projects.some((project) => project.defaultWorkspace === "none") ? "set or change" : "change";
  const sentences = [
    keptSentence(
      projects.filter((project) => project.defaultWorkspace === "kept"),
      "account pool settings and default workspace",
      "account pool settings and default workspaces",
    ),
    keptSentence(
      projects.filter((project) => project.defaultWorkspace !== "kept"),
      "account pool settings",
      "account pool settings",
    ),
    ...projects
      .filter((project) => project.defaultWorkspace === "set")
      .map((project) => `${project.name} had no default workspace it could use, so this import set it to “${project.defaultWorkspaceName}”.`),
  ].filter((sentence): sentence is string => sentence !== null);

  return (
    <p className="break-words text-sm text-muted-foreground" data-testid="import-existing-projects">
      {sentences.join(" ")} To change the pools, open {only ? "the" : "a"} project's{" "}
      {only && !preAccount ? (
        <Link
          to={PROJECT_ADVANCED_ROUTE}
          className="text-primary hover:underline"
          onClick={() => setSelectedProjectId(only.projectId)}
        >
          Advanced tab
        </Link>
      ) : (
        "Advanced tab"
      )}
      . To {change} {only ? "the" : "a"} default workspace, ask {mainAgent}.
    </p>
  );
}

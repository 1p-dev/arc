import { PROJECT_PATH_SEPARATOR, projectAncestors, type ProjectTreeInput } from "@/lib/project-tree";
import { cn } from "@/lib/utils";

/**
 * Where a project sits, on one line that keeps its parent in sight: the far
 * ancestors give way first ("Mai devel… › Europe", down to "M… › Europe"),
 * and the parent is cut only after that. A plain end cut lost the nearest
 * parent, the one that says most ("Mai development testing › …", live run,
 * 2026-11-01). CSS keeps a cut text's first letter before its ellipsis, so
 * the far part's least is a letter and the ellipsis, not the ellipsis alone.
 * The full path is the line's title; the text is whole for a screen reader.
 * Nothing for a project with no parent.
 */
export function ProjectPathLine({
  projects,
  projectId,
  className,
}: {
  projects: readonly ProjectTreeInput[];
  projectId: string;
  className?: string;
}) {
  const [parent, ...far] = projectAncestors(projects, projectId);
  if (!parent) return null;
  // Ancestors come nearest first; the line reads top level first.
  const farPath = far.reverse().map((ancestor) => ancestor.name).join(PROJECT_PATH_SEPARATOR);
  const fullPath = farPath ? `${farPath}${PROJECT_PATH_SEPARATOR}${parent.name}` : parent.name;
  return (
    <span data-project-path-line title={fullPath} className={cn("flex min-w-0", className)}>
      {farPath ? (
        // Shrinks first. The parent leaves it 2em, room for a letter and
        // the ellipsis, without holding a short name ("G1") wider than itself.
        <span data-project-path-far className="min-w-0 truncate">
          {farPath}
        </span>
      ) : null}
      {/* Keeps its width while the far part can give; past that it is cut
          at its end, after the far part's ellipsis. Its spaces are kept,
          since the separator opens it. */}
      <span
        data-project-path-parent
        className={
          farPath
            ? "max-w-[calc(100%-2em)] shrink-0 overflow-hidden text-ellipsis whitespace-pre"
            : "min-w-0 truncate"
        }
      >
        {farPath ? PROJECT_PATH_SEPARATOR : null}
        {parent.name}
      </span>
    </span>
  );
}

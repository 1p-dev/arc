import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  FileInput,
  Loader2,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";

import SkillPreviewModal, {
  type SkillPreviewItem,
} from "@/components/skills/SkillPreviewModal";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useGateway } from "@/gateway/hooks";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import {
  listProjectSkills,
  setProjectSkillVisibility,
  trashProjectSkill,
  type ProjectSkillMetadata,
  type ProjectSkillVisibility,
} from "@/monitors/project-skills";
import type { Project } from "@/monitors/projects";
import { useSiteAssist } from "@/site-assist/SiteAssistContext";
import { toast } from "sonner";

const PAGE_SIZE = 50;
const SEARCH_DELAY_MS = 250;

const VISIBILITY_LABELS: Record<ProjectSkillVisibility, string> = {
  force: "Always loaded",
  hint: "Hinted",
  search: "Searchable",
  routed: "Routed only",
};

const VISIBILITY_STYLES: Record<ProjectSkillVisibility, string> = {
  force: "border-primary/20 bg-primary/10 text-primary",
  hint: "border-blue-500/20 bg-blue-500/10 text-blue-700 dark:text-blue-300",
  search: "border-border bg-muted text-muted-foreground",
  routed: "border-violet-500/20 bg-violet-500/10 text-violet-700 dark:text-violet-300",
};

function projectSkillKey(skill: ProjectSkillMetadata): string {
  return `${skill.library}:${skill.name}`;
}

function skillRouterPrompt(
  project: Project,
  action: "create" | "import" | "edit",
  skill?: ProjectSkillMetadata,
): string {
  const projectRef = `project "${project.name}" (${project.id})`;
  if (action === "edit" && skill) {
    return (
      `Load the skill-router skill. Update the ${skill.library} project skill ` +
      `"${skill.name}" owned by ${projectRef}. Help me make the change through ` +
      "the project skill tools, preserving its project scope."
    );
  }
  if (action === "import") {
    return (
      `Load the skill-router skill. Import a skill into ${projectRef}. ` +
      "Help me choose the source and whether it should be searchable or routed, " +
      "then use the project skill tools to add it."
    );
  }
  return (
    `Load the skill-router skill. Create a skill owned by ${projectRef}. ` +
    "Help me capture the project-specific knowledge it needs, choose its visibility, " +
    "and create it with the project skill tools."
  );
}

export default function ProjectSkillsPanel({ project }: { project: Project }) {
  const gateway = useGateway();
  const { openWithPrompt } = useSiteAssist();
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [items, setItems] = useState<ProjectSkillMetadata[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [preview, setPreview] = useState<ProjectSkillMetadata | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ProjectSkillMetadata | null>(
    null,
  );
  const [workingSkill, setWorkingSkill] = useState<string | null>(null);
  const requestEpochRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const timer = window.setTimeout(
      () => setDebouncedQuery(query.trim()),
      SEARCH_DELAY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [query]);

  const loadFirstPage = useCallback(async () => {
    const epoch = ++requestEpochRef.current;
    setLoading(true);
    loadingMoreRef.current = false;
    setLoadingMore(false);
    setError(null);
    setLoadMoreError(null);
    setItems([]);
    setNextCursor(null);
    try {
      const page = await listProjectSkills(gateway, {
        projectId: project.id,
        query: debouncedQuery || undefined,
        limit: PAGE_SIZE,
      });
      if (requestEpochRef.current !== epoch) return;
      setItems(page.items);
      setNextCursor(page.nextCursor);
    } catch (caught) {
      if (requestEpochRef.current !== epoch) return;
      setError(
        caught instanceof Error
          ? caught.message
          : "Failed to load project skills.",
      );
    } finally {
      if (requestEpochRef.current === epoch) setLoading(false);
    }
  }, [debouncedQuery, gateway, project.id]);

  useEffect(() => {
    void loadFirstPage();
    return () => {
      requestEpochRef.current += 1;
    };
  }, [loadFirstPage]);

  useEffect(
    () =>
      gateway.on("projects.updated", (event) => {
        const update = event as {
          action?: unknown;
          projectId?: unknown;
          projectIds?: unknown;
        };
        if (update.action !== "skills_changed") return;
        const projectIds = Array.isArray(update.projectIds)
          ? update.projectIds.filter(
              (id): id is string => typeof id === "string",
            )
          : [];
        if (
          update.projectId !== project.id &&
          !projectIds.includes(project.id)
        )
          return;
        void loadFirstPage();
      }),
    [gateway, loadFirstPage, project.id],
  );

  const loadMore = useCallback(async () => {
    if (!nextCursor || loading || loadingMoreRef.current) return;
    const epoch = requestEpochRef.current;
    const cursor = nextCursor;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const page = await listProjectSkills(gateway, {
        projectId: project.id,
        query: debouncedQuery || undefined,
        cursor,
        limit: PAGE_SIZE,
      });
      if (requestEpochRef.current !== epoch) return;
      setItems((current) => {
        const seen = new Set(current.map(projectSkillKey));
        return [
          ...current,
          ...page.items.filter((item) => !seen.has(projectSkillKey(item))),
        ];
      });
      setNextCursor(page.nextCursor);
    } catch (caught) {
      if (requestEpochRef.current !== epoch) return;
      setLoadMoreError(
        caught instanceof Error ? caught.message : "Could not load more skills.",
      );
    } finally {
      if (requestEpochRef.current === epoch) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [
    debouncedQuery,
    gateway,
    loading,
    nextCursor,
    project.id,
  ]);

  useInfiniteSentinel(
    sentinelRef,
    listRef,
    loadMore,
    Boolean(nextCursor) && !loadingMore,
  );

  const previewItem = useMemo<SkillPreviewItem | null>(
    () =>
      preview
        ? { name: preview.name, category: "custom" }
        : null,
    [preview],
  );

  const startAssist = useCallback(
    (
      action: "create" | "import" | "edit",
      skill?: ProjectSkillMetadata,
    ) => {
      openWithPrompt(skillRouterPrompt(project, action, skill), {
        mode: "send",
      });
    },
    [openWithPrompt, project],
  );

  const changeVisibility = useCallback(
    async (
      skill: ProjectSkillMetadata,
      visibility: Exclude<ProjectSkillVisibility, "routed">,
    ) => {
      const key = projectSkillKey(skill);
      setWorkingSkill(key);
      try {
        await setProjectSkillVisibility(gateway, {
          projectId: project.id,
          name: skill.name,
          visibility,
        });
        setItems((current) =>
          current.map((item) =>
            projectSkillKey(item) === key ? { ...item, visibility } : item,
          ),
        );
        toast.success(`Visibility updated for ${skill.name}.`);
      } catch (caught) {
        toast.error(
          caught instanceof Error
            ? caught.message
            : "Failed to update skill visibility.",
        );
      } finally {
        setWorkingSkill(null);
      }
    },
    [gateway, project.id],
  );

  const moveToTrash = useCallback(
    async (skill: ProjectSkillMetadata) => {
      const key = projectSkillKey(skill);
      setWorkingSkill(key);
      setDeleteTarget(null);
      try {
        await trashProjectSkill(gateway, {
          projectId: project.id,
          name: skill.name,
          library: skill.library,
        });
        setItems((current) =>
          current.filter((item) => projectSkillKey(item) !== key),
        );
        toast.success(`${skill.name} moved to recoverable trash.`);
      } catch (caught) {
        toast.error(
          caught instanceof Error
            ? caught.message
            : "Failed to remove project skill.",
        );
      } finally {
        setWorkingSkill(null);
      }
    },
    [gateway, project.id],
  );

  return (
    <div className="space-y-4 p-4">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div className="max-w-2xl">
          <h3 className="text-base font-semibold">Project skills</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            Skills here belong to {project.name} and take priority for agents
            working in this project.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => startAssist("import")}
          >
            <FileInput className="h-4 w-4" />
            Import skill
          </Button>
          <Button type="button" onClick={() => startAssist("create")}>
            <Plus className="h-4 w-4" />
            Create skill
          </Button>
        </div>
      </div>

      <div className="rounded-lg border border-border bg-muted/35 px-3 py-2 text-xs text-muted-foreground">
        <strong className="font-medium text-foreground">Prompt visibility:</strong>{" "}
        Always loaded adds the full skill to each project prompt. Hinted adds a
        small description until the skill is needed. Searchable stays out of the
        prompt, and routed-only skills load by exact name through another skill.
      </div>

      <div className="relative max-w-lg">
        <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          ref={searchInputRef}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search project skills..."
          aria-label="Search project skills"
          className={query ? "pl-9 pr-11" : "pl-9"}
        />
        {query ? (
          <button
            type="button"
            aria-label="Clear project skill search"
            className="absolute right-0 top-0 flex h-10 w-11 cursor-pointer items-center justify-center"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setQuery("");
              searchInputRef.current?.focus();
            }}
          >
            <span className="flex h-6 w-6 items-center justify-center rounded-full bg-muted text-muted-foreground transition-colors hover:bg-accent hover:text-foreground">
              <X className="h-3.5 w-3.5" />
            </span>
          </button>
        ) : null}
      </div>

      {loading ? (
        <div
          className="flex min-h-48 items-center justify-center gap-2 text-sm text-muted-foreground"
          role="status"
        >
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading project skills...
        </div>
      ) : error ? (
        <div className="flex min-h-48 flex-col items-center justify-center gap-3 text-center">
          <p className="text-sm text-destructive">{error}</p>
          <Button type="button" variant="outline" onClick={() => void loadFirstPage()}>
            Try again
          </Button>
        </div>
      ) : items.length === 0 ? (
        <div className="flex min-h-48 flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border px-4 text-center">
          <Sparkles className="h-7 w-7 text-muted-foreground/60" />
          <div>
            <p className="text-sm font-medium">
              {debouncedQuery ? "No project skills match" : "No project skills yet"}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {debouncedQuery
                ? `Nothing matched "${debouncedQuery}".`
                : `Create or import a skill owned by ${project.name}.`}
            </p>
          </div>
        </div>
      ) : (
        <div className="relative overflow-hidden rounded-lg border border-border bg-card">
          <div
            ref={listRef}
            data-testid="project-skills-list"
            className="scrollbar-none max-h-[min(60dvh,48rem)] divide-y divide-border overflow-y-auto"
            onScroll={(event) => {
              const list = event.currentTarget;
              if (
                nextCursor &&
                list.scrollHeight - list.scrollTop - list.clientHeight <= 200
              )
                void loadMore();
            }}
          >
            {items.map((skill) => (
              <div
                key={projectSkillKey(skill)}
                className="flex min-h-16 items-center gap-2 [content-visibility:auto] [contain-intrinsic-size:0_64px]"
              >
                <button
                  type="button"
                  className="flex min-h-16 min-w-0 flex-1 cursor-pointer items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-muted/30 sm:px-4"
                  aria-label={`Preview ${skill.name}`}
                  onClick={() => setPreview(skill)}
                >
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                    <Sparkles className="h-4 w-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-foreground">
                        {skill.name}
                      </span>
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                      {skill.library === "skills"
                        ? "Searchable project skill"
                        : "Routed project child"}
                    </span>
                  </span>
                </button>
                {skill.library === "skills" ? (
                  <select
                    aria-label={`Visibility for ${skill.name}`}
                    value={skill.visibility}
                    disabled={workingSkill === projectSkillKey(skill)}
                    className="h-9 w-28 shrink-0 cursor-pointer rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-wait disabled:opacity-60 sm:w-36"
                    onChange={(event) =>
                      void changeVisibility(
                        skill,
                        event.target.value as Exclude<
                          ProjectSkillVisibility,
                          "routed"
                        >,
                      )
                    }
                  >
                    <option value="force">Always loaded</option>
                    <option value="hint">Hinted</option>
                    <option value="search">Searchable</option>
                  </select>
                ) : (
                  <Badge
                    variant="outline"
                    className={VISIBILITY_STYLES.routed}
                  >
                    {VISIBILITY_LABELS.routed}
                  </Badge>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-11 w-11 shrink-0 cursor-pointer sm:h-9 sm:w-9"
                  aria-label={`Edit ${skill.name}`}
                  disabled={workingSkill === projectSkillKey(skill)}
                  onClick={() => startAssist("edit", skill)}
                >
                  <Pencil className="h-4 w-4" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="mr-2 h-11 w-11 shrink-0 cursor-pointer text-muted-foreground hover:text-destructive sm:mr-3 sm:h-9 sm:w-9"
                  aria-label={`Remove ${skill.name}`}
                  disabled={workingSkill === projectSkillKey(skill)}
                  onClick={() => setDeleteTarget(skill)}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            ))}
            <div ref={sentinelRef} className="h-px" aria-hidden="true" />
            {loadingMore ? (
              <div
                className="flex min-h-12 items-center justify-center gap-2 text-xs text-muted-foreground"
                role="status"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Loading more...
              </div>
            ) : null}
            {loadMoreError ? (
              <div className="flex min-h-12 items-center justify-center gap-2 px-3 text-xs text-destructive">
                <span>{loadMoreError}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void loadMore()}
                >
                  Try again
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      )}

      <SkillPreviewModal
        skill={previewItem}
        scope={
          preview
            ? {
                kind: "project",
                projectId: project.id,
                library: preview.library,
              }
            : { kind: "project", projectId: project.id }
        }
        onClose={() => setPreview(null)}
      />

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove project skill?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget
                ? `Remove "${deleteTarget.name}" from project "${project.name}"? It will move to recoverable trash and can be restored.`
                : "This project skill will move to recoverable trash."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => {
                if (deleteTarget) void moveToTrash(deleteTarget);
              }}
            >
              Move to trash
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

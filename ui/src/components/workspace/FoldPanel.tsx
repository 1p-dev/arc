import { useCallback, useEffect, useState } from "react";
import {
  Brain,
  ChevronDown,
  ChevronRight,
  Database,
  FileText,
  Link2,
  Loader2,
  RefreshCw,
  Search,
  Unlink,
  X,
} from "lucide-react";
import { toast } from "sonner";
import {
  useJobsApi,
  type FoldProject,
  type FoldProjectStats,
  type FoldSearchResult,
  type FoldMemory,
} from "@/gateway/jobsApi";

interface FoldPanelProps {
  workspaceId: string;
  workspaceName: string;
  workspaceSlug: string;
  foldProjectId?: string;
  /** Subdirectory the Fold project indexes (e.g. "fold"). Search-hit
   *  file_paths are relative to it, so deep links must re-prefix it. */
  foldSubdir?: string;
  /** Open a workspace file (path already workspace-relative) at an optional
   *  line range -- wired by WorkspaceFiles to the explorer's navigateTo. */
  onOpenFile?: (path: string, line?: { start: number; end?: number }) => void;
  onAttached: () => void;
  defaultExpanded?: boolean;
}

/** Click handler shape shared by the result/memory cards: indexed-relative
 *  file path plus the optional line span to jump to. */
type OpenHit = (filePath: string, start?: number | null, end?: number | null) => void;

export default function FoldPanel({
  workspaceId,
  workspaceName,
  workspaceSlug,
  foldProjectId,
  foldSubdir,
  onOpenFile,
  onAttached,
  defaultExpanded = false,
}: FoldPanelProps) {
  const api = useJobsApi();

  const [expanded, setExpanded] = useState(defaultExpanded);
  const [project, setProject] = useState<FoldProject | null>(null);
  const [stats, setStats] = useState<FoldProjectStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [attaching, setAttaching] = useState(false);
  const [detaching, setDetaching] = useState(false);
  const [reindexing, setReindexing] = useState(false);

  // Search state
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<FoldSearchResult[] | null>(null);
  const [searching, setSearching] = useState(false);

  // Memories state
  const [showMemories, setShowMemories] = useState(false);
  const [memories, setMemories] = useState<FoldMemory[]>([]);
  const [memoriesTotal, setMemoriesTotal] = useState(0);
  const [memoriesLoading, setMemoriesLoading] = useState(false);

  const isAttached = !!foldProjectId;

  // Search-hit file_paths are relative to the indexed root; re-prefix the
  // fold subdir so they resolve as workspace paths (agent workspaces index
  // only `<workspace>/fold`).
  const openHit: OpenHit | undefined = onOpenFile
    ? (filePath, start, end) =>
        onOpenFile(
          foldSubdir ? `${foldSubdir}/${filePath}` : filePath,
          start != null ? { start, end: end ?? undefined } : undefined,
        )
    : undefined;

  const loadProjectData = useCallback(async (silent = false) => {
    if (!foldProjectId) return;
    if (!silent) setLoading(true);
    try {
      const [proj, st] = await Promise.all([
        api.getFoldProject(workspaceId),
        api.getFoldStats(workspaceId).catch(() => null),
      ]);
      setProject(proj);
      setStats(st);
    } catch {
      // Fold project may have been deleted externally
      setProject(null);
      setStats(null);
    } finally {
      if (!silent) setLoading(false);
    }
  }, [api, workspaceId, foldProjectId]);

  useEffect(() => {
    if (expanded && isAttached) {
      void loadProjectData();
      const id = setInterval(() => void loadProjectData(true), 5000);
      return () => clearInterval(id);
    }
  }, [expanded, isAttached, loadProjectData]);

  const handleAttach = async () => {
    setAttaching(true);
    try {
      const proj = await api.foldAttach({ workspaceId, slug: workspaceSlug, name: workspaceName });
      setProject(proj);
      toast.success(`Fold attached -- indexing "${proj.name}".`);
      onAttached();
      setExpanded(true);
      void loadProjectData();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to attach Fold.");
    } finally {
      setAttaching(false);
    }
  };

  const handleDetach = async () => {
    if (!window.confirm("Detach Fold from this workspace? The index and all memories will be deleted.")) return;
    setDetaching(true);
    try {
      await api.foldDetach(workspaceId);
      setProject(null);
      setStats(null);
      setSearchResults(null);
      setMemories([]);
      toast.success("Fold detached.");
      onAttached();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to detach Fold.");
    } finally {
      setDetaching(false);
    }
  };

  const handleReindex = async () => {
    // Reindex from the UI is a deliberate full rebuild (force): it re-summarises
    // every file, spending LLM tokens in proportion to the index size. Routine
    // file changes are picked up automatically by the watcher, so warn and show
    // the scale before committing the operator to that cost.
    const scale =
      stats?.total_memories != null
        ? `all ${stats.total_memories.toLocaleString()} indexed memories`
        : "every file in the index";
    const ok = window.confirm(
      `Rebuild the Fold index for this workspace?\n\n` +
        `This forces a full reindex: ${scale} will be re-summarised from scratch. ` +
        `It spends LLM tokens in proportion to the index size and can take a while on a large workspace.\n\n` +
        `You usually don't need this -- recent file changes are indexed automatically. ` +
        `Use it only if the index looks wrong or stale.`,
    );
    if (!ok) return;
    setReindexing(true);
    try {
      const result = await api.foldReindex(workspaceId, true);
      toast.success(result.message || "Full reindex queued.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to trigger reindex.");
    } finally {
      setReindexing(false);
    }
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!searchQuery.trim()) return;
    setSearching(true);
    try {
      const result = await api.foldSearch(workspaceId, searchQuery.trim());
      setSearchResults(result.results);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Search failed.");
    } finally {
      setSearching(false);
    }
  };

  const handleLoadMemories = async () => {
    setShowMemories(true);
    setMemoriesLoading(true);
    try {
      const result = await api.getFoldMemories(workspaceId, 20);
      setMemories(result.memories);
      setMemoriesTotal(result.total);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to load memories.");
    } finally {
      setMemoriesLoading(false);
    }
  };

  return (
    <div className="border-b border-border">
      {/* Header bar */}
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex items-center gap-2 w-full px-3 py-2 text-xs hover:bg-muted/50 transition-colors cursor-pointer"
      >
        {expanded ? (
          <ChevronDown className="h-3 w-3 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-3 w-3 text-muted-foreground" />
        )}
        <Brain className="h-3.5 w-3.5 text-brand-icon" />
        <span className="font-medium">Fold</span>
        {isAttached ? (
          <span className="text-muted-foreground">
            {stats ? `${stats.total_memories.toLocaleString()} memories` : "attached"}
          </span>
        ) : (
          <span className="text-muted-foreground/60">not attached</span>
        )}
      </button>

      {/* Expanded content */}
      {expanded && (
        <div className="px-3 pb-3 space-y-3">
          {!isAttached ? (
            /* Attach prompt */
            <div className="flex items-center gap-2">
              <p className="text-xs text-muted-foreground flex-1">
                Attach Fold to index this workspace for semantic search.
              </p>
              <button
                type="button"
                onClick={() => void handleAttach()}
                disabled={attaching}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-xl bg-brand-icon text-white hover:bg-violet-700 transition-colors disabled:opacity-50 cursor-pointer"
              >
                {attaching ? <Loader2 className="h-3 w-3 animate-spin" /> : <Link2 className="h-3 w-3" />}
                Attach
              </button>
            </div>
          ) : loading && !project ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground py-1">
              <Loader2 className="h-3 w-3 animate-spin" />
              Loading...
            </div>
          ) : (
            <>
              {/* Meta row: slug + stats inline + actions on the right */}
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                {project && (
                  <span className="font-mono text-muted-foreground truncate max-w-[200px]" title={project.slug}>
                    {project.slug}
                  </span>
                )}
                {project?.root_path && (
                  <span
                    className="font-mono text-muted-foreground truncate max-w-[280px]"
                    title={`Indexed root: ${project.root_path}\n\nAnything inside this directory is searchable across sessions via context_search. Anything outside is working state.`}
                  >
                    🧠 {project.root_path.split(/[/\\]/).slice(-2).join("/")}
                  </span>
                )}
                {stats && (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-muted-foreground">
                    <span>
                      <span className="font-medium text-foreground">{stats.total_memories.toLocaleString()}</span>
                      {" "}memories
                    </span>
                    <span>
                      <span className="font-medium text-foreground">{stats.total_vectors.toLocaleString()}</span>
                      {" "}vectors
                    </span>
                    <span>
                      <span className="font-medium text-foreground">{stats.total_links.toLocaleString()}</span>
                      {" "}links
                    </span>
                    {(() => {
                      const sources = Object.entries(stats.memories_by_source)
                        .filter(([, v]) => v > 0)
                        .map(([k, v]) => `${k} ${v}`)
                        .join(", ");
                      return sources ? <span className="truncate max-w-[240px]" title={sources}>{sources}</span> : null;
                    })()}
                  </div>
                )}
                <div className="ml-auto flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => void handleReindex()}
                    disabled={reindexing}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-xl text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer disabled:opacity-50"
                    title="Full reindex — re-summarises every file (spends LLM tokens; asks first)"
                  >
                    <RefreshCw className={`h-3 w-3 ${reindexing ? "animate-spin" : ""}`} />
                    Reindex
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDetach()}
                    disabled={detaching}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-xl text-destructive hover:bg-destructive/10 transition-colors cursor-pointer disabled:opacity-50"
                    title="Detach Fold"
                  >
                    {detaching ? <Loader2 className="h-3 w-3 animate-spin" /> : <Unlink className="h-3 w-3" />}
                    Detach
                  </button>
                </div>
              </div>

              {/* Search (Enter to submit; no separate button) */}
              <form onSubmit={(e) => void handleSearch(e)}>
                <div className="relative">
                  <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground pointer-events-none" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Semantic search..."
                    className="w-full h-8 pl-7 pr-8 text-xs rounded-xl border border-border bg-background focus:outline-none focus:ring-1 focus:ring-violet-500"
                  />
                  {(searchQuery || searchResults !== null) && (
                    <button
                      type="button"
                      onClick={() => {
                        setSearchQuery("");
                        setSearchResults(null);
                      }}
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground cursor-pointer p-0.5"
                      title="Clear"
                    >
                      {searching ? <Loader2 className="h-3 w-3 animate-spin" /> : <X className="h-3 w-3" />}
                    </button>
                  )}
                </div>
              </form>

              {/* Search results */}
              {searchResults !== null && (
                <div className="space-y-1">
                  <div className="text-xs text-muted-foreground">
                    {searchResults.length} result{searchResults.length !== 1 ? "s" : ""}
                  </div>
                  {searchResults.length === 0 ? (
                    <p className="text-xs text-muted-foreground/60 py-2">No matching results.</p>
                  ) : (
                    <div className="space-y-1.5 max-h-64 overflow-y-auto">
                      {searchResults.map((r) => (
                        <SearchResultCard key={r.id} result={r} onOpen={openHit} />
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Memories toggle */}
              {!showMemories ? (
                <button
                  type="button"
                  onClick={() => void handleLoadMemories()}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-xl border border-border text-muted-foreground hover:bg-muted hover:text-foreground transition-colors cursor-pointer"
                >
                  <Database className="h-3 w-3" />
                  Browse memories
                  {stats?.total_memories != null && (
                    <span className="text-muted-foreground/70">({stats.total_memories.toLocaleString()})</span>
                  )}
                </button>
              ) : (
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium">Memories</span>
                    <span className="text-xs text-muted-foreground">
                      {memoriesTotal.toLocaleString()} total
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowMemories(false)}
                      className="ml-auto text-xs text-muted-foreground hover:text-foreground cursor-pointer"
                    >
                      Hide
                    </button>
                  </div>
                  {memoriesLoading ? (
                    <div className="flex items-center gap-2 text-xs text-muted-foreground py-2">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      Loading...
                    </div>
                  ) : (
                    <div className="space-y-1 max-h-64 overflow-y-auto">
                      {memories.map((m) => (
                        <MemoryCard key={m.id} memory={m} onOpen={openHit} />
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function SearchResultCard({ result, onOpen }: { result: FoldSearchResult; onOpen?: OpenHit }) {
  const filePath = (result.metadata?.file_path as string) || undefined;
  const clickable = !!filePath && !!onOpen;
  // Same-file sections the server grouped under this hit -- each with its own
  // line span, so a big file's other matches are one click away.
  const sections = (result.related_sections ?? []).filter((s) => s.line_start != null);
  const body = (
    <>
      {result.title && (
        <div className="text-xs font-medium truncate">{result.title}</div>
      )}
      {filePath && (
        <div className="text-[10px] text-muted-foreground font-mono truncate">{filePath}</div>
      )}
      <p className="text-xs text-muted-foreground mt-0.5 line-clamp-2">{result.snippet}</p>
      <div className="flex items-center gap-2 mt-1 text-[10px] text-muted-foreground/60">
        <span>score: {result.combined_score.toFixed(2)}</span>
        {result.line_start != null && <span>L{result.line_start}--{result.line_end}</span>}
      </div>
    </>
  );
  return (
    <div className={`border border-border rounded-xl px-2.5 py-2 transition-colors ${clickable ? "hover:bg-muted/50" : "hover:bg-muted/30"}`}>
      <div className="flex items-start gap-2">
        <FileText className="h-3 w-3 mt-0.5 text-brand-icon shrink-0" />
        <div className="min-w-0 flex-1">
          {clickable ? (
            <button
              type="button"
              onClick={() => onOpen!(filePath!, result.line_start, result.line_end)}
              title={`Open ${filePath}${result.line_start != null ? ` at L${result.line_start}` : ""}`}
              className="block w-full text-left cursor-pointer"
            >
              {body}
            </button>
          ) : (
            body
          )}
          {sections.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 mt-1">
              <span className="text-[10px] text-muted-foreground/60">also in this file:</span>
              {sections.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  disabled={!clickable}
                  onClick={() => onOpen?.(filePath!, s.line_start, s.line_end)}
                  title={s.snippet || s.title || undefined}
                  className={`font-mono text-[10px] px-1 py-0.5 rounded bg-muted text-muted-foreground ${clickable ? "hover:text-foreground cursor-pointer" : ""}`}
                >
                  L{s.line_start}--{s.line_end}
                  {s.combined_score != null ? ` ${s.combined_score.toFixed(2)}` : ""}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function MemoryCard({ memory, onOpen }: { memory: FoldMemory; onOpen?: OpenHit }) {
  const clickable = !!memory.file_path && !!onOpen;
  const body = (
    <>
      <div className="flex items-center gap-1.5 text-xs">
        <span className="font-mono text-[10px] px-1 py-0.5 rounded bg-muted text-muted-foreground">
          {memory.source}
        </span>
        {memory.title && <span className="font-medium truncate">{memory.title}</span>}
      </div>
      {memory.file_path && (
        <div className="flex items-center gap-2 text-[10px] text-muted-foreground font-mono truncate mt-0.5">
          <span className="truncate">{memory.file_path}</span>
          {memory.line_start != null && (
            <span className="shrink-0">L{memory.line_start}--{memory.line_end}</span>
          )}
        </div>
      )}
      <p className="text-xs text-muted-foreground mt-0.5 line-clamp-2">{memory.content}</p>
    </>
  );
  return (
    <div className={`border border-border rounded-xl px-2.5 py-1.5 transition-colors ${clickable ? "hover:bg-muted/50" : "hover:bg-muted/30"}`}>
      {clickable ? (
        <button
          type="button"
          onClick={() => onOpen!(memory.file_path!, memory.line_start, memory.line_end)}
          title={`Open ${memory.file_path}${memory.line_start != null ? ` at L${memory.line_start}` : ""}`}
          className="block w-full text-left cursor-pointer"
        >
          {body}
        </button>
      ) : (
        body
      )}
    </div>
  );
}

import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  Brain,
  ChevronDown,
  ChevronRight,
  Database,
  FileText,
  Loader2,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { ExpandingBody } from "@/components/ui/ExpandingBody";
import {
  useFoldApi,
  type FoldProject,
  type FoldProjectStats,
  type FoldSearchResult,
  type FoldMemory,
} from "@/gateway/foldApi";
import { FullReindexDialog } from "@/components/fold/FoldRuntimeUi";
import FoldIndexPrompt from "@/components/workspace/FoldIndexPrompt";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";

interface FoldPanelProps {
  workspaceId: string;
  workspaceName: string;
  foldProjectId?: string;
  /** Subdirectory the Fold project indexes (e.g. "fold"). Search-hit
   *  file_paths are relative to it, so deep links must re-prefix it. */
  foldSubdir?: string;
  /** Open a workspace file (path already workspace-relative) at an optional
   *  line range -- wired by WorkspaceFiles to the explorer's navigateTo. */
  onOpenFile?: (path: string, line?: { start: number; end?: number }) => void;
  defaultExpanded?: boolean;
  /** Called once an unindexed workspace has been indexed, so the page reloads its binding. */
  onIndexed: () => void;
}

/** Click handler shape shared by the result/memory cards: indexed-relative
 *  file path plus the optional line span to jump to. */
type OpenHit = (filePath: string, start?: number | null, end?: number | null) => void;

export default function FoldPanel({
  workspaceId,
  workspaceName,
  foldProjectId,
  foldSubdir,
  onOpenFile,
  defaultExpanded = false,
  onIndexed,
}: FoldPanelProps) {
  const api = useFoldApi();

  const [expanded, setExpanded] = useState(defaultExpanded);
  const [project, setProject] = useState<FoldProject | null>(null);
  const [stats, setStats] = useState<FoldProjectStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [reindexing, setReindexing] = useState(false);
  const [fullReindexOpen, setFullReindexOpen] = useState(false);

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
        api.getWorkspaceProject(workspaceId),
        api.getWorkspaceStats(workspaceId).catch(() => null),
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
    }
  }, [expanded, isAttached, loadProjectData]);

  useVisiblePolling(() => {
    void loadProjectData(true);
  }, expanded && isAttached, 5000);

  const handleReindex = async () => {
    setReindexing(true);
    try {
      const result = await api.reindexWorkspace(workspaceId, true, true);
      toast.success(result.message || "Full reindex queued.");
      setFullReindexOpen(false);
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
      const result = await api.searchWorkspace(workspaceId, searchQuery.trim());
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
      const result = await api.listWorkspaceMemories(workspaceId, 20);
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
      <ExpandingBody open={expanded}>
        <div className="px-3 pb-3 space-y-3">
          {!isAttached ? (
            <FoldIndexPrompt workspaceId={workspaceId} workspaceName={workspaceName} onIndexed={onIndexed} />
          ) : loading && !project ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground py-1">
              <Loader2 className="h-3 w-3 animate-spin" />
              Loading...
            </div>
          ) : (
            <>
              {/* Index summary and actions */}
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                {project && (
                  <Link
                    to={`/admin/fold?project=${encodeURIComponent(project.id)}`}
                    className="font-medium text-primary hover:underline"
                  >
                    {project.name}
                  </Link>
                )}
                {stats && (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-muted-foreground">
                    <span>
                      <span className="font-medium text-foreground">{stats.total_memories.toLocaleString()}</span>
                      {" "}memories
                    </span>
                  </div>
                )}
                <div className="ml-auto flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setFullReindexOpen(true)}
                    disabled={reindexing}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-xl text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer disabled:opacity-50"
                    title="Full re-index"
                  >
                    <RefreshCw className={`h-3 w-3 ${reindexing ? "animate-spin" : ""}`} />
                    Reindex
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
                    className="w-full h-8 pl-7 pr-8 text-xs rounded-xl border border-border bg-background focus:outline-none focus:ring-1 focus:ring-ring"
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
      </ExpandingBody>
      <FullReindexDialog
        open={fullReindexOpen}
        onOpenChange={setFullReindexOpen}
        memoryCount={stats?.total_memories}
        busy={reindexing}
        onConfirm={handleReindex}
      />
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

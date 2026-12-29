import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { FileText, Loader2, X } from "lucide-react";
import { QuietScroller } from "@/components/QuietScroller";
import FileViewer from "@/components/workspace/FileViewer";
import { GatewayContext } from "@/gateway/store";
import { inferMimeType } from "@/lib/file-mime";
import {
  fetchSkillNotes,
  listSkillFiles,
  readSkillFile,
  type SkillFileEntry,
  type SkillFileScope,
  type SkillNoteSource,
} from "@/monitors/hooks";
import { skillCategory, type SkillCategory, type SkillEntry } from "@/monitors/skills";
import SkillNotesSection from "@/components/skills/SkillNotesSection";

const CATEGORY_LABEL: Record<SkillCategory, string> = {
  system: "System",
  custom: "Custom",
};

export type SkillPreviewItem =
  | SkillEntry
  | {
      name: string;
      emoji?: string;
      category: SkillCategory;
    };

/**
 * Read-only preview for a single skill: lists every file in the skill's
 * directory (via skills.files) on the left and renders the selected file with
 * the shared FileViewer on the right. SKILL.md is selected by default. Skill
 * dirs are not workspaces, so this talks to the skills.files RPC rather than
 * the workspace/jobs file APIs.
 *
 * The skill's notes (skills.notes) sit above the file, not among the files:
 * they are what agents corrected about the skill rather than part of it, and
 * they are attached to every load, so a reader should meet them before the
 * body they override.
 */
export default function SkillPreviewModal({
  skill,
  scope,
  onClose,
}: {
  skill: SkillPreviewItem | null;
  scope: SkillFileScope;
  onClose: () => void;
}) {
  const gw = useContext(GatewayContext);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const titleId = useId();

  const [files, setFiles] = useState<SkillFileEntry[]>([]);
  const [selectedPath, setSelectedPath] = useState<string>("");
  const [content, setContent] = useState<string>("");
  const [listLoading, setListLoading] = useState(false);
  const [fileLoading, setFileLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [noteSources, setNoteSources] = useState<SkillNoteSource[]>([]);
  const [noteAgentId, setNoteAgentId] = useState<string | undefined>(undefined);
  const [notesLoading, setNotesLoading] = useState(false);
  const [notesError, setNotesError] = useState<string | null>(null);

  const open = Boolean(skill);
  const skillName = skill?.name ?? "";
  const scopeKind = scope.kind;
  const projectId = scope.kind === "project" ? scope.projectId : undefined;
  const library = scope.kind === "project" ? scope.library : undefined;
  const workspaceDir =
    scope.kind === "workspace" ? scope.workspaceDir : undefined;
  const agentId = scope.kind === "workspace" ? scope.agentId : undefined;
  const stableScope = useMemo<SkillFileScope>(() => {
    if (scopeKind === "project" && projectId) {
      return { kind: "project", projectId, library };
    }
    if (scopeKind === "workspace") {
      return { kind: "workspace", workspaceDir, agentId };
    }
    return { kind: "global" };
  }, [agentId, library, projectId, scopeKind, workspaceDir]);

  // Load the file listing whenever the previewed skill changes.
  useEffect(() => {
    if (!open || !skillName) return;
    let cancelled = false;
    setListLoading(true);
    setListError(null);
    setFiles([]);
    setSelectedPath("");
    setContent("");
    listSkillFiles(gw, skillName, stableScope)
      .then((list) => {
        if (cancelled) return;
        const ordered = [...list].sort((left, right) => {
          if (left.path === "SKILL.md") return -1;
          if (right.path === "SKILL.md") return 1;
          return left.path.localeCompare(right.path);
        });
        setFiles(ordered);
        const initial = ordered[0];
        setSelectedPath(initial?.path ?? "");
      })
      .catch((err) => {
        if (!cancelled) setListError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setListLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, skillName, stableScope, gw]);

  // Load the skill's notes alongside the file listing.
  useEffect(() => {
    if (!open || !skillName) return;
    let cancelled = false;
    setNotesLoading(true);
    setNotesError(null);
    setNoteSources([]);
    setNoteAgentId(undefined);
    fetchSkillNotes(gw, skillName, stableScope)
      .then((notes) => {
        if (cancelled) return;
        setNoteSources(notes.sources);
        setNoteAgentId(notes.agentId);
      })
      .catch((err) => {
        if (!cancelled) setNotesError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setNotesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, skillName, stableScope, gw]);

  // Load the selected file's content.
  useEffect(() => {
    if (!open || !skillName || !selectedPath) return;
    let cancelled = false;
    setFileLoading(true);
    setFileError(null);
    setContent("");
    readSkillFile(gw, skillName, selectedPath, stableScope)
      .then((res) => {
        if (!cancelled) setContent(res.content);
      })
      .catch((err) => {
        if (!cancelled) setFileError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setFileLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, skillName, selectedPath, stableScope, gw]);

  // Escape closes; lock body scroll while open.
  useEffect(() => {
    if (!open) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const focusFrame = window.requestAnimationFrame(() => {
      closeButtonRef.current?.focus();
    });
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const focusable = dialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", handler);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", handler);
      previousFocusRef.current?.focus();
      previousFocusRef.current = null;
    };
  }, [open, onClose]);

  const mimeType = useMemo(() => inferMimeType(selectedPath), [selectedPath]);
  const category = skill
    ? "category" in skill
      ? skill.category
      : skillCategory(skill)
    : null;

  const handleClose = useCallback(() => onClose(), [onClose]);

  if (!open || !skill) return null;

  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="fixed inset-0 z-[200] flex flex-col bg-background animate-in fade-in duration-150"
    >
      {/* Header */}
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border bg-card px-3 sm:px-4">
        {skill.emoji && <span className="text-base">{skill.emoji}</span>}
        <span id={titleId} className="truncate text-sm font-medium text-foreground">
          {skill.name}
        </span>
        {category && (
          <span className="text-xs px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-medium">
            {CATEGORY_LABEL[category]}
          </span>
        )}
        <div className="flex-1" />
        <button
          ref={closeButtonRef}
          type="button"
          onClick={handleClose}
          className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground sm:h-9 sm:w-9"
          title="Close (Esc)"
          aria-label="Close skill preview"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Body: file list + viewer */}
      <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
        {/* File list */}
        <QuietScroller
          frameClassName="max-h-36 w-full shrink-0 border-b border-border bg-card/40 sm:max-h-none sm:w-64 sm:border-b-0 sm:border-r"
          className="overflow-y-auto"
        >
          {listLoading && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground p-4">
              <Loader2 className="w-4 h-4 animate-spin" />
              Loading files...
            </div>
          )}
          {listError && (
            <div className="text-sm text-destructive p-4">{listError}</div>
          )}
          {!listLoading && !listError && files.length === 0 && (
            <div className="text-sm text-muted-foreground p-4">No files found.</div>
          )}
          <div className="py-1">
            {files.map((f) => (
              <button
                type="button"
                key={f.path}
                onClick={() => setSelectedPath(f.path)}
                className={`flex min-h-11 w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-xs transition-colors sm:min-h-0 sm:py-1.5 ${
                  f.path === selectedPath
                    ? "bg-primary/10 text-foreground font-medium"
                    : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                }`}
                title={f.path}
              >
                <FileText className="w-3.5 h-3.5 shrink-0 opacity-70" />
                <span className="truncate">{f.path}</span>
              </button>
            ))}
          </div>
        </QuietScroller>

        {/* Notes, then the viewer */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <SkillNotesSection
            sources={noteSources}
            agentId={noteAgentId}
            loading={notesLoading}
            error={notesError}
          />
          <div className="flex-1 min-w-0 overflow-y-auto">
            {fileLoading && (
              <div className="flex items-center gap-2 text-sm text-muted-foreground p-6">
                <Loader2 className="w-4 h-4 animate-spin" />
                Loading...
              </div>
            )}
            {fileError && <div className="text-sm text-destructive p-6">{fileError}</div>}
            {!fileLoading && !fileError && selectedPath && (
              <FileViewer
                content={content}
                mimeType={mimeType}
                fileName={selectedPath}
                wideMode
                className="h-full"
              />
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

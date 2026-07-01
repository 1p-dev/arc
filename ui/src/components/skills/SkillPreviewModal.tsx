import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { FileText, Loader2, X } from "lucide-react";
import FileViewer from "@/components/workspace/FileViewer";
import { GatewayContext } from "@/gateway/store";
import { inferMimeType } from "@/lib/file-mime";
import {
  listSkillFiles,
  readSkillFile,
  type SkillFileEntry,
} from "@/monitors/hooks";
import { skillCategory, type SkillCategory, type SkillEntry } from "@/monitors/skills";

const CATEGORY_LABEL: Record<SkillCategory, string> = {
  system: "System",
  custom: "Custom",
};

/**
 * Read-only preview for a single skill: lists every file in the skill's
 * directory (via skills.files) on the left and renders the selected file with
 * the shared FileViewer on the right. SKILL.md is selected by default. Skill
 * dirs are not workspaces, so this talks to the skills.files RPC rather than
 * the workspace/jobs file APIs.
 */
export default function SkillPreviewModal({
  skill,
  workspaceDir,
  agentId,
  onClose,
}: {
  skill: SkillEntry | null;
  workspaceDir: string;
  /** When set (agent skills tab), the server resolves this agent's workspace so
   *  per-agent pack skills preview correctly. Takes lower precedence than a
   *  non-empty workspaceDir. */
  agentId?: string;
  onClose: () => void;
}) {
  const gw = useContext(GatewayContext);

  const [files, setFiles] = useState<SkillFileEntry[]>([]);
  const [selectedPath, setSelectedPath] = useState<string>("");
  const [content, setContent] = useState<string>("");
  const [listLoading, setListLoading] = useState(false);
  const [fileLoading, setFileLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);

  const open = Boolean(skill);
  const skillName = skill?.name ?? "";

  // Load the file listing whenever the previewed skill changes.
  useEffect(() => {
    if (!open || !skillName) return;
    let cancelled = false;
    setListLoading(true);
    setListError(null);
    setFiles([]);
    setSelectedPath("");
    setContent("");
    listSkillFiles(gw, skillName, workspaceDir, agentId)
      .then((list) => {
        if (cancelled) return;
        setFiles(list);
        const initial = list.find((f) => f.path === "SKILL.md") ?? list[0];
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
  }, [open, skillName, workspaceDir, agentId, gw]);

  // Load the selected file's content.
  useEffect(() => {
    if (!open || !skillName || !selectedPath) return;
    let cancelled = false;
    setFileLoading(true);
    setFileError(null);
    setContent("");
    readSkillFile(gw, skillName, selectedPath, workspaceDir, agentId)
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
  }, [open, skillName, selectedPath, workspaceDir, agentId, gw]);

  // Escape closes; lock body scroll while open.
  useEffect(() => {
    if (!open) return;
    document.body.style.overflow = "hidden";
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handler);
    return () => {
      document.body.style.overflow = "";
      window.removeEventListener("keydown", handler);
    };
  }, [open, onClose]);

  const mimeType = useMemo(() => inferMimeType(selectedPath), [selectedPath]);
  const category = skill ? skillCategory(skill) : null;

  const handleClose = useCallback(() => onClose(), [onClose]);

  if (!open || !skill) return null;

  return createPortal(
    <div className="fixed inset-0 z-[200] flex flex-col bg-background animate-in fade-in duration-150">
      {/* Header */}
      <div className="shrink-0 h-12 border-b border-border bg-card flex items-center gap-2 px-4">
        {skill.emoji && <span className="text-base">{skill.emoji}</span>}
        <span className="text-sm font-medium text-foreground truncate">{skill.name}</span>
        {category && (
          <span className="text-xs px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-medium">
            {CATEGORY_LABEL[category]}
          </span>
        )}
        <div className="flex-1" />
        <button
          onClick={handleClose}
          className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
          title="Close (Esc)"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Body: file list + viewer */}
      <div className="flex-1 flex min-h-0">
        {/* File list */}
        <div className="w-64 shrink-0 border-r border-border bg-card/40 overflow-y-auto">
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
                key={f.path}
                onClick={() => setSelectedPath(f.path)}
                className={`flex items-center gap-2 w-full px-3 py-1.5 text-left text-xs transition-colors ${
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
        </div>

        {/* Viewer */}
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
    </div>,
    document.body,
  );
}

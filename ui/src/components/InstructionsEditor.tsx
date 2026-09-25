import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, FileText, Loader2, Pencil } from "lucide-react";
import { toast } from "sonner";
import { FullscreenMdEditor } from "@/components/FullscreenMdEditor";
import { useGateway } from "@/gateway/hooks";

/**
 * Editor for one persistent instruction file (`ALL-AGENTS.md` or a project's
 * `PROJECT-AGENTS.md`). Reads and writes go through the guarded runtime
 * service, never a raw workspace path, and a save carries the revision the
 * edit was based on so a concurrent write is reported rather than lost.
 */

export type InstructionsScope =
  | { scope: "site" }
  | { scope: "project"; projectId: string };

type InstructionFilePayload = {
  scope: string;
  projectId: string | null;
  fileName: string;
  filePath: string;
  exists: boolean;
  content: string;
  bytes: number;
  revision: string | null;
  maxBytes: number;
  /** How much of the file a prompt carries. */
  promptMaxChars?: number;
  /**
   * Set when the file on disk is longer than a prompt carries (written by an
   * agent or a shell, around this editor): what every prompt leaves out (#859).
   */
  promptWarning?: string | null;
};


export default function InstructionsEditor({
  target,
  description,
  surfaceLabel,
}: {
  target: InstructionsScope;
  /** One sentence explaining the blast radius of this scope. */
  description: string;
  surfaceLabel: string;
}) {
  const gateway = useGateway();
  const [file, setFile] = useState<InstructionFilePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Callers pass `target` as an inline object literal, so memoise on its
  // primitive parts. Keying off the object identity would rebuild `params` on
  // every render and re-fire the load effect in a loop.
  const scope = target.scope;
  const projectId = target.scope === "project" ? target.projectId : null;
  const targetKey = projectId ? `project:${projectId}` : "site";
  const params = useMemo<Record<string, unknown>>(
    () => (scope === "site" ? { scope } : { scope, projectId }),
    [scope, projectId],
  );
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const response = await gateway.request("instructions.get", params);
      if (!response.ok) {
        throw new Error(
          (response.error as { message?: string } | undefined)?.message ??
            "Failed to load instructions.",
        );
      }
      setFile(response.payload as InstructionFilePayload);
    } catch (error) {
      setFile(null);
      setLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [gateway, params]);

  useEffect(() => {
    void load();
  }, [load]);

  // Unsaved-change protection: a reload or tab close while the editor is open
  // would drop the draft silently.
  useEffect(() => {
    if (!editing) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [editing]);

  const startEditing = () => {
    setDraft(file?.content ?? "");
    setSaveError(null);
    setEditing(true);
  };

  const handleCancel = useCallback(() => {
    const changed = draftRef.current !== (file?.content ?? "");
    if (
      changed &&
      !window.confirm("Discard your unsaved changes to this file?")
    ) {
      return;
    }
    setEditing(false);
    setDraft("");
    setSaveError(null);
  }, [file?.content]);

  const handleSave = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      const response = await gateway.request("instructions.set", {
        ...params,
        content: draft,
        expectedRevision: file?.revision ?? null,
      });
      if (!response.ok) {
        throw new Error(
          (response.error as { message?: string } | undefined)?.message ??
            "Failed to save instructions.",
        );
      }
      setFile(response.payload as InstructionFilePayload);
      setEditing(false);
      setDraft("");
      toast.success("Instructions saved. They apply from each agent's next turn.");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setSaveError(
        message.includes("instruction_file_revision_conflict")
          ? "This file changed elsewhere since you opened it. Cancel, reload the page, and reapply your edit."
          : message.includes("instruction_file_too_large")
            ? // The runtime's own sentence: the size, the limit and how much to cut.
              message.replace(/^.*instruction_file_too_large:\s*/, "")
            : message,
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4" data-assist-surface={surfaceLabel}>
      <div className="rounded-lg border-l-4 border-l-amber-400 border border-border bg-card p-4">
        <div className="flex items-start gap-2">
          <AlertTriangle
            aria-hidden="true"
            className="mt-0.5 h-4 w-4 shrink-0 text-[hsl(var(--status-warn))]"
          />
          <div className="space-y-1 text-sm">
            <p className="text-foreground">{description}</p>
            <p className="text-muted-foreground">
              Keep them short: every line adds recurring prompt tokens to every
              turn in this scope.
            </p>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <FileText aria-hidden="true" className="h-4 w-4 text-muted-foreground" />
        <span className="text-sm font-medium">{file?.fileName ?? "…"}</span>
        {file ? (
          <code className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground break-all">
            {file.filePath}
          </code>
        ) : null}
        {file && !file.exists ? (
          <span className="text-xs text-muted-foreground">
            Not created yet
          </span>
        ) : null}
        <button
          type="button"
          onClick={startEditing}
          disabled={loading || !file}
          className="ml-auto flex min-h-11 items-center gap-1.5 px-2 text-xs text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50 sm:min-h-8"
        >
          <Pencil aria-hidden="true" className="h-4 w-4" /> Edit
        </button>
      </div>

      {file?.promptWarning ? (
        <div
          role="alert"
          data-instruction-cut-warning="true"
          className="flex items-start gap-2 rounded-lg border border-l-4 border-border border-l-amber-400 bg-card p-4 text-sm"
        >
          <AlertTriangle
            aria-hidden="true"
            className="mt-0.5 h-4 w-4 shrink-0 text-[hsl(var(--status-warn))]"
          />
          <div className="space-y-1">
            <p className="text-foreground">{file.promptWarning}</p>
            <p className="text-muted-foreground">
              Shorten it so every agent reads all of it. A save over the
              limit is refused until it fits.
            </p>
          </div>
        </div>
      ) : null}

      {loading ? (
        <div
          role="status"
          className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground"
        >
          <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
          Loading instructions…
        </div>
      ) : loadError ? (
        <div className="py-8 text-center text-sm text-destructive">
          {loadError}
        </div>
      ) : file?.exists && file.content.trim() ? (
        <pre className="overflow-x-auto whitespace-pre-wrap rounded-lg border border-border bg-card p-4 text-sm leading-relaxed text-foreground">
          {file.content}
        </pre>
      ) : (
        <div className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
          No instructions yet. Saving here creates the file.
        </div>
      )}

      {editing && file ? (
        <FullscreenMdEditor
          key={targetKey}
          fileName={file.fileName}
          value={draft}
          onChange={setDraft}
          onSave={handleSave}
          onCancel={handleCancel}
          saving={saving}
          saveError={saveError}
        />
      ) : null}
    </div>
  );
}

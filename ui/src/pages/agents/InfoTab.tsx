import { AlertTriangle, Pencil } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { FullscreenMdEditor } from "@/components/FullscreenMdEditor";
import { Notice, NoticeText } from "@/components/ui/notice";
import { Button } from "@/components/ui/button";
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
import { useOperatorIdentity } from "@/contexts/OperatorIdentityContext";
import { useJobsApi } from "@/gateway/jobsApi";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { INFO_FILES, type InfoFileKey } from "./agent-page-subtabs";
import { ContactCardsLine, InfoFilePane } from "./InfoFilePane";

// ---------------------------------------------------------------------------
// Info tab (file tabs + editor) -- uses workspace.files.* directly
// ---------------------------------------------------------------------------

/**
 * What the empty state of each file says: what the file is for, in the agent's
 * own name, so a person who has never opened it knows what writing it does.
 */
const EMPTY_FILE_TEXT: Record<InfoFileKey, (agentName: string) => string> = {
  "ROLE.md": (agentName) => `No role yet. A role tells ${agentName} who it is and what it is for.`,
  "AGENTS.md": (agentName) => `No instructions yet. Instructions tell ${agentName} how to work, and it reads them every turn.`,
};

/**
 * Info's instruction files. The page draws their submenu and reads the file
 * from the URL; this shows the one named, with its Edit and the link to the
 * operator's own card. A file that does not exist yet can be written here: the
 * empty state says what the file is for and offers Write it, and saving
 * creates it.
 */
export function InfoTab({ workspaceId, agentName, showOperatorNotesLink = true, activeFile, agentContactId }: {
  workspaceId: string | undefined;
  /** What the agent is called, for the empty state's sentence. */
  agentName: string;
  showOperatorNotesLink?: boolean;
  activeFile: InfoFileKey;
  /** The agent's own contact card, where its name, picture and emoji are kept. */
  agentContactId?: string;
}) {
  const api = useJobsApi();
  const operator = useOperatorIdentity();
  const activeTab = activeFile;
  const [fileContents, setFileContents] = useState<Record<string, string | null>>({});
  // The runtime's word on a file every prompt cuts (#859), per tab.
  const [fileWarnings, setFileWarnings] = useState<Record<string, string | undefined>>({});
  const [loadingFiles, setLoadingFiles] = useState(true);
  const showLoader = useDelayedTrue(loadingFiles, LOADER_DELAY_MS);
  const [editing, setEditing] = useState(false);
  // True while the editor holds a file that did not exist when it opened: the
  // save creates it, and never writes over one that has appeared since.
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [editWarning, setEditWarning] = useState(false);

  // Load all tab files via workspace.files.download
  useEffect(() => {
    if (!workspaceId) { setLoadingFiles(false); return; }
    let cancelled = false;
    setLoadingFiles(true);

    Promise.all(
      INFO_FILES.map(async (tab) => {
        try {
          const result = await api.downloadNamedWorkspaceFile(workspaceId, tab.key);
          const bytes = Uint8Array.from(atob(result.contentBase64), (c) => c.charCodeAt(0));
          const text = new TextDecoder().decode(bytes);
          return [tab.key, text, result.warning] as const;
        } catch {
          return [tab.key, null, undefined] as const;
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      setFileContents(Object.fromEntries(entries.map(([key, text]) => [key, text])));
      setFileWarnings(Object.fromEntries(entries.map(([key, , warning]) => [key, warning])));
      setLoadingFiles(false);
    });

    return () => { cancelled = true; };
  }, [workspaceId, api]);

  const activeContent = fileContents[activeTab];
  const fileMissing = activeContent === null || activeContent === undefined;

  const activeTabDef = INFO_FILES.find((t) => t.key === activeTab);

  const handleEdit = () => {
    // A file that is not there has nothing to break, so it asks no care of the writer.
    if (!fileMissing && activeTabDef && !activeTabDef.safeEdit) {
      setEditWarning(true);
      return;
    }
    startEditing();
  };

  const startEditing = () => {
    setEditWarning(false);
    setCreating(fileMissing);
    setDraft(activeContent ?? "");
    setEditing(true);
    setSaveError(null);
  };

  const handleCancel = useCallback(() => {
    setEditing(false);
    setCreating(false);
    setDraft("");
    setSaveError(null);
  }, []);

  const handleSave = async () => {
    if (!workspaceId) return;
    if (creating && draft.trim() === "") {
      setSaveError("Write something first, or cancel.");
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const contentBase64 = btoa(unescape(encodeURIComponent(draft)));
      // A file over the always-on limit is refused with what to cut; the
      // throw below keeps the editor open with the operator's text in it.
      // A new file is created and never written over (`overwrite` off): the
      // page could not read it, or an agent wrote it while the editor was open.
      await api.uploadNamedWorkspaceFile(workspaceId, activeTab, contentBase64, !creating);
      setFileContents((prev) => ({ ...prev, [activeTab]: draft }));
      // Saved within the limit, so nothing the prompt carries is cut any more.
      setFileWarnings((prev) => ({ ...prev, [activeTab]: undefined }));
      setEditing(false);
      setCreating(false);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  // Switching file from the submenu closes an open editor and its error.
  useEffect(() => {
    setEditing(false);
    setCreating(false);
    setDraft("");
    setSaveError(null);
  }, [activeTab]);

  return (
    <div>
      {/* The file's toolbar: one line on where the rest lives, and Edit. */}
      <div className="mb-4 flex min-h-8 flex-wrap items-center gap-3">
        <ContactCardsLine agentContactId={agentContactId} operatorCardPath={showOperatorNotesLink ? operator.cardPath : null} />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={handleEdit}
          disabled={loadingFiles || !workspaceId}
          className="ml-auto h-8 gap-1.5 text-xs text-muted-foreground"
        >
          <Pencil className="h-3.5 w-3.5" /> Edit
        </Button>
      </div>

      {fileWarnings[activeTab] ? (
        <Notice
          tone="warning"
          accent
          role="alert"
          data-instruction-cut-warning="true"
          className="mb-4"
        >
          <AlertTriangle aria-hidden="true" />
          <NoticeText>{fileWarnings[activeTab]}</NoticeText>
          <NoticeText className="text-muted-foreground">Shorten it so the agent reads all of it.</NoticeText>
        </Notice>
      ) : null}

      <InfoFilePane
        file={fileContents[activeTab] !== undefined
          ? { name: activeTab, missing: fileContents[activeTab] === null, content: fileContents[activeTab] ?? undefined }
          : undefined}
        loading={loadingFiles}
        showLoader={showLoader}
        emptyText={EMPTY_FILE_TEXT[activeTab](agentName)}
        onWrite={workspaceId ? handleEdit : undefined}
      />

      <AlertDialog open={editWarning} onOpenChange={setEditWarning}>
        <AlertDialogContent className="max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2 text-base">
              <AlertTriangle className="w-5 h-5 text-[hsl(var(--status-warn))]" aria-hidden="true" />
              Edit with care
            </AlertDialogTitle>
            <AlertDialogDescription>
              This file controls how the agent operates. Incorrect changes may break its behaviour. Only edit if you know what you are doing.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="h-8 text-xs">Cancel</AlertDialogCancel>
            <AlertDialogAction className="h-8 text-xs" onClick={startEditing}>Edit anyway</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {editing && (
        <FullscreenMdEditor
          fileName={activeTab}
          value={draft}
          onChange={setDraft}
          onSave={handleSave}
          onCancel={handleCancel}
          saving={saving}
          saveError={saveError}
        />
      )}
    </div>
  );
}

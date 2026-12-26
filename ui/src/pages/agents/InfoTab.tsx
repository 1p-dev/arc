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
import { base64ToBytes, decodeTextLossy, encodeTextFile, readTextBytes, type TextFileFormat } from "@/lib/file-mime";
import { restoreLineEnds, withLf } from "@/lib/line-ends";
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

/** A file as it is on disk: its text with its own line ends, and how its bytes were written. */
interface WrittenFile {
  text: string;
  format: TextFileFormat;
}

/** What a file written here for the first time starts from. */
const NEW_FILE: WrittenFile = { text: "", format: { encoding: "utf-8", bom: false, crlf: false } };

/**
 * A downloaded file as this page shows and edits it, in LF, and as it was written. `written` is null when the file is
 * not plain UTF-8 text (a NUL near its start counts): saving back what is shown could lose what was not read, so the
 * page offers no edit.
 */
function readInfoFile(contentBase64: string): { text: string; written: WrittenFile | null } {
  const bytes = base64ToBytes(contentBase64);
  const read = readTextBytes(bytes);
  // Agents read these files as UTF-8, so UTF-16, which the file tab can edit, is refused here too.
  return read?.format.encoding === "utf-8"
    ? { text: withLf(read.text), written: read }
    : { text: decodeTextLossy(bytes), written: null };
}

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
  // Each file as it was written, so a save keeps what was not edited; null for one that is not UTF-8 and cannot be edited.
  const [writtenFiles, setWrittenFiles] = useState<Record<string, WrittenFile | null | undefined>>({});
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
          const { text, written } = readInfoFile(result.contentBase64);
          return [tab.key, text, result.warning, written] as const;
        } catch {
          return [tab.key, null, undefined, undefined] as const;
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      setFileContents(Object.fromEntries(entries.map(([key, text]) => [key, text])));
      setFileWarnings(Object.fromEntries(entries.map(([key, , warning]) => [key, warning])));
      setWrittenFiles(Object.fromEntries(entries.map(([key, , , written]) => [key, written])));
      setLoadingFiles(false);
    });

    return () => { cancelled = true; };
  }, [workspaceId, api]);

  const activeContent = fileContents[activeTab];
  const fileMissing = activeContent === null || activeContent === undefined;
  const notUtf8 = writtenFiles[activeTab] === null;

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
      const before = writtenFiles[activeTab] ?? NEW_FILE;
      const written = { ...before, text: restoreLineEnds(before.text, draft) };
      const contentBase64 = encodeTextFile(written.text, written.format);
      // A file over the always-on limit is refused with what to cut; the
      // throw below keeps the editor open with the operator's text in it.
      // A new file is created and never written over (`overwrite` off): the
      // page could not read it, or an agent wrote it while the editor was open.
      await api.uploadNamedWorkspaceFile(workspaceId, activeTab, contentBase64, !creating);
      setFileContents((prev) => ({ ...prev, [activeTab]: draft }));
      // Saved within the limit, so nothing the prompt carries is cut any more.
      setFileWarnings((prev) => ({ ...prev, [activeTab]: undefined }));
      setWrittenFiles((prev) => ({ ...prev, [activeTab]: written }));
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
          disabled={loadingFiles || !workspaceId || notUtf8}
          className="ml-auto h-8 gap-1.5 text-xs text-muted-foreground"
        >
          <Pencil className="h-3.5 w-3.5" /> Edit
        </Button>
      </div>

      {notUtf8 ? (
        <Notice tone="warning" accent role="alert" data-file-not-utf8="true" className="mb-4">
          <AlertTriangle aria-hidden="true" />
          <NoticeText>
            {activeTab} is not plain UTF-8 text, so it cannot be edited here: saving it would replace what could not be read,
            everywhere in the file. The file has not been changed.
          </NoticeText>
          <NoticeText className="text-muted-foreground">
            Convert it to UTF-8 first, with an editor that can save as UTF-8 or a command such as iconv, then reload this page.
          </NoticeText>
        </Notice>
      ) : null}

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

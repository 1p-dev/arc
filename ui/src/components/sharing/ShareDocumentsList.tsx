/**
 * The files a share holds, and the chat's file tabs that could join it.
 *
 * Only the chat's own tabs are offered, by tab id, never a typed path (the
 * runtime resolves the tab): a file tab's file, and the file open in a Files
 * tab (`shareableTabFile`). A document already in the share is
 * listed by its filename even when its tab is closed. Filenames are unique in a
 * share (D4 as amended): a tab whose basename, NFC and case folded, matches a
 * document in the share or another tab already turned on cannot be turned on.
 * That check is a convenience; the runtime refuses `name_taken` all the same,
 * and the page says so in words.
 */

import { Switch } from "@/components/ui/switch";
import { usePanels } from "@/components/panels/usePanels";
import type { PanelTab } from "@/components/panels/types";
import { shareFilenameOf, shareNameKey } from "@/lib/sharing-vocabulary";
import { PeerText } from "./PeerText";
import { shareableTabFile } from "./file-tab-match";
import type { ShareDocumentView, ShareView } from "./share-types";

type Candidate = { tabId: string; filename: string; directory: string; nameKey: string };

function candidatesOf(tabs: readonly PanelTab[], documents: readonly ShareDocumentView[]): Candidate[] {
  const out: Candidate[] = [];
  for (const tab of tabs) {
    const file = shareableTabFile(tab);
    if (!file) continue;
    const { workspaceId, path } = file;
    // A tab that shows a document's own copy is that document's row.
    if (documents.some((doc) => doc.local?.workspaceId === workspaceId && doc.local.path === path)) continue;
    const filename = shareFilenameOf(path);
    const cut = path.lastIndexOf("/");
    out.push({ tabId: tab.id, filename, directory: cut > 0 ? path.slice(0, cut + 1) : "", nameKey: shareNameKey(filename) });
  }
  return out;
}

function Row({
  filename,
  directory,
  checked,
  disabled,
  onChange,
  note,
  rowKey,
}: {
  filename: string;
  directory: string;
  checked: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
  note?: string;
  rowKey: string;
}) {
  return (
    <li data-share-document={rowKey} className="flex min-w-0 items-center gap-3 py-2">
      <div className="min-w-0 flex-1">
        <p className="min-w-0 text-sm">
          <PeerText value={filename} className="font-medium text-foreground" />
        </p>
        {directory ? (
          <p className="truncate text-xs text-muted-foreground" title={directory} translate="no">
            {directory}
          </p>
        ) : null}
        {note ? <p className="text-xs text-muted-foreground">{note}</p> : null}
      </div>
      <Switch aria-label={`Share ${filename}`} checked={checked} disabled={disabled} onCheckedChange={onChange} />
    </li>
  );
}

export function ShareDocumentsList({
  sessionKey,
  share,
  staged,
  busy = false,
  onStage,
  onAddTab,
  onToggleDocument,
}: {
  sessionKey: string;
  /** Null for a draft: the tabs stage for Make link. */
  share: ShareView | null;
  staged: readonly string[];
  busy?: boolean;
  onStage?: (tabIds: string[]) => void;
  onAddTab?: (tabId: string) => void;
  onToggleDocument?: (filename: string, state: "on" | "off") => void;
}) {
  const panels = usePanels(sessionKey);
  const documents = (share?.documents ?? []).filter((doc) => doc.state !== "dropped");
  const candidates = candidatesOf(panels.state.tabs, documents);
  const heldKeys = new Set(documents.map((doc) => shareNameKey(doc.filename)));
  const stagedKeys = new Set(candidates.filter((c) => staged.includes(c.tabId)).map((c) => c.nameKey));

  if (documents.length === 0 && candidates.length === 0) {
    return (
      <p className="py-2 text-xs text-muted-foreground">
        No files yet. Agents can join and work in the chat now; open a file in a tab beside the chat to share it.
      </p>
    );
  }

  return (
    <ul data-share-documents className="min-w-0 divide-y divide-border">
      {documents.map((doc) => (
        <Row
          key={`doc:${doc.filename}`}
          rowKey={`doc:${doc.filename}`}
          filename={doc.filename}
          directory={doc.local ? doc.local.path.slice(0, Math.max(0, doc.local.path.lastIndexOf("/") + 1)) : ""}
          checked={doc.state === "on"}
          disabled={busy}
          onChange={(on) => onToggleDocument?.(doc.filename, on ? "on" : "off")}
        />
      ))}
      {candidates.map((candidate) => {
        const on = staged.includes(candidate.tabId);
        const taken = !on && (heldKeys.has(candidate.nameKey) || stagedKeys.has(candidate.nameKey));
        return (
          <Row
            key={`tab:${candidate.tabId}`}
            rowKey={`tab:${candidate.tabId}`}
            filename={candidate.filename}
            directory={candidate.directory}
            checked={on}
            disabled={busy || taken}
            note={taken ? `A file named ${candidate.filename} is already in this share` : undefined}
            onChange={(next) => {
              if (share) {
                if (next) onAddTab?.(candidate.tabId);
                return;
              }
              onStage?.(next ? [...staged, candidate.tabId] : staged.filter((id) => id !== candidate.tabId));
            }}
          />
        );
      })}
    </ul>
  );
}

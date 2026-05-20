/* eslint-disable react-refresh/only-export-components */
import { useState } from "react";
import { Cloud, FileArchive, FolderPlus, Loader2, MoreVertical, RefreshCw, Trash2, Upload } from "lucide-react";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import type { NamedWorkspace, NamedWorkspaceDetail } from "@/gateway/jobsApi";

export function providerLabel(provider: "gdrive" | "dropbox"): string {
  return provider === "gdrive" ? "Google Drive" : "Dropbox";
}

interface WorkspaceActionsMenuProps {
  workspace: NamedWorkspace | null;
  mounts: NamedWorkspaceDetail["mounts"];
  syncing: boolean;
  deleting: boolean;
  onSyncAll: () => void;
  onDelete: () => void;
  onDownloadZip?: () => void;
  onUpload?: () => void;
  onCreateFolder?: () => void;
}

export default function WorkspaceActionsMenu({
  workspace,
  mounts,
  syncing,
  deleting,
  onSyncAll,
  onDelete,
  onDownloadZip,
  onUpload,
  onCreateFolder,
}: WorkspaceActionsMenuProps) {
  const [open, setOpen] = useState(false);

  const handleSyncAll = () => {
    setOpen(false);
    onSyncAll();
  };

  const handleDelete = () => {
    setOpen(false);
    onDelete();
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex items-center px-1.5 py-1 text-muted-foreground hover:text-foreground transition-colors"
          title="Workspace actions"
        >
          <MoreVertical className="h-4 w-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-48 p-2">
        {onUpload && (
          <button
            type="button"
            onClick={() => { setOpen(false); onUpload(); }}
            className="w-full flex items-center gap-2 px-2 py-1.5 text-sm rounded-xl hover:bg-muted transition-colors text-left cursor-pointer md:hidden"
          >
            <Upload className="h-3.5 w-3.5" />
            Upload
          </button>
        )}
        {onCreateFolder && (
          <button
            type="button"
            onClick={() => { setOpen(false); onCreateFolder(); }}
            className="w-full flex items-center gap-2 px-2 py-1.5 text-sm rounded-xl hover:bg-muted transition-colors text-left cursor-pointer md:hidden"
          >
            <FolderPlus className="h-3.5 w-3.5" />
            New Folder
          </button>
        )}
        {onDownloadZip && (
          <button
            type="button"
            onClick={() => { setOpen(false); onDownloadZip(); }}
            className="w-full flex items-center gap-2 px-2 py-1.5 text-sm rounded-xl hover:bg-muted transition-colors text-left cursor-pointer"
          >
            <FileArchive className="h-3.5 w-3.5" />
            Download as zip
          </button>
        )}
        {workspace && !workspace.isDefault && (
          <>
            <div className="h-px bg-border my-1" />
            <button
              type="button"
              onClick={handleDelete}
              disabled={deleting}
              className="w-full flex items-center gap-2 px-2 py-1.5 text-sm rounded-xl hover:bg-muted transition-colors text-left cursor-pointer text-destructive disabled:opacity-50"
            >
              {deleting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
              Delete workspace
            </button>
          </>
        )}
        {mounts.length > 0 && (
          <>
            <div className="h-px bg-border my-1" />
            <div className="px-2 pt-1.5 pb-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              Connections
            </div>
            <div className="flex items-center gap-1.5 px-2 py-1 text-xs text-muted-foreground">
              <Cloud className="h-3 w-3" />
              {mounts.length} cloud folder{mounts.length !== 1 ? "s" : ""}
            </div>
            <button
              type="button"
              onClick={handleSyncAll}
              disabled={syncing}
              className="w-full flex items-center gap-2 px-2 py-1.5 text-sm rounded-xl hover:bg-muted transition-colors text-left cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
              Sync all
            </button>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
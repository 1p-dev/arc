import { useRef, useState } from "react";
import { FileArchive, FolderPlus, HardDrive, MoreVertical, Settings, Upload } from "lucide-react";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import type { WorkspaceRef } from "@/gateway/jobsApi";
import WorkspaceExplorer, { type WorkspaceExplorerHandle } from "@/components/workspace/WorkspaceExplorer";
import ManageJobWorkspacesModal from "@/components/ManageJobWorkspacesModal";

interface Props {
  jobId: string;
  workspaces: WorkspaceRef[];
  onWorkspacesChanged?: () => void;
}

function workspaceLabel(ws: WorkspaceRef, index: number): string {
  return ws.label?.trim() || `Workspace ${index + 1}`;
}

export default function JobWorkspacePanel({ jobId, workspaces, onWorkspacesChanged }: Props) {
  const explorerRef = useRef<WorkspaceExplorerHandle>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const activeWorkspace = workspaces[activeIndex] ?? workspaces[0];

  if (workspaces.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-16 text-sm text-muted-foreground gap-2">
        <p>No workspaces attached to this job.</p>
        <button
          onClick={() => setManageOpen(true)}
          className="inline-flex items-center gap-1 text-xs text-primary hover:underline cursor-pointer"
        >
          <HardDrive className="w-3 h-3" />
          Manage workspaces
        </button>
        <ManageJobWorkspacesModal
          open={manageOpen}
          onOpenChange={setManageOpen}
          jobId={jobId}
          currentWorkspaces={workspaces}
          onSaved={() => onWorkspacesChanged?.()}
        />
      </div>
    );
  }

  const headerActions = (
    <>
      {/* Aligned with the size column (w-20) */}
      <button
        type="button"
        onClick={() => explorerRef.current?.triggerUpload()}
        className="hidden md:inline-flex items-center justify-end gap-1 w-20 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer flex-shrink-0"
      >
        <Upload className="h-3.5 w-3.5" />
        Upload
      </button>
      {/* Aligned with the date column (w-28) */}
      <button
        type="button"
        onClick={() => explorerRef.current?.triggerCreateFolder()}
        className="hidden md:inline-flex items-center justify-end gap-1 w-28 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer flex-shrink-0"
      >
        <FolderPlus className="h-3.5 w-3.5" />
        New Folder
      </button>
      {/* Aligned with the 3-dot menu column (w-8) */}
      <div className="w-8 flex items-center justify-center flex-shrink-0">
        <Popover open={menuOpen} onOpenChange={setMenuOpen}>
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
            <button
              type="button"
              onClick={() => { setMenuOpen(false); explorerRef.current?.triggerUpload(); }}
              className="w-full flex items-center gap-2 px-2 py-1.5 text-sm rounded-xl hover:bg-muted transition-colors text-left cursor-pointer md:hidden"
            >
              <Upload className="h-3.5 w-3.5" />
              Upload
            </button>
            <button
              type="button"
              onClick={() => { setMenuOpen(false); explorerRef.current?.triggerCreateFolder(); }}
              className="w-full flex items-center gap-2 px-2 py-1.5 text-sm rounded-xl hover:bg-muted transition-colors text-left cursor-pointer md:hidden"
            >
              <FolderPlus className="h-3.5 w-3.5" />
              New Folder
            </button>
            <button
              type="button"
              onClick={() => { setMenuOpen(false); explorerRef.current?.downloadCurrentDirAsZip(); }}
              className="w-full flex items-center gap-2 px-2 py-1.5 text-sm rounded-xl hover:bg-muted transition-colors text-left cursor-pointer"
            >
              <FileArchive className="h-3.5 w-3.5" />
              Download as zip
            </button>
            <div className="h-px bg-border my-1" />
            <button
              type="button"
              onClick={() => { setMenuOpen(false); setManageOpen(true); }}
              className="w-full flex items-center gap-2 px-2 py-1.5 text-sm rounded-xl hover:bg-muted transition-colors text-left cursor-pointer"
            >
              <Settings className="h-3.5 w-3.5" />
              Manage workspaces
            </button>
          </PopoverContent>
        </Popover>
      </div>
    </>
  );

  return (
    <div className="space-y-3">
      {workspaces.length > 1 && (
        <div className="flex items-center gap-1">
          {workspaces.map((ws, i) => (
            <button
              key={i}
              onClick={() => setActiveIndex(i)}
              className={`px-2.5 py-1 text-xs font-medium rounded-xl transition-colors ${
                activeIndex === i
                  ? "bg-primary/10 text-primary"
                  : "text-muted-foreground hover:text-foreground hover:bg-accent"
              }`}
            >
              {workspaceLabel(ws, i)}
            </button>
          ))}
        </div>
      )}

      <WorkspaceExplorer
        ref={explorerRef}
        key={`${activeWorkspace?.workspaceId ?? activeIndex}:${activeWorkspace?.path ?? ""}`}
        namedWorkspaceId={activeWorkspace?.workspaceId}
        jobId={activeWorkspace?.workspaceId ? undefined : jobId}
        workspaces={activeWorkspace?.workspaceId ? undefined : workspaces}
        workspaceIndex={activeWorkspace?.workspaceId ? undefined : activeIndex}
        initialPath={activeWorkspace?.path}
        mode="full"
        hideToolbar
        headerActions={headerActions}
        workspaceName={workspaceLabel(activeWorkspace!, activeIndex)}
      />

      <ManageJobWorkspacesModal
        open={manageOpen}
        onOpenChange={setManageOpen}
        jobId={jobId}
        currentWorkspaces={workspaces}
        onSaved={() => onWorkspacesChanged?.()}
      />
    </div>
  );
}

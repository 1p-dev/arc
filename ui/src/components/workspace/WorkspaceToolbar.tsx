import { Plus, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";

interface WorkspaceToolbarProps {
  compact?: boolean;
  onUploadClick?: () => void;
  onCreateFolder?: () => void;
}

export default function WorkspaceToolbar({
  compact = false,
  onUploadClick,
  onCreateFolder,
}: WorkspaceToolbarProps) {
  if (compact) return null;

  // Nothing to render if neither action is available
  if (!onUploadClick && !onCreateFolder) return null;

  return (
    <div className="flex items-center justify-end gap-2">
      {onUploadClick && (
        <Button type="button" size="sm" variant="outline" onClick={onUploadClick}>
          <Upload className="h-4 w-4" />
          Upload
        </Button>
      )}
      {onCreateFolder && (
        <Button type="button" size="sm" variant="outline" onClick={onCreateFolder}>
          <Plus className="h-4 w-4" />
          New Folder
        </Button>
      )}
    </div>
  );
}

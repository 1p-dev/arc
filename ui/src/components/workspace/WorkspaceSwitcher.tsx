import type { WorkspaceRef } from "@/gateway/jobsApi";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

interface WorkspaceSwitcherProps {
  workspaces: WorkspaceRef[];
  selectedIndex: number;
  compact?: boolean;
  onChange: (index: number) => void;
}

export default function WorkspaceSwitcher({ workspaces, selectedIndex, compact = false, onChange }: WorkspaceSwitcherProps) {
  if (workspaces.length === 0) {
    return (
      <div className="h-8 rounded-md border border-border bg-background px-3 text-xs text-muted-foreground flex items-center">
        No workspace configured
      </div>
    );
  }

  const current = workspaces[selectedIndex] ?? workspaces[0];
  const currentLabel = current.label?.trim() || `Workspace ${selectedIndex + 1}`;

  if (compact) {
    return (
      <div className="h-8 rounded-md border border-border bg-background px-3 text-xs text-muted-foreground flex items-center">
        {currentLabel}
      </div>
    );
  }

  return (
    <Select value={String(selectedIndex)} onValueChange={(value) => onChange(Number(value))}>
      <SelectTrigger className="h-8 text-xs">
        <SelectValue placeholder="Select workspace">{currentLabel}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {workspaces.map((workspace, index) => (
          <SelectItem key={`${workspace.provider}:${workspace.uri}:${index}`} value={String(index)}>
            {workspace.label?.trim() || `Workspace ${index + 1}`}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

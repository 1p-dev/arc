import { Check, ChevronDown, FolderKanban, Settings } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { useProject } from "@/contexts/ProjectContext";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

export function ProjectSelector({ collapsed = false, mobile = false }: { collapsed?: boolean; mobile?: boolean }) {
  const navigate = useNavigate();
  const { enabled, projects, selectedProject, selectedProjectId, setSelectedProjectId } = useProject();
  if (!enabled) return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={cn(
            "flex items-center text-sidebar-foreground hover:bg-sidebar-accent transition-colors",
            collapsed
              ? "mx-auto h-11 w-11 justify-center rounded-full"
              : mobile
                ? "min-h-[48px] w-full gap-3 rounded-xl px-3 text-[15px] font-medium"
                : "w-full gap-2 rounded-l-full px-2.5 py-1.5 text-sm font-normal",
          )}
          title={collapsed ? selectedProject?.name ?? "Project" : undefined}
        >
          <FolderKanban className={cn("shrink-0 text-brand-icon", mobile ? "h-5 w-5" : "h-5 w-5")} />
          {!collapsed && <span className="min-w-0 flex-1 truncate text-left">{selectedProject?.name ?? "Default"}</span>}
          {!collapsed && <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side={collapsed ? "right" : "bottom"} align="start" className="min-w-56">
        {projects.map((project) => (
          <DropdownMenuItem key={project.id} onSelect={() => setSelectedProjectId(project.id)}>
            <Check className={cn("mr-2 h-4 w-4", project.id === selectedProjectId ? "opacity-100" : "opacity-0")} />
            <span className="truncate">{project.name}</span>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => navigate("/projects")}>
          <Settings className="mr-2 h-4 w-4" />
          Manage projects...
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

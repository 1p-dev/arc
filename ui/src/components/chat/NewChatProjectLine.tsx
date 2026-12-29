// Quiet line under the new-chat composer naming which project this chat will
// land in while the ribbon is lit on "All" (untouched default sidebar scope)
// and there is more than one project. Picking another project here changes
// only where this chat lands: the ribbon stays on "All", the chat list keeps
// spanning every project, and the line updates to the chosen project.
import { useState } from "react";
import { ChevronDown } from "lucide-react";

import { ProjectPickerPanel, type ProjectPickerItem } from "@/components/ProjectPicker";
import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import { ResponsivePopover } from "@/components/ui/responsive-popover";
import { cn } from "@/lib/utils";
import type { Project } from "@/monitors/projects";

export function NewChatProjectLine({
  project,
  projects,
  onSelectProject,
  className,
}: {
  project: Pick<Project, "id" | "name" | "avatar">;
  projects: ProjectPickerItem[];
  onSelectProject: (projectId: string) => void;
  className?: string;
}) {
  const [open, setOpen] = useState(false);

  // Solid `text-muted-foreground` (no opacity fade) keeps the line visually
  // quiet while staying comfortably above 4.5:1 WCAG AA contrast in both light
  // and dark themes, on desktop and phone.
  const trigger = (
    <button
      type="button"
      data-new-chat-project-line="true"
      title={project.name.length > 40 ? `New chat in ${project.name}` : undefined}
      className={cn(
        "relative inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md text-xs leading-4 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        // Expand the touch target on phones without adding vertical bloat to
        // the quiet row below the composer.
        "after:absolute after:-inset-x-2 after:-inset-y-2.5 after:content-[''] md:after:hidden",
        className,
      )}
    >
      <span className="shrink-0">New chat in</span>
      <ProjectAvatar project={project} size="sm" />
      <span className="min-w-0 truncate font-medium">{project.name}</span>
      <ChevronDown
        className={cn(
          "h-3 w-3 shrink-0 transition-transform duration-150",
          open && "rotate-180",
        )}
        aria-hidden="true"
      />
    </button>
  );

  return (
    <ResponsivePopover
      open={open}
      onOpenChange={setOpen}
      trigger={trigger}
      title="New chat project"
      description="Choose which project this new chat will belong to."
      sheetClassName="bg-popover"
      popover={{
        align: "start",
        side: "bottom",
        sideOffset: 6,
        collisionPadding: 12,
        arrow: true,
        className: "w-72 max-w-[calc(100vw-1rem)] p-0",
      }}
    >
      {(surface) => (
        <ProjectPickerPanel
          layout={surface === "sheet" ? "sheet" : "popover"}
          projects={projects}
          value={project.id}
          onChange={(nextId) => {
            if (nextId !== project.id) onSelectProject(nextId);
          }}
          onRequestClose={() => setOpen(false)}
        />
      )}
    </ResponsivePopover>
  );
}

import { useState } from "react";
import { Loader2, Pencil } from "lucide-react";

import { PicturePicker, type IconSearchResult, type PickedAvatar, type PicturePickerWords } from "@/components/projects/PicturePicker";
import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { DEFAULT_PROJECT_ID, type Project } from "@/monitors/projects";

const WORDS: PicturePickerWords = {
  searchLabel: "Search project icons",
  iconsLabel: "Project icons",
  uploadLabel: "Upload project image",
  uploadTitle: "Upload a logo or image",
  lettersTab: "Initials",
  useLetters: "Use project initials",
  cropTitle: "Adjust project image",
};

export function ProjectAvatarPicker({
  project,
  editable,
  onChange,
  onUpload,
  onSearch,
}: {
  project: Project;
  editable: boolean;
  onChange: (value: PickedAvatar) => Promise<boolean>;
  onUpload: (image: Blob) => Promise<boolean>;
  onSearch: (query: string) => Promise<IconSearchResult[]>;
}) {
  const [open, setOpen] = useState(false);
  const avatar = project.avatar ?? { kind: "default" as const };

  // Matches PageHeader's icon chip, so the project header keeps the same
  // rhythm as every other page while still showing the project's own avatar.
  const avatarClass =
    "relative flex h-[50px] w-[50px] shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/40 text-brand-icon shadow-sm";

  if (!editable) {
    return (
      <div className={avatarClass} role="img" aria-label={`Project avatar for ${project.name}`}>
        <ProjectAvatar project={project} size="chip" />
      </div>
    );
  }

  return (
    <PicturePicker
      avatar={avatar}
      words={WORDS}
      letters={<ProjectAvatar project={{ ...project, avatar: { kind: "initials" } }} size="xl" />}
      open={open}
      setOpen={setOpen}
      onChange={onChange}
      onUpload={onUpload}
      onSearch={onSearch}
    >
      {({ choices, saving, save, onOpenChange }) => (
        <Popover open={open} onOpenChange={onOpenChange}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className={cn(
                avatarClass,
                "cursor-pointer transition-colors hover:border-primary/50 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              )}
              aria-label="Change project avatar"
              disabled={saving}
            >
              {saving ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : (
                <ProjectAvatar project={project} size="chip" />
              )}
              <span className="absolute -bottom-1 -right-1 flex h-5 w-5 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-sm">
                <Pencil className="h-2.5 w-2.5" />
              </span>
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-[min(27rem,calc(100vw-2rem))] p-3">
            <div className="mb-3">
              <p className="text-sm font-medium">Project avatar</p>
              <p className="text-xs text-muted-foreground">
                Add a logo, find an icon, or generate initials.
              </p>
            </div>
            {choices}
            <div className="mt-3 border-t border-border pt-3">
              <Button
                type="button"
                variant="ghost"
                className="w-full"
                disabled={saving || avatar.kind === "default"}
                onClick={() => void save({ kind: "default" })}
              >
                {project.id === DEFAULT_PROJECT_ID
                  ? "Use Player One logo"
                  : "Use regular project icon"}
              </Button>
            </div>
          </PopoverContent>
        </Popover>
      )}
    </PicturePicker>
  );
}

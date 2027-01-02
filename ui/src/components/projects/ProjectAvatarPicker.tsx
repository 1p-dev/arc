import { Suspense, useRef, useState } from "react";
import { Pencil } from "lucide-react";

import type { IconSearchResult, PickedAvatar } from "@/components/projects/PicturePicker";
import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { cn } from "@/lib/utils";
import type { Project } from "@/monitors/projects";

const ProjectNameAndPictureDialog = lazyWithRetry(() => import("@/components/projects/PicturePicker"));

const failFalse = (ok: boolean) => { if (!ok) throw new Error("Please try again."); };

export function ProjectAvatarPicker({
  project, editable, onRename, onChange, onUpload, onSaved, onSearch,
}: {
  project: Project;
  editable: boolean;
  onRename?: (name: string) => Promise<void>;
  onChange: (value: PickedAvatar) => Promise<boolean>;
  onUpload: (image: Blob) => Promise<boolean>;
  onSaved?: () => void;
  onSearch: (query: string) => Promise<IconSearchResult[]>;
}) {
  const [dialogState, setDialogState] = useState<"unasked" | "open" | "closed">("unasked");
  const triggerRef = useRef<HTMLButtonElement>(null);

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
    <>
      <button
        ref={triggerRef}
        type="button"
        className={cn(
          avatarClass,
          "cursor-pointer transition-colors hover:border-primary/50 hover:bg-accent",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        )}
        aria-label="Change project avatar"
        onClick={() => setDialogState("open")}
      >
        <ProjectAvatar project={project} size="chip" />
        <span className="absolute -bottom-1 -right-1 flex h-5 w-5 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-sm">
          <Pencil className="h-2.5 w-2.5" />
        </span>
      </button>
      {dialogState === "unasked" ? null : (
        <Suspense fallback={null}>
          <ProjectNameAndPictureDialog
            project={project}
            open={dialogState === "open"}
            onClose={() => setDialogState("closed")}
            onSaveName={onRename}
            onSaveAvatar={(next) => onChange(next).then(failFalse)}
            onUpload={(image) => onUpload(image).then(failFalse)}
            onSaved={onSaved}
            onSearch={onSearch}
            returnFocusTo={() => triggerRef.current}
          />
        </Suspense>
      )}
    </>
  );
}

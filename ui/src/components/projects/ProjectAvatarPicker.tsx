import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ImagePlus,
  Loader2,
  Pencil,
  Search,
  X,
} from "lucide-react";

import { AvatarCropDialog } from "@/components/AvatarCropDialog";
import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import { PROJECT_ICON_OPTIONS } from "@/components/projects/project-icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import {
  DEFAULT_PROJECT_ID,
  type Project,
  type ProjectAvatar as ProjectAvatarValue,
} from "@/monitors/projects";

type IconSearchResult = { name: string; label: string };

export function ProjectAvatarPicker({
  project,
  editable,
  onChange,
  onUpload,
  onSearch,
}: {
  project: Project;
  editable: boolean;
  onChange: (value: Exclude<ProjectAvatarValue, { kind: "image" }>) => Promise<boolean>;
  onUpload: (image: Blob) => Promise<boolean>;
  onSearch: (query: string) => Promise<IconSearchResult[]>;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [searching, setSearching] = useState(false);
  const [remoteIcons, setRemoteIcons] = useState<IconSearchResult[]>([]);
  const [cropFile, setCropFile] = useState<File | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const avatar = project.avatar ?? { kind: "default" as const };

  const visibleLocalOptions = useMemo(
    () => PROJECT_ICON_OPTIONS.filter((option) => {
      if (!normalizedQuery) return true;
      return [option.label, option.name, ...option.keywords].some((candidate) =>
        candidate.toLocaleLowerCase().includes(normalizedQuery),
      );
    }),
    [normalizedQuery],
  );

  useEffect(() => {
    if (!open || (normalizedQuery.length === 1)) {
      setRemoteIcons([]);
      setSearching(false);
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      setSearching(true);
      void onSearch(normalizedQuery)
        .then((icons) => {
          if (active) setRemoteIcons(icons);
        })
        .catch(() => {
          if (active) setRemoteIcons([]);
        })
        .finally(() => {
          if (active) setSearching(false);
        });
    }, normalizedQuery ? 250 : 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [normalizedQuery, onSearch, open]);

  const saveAvatar = async (
    avatar: Exclude<ProjectAvatarValue, { kind: "image" }>,
  ) => {
    setSaving(true);
    try {
      const saved = await onChange(avatar);
      if (saved) setOpen(false);
    } finally {
      setSaving(false);
    }
  };

  // Matches PageHeader's icon chip, so the project header keeps the same
  // rhythm as every other page while still showing the project's own avatar.
  const avatarClass =
    "relative flex h-[50px] w-[50px] shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/40 text-brand-icon shadow-sm";
  const projectAvatarSize = avatar.kind === "image" || avatar.kind === "initials"
    ? "chip"
    : "chip";

  if (!editable) {
    return (
      <div className={avatarClass} role="img" aria-label={`Project avatar for ${project.name}`}>
        <ProjectAvatar project={project} size={projectAvatarSize} />
      </div>
    );
  }

  const localIconGrid = visibleLocalOptions.map((option) => {
    const value = `lucide:${option.name}`;
    const selected = avatar.kind === "icon" && avatar.value === value;
    return (
      <button
        key={value}
        type="button"
        role="option"
        aria-selected={selected}
        aria-label={option.label}
        className={cn(
          "relative flex min-w-0 cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border border-transparent px-1 py-2 text-muted-foreground hover:border-border hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          selected && "border-primary/40 bg-primary/10 text-primary",
        )}
        disabled={saving}
        onClick={() => void saveAvatar({ kind: "icon", value })}
      >
        <option.icon className="h-5 w-5" aria-hidden="true" />
        <span className="w-full truncate text-[10px] leading-tight">{option.label}</span>
        {selected ? <Check className="absolute right-1 top-1 h-3 w-3" aria-hidden="true" /> : null}
      </button>
    );
  });

  const remoteIconGrid = remoteIcons.map((icon) => {
    const selected = avatar.kind === "icon" && avatar.value === icon.name;
    const previewProject = {
      id: `preview-${icon.name}`,
      name: icon.label,
      avatar: { kind: "icon" as const, value: icon.name },
    };
    return (
      <button
        key={icon.name}
        type="button"
        role="option"
        aria-selected={selected}
        aria-label={icon.label}
        className={cn(
          "relative flex min-w-0 cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border border-transparent px-1 py-2 text-muted-foreground hover:border-border hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          selected && "border-primary/40 bg-primary/10 text-primary",
        )}
        disabled={saving}
        onClick={() => void saveAvatar({ kind: "icon", value: icon.name })}
      >
        <ProjectAvatar project={previewProject} size="md" />
        <span className="w-full truncate text-[10px] leading-tight">{icon.label}</span>
        {selected ? <Check className="absolute right-1 top-1 h-3 w-3" aria-hidden="true" /> : null}
      </button>
    );
  });

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        aria-label="Upload project image"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file?.type.startsWith("image/")) setCropFile(file);
          event.target.value = "";
        }}
      />
      <Popover
        open={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (!nextOpen) setQuery("");
        }}
      >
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
              <ProjectAvatar project={project} size={projectAvatarSize} />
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
          <Tabs defaultValue="icons">
            <TabsList className="grid w-full grid-cols-3">
              <TabsTrigger value="icons">Icons</TabsTrigger>
              <TabsTrigger value="upload">Upload</TabsTrigger>
              <TabsTrigger value="initials">Initials</TabsTrigger>
            </TabsList>
            <TabsContent value="icons" className="mt-3">
              <div className="relative mb-3">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  aria-label="Search project icons"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search thousands of icons..."
                  className={cn("h-9 pl-9", query && "pr-9")}
                />
                {query ? (
                  <button
                    type="button"
                    aria-label="Clear icon search"
                    className="absolute right-1 top-1 flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
                    onClick={() => setQuery("")}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                ) : null}
              </div>
              <div
                role="listbox"
                aria-label="Project icons"
                className="grid max-h-72 grid-cols-4 gap-1.5 overflow-y-auto pr-1 sm:grid-cols-5"
              >
                {localIconGrid}
                {remoteIconGrid}
              </div>
              {searching ? (
                <div className="flex items-center justify-center gap-2 py-4 text-xs text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Searching icons…
                </div>
              ) : localIconGrid.length === 0 && remoteIconGrid.length === 0 ? (
                <p className="py-8 text-center text-sm text-muted-foreground">No icons found.</p>
              ) : null}
            </TabsContent>
            <TabsContent value="upload" className="mt-3">
              <button
                type="button"
                className="flex min-h-40 w-full cursor-pointer flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border bg-muted/20 px-6 text-center hover:border-primary/50 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                disabled={saving}
                onClick={() => fileInputRef.current?.click()}
              >
                <ImagePlus className="h-8 w-8 text-brand-icon" />
                <span>
                  <span className="block text-sm font-medium">Upload a logo or image</span>
                  <span className="mt-1 block text-xs text-muted-foreground">
                    You can crop and position it before saving.
                  </span>
                </span>
              </button>
            </TabsContent>
            <TabsContent value="initials" className="mt-3">
              <div className="flex min-h-40 flex-col items-center justify-center gap-4 rounded-lg border border-border bg-muted/20 p-5">
                <ProjectAvatar
                  project={{ ...project, avatar: { kind: "initials" } }}
                  size="xl"
                />
                <Button
                  type="button"
                  disabled={saving || avatar.kind === "initials"}
                  onClick={() => void saveAvatar({ kind: "initials" })}
                >
                  Use project initials
                </Button>
              </div>
            </TabsContent>
          </Tabs>
          <div className="mt-3 border-t border-border pt-3">
            <Button
              type="button"
              variant="ghost"
              className="w-full"
              disabled={saving || avatar.kind === "default"}
              onClick={() => void saveAvatar({ kind: "default" })}
            >
              {project.id === DEFAULT_PROJECT_ID
                ? "Use Player One logo"
                : "Use regular project icon"}
            </Button>
          </div>
        </PopoverContent>
      </Popover>
      <AvatarCropDialog
        file={cropFile}
        title="Adjust project image"
        description="Drag to reposition. Scroll or use the slider to zoom."
        onCancel={() => setCropFile(null)}
        onConfirmBlob={(image) => {
          setCropFile(null);
          setSaving(true);
          void onUpload(image)
            .then((saved) => {
              if (saved) setOpen(false);
            })
            .finally(() => setSaving(false));
        }}
      />
    </>
  );
}

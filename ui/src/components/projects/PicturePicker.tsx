import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, ImagePlus, Loader2, Search, X } from "lucide-react";

import { AvatarCropDialog } from "@/components/AvatarCropDialog";
import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import { PROJECT_ICON_OPTIONS } from "@/components/projects/project-icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import type { ProjectAvatar as ProjectAvatarValue } from "@/monitors/projects";

export type IconSearchResult = { name: string; label: string };
/** What is picked here and not uploaded. */
export type PickedAvatar = Exclude<ProjectAvatarValue, { kind: "image" }>;

export interface PicturePickerWords {
  searchLabel: string;
  iconsLabel: string;
  uploadLabel: string;
  uploadTitle: string;
  /** The tab with the letters, and its button. */
  lettersTab: string;
  useLetters: string;
  cropTitle: string;
}

export interface PicturePickerParts {
  /** The three tabs: icons, an image, letters. */
  choices: ReactNode;
  saving: boolean;
  save: (avatar: PickedAvatar) => Promise<void>;
  /** For the popover or dialog the choices stand in. */
  onOpenChange: (open: boolean) => void;
}

/**
 * Picking a picture: an icon, an image that is cropped first, or letters. A project's page and a chat's row use it, each
 * with its own words and its own frame round the choices (`children`). A save that fails says so through `onChange` or
 * `onUpload`, which answer false, and the picker stays open.
 */
export function PicturePicker({
  avatar,
  words,
  letters,
  open,
  setOpen,
  onChange,
  onUpload,
  onSearch,
  children,
}: {
  avatar: ProjectAvatarValue;
  words: PicturePickerWords;
  /** The letters as they would be drawn. */
  letters: ReactNode;
  open: boolean;
  setOpen: (open: boolean) => void;
  onChange: (value: PickedAvatar) => Promise<boolean>;
  onUpload: (image: Blob) => Promise<boolean>;
  onSearch: (query: string) => Promise<IconSearchResult[]>;
  children: (parts: PicturePickerParts) => ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [searching, setSearching] = useState(false);
  const [remoteIcons, setRemoteIcons] = useState<IconSearchResult[]>([]);
  const [cropFile, setCropFile] = useState<File | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const normalizedQuery = query.trim().toLocaleLowerCase();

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

  const saveAvatar = async (avatar: PickedAvatar) => {
    setSaving(true);
    try {
      const saved = await onChange(avatar);
      if (saved) setOpen(false);
    } finally {
      setSaving(false);
    }
  };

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

  const choices = (
    <Tabs defaultValue="icons">
      <TabsList className="grid w-full grid-cols-3">
        <TabsTrigger value="icons">Icons</TabsTrigger>
        <TabsTrigger value="upload">Upload</TabsTrigger>
        <TabsTrigger value="initials">{words.lettersTab}</TabsTrigger>
      </TabsList>
      <TabsContent value="icons" className="mt-3">
        <div className="relative mb-3">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            aria-label={words.searchLabel}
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
          aria-label={words.iconsLabel}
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
            <span className="block text-sm font-medium">{words.uploadTitle}</span>
            <span className="mt-1 block text-xs text-muted-foreground">
              You can crop and position it before saving.
            </span>
          </span>
        </button>
      </TabsContent>
      <TabsContent value="initials" className="mt-3">
        <div className="flex min-h-40 flex-col items-center justify-center gap-4 rounded-lg border border-border bg-muted/20 p-5">
          {letters}
          <Button
            type="button"
            disabled={saving || avatar.kind === "initials"}
            onClick={() => void saveAvatar({ kind: "initials" })}
          >
            {words.useLetters}
          </Button>
        </div>
      </TabsContent>
    </Tabs>
  );

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        aria-label={words.uploadLabel}
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file?.type.startsWith("image/")) setCropFile(file);
          event.target.value = "";
        }}
      />
      {children({
        choices,
        saving,
        save: saveAvatar,
        onOpenChange: (nextOpen) => {
          setOpen(nextOpen);
          if (!nextOpen) setQuery("");
        },
      })}
      <AvatarCropDialog
        file={cropFile}
        title={words.cropTitle}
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

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, ChevronUp, FolderKanban, ImagePlus, Loader2, Search, X, type LucideIcon } from "lucide-react";
import { toast } from "sonner";

import { AvatarCropDialog } from "@/components/AvatarCropDialog";
import { EntryPicture } from "@/components/entry-picture/EntryPicture";
import { entryLetters, projectPicture, type EntryPictureSource } from "@/components/entry-picture/entry-picture";
import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import { PROJECT_ICON_OPTIONS } from "@/components/projects/project-icons";
import { QuietScroller } from "@/components/QuietScroller";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from "@/components/ui/drawer";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useIsMobile } from "@/hooks/use-mobile";
import {
  INITIALS_PALETTE,
  formatInitialsAvatarValue,
  initialsContrastRatio,
  normalizeInitialsHex,
  normalizeInitialsLetters,
  parseInitialsAvatarValue,
  type InitialsColor,
  type InitialsColorPairName,
} from "@/lib/initials-avatar";
import { cn } from "@/lib/utils";
import { DEFAULT_PROJECT_ID, type Project, type ProjectAvatar as ProjectAvatarValue } from "@/monitors/projects";

export type IconSearchResult = { name: string; label: string };
/** What is picked here and not uploaded. */
export type PickedAvatar = Exclude<ProjectAvatarValue, { kind: "image" }>;

interface IconSearchPanelProps {
  active: boolean;
  selectedValue: string | null;
  disabled: boolean;
  searchLabel: string;
  iconsLabel: string;
  placeholder: string;
  columnsClass: string;
  inputHeightClass: string;
  onSearch: (query: string) => Promise<IconSearchResult[]>;
  onPick: (value: string) => void;
}

function IconSearchPanel(props: IconSearchPanelProps) {
  const { active, selectedValue, disabled, onSearch, onPick } = props;
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [remoteIcons, setRemoteIcons] = useState<IconSearchResult[]>([]);
  const normalizedQuery = query.trim().toLocaleLowerCase();

  useEffect(() => {
    if (!active) setQuery("");
  }, [active]);

  const localOptions = useMemo(
    () =>
      PROJECT_ICON_OPTIONS.filter(
        (o) => !normalizedQuery || [o.label, o.name, ...o.keywords].some((c) => c.toLocaleLowerCase().includes(normalizedQuery)),
      ),
    [normalizedQuery],
  );

  useEffect(() => {
    if (!active || normalizedQuery.length === 1) { setRemoteIcons([]); setSearching(false); return; }
    let mounted = true;
    const timer = window.setTimeout(() => {
      setSearching(true);
      void onSearch(normalizedQuery)
        .then((icons) => { if (mounted) setRemoteIcons(icons); })
        .catch(() => { if (mounted) setRemoteIcons([]); })
        .finally(() => { if (mounted) setSearching(false); });
    }, normalizedQuery ? 250 : 0);
    return () => { mounted = false; window.clearTimeout(timer); };
  }, [active, normalizedQuery, onSearch]);

  const items = [
    ...localOptions.map((o) => ({ value: `lucide:${o.name}`, label: o.label, glyph: <o.icon className="h-5 w-5" aria-hidden="true" /> })),
    ...remoteIcons.map((i) => ({
      value: i.name,
      label: i.label,
      glyph: <ProjectAvatar project={{ id: `preview-${i.name}`, name: i.label, avatar: { kind: "icon", value: i.name } }} size="md" />,
    })),
  ];

  const grid = (
    <div role="listbox" aria-label={props.iconsLabel} className={cn("grid gap-1.5", props.columnsClass)}>
      {items.map((item) => {
        const selected = selectedValue === item.value;
        return (
          <button
            key={item.value}
            type="button"
            role="option"
            aria-selected={selected}
            aria-label={item.label}
            className={cn(
              "relative flex min-w-0 cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border border-transparent px-1 py-2 text-muted-foreground hover:border-border hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selected && "border-primary/40 bg-primary/10 text-primary",
            )}
            disabled={disabled}
            onClick={() => onPick(item.value)}
          >
            {item.glyph}
            <span className="w-full truncate text-[10px] leading-tight">{item.label}</span>
            {selected ? <Check className="absolute right-1 top-1 h-3 w-3" aria-hidden="true" /> : null}
          </button>
        );
      })}
    </div>
  );

  return (
    <div className="space-y-3">
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          aria-label={props.searchLabel}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={props.placeholder}
          className={cn(props.inputHeightClass, "pl-9", query && "pr-9")}
        />
        {query ? (
          <button
            type="button"
            aria-label="Clear icon search"
            className="absolute right-1.5 top-1/2 flex h-7 w-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={() => setQuery("")}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </div>
      <QuietScroller frameClassName="max-h-56" className="overflow-y-auto pr-1">
        {grid}
      </QuietScroller>
      {searching ? (
        <div className="flex items-center justify-center gap-2 py-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Searching icons…
        </div>
      ) : items.length === 0 ? (
        <p className="py-4 text-center text-sm text-muted-foreground">No icons found.</p>
      ) : null}
    </div>
  );
}

export type DraftPicture =
  | ProjectAvatarValue
  | { kind: "pending-image"; blob: Blob; previewUrl: string }
  | { kind: "uploaded-image"; previewUrl: string };
type PickerTab = "icons" | "image" | "letters";

interface DialogDraft {
  baselineName: string;
  baselineAvatar: DraftPicture;
  name: string;
  picture: DraftPicture;
  tab: PickerTab;
  letters: string;
  pair: InitialsColorPairName | null;
  custom: boolean;
  ownOpen: boolean;
  bg: string;
  fg: string;
  error: string | null;
}

const [DEFAULT_BG, DEFAULT_FG, MACHINE_CODE] = ["#1E3A5F", "#F0F9FF", /^[a-z0-9_]+$/] as const;

function initialDraft(name: string, avatar: ProjectAvatarValue): DialogDraft {
  const parsed = avatar.kind === "initials" ? parseInitialsAvatarValue(avatar.value) : null;
  const customColor = parsed?.color?.kind === "custom" ? parsed.color : null;
  return {
    baselineName: name,
    baselineAvatar: avatar,
    name,
    picture: avatar,
    tab: avatar.kind === "icon" ? "icons" : avatar.kind === "image" ? "image" : "letters",
    letters: parsed?.text ?? "",
    pair: parsed?.color?.kind === "pair" ? parsed.color.name : null,
    custom: Boolean(customColor),
    ownOpen: Boolean(customColor),
    bg: customColor ? customColor.bg.toUpperCase() : DEFAULT_BG,
    fg: customColor ? customColor.fg.toUpperCase() : DEFAULT_FG,
    error: null,
  };
}

function sameAvatar(a: DraftPicture, b: DraftPicture): boolean {
  if (a.kind === "pending-image" || b.kind === "pending-image" || a.kind !== b.kind) return false;
  if (a.kind === "default") return true;
  if (a.kind === "uploaded-image" && b.kind === "uploaded-image") return a.previewUrl === b.previewUrl;
  if (a.kind === "initials" && b.kind === "initials") return (a.value ?? "") === (b.value ?? "");
  return "value" in a && "value" in b && a.value === b.value;
}

function buildInitialsAvatar(d: Pick<DialogDraft, "letters" | "pair" | "custom" | "bg" | "fg">): PickedAvatar {
  const text = normalizeInitialsLetters(d.letters) ?? undefined;
  const [bg, fg] = d.custom ? [normalizeInitialsHex(d.bg), normalizeInitialsHex(d.fg)] : [null, null];
  const color: InitialsColor | undefined = bg && fg ? { kind: "custom", bg, fg } : !d.custom && d.pair ? { kind: "pair", name: d.pair } : undefined;
  const value = formatInitialsAvatarValue({ ...(text ? { text } : {}), ...(color ? { color } : {}) });
  return value ? { kind: "initials", value } : { kind: "initials" };
}

function errorText(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message.trim() : typeof err === "string" ? err.trim() : "";
  return !raw ? fallback : MACHINE_CODE.test(raw) ? "Please try again." : raw;
}

export interface NameAndPictureDialogProps {
  frame?: "modal" | "inline";
  open?: boolean;
  onClose?: () => void;
  name: string;
  readOnly?: boolean;
  canRename?: boolean;
  renameDisabledNote?: string;
  maxNameLength?: number;
  lettersName?: (name: string) => string;
  avatar: ProjectAvatarValue;
  automaticAvatar: PickedAvatar;
  seed: string;
  shape?: "square" | "round";
  fallbackIcon: LucideIcon;
  previewSource: (draft: DraftPicture) => EntryPictureSource;
  cropTitle?: string;
  onSaveName?: (name: string) => Promise<void>;
  onSaveAvatar: (avatar: PickedAvatar) => Promise<void>;
  onUpload: (image: Blob) => Promise<void>;
  onSaved?: () => void;
  onSearch: (query: string) => Promise<IconSearchResult[]>;
  returnFocusTo?: (() => HTMLElement | null) | HTMLElement | null;
}

export function NameAndPictureDialog(props: NameAndPictureDialogProps) {
  const {
    onClose, name, avatar, automaticAvatar, seed, fallbackIcon, previewSource,
    onSaveName, onSaveAvatar, onUpload, onSaved, onSearch, returnFocusTo,
  } = props;
  const inline = props.frame === "inline";
  const open = inline ? true : (props.open ?? false);
  const readOnly = props.readOnly ?? false;
  const canRename = !readOnly && (props.canRename ?? true) && Boolean(onSaveName);
  const renameDisabledNote = props.renameDisabledNote ?? "This project's name can't be changed.";
  const shape = props.shape ?? "square";
  const cropTitle = props.cropTitle ?? "Adjust image";
  const isMobile = useIsMobile();
  const baseId = useId();
  const resetKey = open ? seed : null;
  const [lastKey, setLastKey] = useState(resetKey);
  const [draft, setDraft] = useState<DialogDraft>(() => initialDraft(name, avatar));
  const [cropFile, setCropFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  const locked = saving || readOnly;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const chooseImageRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const swatchRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const previewUrlRef = useRef<string | null>(null);
  const lastPropsRef = useRef({ name, avatar });
  const savingRef = useRef(false);
  const sessionRef = useRef(0);

  if (resetKey !== lastKey) {
    setLastKey(resetKey);
    setDraft(initialDraft(name, avatar));
    setCropFile(null);
    setSaving(false);
  }
  useEffect(() => {
    sessionRef.current += 1;
    savingRef.current = false;
  }, [resetKey]);
  useEffect(() => {
    if (!open || saving || savingRef.current) return;
    const prevProps = lastPropsRef.current;
    lastPropsRef.current = { name, avatar };
    const nameChangedProp = name !== prevProps.name;
    const picChangedProp = !sameAvatar(avatar, prevProps.avatar);
    if (!nameChangedProp && !picChangedProp) return;
    setDraft((prev) => {
      const next = picChangedProp && sameAvatar(prev.picture, prev.baselineAvatar)
        ? { ...initialDraft(name, avatar), tab: prev.tab, name: prev.name, baselineName: prev.baselineName, error: prev.error }
        : prev;
      return {
        ...next,
        ...(picChangedProp ? { baselineAvatar: avatar } : {}),
        ...(nameChangedProp ? { baselineName: name, ...(prev.name.trim() === prev.baselineName.trim() ? { name } : {}) } : {}),
      };
    });
  }, [open, resetKey, name, avatar, saving]);

  const activePreviewUrl =
    open && (draft.picture.kind === "pending-image" || draft.picture.kind === "uploaded-image")
      ? draft.picture.previewUrl
      : null;
  useEffect(() => {
    if (previewUrlRef.current && previewUrlRef.current !== activePreviewUrl) URL.revokeObjectURL(previewUrlRef.current);
    previewUrlRef.current = activePreviewUrl;
  }, [activePreviewUrl]);
  useEffect(() => () => {
    sessionRef.current += 1;
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
  }, []);

  const patchInitials = (update: Partial<Pick<DialogDraft, "letters" | "pair" | "custom" | "bg" | "fg">>) => {
    setDraft((prev) => {
      const next = { ...prev, ...update, error: null };
      return { ...next, picture: buildInitialsAvatar(next) };
    });
  };

  const trimmedName = draft.name.trim();
  const previewName = props.lettersName ? props.lettersName(trimmedName || draft.baselineName) : (trimmedName || draft.baselineName);
  const autoLetters = entryLetters(previewName) ?? "?";
  const tileLetters = normalizeInitialsLetters(draft.letters) ?? autoLetters;
  const lettersInvalid =
    draft.picture.kind === "initials" && draft.letters.trim().length > 0 && !normalizeInitialsLetters(draft.letters);
  const bgHex = normalizeInitialsHex(draft.bg);
  const fgHex = normalizeInitialsHex(draft.fg);
  const customInvalid = draft.picture.kind === "initials" && draft.custom && (!bgHex || !fgHex);
  const lowContrast = draft.ownOpen && bgHex && fgHex ? (initialsContrastRatio(bgHex, fgHex) ?? 99) < 4.5 : false;
  const nameEmpty = canRename && trimmedName.length === 0;
  const nameChanged = canRename && trimmedName !== draft.baselineName.trim();
  const pictureChanged = !sameAvatar(draft.picture, draft.baselineAvatar);
  const canSave = !readOnly && (nameChanged || pictureChanged) && !nameEmpty && !lettersInvalid && !customInvalid && !saving;

  const focusTarget = () => (typeof returnFocusTo === "function" ? returnFocusTo() : returnFocusTo) ?? null;
  const closeWindow = (force = false) => {
    if (!force && cropFile) { setCropFile(null); return; }
    if (savingRef.current && !force) return;
    sessionRef.current += 1;
    setCropFile(null);
    onClose?.();
  };
  const blockDismiss = (event: Event) => { if (savingRef.current || cropFile) event.preventDefault(); };
  const modalProps = {
    ref: contentRef,
    tabIndex: -1,
    onOpenAutoFocus: (event: Event) => {
      event.preventDefault();
      ((!isMobile && canRename && nameInputRef.current) || contentRef.current)?.focus({ preventScroll: true });
    },
    onCloseAutoFocus: (event: Event) => {
      const target = focusTarget();
      if (target?.isConnected) { event.preventDefault(); target.focus({ preventScroll: true }); }
    },
    onEscapeKeyDown: blockDismiss,
    onPointerDownOutside: blockDismiss,
    onInteractOutside: blockDismiss,
  };

  const onSwatchKey = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    const next = { ArrowRight: (index + 1) % 12, ArrowLeft: (index + 11) % 12, ArrowDown: (index + 6) % 12, ArrowUp: (index + 6) % 12, Home: 0, End: 11 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    patchInitials({ pair: INITIALS_PALETTE[next]!.name, custom: false });
    swatchRefs.current[next]?.focus();
  };

  const handleSave = async () => {
    if (!canSave || savingRef.current) return;
    const session = sessionRef.current;
    const entryLabel = trimmedName || draft.baselineName.trim();
    savingRef.current = true;
    setSaving(true);
    setDraft((prev) => ({ ...prev, error: null }));
    const runStep = async (fn: () => Promise<void>) => {
      try { await fn(); return null; } catch (err) { return errorText(err, "Please try again."); }
    };
    try {
      const nameErr = nameChanged && onSaveName
        ? await runStep(async () => {
            await onSaveName(trimmedName);
            if (sessionRef.current === session) setDraft((prev) => ({ ...prev, baselineName: trimmedName }));
          })
        : null;
      const pictureErr = pictureChanged
        ? await runStep(async () => {
            if (draft.picture.kind === "pending-image") {
              const { blob, previewUrl } = draft.picture;
              await onUpload(blob);
              // Keep the local blob preview until the window closes so the browser never
              // requests a synthetic `?v=uploaded` URL, and don't upload it again on retry.
              const uploaded: DraftPicture = { kind: "uploaded-image", previewUrl };
              if (sessionRef.current === session) setDraft((p) => ({ ...p, baselineAvatar: uploaded, picture: uploaded }));
            } else if (draft.picture.kind !== "uploaded-image" && draft.picture.kind !== "image") {
              await onSaveAvatar(draft.picture);
              if (sessionRef.current === session) setDraft((prev) => ({ ...prev, baselineAvatar: draft.picture }));
            }
          })
        : null;
      const failure =
        nameErr && pictureErr
          ? `The name (${nameErr}) and picture (${pictureErr}) could not be saved.`
          : nameErr
            ? `The name could not be saved: ${nameErr}`
            : pictureErr
              ? `The picture could not be saved: ${pictureErr}`
              : null;
      if (failure) {
        if (sessionRef.current === session) setDraft((prev) => ({ ...prev, error: failure }));
        else toast.error(entryLabel ? `${entryLabel}: ${failure}` : failure);
      } else {
        onSaved?.();
        if (!inline && sessionRef.current === session) closeWindow(true);
      }
    } finally {
      if (sessionRef.current === session) { savingRef.current = false; setSaving(false); }
    }
  };

  const onEnterSave = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (canSave) void handleSave();
  };

  const selectedIdx =
    draft.picture.kind === "initials" && !draft.custom && draft.pair
      ? INITIALS_PALETTE.findIndex((p) => p.name === draft.pair)
      : -1;
  const controlH = isMobile ? "h-11" : "h-9";
  const btnSz = isMobile ? "default" : "sm";
  const padX = isMobile ? "px-4" : "px-6";
  const tabMt = inline ? "mt-3" : isMobile ? "mt-5" : "mt-4";
  const Title = isMobile ? DrawerTitle : DialogTitle;
  const Desc = isMobile ? DrawerDescription : DialogDescription;
  const OwnIcon = draft.ownOpen ? ChevronUp : ChevronDown;
  const nameNoteId = (!canRename && renameDisabledNote) || nameEmpty ? `${baseId}-name-note` : undefined;
  const lettersDesc = lettersInvalid ? `${baseId}-letters-err ${baseId}-letters-note` : `${baseId}-letters-note`;
  const ownNoteId = customInvalid || lowContrast ? `${baseId}-own-note` : undefined;

  const fields = (
    <div className={inline ? "space-y-4" : "space-y-6"}>
      <div className="flex items-start gap-3.5">
        <div className="flex h-[54px] w-[54px] shrink-0 items-center justify-center rounded-xl bg-muted/60 [--entry-tile:var(--card)]">
          <EntryPicture
            source={previewSource(draft.picture)}
            name={previewName}
            seed={seed}
            fallbackIcon={fallbackIcon}
            size={36}
            shape={shape}
          />
        </div>
        <div className="min-w-0 flex-1">
          <label htmlFor={`${baseId}-name`} className="mb-1 block text-xs text-muted-foreground">Name</label>
          <Input
            ref={nameInputRef}
            id={`${baseId}-name`}
            value={draft.name}
            onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value, error: null }))}
            onKeyDown={onEnterSave}
            disabled={!canRename || locked}
            maxLength={props.maxNameLength}
            aria-invalid={nameEmpty}
            aria-describedby={nameNoteId}
            className={cn(controlH, !canRename && "bg-muted text-muted-foreground")}
          />
          {!canRename ? (
            renameDisabledNote ? <p id={nameNoteId} className="mt-1 text-xs text-muted-foreground">{renameDisabledNote}</p> : null
          ) : nameEmpty ? (
            <p id={nameNoteId} className="mt-1 text-xs text-destructive">Enter a name.</p>
          ) : null}
        </div>
      </div>

      <Tabs value={draft.tab} onValueChange={(v) => setDraft((prev) => ({ ...prev, tab: v as PickerTab }))}>
        <TabsList className="grid w-full grid-cols-3 gap-1 bg-transparent p-0">
          {([["icons", "Icons"], ["image", "Image"], ["letters", "Letters"]] as const).map(([v, label]) => (
            <TabsTrigger
              key={v}
              value={v}
              className={cn(
                "rounded-xl text-sm font-medium text-muted-foreground shadow-none hover:text-foreground",
                "data-[state=active]:bg-primary data-[state=active]:text-primary-foreground data-[state=active]:shadow-none",
                controlH,
              )}
            >
              {label}
            </TabsTrigger>
          ))}
        </TabsList>

        <TabsContent value="icons" className={tabMt}>
          <IconSearchPanel
            active={open && draft.tab === "icons"}
            selectedValue={draft.picture.kind === "icon" ? draft.picture.value : null}
            disabled={locked}
            searchLabel="Search icons"
            iconsLabel="Icons"
            placeholder="Search icons..."
            columnsClass={isMobile ? "grid-cols-4" : "grid-cols-6"}
            inputHeightClass={controlH}
            onSearch={onSearch}
            onPick={(value) => setDraft((prev) => ({ ...prev, picture: { kind: "icon", value }, error: null }))}
          />
        </TabsContent>

        <TabsContent value="image" className={tabMt}>
          <div className="flex flex-col items-center justify-center gap-2.5 rounded-xl border border-[hsl(var(--divider))] bg-muted/40 px-6 py-7 text-center">
            <span className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-card text-foreground shadow-surface">
              <ImagePlus className="h-5 w-5" aria-hidden="true" />
            </span>
            <p className="text-sm font-semibold text-foreground">Upload an image</p>
            <p className="text-xs text-muted-foreground">
              PNG, JPEG or WebP up to 2 MB. You can crop and position it before saving.
            </p>
            <Button
              ref={chooseImageRef}
              type="button"
              variant="outline"
              size={btnSz}
              className={cn("mt-1 bg-card", isMobile && "min-h-11 px-5")}
              disabled={locked}
              onClick={() => fileInputRef.current?.click()}
            >
              Choose image
            </Button>
          </div>
        </TabsContent>

        <TabsContent value="letters" className={cn(tabMt, inline ? "space-y-4" : "space-y-5")}>
          <div>
            <label htmlFor={`${baseId}-letters`} className="mb-1.5 block text-xs text-muted-foreground">Letters</label>
            <div className="flex items-center gap-3">
              <Input
                id={`${baseId}-letters`}
                value={draft.letters}
                placeholder={autoLetters}
                disabled={locked}
                aria-invalid={lettersInvalid}
                aria-describedby={lettersDesc}
                className={cn(controlH, "w-20 text-center font-semibold")}
                onChange={(e) => patchInitials({ letters: e.target.value })}
                onKeyDown={onEnterSave}
              />
              <span id={`${baseId}-letters-note`} className="text-xs text-muted-foreground">
                One or two letters shown on the tile.
              </span>
            </div>
            {lettersInvalid ? (
              <p id={`${baseId}-letters-err`} className="mt-1 text-xs text-destructive">
                Use one or two letters or digits, with no signs or emoji.
              </p>
            ) : null}
          </div>

          <div>
            <span id={`${baseId}-colours`} className={cn("block text-xs text-muted-foreground", inline ? "mb-2" : "mb-2.5")}>Colours</span>
            <div
              role="radiogroup"
              aria-labelledby={`${baseId}-colours`}
              className={cn(
                "grid",
                isMobile
                  ? "w-full max-w-[314px] grid-cols-[repeat(6,44px)] justify-between gap-y-[10px]"
                  : "w-fit grid-cols-[repeat(6,36px)] gap-[14px]",
              )}
            >
              {INITIALS_PALETTE.map((pair, idx) => {
                const sel = draft.picture.kind === "initials" && !draft.custom && draft.pair === pair.name;
                return (
                  <button
                    key={pair.name}
                    ref={(n) => { swatchRefs.current[idx] = n; }}
                    type="button"
                    role="radio"
                    aria-checked={sel}
                    aria-label={pair.label}
                    title={pair.label}
                    tabIndex={(selectedIdx >= 0 ? idx === selectedIdx : idx === 0) ? 0 : -1}
                    disabled={locked}
                    onClick={() => patchInitials({ pair: pair.name, custom: false })}
                    onKeyDown={(e) => onSwatchKey(idx, e)}
                    className={cn(
                      "relative inline-flex cursor-pointer items-center justify-center rounded-full",
                      "[corner-shape:round] text-xs font-semibold leading-none transition-shadow",
                      "focus-visible:outline-2 focus-visible:outline-offset-2",
                      "focus-visible:outline-[hsl(var(--focus-ring))]",
                      isMobile ? "h-11 w-11" : "h-9 w-9",
                      pair.className,
                      sel
                        ? cn("ring-2 ring-primary ring-offset-2", inline ? "ring-offset-card" : "ring-offset-background")
                        : "ring-1 ring-inset ring-foreground/10 dark:ring-foreground/15",
                    )}
                  >
                    <span translate="no">{tileLetters}</span>
                    {sel ? (
                      <span
                        aria-hidden="true"
                        className={cn(
                          "absolute -bottom-0.5 -right-0.5 inline-flex h-4 w-4 items-center justify-center",
                          "rounded-full [corner-shape:round] bg-primary text-primary-foreground",
                        )}
                      >
                        <Check className="h-2.5 w-2.5" strokeWidth={3} />
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>

          <div className={cn("border-t border-[hsl(var(--divider))]", inline || isMobile ? "pt-3" : "pt-5")}>
            <button
              type="button"
              aria-expanded={draft.ownOpen}
              className={cn(
                "flex w-full cursor-pointer items-center justify-between rounded-md text-sm font-medium",
                "text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                isMobile && "min-h-11",
              )}
              onClick={() => setDraft((prev) => ({ ...prev, ownOpen: !prev.ownOpen }))}
            >
              <span>Your own colours</span>
              <OwnIcon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            </button>
            {draft.ownOpen ? (
              <div className="mt-2.5">
                <div className="grid grid-cols-2 gap-3">
                  {([
                    ["bg", "Background", draft.bg, bgHex ?? "#1e3a5f", !bgHex],
                    ["fg", "Letters", draft.fg, fgHex ?? "#f0f9ff", !fgHex],
                  ] as const).map(([which, label, val, pickerVal, badHex]) => (
                    <div key={which}>
                      <label htmlFor={`${baseId}-${which}`} className="mb-1 block text-xs text-muted-foreground">
                        {label}
                      </label>
                      <div
                        className={cn(
                          "flex items-center gap-2 rounded-lg border border-input bg-background px-2",
                          "focus-within:ring-2 focus-within:ring-ring",
                          customInvalid && badHex && "border-destructive",
                          controlH,
                        )}
                      >
                        <input
                          type="color"
                          aria-label={`Pick ${label.toLowerCase()} colour`}
                          value={pickerVal}
                          disabled={locked}
                          onChange={(e) =>
                            patchInitials({ [which]: e.target.value.toUpperCase(), pair: null, custom: true })
                          }
                          className="h-5 w-5 shrink-0 cursor-pointer rounded border-0 bg-transparent p-0"
                        />
                        <input
                          id={`${baseId}-${which}`}
                          aria-label={`${label} colour`}
                          aria-invalid={customInvalid && badHex}
                          aria-describedby={ownNoteId}
                          value={val}
                          disabled={locked}
                          onChange={(e) => patchInitials({ [which]: e.target.value, pair: null, custom: true })}
                          onKeyDown={onEnterSave}
                          className="w-full min-w-0 bg-transparent font-mono text-xs text-foreground outline-none"
                        />
                      </div>
                    </div>
                  ))}
                </div>
                {customInvalid ? (
                  <p id={ownNoteId} className="mt-2 text-xs text-destructive">Enter colours as #rrggbb.</p>
                ) : lowContrast ? (
                  <p id={ownNoteId} aria-live="polite" className="mt-2 text-xs text-muted-foreground">
                    These letters will be hard to read.
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        </TabsContent>
      </Tabs>

      {draft.error ? <p role="alert" className="text-xs text-destructive">{draft.error}</p> : null}
    </div>
  );

  const footer = (
    <div
      className={cn(
        "flex items-center justify-between gap-2 border-t border-[hsl(var(--divider))]",
        inline ? "bg-card px-5 py-3" : cn("bg-background", padX, isMobile ? "py-3" : "py-5"),
      )}
    >
      <Button
        type="button"
        variant="ghost"
        size={btnSz}
        className={cn("px-2 text-muted-foreground hover:text-foreground", isMobile && "min-h-11")}
        disabled={locked || sameAvatar(draft.picture, automaticAvatar)}
        onClick={() =>
          setDraft((prev) => ({ ...prev, picture: automaticAvatar, letters: "", pair: null, custom: false, error: null }))
        }
      >
        Use automatic picture
      </Button>
      <div className="flex items-center gap-2">
        {inline ? null : (
          <Button type="button" variant="outline" size={btnSz} className={cn(isMobile && "min-h-11")} disabled={saving} onClick={() => closeWindow()}>
            Cancel
          </Button>
        )}
        <Button type="button" size={btnSz} className={cn(isMobile && "min-h-11")} disabled={!canSave} onClick={() => void handleSave()}>
          {saving ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
          Save
        </Button>
      </div>
    </div>
  );

  const content = inline ? null : (
    <>
      <div className={cn("flex items-center justify-between", padX, isMobile ? "pt-3 pb-4" : "pt-5 pb-8")}>
        <Title className="text-base font-semibold tracking-tight">Name and picture</Title>
        <Desc className="sr-only">Change the name and picture shown for this entry.</Desc>
        <button
          type="button"
          aria-label="Close"
          disabled={saving}
          onClick={() => closeWindow()}
          className={cn(
            "inline-flex cursor-pointer items-center justify-center rounded-lg text-muted-foreground",
            "hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            isMobile ? "-mr-2 h-11 w-11" : "-mr-1 h-8 w-8",
          )}
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      <QuietScroller
        frameClassName={isMobile ? "flex-1 min-h-0" : "max-h-[70dvh]"}
        className={cn("overflow-y-auto bg-background", padX, isMobile ? "pb-4" : "pb-6")}
      >
        {fields}
      </QuietScroller>
      {footer}
    </>
  );

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/*"
        className="hidden"
        aria-label="Upload image"
        disabled={locked}
        onChange={(e) => {
          if (readOnly) return;
          const file = e.target.files?.[0];
          if (file?.type.startsWith("image/")) setCropFile(file);
          e.target.value = "";
        }}
      />
      {inline ? (
        <div data-this-chat-name-and-picture className="w-full overflow-hidden rounded-xl bg-card shadow-surface">
          <div className="p-5">{fields}</div>
          {footer}
        </div>
      ) : isMobile ? (
        <Drawer open={open} dismissible={!saving && !cropFile} onOpenChange={(next) => { if (!next) closeWindow(); }}>
          <DrawerContent height="content" className="border-0 bg-background p-0 shadow-floating outline-none" {...modalProps}>
            {content}
          </DrawerContent>
        </Drawer>
      ) : (
        <Dialog open={open} onOpenChange={(next) => { if (!next) closeWindow(); }}>
          <DialogContent
            showCloseButton={false}
            className="w-[min(34rem,calc(100vw-2rem))] max-w-none gap-0 overflow-hidden rounded-2xl border-0 bg-background p-0 shadow-floating outline-none"
            {...modalProps}
          >
            {content}
          </DialogContent>
        </Dialog>
      )}
      <AvatarCropDialog
        file={cropFile}
        title={cropTitle}
        description="Drag to reposition. Scroll or use the slider to zoom."
        onCancel={() => setCropFile(null)}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          (chooseImageRef.current ?? contentRef.current)?.focus({ preventScroll: true });
        }}
        onConfirmBlob={(blob) => {
          setCropFile(null);
          const previewUrl = URL.createObjectURL(blob);
          setDraft((prev) => ({ ...prev, picture: { kind: "pending-image", blob, previewUrl }, error: null }));
        }}
      />
    </>
  );
}

type ProjectDialogBase = Pick<
  NameAndPictureDialogProps,
  "open" | "onClose" | "onSaveName" | "onSaveAvatar" | "onUpload" | "onSaved" | "onSearch" | "returnFocusTo"
>;

export function ProjectNameAndPictureDialog({
  project,
  ...rest
}: ProjectDialogBase & { project: Pick<Project, "id" | "name" | "avatar"> }) {
  return (
    <NameAndPictureDialog
      {...rest}
      name={project.name}
      canRename={project.id !== DEFAULT_PROJECT_ID}
      avatar={project.avatar ?? { kind: "default" }}
      automaticAvatar={{ kind: "default" }}
      seed={project.id}
      shape="square"
      fallbackIcon={FolderKanban}
      cropTitle="Adjust project image"
      previewSource={(draft) =>
        draft.kind === "pending-image" || draft.kind === "uploaded-image"
          ? { kind: "image", src: draft.previewUrl }
          : projectPicture({ id: project.id, avatar: draft })
      }
    />
  );
}

export default ProjectNameAndPictureDialog;

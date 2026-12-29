import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Check,
  ChevronDown,
  Folder,
  FolderInput,
  FolderMinus,
  FolderPlus,
  Search,
  X,
} from "lucide-react";

import { DRAWER_ROW } from "@/components/sidebar/drawer-rows";
import { ResponsivePopover } from "@/components/ui/responsive-popover";
import { useIsMobile } from "@/hooks/use-mobile";
import {
  MAX_FOLDER_NAME_LENGTH,
  orderedFolderRows,
  type ChatFolder,
} from "@/hooks/useChatFolders";
import { cn } from "@/lib/utils";

/**
 * A row in the filter menu's size (private-repo/1p/plans/ui-shell/ B51, the demo's
 * `.menu-item`): 32px at 13px with 9px corners and a 10px gap after the 16px
 * glyph, inset in the list's 6px padding. On a phone it is as tall as the
 * drawer's rows (drawer-rows.ts), and the virtual list's estimate follows
 * (ROW_HEIGHT).
 */
const ROW = `flex ${DRAWER_ROW} w-full items-center gap-2.5 rounded-[9px] px-2 py-1 text-left text-sm tracking-normal text-foreground transition-colors hover:bg-accent md:min-h-8`;
const ROW_HEIGHT = { desktop: 32, phone: 36 } as const;
/** The list's inset, the filter menu's 6px padding (p-1.5). */
const LIST_INSET = 6;
const VIRTUAL_LIST_THRESHOLD = 30;

interface FolderPickerOption {
  id: string | null;
  name: string;
  depth: number;
}

export interface FolderPickerPanelProps {
  folders: ChatFolder[];
  /** `undefined` means a mixed multi-selection; no option is highlighted. */
  value: string | null | undefined;
  onChange: (folderId: string | null) => void;
  onCreate: (name: string) => string | null;
  onRequestClose: () => void;
}

/**
 * Searchable folder selector body. It can live in a popover or a row-action
 * submenu. Large result sets are virtualised, while short lists remain plain
 * DOM rows for simpler keyboard and assistive-technology navigation.
 */
export function FolderPickerPanel({
  folders,
  value,
  onChange,
  onCreate,
  onRequestClose,
}: FolderPickerPanelProps) {
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [scrolled, setScrolled] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const createRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const isMobile = useIsMobile();

  const ordered = useMemo(() => orderedFolderRows(folders), [folders]);
  const options = useMemo<FolderPickerOption[]>(() => {
    const needle = search.trim().toLowerCase();
    const rows = ordered
      .filter(({ folder }) => !needle || folder.name.toLowerCase().includes(needle))
      .map(({ folder, depth }) => ({ id: folder.id, name: folder.name, depth }));
    if (!needle || "no folder".includes(needle)) {
      rows.unshift({ id: null, name: "No folder", depth: 0 });
    }
    return rows;
  }, [ordered, search]);

  const rowHeight = isMobile ? ROW_HEIGHT.phone : ROW_HEIGHT.desktop;
  const virtualizer = useVirtualizer({
    count: options.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    paddingStart: LIST_INSET,
    paddingEnd: LIST_INSET,
    overscan: 6,
  });
  const virtualised = options.length > VIRTUAL_LIST_THRESHOLD;

  useEffect(() => {
    if (isMobile) return;
    const timer = window.setTimeout(() => searchRef.current?.focus(), 50);
    return () => window.clearTimeout(timer);
  }, [isMobile]);

  const beginCreate = () => {
    setCreating(true);
    setDraftName(search.trim());
    window.setTimeout(() => createRef.current?.select(), 0);
  };

  const commitCreate = () => {
    const id = onCreate(draftName);
    if (!id) return;
    onRequestClose();
  };

  const choose = (folderId: string | null) => {
    if (folderId !== value) onChange(folderId);
    onRequestClose();
  };

  const renderOption = (option: FolderPickerOption) => {
    const selected = option.id === value;
    const Icon = option.id === null ? FolderMinus : Folder;
    return (
      <button
        key={option.id ?? "no-folder"}
        type="button"
        aria-pressed={selected}
        onClick={() => choose(option.id)}
        // The chosen folder is marked by its tick alone, not by a filled
        // row: the navy fill read as a heavy selection in a list of a few
        // rows (operator, 2026-09-13: "remove the dark background when
        // selected - on both regular web and mobile menu - just leave the
        // check mark").
        className={ROW}
      >
        <span
          className="flex min-w-0 flex-1 items-center gap-2.5"
          style={{ paddingLeft: option.id === null ? 0 : option.depth * 12 }}
        >
          <Icon className="h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" />
          <span className="truncate">{option.name}</span>
        </span>
        {selected ? <Check className="h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" /> : null}
      </button>
    );
  };

  return (
    <div className={isMobile ? "w-full overflow-hidden bg-popover" : "w-72 max-w-[calc(100vw-1rem)] overflow-hidden rounded-[14px] bg-popover"}>
      <div
        className={cn(
          "relative z-10 bg-popover transition-shadow",
          scrolled && "shadow-[0_5px_8px_-4px_rgba(0,0,0,0.18)]",
        )}
      >
        <Search
          className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden="true"
        />
        <input
          ref={searchRef}
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" && event.key !== "Tab") {
              event.stopPropagation();
            }
          }}
          placeholder="Search folders..."
          aria-label="Search folders"
          className="w-full bg-transparent py-2.5 pl-9 pr-3 text-sm tracking-normal text-foreground outline-none placeholder:text-muted-foreground"
        />
      </div>

      {options.length > 0 ? (
        // A short list takes its own height up to the 252px cap (seven and a
        // half desktop rows in the 6px inset, so the cut row says it
        // scrolls); a virtual one needs the cap as its height to measure
        // against. Both are classes rather than inline sizes so the bottom
        // sheet (RowActionSheet) can lift the cap and let the list fill it.
        <div
          ref={scrollRef}
          className={cn("overflow-y-auto", virtualised ? "h-[252px]" : "max-h-[252px]")}
          onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 0)}
        >
          {virtualised ? (
            <div
              style={{
                height: virtualizer.getTotalSize(),
                position: "relative",
              }}
            >
              {virtualizer.getVirtualItems().map((virtualRow) => {
                const option = options[virtualRow.index];
                return (
                  <div
                    key={option.id ?? "no-folder"}
                    data-index={virtualRow.index}
                    ref={virtualizer.measureElement}
                    style={{
                      left: LIST_INSET,
                      position: "absolute",
                      right: LIST_INSET,
                      top: 0,
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                  >
                    {renderOption(option)}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="p-1.5">{options.map(renderOption)}</div>
          )}
        </div>
      ) : (
        <div className="px-3 py-4 text-center text-xs text-muted-foreground">
          No folders found
        </div>
      )}

      {/* The filter menu's hairline and a plain row under it (B51). */}
      <div aria-hidden="true" className="mx-3 h-px bg-input" />
      <div className="p-1.5">
        {creating ? (
          <div className={`flex ${DRAWER_ROW} items-center gap-1 md:min-h-8`}>
            <input
              ref={createRef}
              value={draftName}
              onChange={(event) => setDraftName(event.target.value)}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === "Enter") commitCreate();
                if (event.key === "Escape") setCreating(false);
              }}
              aria-label="New folder name"
              placeholder="Folder name"
              maxLength={MAX_FOLDER_NAME_LENGTH}
              className="min-w-0 flex-1 rounded-[9px] bg-accent px-2 py-1.5 text-sm tracking-normal outline-none ring-1 ring-primary"
            />
            <button
              type="button"
              onClick={commitCreate}
              aria-label="Create folder"
              className="flex h-9 w-11 shrink-0 items-center justify-center rounded-[9px] text-primary hover:bg-accent md:h-8 md:w-8"
            >
              <Check className="h-4 w-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => setCreating(false)}
              aria-label="Cancel new folder"
              className="flex h-9 w-11 shrink-0 items-center justify-center rounded-[9px] text-muted-foreground hover:bg-accent hover:text-foreground md:h-8 md:w-8"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={beginCreate}
            className={ROW}
          >
            <FolderPlus className="h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" />
            <span className="truncate">New folder</span>
          </button>
        )}
      </div>
    </div>
  );
}

export function FolderPicker({
  folders,
  value,
  onChange,
  onCreate,
  trigger,
  disabled = false,
}: Omit<FolderPickerPanelProps, "onRequestClose"> & {
  trigger?: ReactElement;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const selected = folders.find((folder) => folder.id === value);
  const mixed = value === undefined;
  const defaultTrigger = (
    <button
      type="button"
      disabled={disabled}
      aria-label="Choose a folder"
      className="group flex h-11 w-full min-w-0 items-center gap-2 rounded-md border border-border bg-card px-2.5 text-left text-xs transition-colors hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-50 sm:h-8"
    >
      {mixed
        ? <FolderInput className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        : selected
        ? <Folder className="h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" />
        : <FolderMinus className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
      <span className="min-w-0 flex-1 truncate">
        {mixed ? "Multiple folders" : selected?.name ?? "No folder"}
      </span>
      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
    </button>
  );

  return (
    <ResponsivePopover
      open={open}
      onOpenChange={setOpen}
      trigger={trigger ?? defaultTrigger}
      title="Move to folder"
      titleHidden
      popover={{ align: "start", side: "bottom", arrow: true, collisionPadding: 8, className: "w-72 p-0" }}
    >
        <FolderPickerPanel
          folders={folders}
          value={value}
          onChange={onChange}
          onCreate={onCreate}
          onRequestClose={() => setOpen(false)}
        />
    </ResponsivePopover>
  );
}

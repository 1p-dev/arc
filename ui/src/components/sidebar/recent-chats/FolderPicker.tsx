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

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useIsMobile } from "@/hooks/use-mobile";
import {
  MAX_FOLDER_NAME_LENGTH,
  orderedFolderRows,
  type ChatFolder,
} from "@/hooks/useChatFolders";
import { cn } from "@/lib/utils";

const ROW_HEIGHT = 36;
const MAX_LIST_HEIGHT = 252;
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

  const virtualizer = useVirtualizer({
    count: options.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 6,
  });
  const virtualised = options.length > VIRTUAL_LIST_THRESHOLD;
  const listHeight = Math.min(options.length * ROW_HEIGHT, MAX_LIST_HEIGHT);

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
        className="flex min-h-9 w-full items-center gap-2 px-2.5 py-1 text-left text-foreground transition-colors hover:bg-accent"
      >
        <span
          className="flex min-w-0 flex-1 items-center gap-2"
          style={{ paddingLeft: option.id === null ? 0 : option.depth * 12 }}
        >
          <Icon className="h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" />
          <span className="truncate text-[13px] font-medium">{option.name}</span>
        </span>
        {selected ? <Check className="h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" /> : null}
      </button>
    );
  };

  return (
    <div className="w-72 max-w-[calc(100vw-1rem)] overflow-hidden rounded-xl bg-popover">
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
          className="w-full bg-transparent py-2.5 pl-9 pr-3 text-sm text-foreground outline-none placeholder:text-muted-foreground"
        />
      </div>

      {options.length > 0 ? (
        <div
          ref={scrollRef}
          className="overflow-y-auto"
          style={{ height: listHeight }}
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
                      left: 0,
                      position: "absolute",
                      top: 0,
                      transform: `translateY(${virtualRow.start}px)`,
                      width: "100%",
                    }}
                  >
                    {renderOption(option)}
                  </div>
                );
              })}
            </div>
          ) : (
            <div>{options.map(renderOption)}</div>
          )}
        </div>
      ) : (
        <div className="px-3 py-4 text-center text-xs text-muted-foreground">
          No folders found
        </div>
      )}

      <div className="border-t border-border">
        {creating ? (
          <div className="flex min-h-9 items-center gap-1 px-2">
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
              className="min-w-0 flex-1 rounded-lg bg-accent px-2 py-1.5 text-sm outline-none ring-1 ring-primary"
            />
            <button
              type="button"
              onClick={commitCreate}
              aria-label="Create folder"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-primary hover:bg-accent"
            >
              <Check className="h-4 w-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => setCreating(false)}
              aria-label="Cancel new folder"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={beginCreate}
            className="flex min-h-9 w-full items-center gap-2 px-2.5 py-1 text-left text-foreground transition-colors hover:bg-accent"
          >
            <FolderPlus className="h-4 w-4 text-brand-icon" aria-hidden="true" />
            <span className="truncate text-[13px] font-medium">New folder</span>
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
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger ?? defaultTrigger}</PopoverTrigger>
      <PopoverContent
        align="start"
        side="bottom"
        arrow
        collisionPadding={8}
        className="w-72 p-0"
      >
        <FolderPickerPanel
          folders={folders}
          value={value}
          onChange={onChange}
          onCreate={onCreate}
          onRequestClose={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}

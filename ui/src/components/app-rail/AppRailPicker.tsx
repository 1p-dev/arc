import { Fragment, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Check, Search } from "lucide-react";
import { EntryPicture } from "@/components/entry-picture/EntryPicture";
import { projectTreeIndentClass } from "@/components/projects/project-tree-indent";
import { DRAWER_ROW } from "@/components/sidebar/drawer-rows";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";
import type { AppRailOffer } from "./app-rail-offers";
import type { AppRailPickerRow } from "./app-rail-picker-rows";
import { appRailEntryKey, type AppRailEntryId } from "./app-rail-types";
import { lastInputWasKey } from "./last-input";

/**
 * The focus ring of a menu's row (`MENU_ITEM_FOCUS`), for a row the focus is never on. The fill alone can't be seen in the
 * dark theme, and somebody on the keyboard has to see what Enter picks.
 */
const RING = "outline outline-2 outline-offset-[-2px] outline-[hsl(var(--focus-ring))]";

export interface AppRailPickerProps {
  /** What the list holds, as its search field says it: "projects". */
  what: string;
  /** The rows for what is typed, in small letters and without spaces around it; every row for nothing. */
  find: (wanted: string) => readonly AppRailPickerRow[];
  /** The one that holds now: it has a tick, and the list opens on it. */
  chosen?: AppRailEntryId;
  onPick: (offer: AppRailOffer) => void;
}

function OfferPicture({ offer: { look, name } }: { offer: AppRailOffer }) {
  if (look.kind === "glyph") return <look.icon className="h-5 w-5 shrink-0" strokeWidth={1.75} aria-hidden="true" />;
  return (
    <EntryPicture
      size={20}
      source={look.source}
      name={look.lettersFrom ?? name}
      seed={look.seed}
      fallbackIcon={look.fallbackIcon}
      iconTone={look.iconTone}
      shape={look.shape}
    />
  );
}

/**
 * The searchable list behind each "Add" row of the plus and behind the project the person is in, in the look of the app's
 * project and agent pickers. Those hold projects or agents alone; this one also has pages, and the built-in entries that
 * were taken off.
 *
 * The caret stays in the search field. The arrows walk the rows from there and Enter picks one, because the menu around
 * it takes the Tab key.
 */
export function AppRailPicker({ what, find, chosen, onPick }: AppRailPickerProps) {
  const [search, setSearch] = useState("");
  /** Null until the arrows or the pointer move it. */
  const [active, setActive] = useState<number | null>(null);
  /** The list was opened, or its highlight last moved, with a key. */
  const [byKey, setByKey] = useState(lastInputWasKey);
  const inputRef = useRef<HTMLInputElement>(null);
  const activeRef = useRef<HTMLDivElement>(null);
  const isMobile = useIsMobile();
  const listId = useId();

  const wanted = search.trim().toLocaleLowerCase();
  const found = find(wanted);
  const chosenKey = chosen && appRailEntryKey(chosen);
  const isChosen = ({ offer }: AppRailPickerRow) => appRailEntryKey(offer) === chosenKey;
  const start = Math.max(0, found.findIndex(wanted ? (row) => !row.context : isChosen));
  // The list can grow shorter under the highlight, when something is added in another window.
  const at = Math.min(active ?? start, found.length - 1);
  const rowId = (index: number) => `${listId}-${index}`;

  useEffect(() => {
    // On a phone the keyboard would cover the list before it was read.
    if (isMobile) return;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 50);
    return () => window.clearTimeout(timer);
  }, [isMobile]);

  useEffect(() => {
    activeRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [at]);

  const onKeyDown = (event: KeyboardEvent) => {
    // The menu around it reads letters as a jump to a row, and the arrows as its own.
    if (event.key !== "Escape" && event.key !== "Tab") event.stopPropagation();
    if (event.nativeEvent.isComposing || found.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      let next = at;
      do next = (next + step + found.length) % found.length;
      while (found[next]!.context && next !== at);
      setActive(next);
      setByKey(true);
    } else if (event.key === "Enter") {
      event.preventDefault();
      onPick(found[at]!.offer);
    }
  };

  return (
    // Sharp text on Windows: the browser puts the field with the caret on a layer of its own, and what is drawn after it on
    // another. So the field is drawn last, field and list each have a square fill, and no rounded box clips them. The 5px
    // keep those squares inside the round corners (14px).
    <div className="w-72 max-w-[calc(100vw-1rem)] rounded-[14px] bg-popover p-[5px]">
      <div className="relative z-10 bg-popover">
        <Search className="pointer-events-none absolute left-[7px] top-[7px] h-4 w-4 text-muted-foreground" aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          aria-expanded
          aria-autocomplete="list"
          aria-controls={listId}
          aria-activedescendant={found.length > 0 ? rowId(at) : undefined}
          aria-label={`Search ${what}`}
          placeholder={`Search ${what}`}
          autoComplete="off"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setActive(null);
            setByKey(true);
          }}
          onKeyDown={onKeyDown}
          className="w-full bg-transparent pb-2.5 pl-[31px] pr-[7px] pt-[5px] text-sm tracking-normal text-foreground outline-none placeholder:text-muted-foreground"
        />
      </div>
      <div className="isolate max-h-[283px] overflow-y-auto bg-popover">
        <div id={listId} role="listbox" aria-label={what} className="px-px pb-px">
          {found.map((row, index) => (
            <Fragment key={appRailEntryKey(row.offer)}>
              {row.apart ? <div role="presentation" className="mx-1.5 my-1 h-px bg-input" /> : null}
              <div
                ref={index === at ? activeRef : undefined}
                id={rowId(index)}
                role="option"
                aria-selected={index === at}
                aria-current={isChosen(row) ? "true" : undefined}
                data-selected={index === at}
                onPointerMove={() => {
                  setActive(index);
                  setByKey(false);
                }}
                onClick={() => onPick(row.offer)}
                className={cn(
                  `relative flex ${DRAWER_ROW} cursor-pointer items-center gap-2.5 rounded-[9px] px-2 py-1 text-sm tracking-normal md:min-h-8`,
                  projectTreeIndentClass(row.depth ?? 0, "picker"),
                  index === at && "bg-accent text-accent-foreground",
                  index === at && byKey && RING,
                )}
              >
                <OfferPicture offer={row.offer} />
                <span className="min-w-0 flex-1 truncate">{row.offer.name}</span>
                {isChosen(row) ? <Check className="h-4 w-4 shrink-0" aria-hidden="true" /> : null}
              </div>
            </Fragment>
          ))}
        </div>
        {found.length === 0 ? <p className="px-3 pb-4 pt-1 text-center text-xs text-muted-foreground">{`No ${what} found`}</p> : null}
      </div>
    </div>
  );
}

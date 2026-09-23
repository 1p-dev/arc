import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Globe2 } from "lucide-react";

import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useIsMobile } from "@/hooks/use-mobile";
import {
  browserTimeZone,
  describeTimeZone,
  filterTimeZones,
  formatZoneClock,
  isKnownTimeZone,
  timeZoneOptions,
  type TimeZoneOption,
} from "@/lib/timezones";
import { cn } from "@/lib/utils";

/** How often the times in an open list move on. */
const CLOCK_TICK_MS = 30_000;

export type TimezonePickerProps = {
  /** The IANA name chosen, such as `Europe/Malta`; empty when none is. */
  value: string | null | undefined;
  onChange: (zone: string) => void;
  /**
   * The zone to suggest first, marked as detected. Defaults to this browser's
   * own; pass `null` to suggest nothing.
   */
  detectedZone?: string | null;
  id?: string;
  /**
   * The id of the visible label. The trigger's name is that label followed by
   * the zone it shows, so a screen reader hears both and voice control can
   * use either.
   */
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
  disabled?: boolean;
  placeholder?: string;
  className?: string;
};

/**
 * The one way to choose a timezone: a trigger showing the zone, opening a
 * searchable list of every zone this browser knows, each with its UTC offset
 * and the time there now. The browser's own zone comes first, marked
 * Detected. Search takes a city, a region or an offset (`malta`, `europe`,
 * `+2`, `UTC-5`, `+5:30`). Arrow keys move, Enter chooses, Escape closes and
 * returns focus to the trigger.
 */
export function TimezonePicker({
  value,
  onChange,
  detectedZone,
  id,
  "aria-labelledby": labelledBy,
  "aria-describedby": describedBy,
  "aria-invalid": invalid,
  disabled = false,
  placeholder = "Choose a timezone",
  className,
}: TimezonePickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [now, setNow] = useState(() => new Date());
  const inputRef = useRef<HTMLInputElement>(null);
  const isMobile = useIsMobile();
  const valueId = useId();

  const detected = detectedZone === undefined ? browserTimeZone() : detectedZone ?? undefined;
  const detectedKnown = detected && isKnownTimeZone(detected) ? detected : undefined;

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    setNow(new Date());
    const timer = window.setInterval(() => setNow(new Date()), CLOCK_TICK_MS);
    return () => window.clearInterval(timer);
  }, [open]);

  // Built only while the list is open: about 420 zones, each with an offset.
  const options = useMemo(
    () => (open ? timeZoneOptions(now, [value, detectedKnown]) : []),
    [open, now, value, detectedKnown],
  );
  const matching = useMemo(() => filterTimeZones(options, query), [options, query]);
  const detectedOption = detectedKnown ? matching.find((option) => option.id === detectedKnown) : undefined;
  const rest = detectedOption ? matching.filter((option) => option.id !== detectedOption.id) : matching;

  const selected = useMemo(
    () => (value && isKnownTimeZone(value) ? describeTimeZone(value, now) : undefined),
    [value, now],
  );

  const pick = (zone: string) => {
    onChange(zone);
    setOpen(false);
  };

  const row = (option: TimeZoneOption, isDetected: boolean) => {
    const isSelected = option.id === value;
    return (
      <CommandItem
        key={option.id}
        value={option.id}
        onSelect={() => pick(option.id)}
        data-timezone={option.id}
        className="min-h-11 cursor-pointer gap-2 px-3 py-1.5"
      >
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-sm text-foreground">{option.city}</span>
            {isDetected ? (
              <span className="shrink-0 rounded-full bg-muted px-1.5 py-px text-[10px] font-medium text-muted-foreground">
                Detected
              </span>
            ) : null}
          </span>
          {option.region ? (
            <span className="block truncate text-xs text-muted-foreground">{option.region}</span>
          ) : null}
        </span>
        <span className="shrink-0 text-right text-xs tabular-nums text-muted-foreground">
          <span className="block">{option.offsetLabel}</span>
          <span className="block">{formatZoneClock(option.id, now)}</span>
        </span>
        <Check
          aria-hidden="true"
          className={cn("h-4 w-4 shrink-0 text-primary", isSelected ? "opacity-100" : "opacity-0")}
        />
        {isSelected ? <span className="sr-only">(chosen)</span> : null}
      </CommandItem>
    );
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          id={id}
          type="button"
          disabled={disabled}
          aria-labelledby={labelledBy ? `${labelledBy} ${valueId}` : undefined}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          className={cn(
            "group flex h-10 w-full min-w-0 items-center gap-2 rounded-md border border-input bg-background px-3 text-left text-sm ring-offset-background transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 aria-[invalid=true]:border-destructive",
            className,
          )}
        >
          <Globe2 aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span id={valueId} className={cn("min-w-0 flex-1 truncate", !selected && "text-muted-foreground")}>
            {selected ? (
              <>
                {/* One text run for the place: the trigger's name is built from
                    it, and some name computations put a space between elements
                    ("Malta , Europe"). */}
                {selected.region ? `${selected.city}, ${selected.region}` : selected.city}
                <span className="text-muted-foreground"> ({selected.offsetLabel})</span>
              </>
            ) : (
              value || placeholder
            )}
          </span>
          <ChevronDown
            aria-hidden="true"
            className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
          />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="bottom"
        arrow
        collisionPadding={8}
        className="w-[min(22rem,calc(100vw-2rem))] p-0"
        onOpenAutoFocus={(event) => {
          // A phone would open its keyboard over the list: focus stays on the panel.
          event.preventDefault();
          if (!isMobile) inputRef.current?.focus();
        }}
      >
        <Command shouldFilter={false} loop label="Search timezones" className="rounded-xl">
          <CommandInput
            ref={inputRef}
            value={query}
            onValueChange={setQuery}
            placeholder="Search city, region or offset (+2)"
          />
          <CommandList label="Timezones" className="max-h-72">
            <CommandEmpty>No timezone matches that.</CommandEmpty>
            {detectedOption ? <CommandGroup heading="Suggested">{row(detectedOption, true)}</CommandGroup> : null}
            {rest.length > 0 ? (
              <CommandGroup heading={detectedOption ? "All timezones" : undefined}>
                {rest.map((option) => row(option, false))}
              </CommandGroup>
            ) : null}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { ContextConnectionSearchMode } from "@/gateway/contextConnectionsApi";
import { searchModeOptions } from "./search-mode";

/**
 * The row's search setting: searched by every search in the project, or only
 * when a search asks for it by name. It sits beside the access control in the
 * same shape, and shows the state the runtime reports for the row, which is
 * named when this project or a level above set it so.
 */
export function SearchModeSelect({
  itemName,
  searchMode,
  hasSubProjects,
  updating,
  onChange,
}: {
  itemName: string;
  searchMode: ContextConnectionSearchMode;
  hasSubProjects: boolean;
  updating: boolean;
  onChange: (mode: ContextConnectionSearchMode) => void;
}) {
  const options = searchModeOptions(hasSubProjects);
  const current = options.find((option) => option.value === searchMode);
  return (
    <>
      <Select
        value={searchMode}
        disabled={updating}
        onValueChange={(value) => {
          if (value !== searchMode) onChange(value as ContextConnectionSearchMode);
        }}
      >
        <SelectTrigger
          className="h-11 min-w-0 flex-1 basis-40 text-xs sm:h-8 sm:w-44 sm:flex-none sm:basis-auto"
          aria-label={`How agents search ${itemName}`}
        >
          <SelectValue>{current?.label}</SelectValue>
        </SelectTrigger>
        <SelectContent className="w-[var(--radix-select-trigger-width)] min-w-72 max-w-[calc(100vw-1rem)]">
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              <span className="block">{option.label}</span>
              <span className="block whitespace-normal text-xs text-muted-foreground">{option.description}</span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <span className="sr-only" aria-live="polite">
        {updating ? `Updating ${itemName}` : current?.label}
      </span>
    </>
  );
}

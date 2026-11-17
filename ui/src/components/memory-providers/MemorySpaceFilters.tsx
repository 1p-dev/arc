import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ALL } from "@/lib/memory-spaces-list";

/**
 * The Memories page's filters for its one list of spaces: the kind each is kept as (a segmented control, as the
 * audience filter above it) and its tag (a menu, since tags are many). Each option's count is what choosing it
 * would leave in the list, with the other filters applied. The row stays one line and scrolls sideways on a
 * phone, as the pills above do; a filter with nothing to choose between is left out.
 */
export function MemorySpaceFilters({
  kinds,
  allCount,
  kind,
  onKind,
  tags,
  tag,
  onTag,
}: {
  kinds: ReadonlyArray<{ kind: string; count: number }>;
  allCount: number;
  kind: string;
  onKind: (next: string) => void;
  tags: ReadonlyArray<{ tag: string; count: number }>;
  tag: string;
  onTag: (next: string) => void;
}) {
  const byKind = kinds.length > 1;
  if (!byKind && tags.length === 0) return null;
  return (
    <div className="-mx-0.5 flex items-center gap-2 overflow-x-auto px-0.5 py-0.5" data-space-filters>
      {byKind ? (
        <Tabs value={kind} onValueChange={onKind} className="shrink-0">
          <TabsList className="h-8 p-0.5 [@media(pointer:coarse)]:h-12" aria-label="Kind of memory space">
            <TabsTrigger value={ALL} className="px-2 py-1 text-xs sm:px-3 [@media(pointer:coarse)]:h-11">
              All <span className="ml-1 tabular-nums text-muted-foreground">{allCount}</span>
            </TabsTrigger>
            {kinds.map((option) => (
              <TabsTrigger key={option.kind} value={option.kind} className="whitespace-nowrap px-2 py-1 text-xs sm:px-3 [@media(pointer:coarse)]:h-11">
                {option.kind} <span className="ml-1 tabular-nums text-muted-foreground">{option.count}</span>
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      ) : null}
      {tags.length > 0 ? (
        <Select value={tag} onValueChange={onTag}>
          <SelectTrigger aria-label="Tag" className="h-8 w-auto shrink-0 gap-2 text-xs [@media(pointer:coarse)]:h-11">
            <SelectValue placeholder="Tag" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All tags</SelectItem>
            {tags.map((option) => (
              <SelectItem key={option.tag} value={option.tag}>
                {option.tag} ({option.count})
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}
    </div>
  );
}

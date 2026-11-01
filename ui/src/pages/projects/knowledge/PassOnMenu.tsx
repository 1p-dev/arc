import { MoreVertical } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Switch } from "@/components/ui/switch";
import { passOnHelp } from "./pass-on";

/** The quiet mark on a row its project does not pass on. */
export function NotPassedOnChip() {
  return (
    <Badge variant="outline" className="text-[10px] font-medium text-muted-foreground">
      Not passed on
    </Badge>
  );
}

/**
 * The ⋮ menu on a row of a project that has sub-projects: the "Pass on to
 * sub-projects" switch, and Remove from project on the project's own rows.
 * The switch shows the row's `passOn` as the runtime reports it: on by
 * default, except the project's own default Workspace, which starts off. A middle level has the switch on what it gets from
 * above too, so it can stop an item reaching the level below. The menu stays
 * open as the switch flips, as the approved mock has it.
 */
export function PassOnMenu({
  itemName,
  passOn,
  receivers,
  updating,
  onPassOnChange,
  onRemove,
}: {
  itemName: string;
  passOn: boolean;
  receivers: readonly string[];
  updating: boolean;
  onPassOnChange: (passOn: boolean) => void;
  /** Only on the project's own rows. */
  onRemove?: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-11 w-11 shrink-0 text-muted-foreground hover:text-foreground sm:h-8 sm:w-8"
          aria-label={`More for ${itemName}`}
        >
          <MoreVertical className="h-4 w-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[300px] max-w-[calc(100vw-1rem)]">
        <DropdownMenuItem
          role="menuitemcheckbox"
          aria-checked={passOn}
          disabled={updating}
          className="items-start gap-3"
          onSelect={(event) => {
            event.preventDefault();
            onPassOnChange(!passOn);
          }}
        >
          <span className="min-w-0 flex-1">
            <span className="block">Pass on to sub-projects</span>
            <span className="block text-xs text-muted-foreground">{passOnHelp(receivers)}</span>
          </span>
          {/* The switch only shows the state; the whole row is the control. */}
          <Switch
            size="sm"
            checked={passOn}
            tabIndex={-1}
            aria-hidden="true"
            className="pointer-events-none mt-0.5"
          />
        </DropdownMenuItem>
        {onRemove ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={onRemove}>Remove from project</DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

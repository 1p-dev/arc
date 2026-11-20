import { Fragment } from "react";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type {
  ContextConnectionFromProject,
  ContextConnectionInheritedAccess,
} from "@/gateway/contextConnectionsApi";
import { inheritedAccessOptions, type KnowledgeEntityType } from "./inherited-row-options";

/**
 * The row's access control on an item the project gets from above: the same
 * control and words as the project's own rows, plus Remove. An option above
 * what the level above has stays in the list, disabled, with the reason under
 * it. The trigger shows the word alone.
 */
export function InheritedAccessSelect({
  itemName,
  entityType,
  fromProject,
  projectName,
  updating,
  onChange,
}: {
  itemName: string;
  entityType: KnowledgeEntityType;
  fromProject: ContextConnectionFromProject;
  projectName: string;
  updating: boolean;
  onChange: (access: ContextConnectionInheritedAccess) => void;
}) {
  const options = inheritedAccessOptions(entityType, fromProject, projectName);
  const current = options.find((option) => option.value === fromProject.access);
  return (
    <>
      <Select
        value={fromProject.access}
        disabled={updating}
        onValueChange={(value) => onChange(value as ContextConnectionInheritedAccess)}
      >
        <SelectTrigger
          className="h-11 min-w-0 flex-1 basis-36 text-xs sm:h-8 sm:w-40 sm:flex-none sm:basis-auto"
          aria-label={`How agents use ${itemName}`}
        >
          <SelectValue>{current?.label}</SelectValue>
        </SelectTrigger>
        <SelectContent className="w-[var(--radix-select-trigger-width)] min-w-72 max-w-[calc(100vw-1rem)]">
          {options.map((option) => (
            <Fragment key={option.value}>
              {option.value === "none" ? <SelectSeparator /> : null}
              <SelectItem
                value={option.value}
                disabled={option.disabled}
                className="data-[disabled]:text-muted-foreground data-[disabled]:opacity-100"
              >
                <span className="block">{option.label}</span>
                {option.reason ? (
                  <span className="block whitespace-normal text-xs text-muted-foreground">{option.reason}</span>
                ) : null}
              </SelectItem>
            </Fragment>
          ))}
        </SelectContent>
      </Select>
      <span className="sr-only" aria-live="polite">
        {updating ? `Updating ${itemName}` : current?.label}
      </span>
    </>
  );
}

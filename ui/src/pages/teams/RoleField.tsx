import { useId } from "react";
import { useFormContext, useWatch } from "react-hook-form";

import { SegmentedFilter, type SegmentedFilterOption } from "@/components/SegmentedFilter";
import { FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { TEAM_LIMITS } from "./team-limits";
import type { RoleChoice } from "./team-members";

/** The role's part of the member sheet's form. */
export type RoleFields = { roleChoice: RoleChoice; roleOther: string };

const ROLE_OPTIONS: ReadonlyArray<SegmentedFilterOption<RoleChoice>> = [
  { value: "manager", label: "Manager" },
  { value: "worker", label: "Worker" },
  { value: "specialist", label: "Specialist" },
  { value: "other", label: "Other" },
];

/**
 * Role: the four words always on screen, one press choosing one, whatever the
 * member's role is now (the shared segmented control, which the house prefers
 * to a dropdown for a few options). Other shows a field for any other word,
 * stored as typed; while it is empty the sheet cannot be saved.
 */
export function RoleField() {
  const hintId = useId();
  const { control, setValue } = useFormContext<RoleFields>();
  const choice = useWatch({ control, name: "roleChoice" });
  return (
    <div className="space-y-2">
      {/* The control names itself "Role" for a screen reader; this is the label on screen. */}
      <p aria-hidden className="text-sm font-medium leading-none">Role</p>
      <SegmentedFilter
        label="Role"
        describedBy={hintId}
        value={choice}
        onChange={(next) => setValue("roleChoice", next, { shouldDirty: true })}
        options={ROLE_OPTIONS}
      />
      {choice === "other" ? (
        <FormField
          control={control}
          name="roleOther"
          render={({ field }) => (
            <FormItem className="space-y-1.5">
              <FormLabel className="sr-only">Other role</FormLabel>
              <FormControl>
                <Input {...field} maxLength={TEAM_LIMITS.role} placeholder="Reviewer" autoComplete="off" />
              </FormControl>
              {field.value.trim() === "" ? (
                <FormDescription className="text-xs">Give the role a name, or choose one above.</FormDescription>
              ) : null}
              <FormMessage className="text-xs" />
            </FormItem>
          )}
        />
      ) : null}
      <p id={hintId} className="text-xs text-muted-foreground">A manager may change this team. Otherwise a role only guides.</p>
    </div>
  );
}

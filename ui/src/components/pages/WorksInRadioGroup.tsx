import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import type { PageItemScope } from "./page-types";

export interface WorksInRadioGroupProps {
  value: PageItemScope;
  onValueChange: (scope: PageItemScope) => void;
  disabled?: boolean;
  /** Accessible label when no visible `<Label>` precedes the group (e.g. inside a tab row's menu). */
  ariaLabel?: string;
}

/**
 * Per-tab Works in choice ("This project" vs "Whole site"), shared by the Add-a-tab step and each tab row's menu
 * in Edit page.
 */
export function WorksInRadioGroup({
  value,
  onValueChange,
  disabled = false,
  ariaLabel,
}: WorksInRadioGroupProps) {
  return (
    <RadioGroup
      value={value}
      disabled={disabled}
      aria-label={ariaLabel}
      onValueChange={(next) => {
        if (next === "project" || next === "site") {
          onValueChange(next);
        }
      }}
      className="gap-3"
    >
      <label className="flex cursor-pointer items-start gap-3 text-sm">
        <RadioGroupItem value="project" className="mt-0.5" />
        <span>
          <span className="font-medium">This project</span>
          <span className="block text-xs text-muted-foreground">
            Follows the project you pick in the sidebar.
          </span>
        </span>
      </label>
      <label className="flex cursor-pointer items-start gap-3 text-sm">
        <RadioGroupItem value="site" className="mt-0.5" />
        <span>
          <span className="font-medium">Whole site</span>
          <span className="block text-xs text-muted-foreground">
            Always sees every project.
          </span>
        </span>
      </label>
    </RadioGroup>
  );
}

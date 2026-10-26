import { useId } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { expiryKey, SHARE_EXPIRY_CHOICES } from "./share-expiry";

/**
 * How long a link works, as the house's compact select (h-8, the menu's 14px
 * rows): 1 day, 7 days, 30 days or No expiry. It answers days, never an
 * instant (A20: the runtime owns time).
 */
export function ShareExpiryField({
  value,
  onChange,
  disabled = false,
  legend = "Link works for",
  className,
}: {
  value: number | null;
  onChange: (days: number | null) => void;
  disabled?: boolean;
  legend?: string;
  className?: string;
}) {
  const id = useId();
  return (
    <div className={cn("flex min-w-0 items-center gap-2", className)}>
      <span id={id} className="shrink-0 text-xs text-muted-foreground">
        {legend}
      </span>
      <Select
        value={expiryKey(value)}
        disabled={disabled}
        onValueChange={(next) => {
          const choice = SHARE_EXPIRY_CHOICES.find((option) => expiryKey(option.days) === next);
          if (choice) onChange(choice.days);
        }}
      >
        <SelectTrigger aria-labelledby={id} className="h-8 w-auto min-w-0 gap-1.5 rounded-lg px-2.5 text-xs">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {SHARE_EXPIRY_CHOICES.map((choice) => (
            <SelectItem key={expiryKey(choice.days)} value={expiryKey(choice.days)}>
              {choice.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

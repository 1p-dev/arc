import { useId } from "react";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { expiryKey, SHARE_EXPIRY_CHOICES } from "./share-expiry";

export function ShareExpiryField({
  value,
  onChange,
  disabled = false,
  legend = "Link works for",
}: {
  value: number | null;
  onChange: (days: number | null) => void;
  disabled?: boolean;
  legend?: string;
}) {
  const id = useId();
  return (
    <fieldset className="space-y-1.5">
      <legend className="text-xs font-medium text-foreground">{legend}</legend>
      <RadioGroup
        className="flex flex-wrap gap-3"
        value={expiryKey(value)}
        disabled={disabled}
        onValueChange={(next) => {
          const choice = SHARE_EXPIRY_CHOICES.find((option) => expiryKey(option.days) === next);
          if (choice) onChange(choice.days);
        }}
      >
        {SHARE_EXPIRY_CHOICES.map((choice) => (
          <div key={expiryKey(choice.days)} className="flex items-center gap-1.5">
            <RadioGroupItem id={`${id}-${expiryKey(choice.days)}`} value={expiryKey(choice.days)} />
            <Label htmlFor={`${id}-${expiryKey(choice.days)}`} className="text-xs font-normal">
              {choice.label}
            </Label>
          </div>
        ))}
      </RadioGroup>
    </fieldset>
  );
}

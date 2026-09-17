import { useId } from "react";
import { providerDataTermsCopy, type ProviderConnectionKind } from "@/lib/provider-data-terms";

/**
 * The box a customer ticks before a provider is connected: the provider has
 * its own data terms, and it is the customer who has checked them. The connect
 * action beside it stays disabled until it is ticked (the caller owns that).
 */
export function ProviderDataTermsConsent({
  providerName,
  kind,
  checked,
  onChange,
  disabled,
}: {
  providerName: string;
  kind: ProviderConnectionKind;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const copy = providerDataTermsCopy(providerName, kind);
  return (
    <div className="rounded-lg border border-border bg-muted/40 p-3 space-y-2" data-provider-data-terms>
      <div className="flex items-start gap-2.5">
        <input
          id={id}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
          aria-describedby={`${id}-detail`}
          className="mt-0.5 h-4 w-4 shrink-0 rounded border-border accent-foreground"
        />
        <label htmlFor={id} className="text-sm leading-snug text-foreground">
          {copy.label}
        </label>
      </div>
      <p id={`${id}-detail`} className="pl-[1.625rem] text-xs leading-relaxed text-muted-foreground">
        {copy.detail}
      </p>
    </div>
  );
}

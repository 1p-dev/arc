import { useId } from "react";
import { ExternalLink } from "lucide-react";
import { providerDataTermsCopy, type ProviderConnectionKind } from "@/lib/provider-data-terms";
import { safeExternalUrl } from "@/lib/provider-links";

/**
 * The box a customer ticks before a provider is connected: the provider has
 * its own data terms, and it is the customer who has checked them. The connect
 * action beside it stays disabled until it is ticked (the caller owns that).
 * Where the provider's catalogue file links its terms and its data-use page
 * (lib/provider-links.ts `dataTermsLinks`, picked for this kind of
 * connection), the box links them, so the check it asks for is one click away.
 */
export function ProviderDataTermsConsent({
  providerName,
  kind,
  checked,
  onChange,
  disabled,
  links,
  judgement,
}: {
  providerName: string;
  kind: ProviderConnectionKind;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  /** The provider's terms and data-use pages for this kind of connection. */
  links?: { terms?: string; dataUse?: string };
  /** A decision model provider, which is also sent the browser pages agents work on. */
  judgement?: boolean;
}) {
  const id = useId();
  const copy = providerDataTermsCopy(providerName, kind, { judgement });
  // A custom endpoint's copy has no link words: it has no catalogue provider.
  const terms = copy.links ? safeExternalUrl(links?.terms) : undefined;
  const dataUse = copy.links ? safeExternalUrl(links?.dataUse) : undefined;
  return (
    // A surface card, as the settings groups are (ui-surfaces: depth from the tier, not a bordered box).
    <div className="space-y-2 rounded-xl bg-card px-4 py-3 shadow-surface" data-provider-data-terms>
      <div className="flex items-start gap-2.5">
        <input
          id={id}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
          aria-describedby={`${id}-detail`}
          className="mt-0.5 h-4 w-4 shrink-0 rounded border-border accent-foreground [@media(pointer:coarse)]:h-5 [@media(pointer:coarse)]:w-5"
        />
        <label htmlFor={id} className="text-sm leading-snug text-foreground">
          {copy.label}
        </label>
      </div>
      <p id={`${id}-detail`} className="pl-[1.625rem] text-xs leading-relaxed text-muted-foreground">
        {copy.detail}
      </p>
      {(terms || dataUse) && (
        <p className="flex flex-wrap gap-x-4 gap-y-1 pl-[1.625rem] text-xs" data-provider-data-terms-links>
          {terms && (
            <a
              href={terms}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
            >
              {copy.links?.terms}
              <ExternalLink aria-hidden="true" className="h-3 w-3" />
            </a>
          )}
          {dataUse && (
            <a
              href={dataUse}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
            >
              {copy.links?.dataUse}
              <ExternalLink aria-hidden="true" className="h-3 w-3" />
            </a>
          )}
        </p>
      )}
    </div>
  );
}

import { Check, ExternalLink } from "lucide-react";
import { BillingChip } from "@/components/routing-list/BillingChip";
import { billingPhraseFromWire, type BillingPhrase } from "@/lib/billingPhrase";
import { isRoutingKind, ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";
import { USED_FOR_WORDS, listSentence } from "@/components/settings/used-for/usedForWords";

/**
 * The terms on an `account-place` card (the `providers` tool's use_for): what the last step of adding an account
 * shows, in the chat. Each kind it switches on, with the last step's words and billing chip; the kinds that stay only
 * when picked; a typical cost from the catalogue; who bills, in the words of the ask-once dialog; and "Your data":
 * what the account receives and the provider's own pages from the catalogue. With no page in the catalogue the card
 * says to check the provider's terms, and claims nothing about them.
 */

export interface AccountPlaceChange {
  kind: "account-place";
  provider: string;
  label: string;
  kinds: RoutingKind[];
  phrase?: BillingPhrase;
  costs: string[];
  sends?: string;
  terms?: string;
  dataUse?: string;
  stayOff: RoutingKind[];
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "") : [];
const https = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  try {
    return new URL(value).protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
};

/** An `account-place` change off the wire, or undefined when it is not one this build can draw. */
export function readAccountPlaceChange(raw: Record<string, unknown>): AccountPlaceChange | undefined {
  const provider = typeof raw.provider === "string" ? raw.provider : "";
  const label = typeof raw.label === "string" ? raw.label : "";
  const first = typeof raw.routingKind === "string" ? raw.routingKind : "";
  const kinds = (strings(raw.routingKinds).length > 0 ? strings(raw.routingKinds) : [first]).filter(isRoutingKind);
  if (!provider || !label || kinds.length === 0) return undefined;
  const phrase = billingPhraseFromWire(raw.phrase);
  const terms = https(raw.terms);
  const dataUse = https(raw.dataUse);
  return {
    kind: "account-place",
    provider,
    label,
    kinds,
    ...(phrase ? { phrase } : {}),
    costs: strings(raw.costs),
    ...(typeof raw.sends === "string" && raw.sends ? { sends: raw.sends } : {}),
    ...(terms ? { terms } : {}),
    ...(dataUse ? { dataUse } : {}),
    stayOff: strings(raw.stayOff).filter(isRoutingKind),
  };
}

function PageLink({ href, children }: { href: string; children: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className="inline-flex items-center gap-1 text-foreground underline-offset-2 hover:underline"
    >
      {children}
      <ExternalLink aria-hidden className="h-3 w-3" />
    </a>
  );
}

export function AccountPlaceTerms({ change, biller }: { change: AccountPlaceChange; biller: string }) {
  return (
    <div className="mt-1.5 space-y-2 text-[11px] text-muted-foreground" data-account-place-terms>
      <ul aria-label={`What ${change.label} will be used for`} className="divide-y divide-border rounded-lg border border-border px-2">
        {change.kinds.map((kind) => (
          <li key={kind} data-account-place-kind={kind} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1.5">
            <Check aria-hidden className="h-3.5 w-3.5 shrink-0 text-[hsl(var(--status-done))]" />
            <span className="min-w-[7rem] font-medium text-foreground">{ROUTING_KIND_LABELS[kind]}</span>
            <span className="min-w-0 flex-1">{USED_FOR_WORDS.on}</span>
            <BillingChip phrase={change.phrase} />
          </li>
        ))}
      </ul>
      {change.stayOff.length > 0 ? (
        <p data-account-place-stay-off>
          {USED_FOR_WORDS.off} {listSentence(change.stayOff.map((kind) => ROUTING_KIND_LABELS[kind]))}.
        </p>
      ) : null}
      {change.costs.length > 0 ? (
        <p data-account-place-costs>
          <span className="font-medium text-foreground/80">Typical cost:</span> {change.costs.join("; ")}
        </p>
      ) : null}
      <p>
        {biller} bills for this. Once it is on, Player One may use it without asking, and each use is charged to you.
        Switch it off on the Accounts page at any time.
      </p>
      <div data-account-place-data>
        <p>
          <span className="font-medium text-foreground/80">Your data:</span> {change.sends ?? `${biller} receives what each use needs.`}
        </p>
        {change.terms || change.dataUse ? (
          <p className="mt-0.5 flex flex-wrap gap-x-3 gap-y-1">
            {change.terms ? <PageLink href={change.terms}>{`Read ${biller}'s terms`}</PageLink> : null}
            {change.dataUse ? <PageLink href={change.dataUse}>{`How ${biller} uses your data`}</PageLink> : null}
          </p>
        ) : (
          <p className="mt-0.5" data-account-place-check-terms>
            Check {biller}&apos;s terms before you allow it.
          </p>
        )}
      </div>
    </div>
  );
}

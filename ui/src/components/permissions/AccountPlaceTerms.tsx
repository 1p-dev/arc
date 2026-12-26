import { ExternalLink } from "lucide-react";
import { billingCanCost, billingPhraseFromWire, type BillingPhrase } from "@/lib/billingPhrase";
import { parsePlanQuestion, type PlanQuestion } from "@/lib/planQuestion";
import { isRoutingKind, ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";
import { USED_FOR_WORDS, listSentence } from "@/components/settings/used-for/usedForWords";
import { ALLOW_MEANS } from "./account-plan-change";
import { AccountUseRow } from "./AccountUseRow";

/**
 * The terms on an `account-place` card (the `providers` tool's use_for): what the last step of adding an account
 * shows, in the chat. Each kind it switches on, with the last step's words and billing chip; the kinds that stay only
 * when picked; a typical cost from the catalogue; who bills, in the words of the ask-once dialog; and "Your data":
 * what the account receives and the provider's own pages from the catalogue. With no page in the catalogue the card
 * says to check the provider's terms, and claims nothing about them. A card that also asks whether the account is on a
 * plan is drawn by `AccountPlanTerms`.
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
  /** The card also asks whether the account is on a plan: what either answer switches on, and how it bills. */
  planQuestion?: PlanQuestion;
  /** Switching Chat on for this account ends the Player One free trial. */
  endsTrial?: true;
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
  const planQuestion = parsePlanQuestion(raw.planQuestion);
  if (raw.planQuestion !== undefined && !planQuestion) return undefined;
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
    ...(planQuestion ? { planQuestion } : {}),
    ...(raw.endsTrial === true ? { endsTrial: true as const } : {}),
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

/** "Your data": what the account receives, and the provider's own pages from the catalogue. */
export function AccountDataTerms({ change, biller }: { change: AccountPlaceChange; biller: string }) {
  return (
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
  );
}

export function AccountPlaceTerms({ change, biller }: { change: AccountPlaceChange; biller: string }) {
  // The card also comes for an account that can't bill, when Chat on it ends the free trial. An unknown phrase may bill.
  const canBill = change.phrase === undefined || billingCanCost(change.phrase);
  return (
    <div className="mt-1.5 space-y-2 text-[11px] text-muted-foreground" data-account-place-terms>
      <ul aria-label={`What ${change.label} will be used for`} className="divide-y divide-border rounded-lg border border-border px-2">
        {change.kinds.map((kind) => (
          <AccountUseRow key={kind} kind={kind} on note={USED_FOR_WORDS.on} phrase={change.phrase} />
        ))}
      </ul>
      {change.stayOff.length > 0 ? (
        <p data-account-place-stay-off>
          {USED_FOR_WORDS.off} {listSentence(change.stayOff.map((kind) => ROUTING_KIND_LABELS[kind]))}.
        </p>
      ) : null}
      {canBill && change.costs.length > 0 ? (
        <p data-account-place-costs>
          <span className="font-medium text-foreground/80">Typical cost:</span> {change.costs.join("; ")}
        </p>
      ) : null}
      <p>
        {canBill
          ? `${biller} bills for this. Once it is on, Arc may use it without asking, and each use is charged to you. Switch it off on the Accounts page at any time.`
          : ALLOW_MEANS}
      </p>
      <AccountDataTerms change={change} biller={biller} />
    </div>
  );
}

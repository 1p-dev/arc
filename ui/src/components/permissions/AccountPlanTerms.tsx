import { useEffect, useState } from "react";
import { EitherLine } from "@/components/EitherLine";
import { PlanSwitch } from "@/components/PlanSwitch";
import { USED_FOR_WORDS, listSentence } from "@/components/settings/used-for/usedForWords";
import { useGateway } from "@/gateway/hooks";
import { loadProviderAccounts, type ProviderAccountsMap } from "@/gateway/providerAccounts";
import { accountDisplayName } from "@/lib/accountName";
import { disambiguateAccountNames } from "@/lib/accountNameDisambiguate";
import { planWordsFor } from "@/lib/planQuestion";
import { providerDisplayName } from "@/lib/provider-display";
import { ROUTING_KIND_LABELS } from "@/lib/provider-kinds";
import { AccountDataTerms } from "./AccountPlaceTerms";
import { AccountUseRow } from "./AccountUseRow";
import { ALLOW_MEANS, noteOf, usesWithAnswer, type AccountPlanChange } from "./account-plan-change";

function namesOf(accounts: ProviderAccountsMap | null): Record<string, string> {
  return disambiguateAccountNames(
    Object.values(accounts?.profiles ?? {}).map((row) => {
      const serviceLabel = row.providerDisplay?.displayName ?? providerDisplayName(row.provider);
      return {
        id: row.id,
        name: accountDisplayName({
          accountName: row.customName,
          email: accounts?.byProfile[row.id]?.email,
          providerName: serviceLabel,
        }),
        serviceLabel,
      };
    }),
  );
}

/** The accounts' names, read only when the card has one to name. Until then, or when the read fails, there are none. */
function useAccountNames(wanted: boolean): Record<string, string> {
  const gateway = useGateway();
  const [names, setNames] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    void loadProviderAccounts(gateway)
      .then((accounts) => {
        if (live) setNames(namesOf(accounts));
      })
      .catch(() => {
        // The card then says "A plan you have" in place of the name.
      });
    return () => {
      live = false;
    };
  }, [gateway, wanted]);
  return names;
}

/**
 * The terms of a card that asks whether the account is on a plan: the uses, how
 * they bill and the price all follow the switch, which starts on. The answer is
 * the card's to keep, since its buttons send it.
 */
export function AccountPlanTerms({
  change,
  biller,
  onPlan,
  onChange,
  disabled,
}: {
  change: AccountPlanChange;
  biller: string;
  onPlan: boolean;
  onChange: (onPlan: boolean) => void;
  disabled?: boolean;
}) {
  const question = change.planQuestion;
  const names = useAccountNames(Object.keys(question.coveredBy).length > 0);
  const uses = usesWithAnswer(change, onPlan);
  const costs = change.costs.join("; ");
  const cost = (label: string) => (
    <>
      <span className="font-medium text-foreground/80">{label}</span> {costs}
    </>
  );
  return (
    <div className="mt-1.5 space-y-2 text-[11px] text-muted-foreground" data-account-place-terms data-account-plan-terms>
      <ul aria-label={`What ${change.label} will be used for`} className="divide-y divide-border rounded-lg border border-border px-2">
        {change.kinds.map((kind) => (
          <AccountUseRow
            key={kind}
            kind={kind}
            on={uses.includes(kind)}
            note={noteOf(change, kind, onPlan, (id) => names[id])}
            phrase={onPlan ? question.on : question.off}
          />
        ))}
      </ul>
      {change.stayOff.length > 0 ? (
        <p data-account-place-stay-off>
          {USED_FOR_WORDS.off} {listSentence(change.stayOff.map((kind) => ROUTING_KIND_LABELS[kind]))}.
        </p>
      ) : null}
      {costs ? (
        <div data-account-place-costs>
          <EitherLine showOn={onPlan} on={cost("Cost after the included credits:")} off={cost("Typical cost:")} />
        </div>
      ) : null}
      <p data-account-plan-effect>
        {uses.length > 0
          ? ALLOW_MEANS
          : "Arc won't use this account by itself. You can still pick it, and you can change this on the Accounts page at any time."}
      </p>
      <AccountDataTerms change={change} biller={biller} />
      <div className="border-t border-border pt-2">
        <PlanSwitch
          compact
          words={planWordsFor(question.words, change.label)}
          onPlan={onPlan}
          disabled={disabled}
          onChange={onChange}
        />
      </div>
    </div>
  );
}

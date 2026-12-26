import { Squiggle } from "./CompactionDivider";
import { displayModelName, providerAccountTypeLabel } from "@/components/modelProviders";
import { getCachedProviderAccounts } from "@/gateway/providerAccounts";
import type { AccountKind } from "@/lib/accountKind";
import { MODEL_SWITCH_ACTOR_WORDS, type ModelInitiatedBy } from "@/lib/modelInitiatedBy";
import { sharedAccountKind } from "@/lib/providerAccountKind";
import { useSingleModel } from "@/monitors/hooks";

interface ModelSwitchDividerProps {
  provider?: string;
  modelId?: string;
  credentialType?: string;
  accountKind?: AccountKind;
  /** Set only when the AGENT moved the session, via its own `models` tool, or
   *  Auto chose the model for a chat started on Auto. The operator has no other
   *  way to tell that apart from their own picker change, and the switch is not
   *  gated, so the divider has to say it (#331). */
  initiatedBy?: ModelInitiatedBy;
  animateEntrance?: boolean;
  /** Effort level in effect at the switch point — shown as "· <level>" so the
   *  one squiggle tells the whole story. A simultaneous model+effort change is
   *  folded into this divider by the runtime readers (no second squiggle). */
  thinkingLevel?: string;
}

/**
 * Whether the divider must leave out how the switch's account bills, and name the provider alone, going by the accounts
 * the page has read. It can't see an own key that took over from a used-up plan and was removed since: the transcript
 * records the kind only when the model changes.
 * - a switch recorded as included, while the provider also has another kind of account: when the plan is used up the
 *   chat moves on to that one, and the same model draws no second divider;
 * - a switch recorded without a kind, while every account now is included: an own key may have been removed since, so
 *   neither "Included" nor "API" is known.
 */
function billingUnknown(provider: string, recorded: AccountKind | undefined): boolean {
  const kindsNow = Object.values(getCachedProviderAccounts()?.profiles ?? {})
    .filter((account) => account.provider.toLowerCase() === provider.toLowerCase())
    .map((account) => account.accountKind);
  if (recorded === "included") return kindsNow.some((kind) => kind !== "included");
  return !recorded && sharedAccountKind(kindsNow) === "included";
}

/**
 * Wavy divider drawn where the session's model changed mid-conversation. The
 * runtime surfaces transcript `model_change` records (after conversation has
 * begun) as `__playerOne.kind:"model_change"` markers; this renders them as
 * `~~~ Switched to <model> · <effort> ~~~` in line with the timeline, so model
 * switches (picker, sessions.patch, sticky fallback promotion) are visible in
 * the replay. The model goes by its catalogue name, as in the model picker, and by its id where the catalogue has no
 * such model; the full ref is in the hover title.
 *
 * A switch the AGENT made for itself adds `· by the agent`. That case is
 * otherwise indistinguishable from the operator's own picker change, and the
 * agent is deliberately not prevented from switching, so the divider is where
 * an operator finds out (#331).
 */
export function ModelSwitchDivider({ provider, modelId, credentialType, accountKind, initiatedBy, thinkingLevel, animateEntrance = false }: ModelSwitchDividerProps) {
  const model = useSingleModel(provider ?? null, modelId ?? null);
  const label = modelId ?? provider;
  if (!label) return null;
  const name = model ? displayModelName(model) : label;
  // How the provider's accounts are billed comes from its catalogue account
  // block, which the header's account read (onboard.status, loaded on every
  // page) already holds: no request of its own.
  const accountType = provider
    ? providerAccountTypeLabel(provider, {
        ...(billingUnknown(provider, accountKind) ? {} : { type: credentialType, ...(accountKind ? { accountKind } : {}) }),
        catalogueAccount: getCachedProviderAccounts()?.catalogueAccounts?.[provider.toLowerCase()],
      })
    : undefined;
  const effort = thinkingLevel ? (EFFORT_LABELS[thinkingLevel] ?? thinkingLevel) : undefined;
  const actor = initiatedBy ? MODEL_SWITCH_ACTOR_WORDS[initiatedBy] : undefined;
  return (
    <div
      className="my-3 flex items-center gap-3 select-none"
      title={`${provider && modelId ? `${provider}/${modelId}` : label}${accountType ? ` · ${accountType}` : ""}${effort ? ` · effort: ${effort}` : ""}${actor ? ` · ${actor}` : ""}`}
    >
      <Squiggle animate={animateEntrance} />
      <span className="shrink-0 text-[11px] text-muted-foreground">
        Switched to <span className="font-medium text-foreground/70">{name}</span>
        {accountType && (
          <>
            {" · "}
            <span className="font-medium text-foreground/70">{accountType}</span>
          </>
        )}
        {effort && (
          <>
            {" · "}
            <span className="font-medium text-foreground/70">{effort}</span>
          </>
        )}
        {actor && (
          <>
            {" · "}
            <span className="font-medium text-foreground/70">{actor}</span>
          </>
        )}
      </span>
      <Squiggle animate={animateEntrance} />
    </div>
  );
}

const EFFORT_LABELS: Record<string, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  ultra: "Ultra",
  adaptive: "Adaptive",
};

/**
 * Wavy divider drawn where the session's effort (thinking level) changed —
 * the effort twin of ModelSwitchDivider. The runtime surfaces transcript
 * thinking markers (pi `thinking_level_change` records and the embedded
 * runner's `thinking-snapshot` custom records) as
 * `__playerOne.kind:"thinking_level_change"` after conversation has begun;
 * this renders them as `~~~ Effort → <level> ~~~` in line with the timeline.
 * The record is written when a run first executes with the new level, so the
 * divider marks the point the change took effect.
 */
export function EffortSwitchDivider({ level, animateEntrance = false }: { level?: string; animateEntrance?: boolean }) {
  if (!level) return null;
  const label = EFFORT_LABELS[level] ?? level;
  return (
    <div className="my-3 flex items-center gap-3 select-none" title={`Effort: ${label}`}>
      <Squiggle animate={animateEntrance} />
      <span className="shrink-0 text-[11px] text-muted-foreground">
        Effort <span className="font-medium text-foreground/70">{label}</span>
      </span>
      <Squiggle animate={animateEntrance} />
    </div>
  );
}

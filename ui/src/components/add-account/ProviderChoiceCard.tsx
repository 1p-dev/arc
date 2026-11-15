import { useId } from "react";
import { Check, Globe } from "lucide-react";
import { CHIP_BASE, CHIP_NEUTRAL } from "@/components/chat/model-picker/pickerStyles";
import { ProviderLogo } from "@/components/ProviderLogo";
import { BillingChip } from "@/components/routing-list/BillingChip";
import { providerGroup } from "@/lib/provider-groups";
import { cn } from "@/lib/utils";
import { CONNECT_METHOD_LABELS, type ProviderChoice } from "./catalogue";

/**
 * One provider in the chooser: a surface card that rises a tier on hover
 * (ui-surfaces), with its logo and name, one or two lines of what it is, how it
 * connects and how a new account bills (the shared billing chip), what it is for
 * (its groups, in the rail's words), and whether an account of it is already
 * connected. The whole card is the button; its name is the button's name and
 * the rest describes it, so a screen reader hears "Claude Subscription" and then
 * the facts.
 */
export function ProviderChoiceCard({
  choice,
  connected,
  recommended,
  onPick,
}: {
  choice: ProviderChoice;
  /** How many accounts of this card are stored already. */
  connected: number;
  recommended: boolean;
  onPick: (choice: ProviderChoice) => void;
}) {
  const nameId = useId();
  const factsId = useId();
  const groups = choice.groups.map((id) => providerGroup(id).label).join(" · ");
  return (
    <button
      type="button"
      data-provider-card={choice.id}
      data-recommended={recommended || undefined}
      aria-labelledby={nameId}
      aria-describedby={factsId}
      onClick={() => onPick(choice)}
      className={cn(
        "flex h-full w-full min-w-0 items-start gap-3 rounded-xl bg-card p-3.5 text-left shadow-surface",
        "transition-shadow duration-150 ease-out hover:shadow-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 focus-visible:ring-offset-1",
      )}
    >
      <ProviderLogo
        providerId={choice.logo.providerId}
        src={choice.logo.src}
        name={choice.name}
        className="h-9 w-9 rounded-[10px]"
        fallbackClassName={choice.logo.colorClass}
        fallback={choice.method === "endpoint" ? <Globe className="h-4 w-4" /> : undefined}
      />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-start justify-between gap-2">
          <span id={nameId} className="min-w-0 text-sm font-medium leading-5 text-foreground">
            {choice.name}
          </span>
          {connected > 0 ? (
            <span
              data-connected
              className={cn(
                CHIP_BASE,
                "gap-1 bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))]",
              )}
            >
              <Check aria-hidden="true" className="h-3 w-3" strokeWidth={2.5} />
              {connected > 1 ? `${connected} connected` : "Connected"}
            </span>
          ) : null}
        </span>
        <span id={factsId} className="block">
          <span className="mt-0.5 line-clamp-2 block text-xs leading-[1.125rem] text-muted-foreground">
            {choice.description}
          </span>
          <span className="mt-2 flex flex-wrap items-center gap-1.5">
            <span className={cn(CHIP_BASE, CHIP_NEUTRAL)}>{CONNECT_METHOD_LABELS[choice.method]}</span>
            <BillingChip phrase={choice.phrase} />
            {recommended ? <span className="sr-only">Recommended.</span> : null}
          </span>
          {groups ? (
            <span className="mt-1.5 block text-[11px] leading-4 text-muted-foreground" data-provider-groups>
              {groups}
            </span>
          ) : null}
        </span>
      </span>
    </button>
  );
}

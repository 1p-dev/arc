import { useId } from "react";
import { Check, Globe } from "lucide-react";
import { CHIP_BASE, CHIP_NEUTRAL, CHIP_OUTLINE } from "@/components/chat/model-picker/pickerStyles";
import { ProviderLogo } from "@/components/ProviderLogo";
import { ProviderCapabilities } from "@/components/ProviderCapabilities";
import { BillingChip } from "@/components/routing-list/BillingChip";
import { providerGroup } from "@/lib/provider-groups";
import { cn } from "@/lib/utils";
import { connectLabelOf, type ProviderChoice } from "./catalogue";

/**
 * One provider in the chooser: a surface card that rises a tier on hover
 * (ui-surfaces), with its logo and name, one or two lines of what it is, how it
 * connects and how a new account bills (the shared billing chip), whether an
 * account of it is already connected, and last, under everything else, what it
 * can do (`ProviderCapabilities`: its groups, in the rail's words, for this
 * card's way of connecting). The whole card is the button; its name is the button's name and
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
        // Set up in a chat, not signed in here: a dashed edge marks the card that works differently (Frank, 26 Nov 2026).
        choice.method === "assistant" && "outline-dashed outline-2 -outline-offset-2 outline-foreground/70",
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
                "gap-1 bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--tone-success-fg))]",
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
            <span className={cn(CHIP_BASE, CHIP_NEUTRAL)}>{connectLabelOf(choice)}</span>
            <BillingChip phrase={choice.phrase} />
            {recommended ? <span className="sr-only">Recommended.</span> : null}
          </span>
          {choice.memory ? (
            // A memory provider serves no routing kind: what it does is its group, Memory.
            <span className="mt-1.5 flex flex-wrap gap-1" data-provider-capabilities>
              <span className="sr-only">What it can do: </span>
              <span data-capability="memory" className={cn(CHIP_BASE, CHIP_OUTLINE)}>
                {providerGroup("memory").label}
              </span>
            </span>
          ) : (
            <ProviderCapabilities serves={choice.serves} label="What it can do:" className="mt-1.5" />
          )}
        </span>
      </span>
    </button>
  );
}

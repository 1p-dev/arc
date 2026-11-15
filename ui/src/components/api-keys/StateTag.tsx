import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { AVAILABILITY_TONE_CLASSES } from "@/lib/modelAvailability";
import { cn } from "@/lib/utils";

/**
 * A state beside a name on the LLM Endpoints and API keys pages: an endpoint
 * turned off or with no models, a key expired or revoked, a count.
 *
 * `intent` is a state someone chose (an endpoint turned off in the runtime's
 * settings): the solid red with white text the availability map owns.
 * `automatic` arrived on its own (expired, no models): an opaque amber tint,
 * so its words never sit on a translucent fill. `neutral` is a plain fact
 * (revoked and done with, a model count).
 */
export type StateTagTone = "neutral" | "automatic" | "intent";

const TONE_CLASSES: Record<StateTagTone, string> = {
  neutral: "border-transparent bg-[color-mix(in_srgb,hsl(var(--muted-foreground))_14%,hsl(var(--card)))] text-muted-foreground",
  automatic:
    "border-transparent bg-[color-mix(in_srgb,hsl(var(--tone-warning))_16%,hsl(var(--card)))] text-[hsl(var(--tone-warning-fg))]",
  intent: cn("border-transparent", AVAILABILITY_TONE_CLASSES.intent),
};

export function StateTag({
  tone = "neutral",
  title,
  children,
}: {
  tone?: StateTagTone;
  title?: string;
  children: ReactNode;
}) {
  return (
    <Badge variant="outline" className={cn("whitespace-nowrap font-medium", TONE_CLASSES[tone])} title={title}>
      {children}
    </Badge>
  );
}

import { Fragment } from "react";
import { CHIP_BASE, CHIP_OUTLINE } from "@/components/chat/model-picker/pickerStyles";
import { kindsInWords } from "@/components/provider-detail/billing-lines";
import { capabilitiesOf } from "@/lib/provider-groups";
import { ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";
import { cn } from "@/lib/utils";

/**
 * What a provider or an account can do, as small outlined chips in the Add an
 * account dialog's group words (Chat, Decisions, Images, Voice, Web search,
 * Embeddings) and its order. Outlined, so they read apart from the filled chips
 * that say how a card connects and bills. The kinds are always the runtime's
 * answer: a new account's `newAccount` preview on a card and beside its form, a
 * stored account's Used for answer on its details. A chip's title names the
 * kinds behind it where they differ from its word ("Transcription and spoken
 * replies" behind Voice). Spans only, so it sits inside a card's button; a
 * screen reader hears the words as a list. Nothing renders for no kinds.
 */
export function ProviderCapabilities({
  serves,
  label,
  className,
}: {
  serves: readonly RoutingKind[];
  /** Words a screen reader hears first, where nothing on screen names the chips (a card). */
  label?: string;
  className?: string;
}) {
  const capabilities = capabilitiesOf(serves);
  if (capabilities.length === 0) return null;
  return (
    <span className={cn("flex flex-wrap gap-1", className)} data-provider-capabilities>
      {label ? <span className="sr-only">{label} </span> : null}
      {capabilities.map((capability, index) => {
        const detail = kindsInWords(capability.kinds.map((kind) => ROUTING_KIND_LABELS[kind]));
        return (
          <Fragment key={capability.id}>
            <span
              data-capability={capability.id}
              title={detail === capability.label ? undefined : detail}
              className={cn(CHIP_BASE, CHIP_OUTLINE)}
            >
              {capability.label}
            </span>
            {index < capabilities.length - 1 ? <span className="sr-only">, </span> : null}
          </Fragment>
        );
      })}
    </span>
  );
}

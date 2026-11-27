import { CHIP_BASE, CHIP_OUTLINE } from "@/components/chat/model-picker/pickerStyles";
import { ProviderCapabilities } from "@/components/ProviderCapabilities";
import { onlyHarnessLabel } from "@/lib/machineSignIn";
import { capabilitiesOf } from "@/lib/provider-groups";
import type { RoutingKind } from "@/lib/provider-kinds";
import { cn } from "@/lib/utils";
import { DETAIL_CARD, DetailSection } from "./DetailSection";

/**
 * What the account can do, closing the modal's left column under its usage and
 * billing: the same chips as the Add an account dialog's cards and its "About"
 * panel (`ProviderCapabilities`), from the account's Used for answer
 * (`providers.usedFor`), so it is what this account serves rather than what the
 * provider offers. An account that serves one harness and no kind (a sign-in
 * held on a computer: the answer's `onlyHarness`) has one chip, the harness.
 * Nothing renders without an answer.
 */
export function CapabilitiesSection({ serves, onlyHarness }: { serves: readonly RoutingKind[]; onlyHarness?: string }) {
  if (onlyHarness) {
    return (
      <DetailSection title="What it can do" description="What this account serves.">
        <div className={DETAIL_CARD} data-provider-detail-capabilities>
          <span className="flex flex-wrap gap-1 px-4 py-3" data-provider-capabilities>
            <span data-capability={`harness:${onlyHarness}`} className={cn(CHIP_BASE, CHIP_OUTLINE)}>
              {onlyHarnessLabel(onlyHarness)}
            </span>
          </span>
        </div>
      </DetailSection>
    );
  }
  if (capabilitiesOf(serves).length === 0) return null;
  return (
    <DetailSection title="What it can do" description="What this account serves.">
      <div className={DETAIL_CARD} data-provider-detail-capabilities>
        <ProviderCapabilities serves={serves} className="px-4 py-3" />
      </div>
    </DetailSection>
  );
}

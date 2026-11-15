import { ProviderCapabilities } from "@/components/ProviderCapabilities";
import { capabilitiesOf } from "@/lib/provider-groups";
import type { RoutingKind } from "@/lib/provider-kinds";
import { DETAIL_CARD, DetailSection } from "./DetailSection";

/**
 * What the account can do, closing the modal's left column under its usage and
 * billing: the same chips as the Add an account dialog's cards and its "About"
 * panel (`ProviderCapabilities`), from the account's Used for answer
 * (`providers.usedFor`), so it is what this account serves rather than what the
 * provider offers. Nothing renders without an answer.
 */
export function CapabilitiesSection({ serves }: { serves: readonly RoutingKind[] }) {
  if (capabilitiesOf(serves).length === 0) return null;
  return (
    <DetailSection title="What it can do" description="What this account serves.">
      <div className={DETAIL_CARD} data-provider-detail-capabilities>
        <ProviderCapabilities serves={serves} className="px-4 py-3" />
      </div>
    </DetailSection>
  );
}

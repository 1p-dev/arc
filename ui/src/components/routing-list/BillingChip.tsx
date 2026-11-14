import { billingCanCost, billingTitle, BILLING_LABELS } from "@/lib/billingPhrase";
import { CHIP_BASE, CHIP_NEUTRAL, CHIP_WARN } from "@/components/chat/model-picker/pickerStyles";
import { cn } from "@/lib/utils";
import type { BillingChipProps } from "./types";

/**
 * How a row bills, as one small chip: the picker's neutral chip for what costs
 * nothing more, and its amber one where a use can add to a bill, so the colour
 * means one thing (a meaning without a colour cue is a missed scan aid). The
 * words are the five phrases, and the title says what each means.
 */
export function BillingChip({ phrase, className }: BillingChipProps) {
  if (!phrase) return null;
  return (
    <span
      data-billing={phrase}
      title={billingTitle(phrase)}
      className={cn(CHIP_BASE, billingCanCost(phrase) ? CHIP_WARN : CHIP_NEUTRAL, className)}
    >
      {BILLING_LABELS[phrase]}
    </span>
  );
}

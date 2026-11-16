import { cn } from "@/lib/utils";

/**
 * The account's plan as a small tag ("Max", "Plus", "SuperGrok"), beside its name in the account window's subtitle
 * and in the header's provider panel. The kind tag's shape (`AccountKindLabel`) in the foreground tone, so the plan
 * reads as a fact of this account and the kind as a quiet word about what sort of account it is.
 */
export function PlanTag({ plan, className }: { plan: string | undefined; className?: string }) {
  if (!plan) return null;
  return (
    <span
      data-plan-tag
      className={cn(
        "shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold leading-none text-foreground",
        className,
      )}
    >
      {plan}
    </span>
  );
}

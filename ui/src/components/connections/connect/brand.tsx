import { type ReactNode } from "react";
import { Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { type ConnectionStep } from "../connection-model";
import { type Brand } from "./brand-model";

/** The primary action, in the provider's colour when it has one, else the theme's own. */
export function BrandButton({
  children,
  branded,
  disabled,
  onClick,
}: {
  children: ReactNode;
  branded: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      size="sm"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "min-w-24 flex-1 sm:flex-none",
        branded && "bg-[var(--brand)] text-white hover:bg-[var(--brand)] hover:opacity-90",
      )}
    >
      {children}
    </Button>
  );
}

/** The provider's mark on a white tile, as the brands draw themselves, in either theme. */
export function BrandMark({ brand, size = "md" }: { brand: Brand; size?: "md" | "lg" }) {
  const box = size === "lg" ? "h-16 w-16 rounded-2xl" : "h-11 w-11 rounded-xl";
  const mark = size === "lg" ? "h-9 w-9" : "h-6 w-6";
  return (
    <div className={cn("flex shrink-0 items-center justify-center border border-black/5 bg-white shadow-sm", box)}>
      {brand.icon ? (
        <img src={brand.icon} alt="" className={mark} />
      ) : (
        <span className="text-base font-semibold text-neutral-700">{brand.label.charAt(0)}</span>
      )}
    </div>
  );
}

/** Where the person is: choose, set up at the provider, sign in. */
export function Progress({ steps, stage, brand }: { steps: ConnectionStep[]; stage: number; brand: Brand }) {
  const labels = [
    ...steps.map((step) => (step.stage === "credentials" ? `Set up ${brand.name}` : "Choose")),
    "Sign in",
  ];
  return (
    <ol className="flex items-center gap-1.5 text-xs" aria-label="Steps">
      {labels.map((label, index) => {
        const done = index < stage;
        const current = index === stage;
        return (
          <li key={`${label}-${index}`} className="flex min-w-0 items-center gap-1.5">
            {index > 0 && <span className="h-px w-3 shrink-0 bg-border sm:w-5" aria-hidden="true" />}
            <span
              className={cn(
                "flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold",
                done || current ? "bg-[var(--brand)] text-white" : "bg-muted text-muted-foreground",
              )}
              aria-hidden="true"
            >
              {done ? <Check className="h-3 w-3" /> : index + 1}
            </span>
            <span
              // One weight for every step, so the current one never moves the steps after it.
              className={cn("truncate font-medium", current ? "text-foreground" : "text-muted-foreground")}
              aria-current={current ? "step" : undefined}
            >
              {label}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

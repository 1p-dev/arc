/**
 * PLACEHOLDER until the components-a lane merges (planning/ui-cards/BUILD.md S8).
 * Unstyled: only the structure the host needs to prove the contract. The canon
 * compiles the `label` shorthand (S1); a `child` reference still draws when a
 * card carries one.
 */
import type { ReactNode } from "react";
import type { ActionProp, ComponentProps } from "./contract";

export type ButtonProps = { label?: string; variant?: string; action?: ActionProp; child?: ReactNode; busy?: boolean };

export default function Button({ label, variant, action, child, busy, readOnly, onAction }: ComponentProps<ButtonProps>) {
  return (
    <button
      type="button"
      data-view="Button"
      data-variant={variant ?? "default"}
      disabled={readOnly || busy === true}
      aria-busy={busy === true || undefined}
      onClick={() => {
        if (!readOnly && action?.event) onAction(action.event);
      }}
      className="rounded-md border px-3 py-1.5 text-sm disabled:opacity-60"
    >
      {typeof label === "string" && label ? label : child}
    </button>
  );
}

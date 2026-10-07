/**
 * PLACEHOLDER until the components-a lane merges (planning/ui-cards/BUILD.md S8).
 * Unstyled: only the structure the host needs to prove the contract.
 */
import type { ComponentProps } from "./contract";

export type RowProps = { justify?: string; align?: string };

export default function Row({ children, justify }: ComponentProps<RowProps>) {
  return (
    <div
      data-view="Row"
      data-justify={justify}
      className="flex min-w-0 flex-row flex-wrap gap-2"
      style={justify === "end" ? { justifyContent: "flex-end" } : undefined}
    >
      {children}
    </div>
  );
}

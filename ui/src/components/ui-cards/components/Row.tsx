/**
 * PLACEHOLDER until the components-a lane merges (planning/ui-cards/BUILD.md S8).
 * Unstyled: only the structure the host needs to prove the contract.
 */
import type { ComponentProps } from "./contract";

export type RowProps = { alignment?: string; distribution?: string };

export default function Row({ children, distribution }: ComponentProps<RowProps>) {
  return (
    <div
      data-view="Row"
      data-distribution={distribution}
      className="flex min-w-0 flex-row flex-wrap gap-2"
      style={distribution === "end" ? { justifyContent: "flex-end" } : undefined}
    >
      {children}
    </div>
  );
}

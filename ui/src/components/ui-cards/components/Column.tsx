/**
 * PLACEHOLDER until the components-a lane merges (planning/ui-cards/BUILD.md S8).
 * Unstyled: only the structure the host needs to prove the contract.
 */
import type { ComponentProps } from "./contract";

export type ColumnProps = { alignment?: string; distribution?: string };

export default function Column({ children }: ComponentProps<ColumnProps>) {
  return (
    <div data-view="Column" className="flex min-w-0 flex-col gap-2">
      {children}
    </div>
  );
}

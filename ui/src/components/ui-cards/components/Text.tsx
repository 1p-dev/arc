/**
 * PLACEHOLDER until the components-a lane merges (planning/ui-cards/BUILD.md S8).
 * Unstyled: only the structure the host needs to prove the contract.
 */
import type { ComponentProps } from "./contract";

export type TextProps = { text?: string; usageHint?: string };

export default function Text({ text, usageHint }: ComponentProps<TextProps>) {
  return (
    <p data-view="Text" data-usage-hint={usageHint} className="m-0 text-sm [overflow-wrap:anywhere]">
      {typeof text === "string" ? text : ""}
    </p>
  );
}

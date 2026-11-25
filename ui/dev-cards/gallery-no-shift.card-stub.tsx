/**
 * Stands in for the chat's card mount (`UiCardEntry`) in `gallery-no-shift`: a card taller than its tab, with a bar
 * across its full width so a shot shows where the content's right edge falls. Drawn at once, as a settled card.
 */
import { useLayoutEffect } from "react";

export function UiCardEntry({ onSettled }: { result: { uiId: string }; onSettled?: () => void }) {
  useLayoutEffect(() => onSettled?.(), [onSettled]);
  return (
    <div data-card className="rounded-lg border bg-card p-4">
      <div data-card-edge className="mb-3 h-2 rounded bg-primary" />
      {Array.from({ length: 14 }, (_, i) => (
        <p key={i} className="mb-2 text-sm">
          Line {i + 1} of a card that grows past its tab.
        </p>
      ))}
    </div>
  );
}

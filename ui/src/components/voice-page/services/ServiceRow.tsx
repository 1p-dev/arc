import { useId, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { ExpandingBody } from "@/components/ui/ExpandingBody";
import type { VoiceServicePart } from "../voice-page-tabs";
import { VoiceSettingRow } from "../VoiceSettingRow";
import { useOpenedByLink } from "./useOpenedByLink";

/**
 * A service in a sentence, with everything behind it under Change: the full order, switches and models open in place,
 * full width under the row. Which row is open is in the address, so a link can open one.
 */
export function ServiceRow({
  part,
  title,
  mark,
  help,
  leading,
  changes,
  open,
  onToggle,
  children,
}: {
  part: VoiceServicePart;
  title: ReactNode;
  mark?: ReactNode;
  help: ReactNode;
  leading?: ReactNode;
  /** What Change changes, for its accessible name: "what speaks". */
  changes: string;
  open: boolean;
  onToggle: (part: VoiceServicePart) => void;
  children: ReactNode;
}) {
  const bodyId = useId();
  const row = useOpenedByLink(open);

  return (
    // A link brings the row to the top: far enough below the page's tabs that its group's heading shows over it.
    <div ref={row} data-voice-part={part} className="min-w-0 scroll-mt-28">
      <VoiceSettingRow
        name={part}
        title={title}
        mark={mark}
        help={help}
        leading={leading}
        control={
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={open ? `Done changing ${changes}` : `Change ${changes}`}
            aria-expanded={open}
            aria-controls={open ? bodyId : undefined}
            className="h-8 text-xs [@media(pointer:coarse)]:min-h-11"
            onClick={() => onToggle(part)}
          >
            {open ? "Done" : "Change"}
          </Button>
        }
      />
      <ExpandingBody open={open}>
        <div id={bodyId} className="divide-y divide-border border-t border-border">
          {children}
        </div>
      </ExpandingBody>
    </div>
  );
}

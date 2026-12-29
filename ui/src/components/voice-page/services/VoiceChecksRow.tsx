import { useId } from "react";
import { CheckCircle2, CircleDashed, Info, Loader2, XCircle, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ExpandingBody } from "@/components/ui/ExpandingBody";
import { cn } from "@/lib/utils";
import type { VoiceServicePart } from "../voice-page-tabs";
import { VoiceSettingRow } from "../VoiceSettingRow";
import { useOpenedByLink } from "./useOpenedByLink";
import { useVoiceChecks, type VoiceCheckState } from "./useVoiceChecks";

const LOOK: Record<VoiceCheckState, { icon: LucideIcon; tone: string; words: string }> = {
  waiting: { icon: CircleDashed, tone: "text-muted-foreground", words: "Waiting" },
  running: { icon: Loader2, tone: "animate-spin text-muted-foreground", words: "Checking" },
  ok: { icon: CheckCircle2, tone: "text-[hsl(var(--tone-success-fg))]", words: "Fine" },
  note: { icon: Info, tone: "text-[hsl(var(--tone-warning-fg))]", words: "Fine, with a note" },
  failed: { icon: XCircle, tone: "text-destructive", words: "Failed" },
  skipped: { icon: CircleDashed, tone: "text-muted-foreground", words: "Not checked" },
};

/** Whether calls can connect, in one line, with the four checks behind Details. */
export function VoiceChecksRow({ open, onToggle }: { open: boolean; onToggle: (part: VoiceServicePart) => void }) {
  const { checks, running, checkedAt, version, check } = useVoiceChecks();
  const detailsId = useId();
  const part = useOpenedByLink(open);
  const failed = checks.find((entry) => entry.state === "failed");
  const noted = checks.find((entry) => entry.state === "note");
  const at = checkedAt?.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const settled = Boolean(checkedAt) && !running;

  return (
    <div ref={part} className="scroll-mt-16">
      <VoiceSettingRow
        name="checks"
        title={
          <span className="inline-flex items-center gap-2">
            <span
              aria-hidden="true"
              className={cn(
                "h-2 w-2 shrink-0 rounded-full [corner-shape:round]",
                !settled
                  ? "bg-muted-foreground"
                  : failed
                    ? "bg-destructive"
                    : noted
                      ? "bg-[hsl(var(--status-warn))]"
                      : "bg-[hsl(var(--status-done))]",
              )}
            />
            <span role="status">{!settled ? "Checking calls" : failed ? "Calls can’t connect" : "Calls can connect"}</span>
          </span>
        }
        help={
          settled ? (
            <>
              {failed?.detail ?? noted?.detail ? <span className="block break-words">{failed?.detail ?? noted?.detail}</span> : null}
              Checked at {at}.
            </>
          ) : undefined
        }
        control={
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-expanded={open}
              aria-controls={open ? detailsId : undefined}
              className="h-8 text-xs [@media(pointer:coarse)]:min-h-11"
              onClick={() => onToggle("checks")}
            >
              {open ? "Hide details" : "Details"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={running}
              className="h-8 text-xs [@media(pointer:coarse)]:min-h-11"
              onClick={() => void check()}
            >
              Check again
            </Button>
          </>
        }
        // `under`, not `children`: those stand 12px down even when nothing is open.
        under={
          <ExpandingBody open={open} className="pt-3">
            <div id={detailsId} className="space-y-2">
              <ul className="space-y-2">
                {checks.map((entry) => {
                  const { icon: Icon, tone, words } = LOOK[entry.state];
                  return (
                    <li key={entry.label} data-voice-check={entry.state} className="flex items-start gap-2 text-xs leading-[18px]">
                      <Icon aria-hidden="true" className={cn("mt-px h-4 w-4 shrink-0", tone)} />
                      <span className="min-w-0">
                        <span className="text-foreground">{entry.label}</span>
                        <span className="sr-only">: {words}</span>
                        {entry.ms !== undefined ? <span className="text-muted-foreground"> · {entry.ms} ms</span> : null}
                        {entry.detail ? <span className="block break-words text-muted-foreground">{entry.detail}</span> : null}
                      </span>
                    </li>
                  );
                })}
              </ul>
              {version ? <p className="text-xs text-muted-foreground">Voice service version {version}.</p> : null}
            </div>
          </ExpandingBody>
        }
      />
    </div>
  );
}

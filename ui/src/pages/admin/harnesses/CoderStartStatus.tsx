import { availabilityToneClasses } from "@/lib/modelAvailability";
import { cn } from "@/lib/utils";
import type { CoderStart } from "./coder-start-model";
import { HARNESS_PILL_BASE, HARNESS_STATUS_MUTED_CLASS } from "./HarnessVisualParts";

const LABEL: Record<CoderStart["state"], string> = {
  starts: "Available",
  refused: "Unavailable",
  unknown: "Can't tell",
  "depends-on-project": "Depends on the project",
  "depends-on-model": "Depends on the model",
};

/** The status of a coder on a computer's own sign-in, by the runtime's answer; "Checking" until there is one. */
export function CoderStartPill({ start }: { start: CoderStart | undefined }) {
  const refused = start?.state === "refused";
  return (
    <span
      data-coder-start={start?.state ?? "checking"}
      title={start?.state === "starts" ? "Available for new sessions" : start?.reason}
      className={cn(
        HARNESS_PILL_BASE,
        // "Depends on the project" is wider than the Status column: it takes two lines there, not the chooser's room.
        "h-auto min-h-5 max-w-full whitespace-normal text-right",
        refused ? availabilityToneClasses("automatic") : HARNESS_STATUS_MUTED_CLASS,
      )}
    >
      {start ? LABEL[start.state] : "Checking"}
    </span>
  );
}

/** Why a new chat with the coder wouldn't start, what the page can't tell, or where else it starts, under its row. */
export function CoderStartReason({ start }: { start: CoderStart | undefined }) {
  if (!start?.reason) return null;
  return (
    <p
      data-coder-start-reason={start.state}
      className={cn(
        "mt-1.5 break-words text-xs [@container_coders-table_(min-width:50rem)]:col-span-full [@container_coders-table_(min-width:50rem)]:mt-0",
        start.state === "refused" ? "text-[hsl(var(--tone-warning-fg))]" : "text-muted-foreground",
      )}
    >
      {start.state === "depends-on-project" ? `In some of its projects: ${start.reason}` : start.reason}
    </p>
  );
}

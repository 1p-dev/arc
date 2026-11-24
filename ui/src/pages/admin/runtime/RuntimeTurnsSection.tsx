import { useEffect, useState } from "react";
import { SECTION_LIST_CLASS, SectionHeader } from "@/components/SectionHeader";
import { ADMIN_ACTION_BUTTON_CLASS, AdminSettingRow, SWITCH_REACH_CLASS } from "@/components/settings/AdminSettingRow";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { isValidTurnLimit } from "@/lib/turn-limit";
import { cn } from "@/lib/utils";
import { useTurnLimit } from "./useTurnLimit";

/**
 * Turns: the one turn limit (`agents.defaults.maxConcurrentTurns`) and its off switch (`agents.defaults.turnLimitMode`
 * "lanes"), written through `config.patch`. Both apply at once with no restart. How full the limit is shows on
 * Resources › Queues; an agent reads it with `resource_status` and changes it with `config.patch`.
 */
export function RuntimeTurnsSection() {
  const { settings, problem, saving, setLimit, setMode } = useTurnLimit();
  const [draft, setDraft] = useState("");

  // The box follows the stored value whenever it is read or saved (or a failed save puts it back).
  useEffect(() => {
    setDraft(settings?.limit != null ? String(settings.limit) : "");
  }, [settings?.limit]);

  const value = Number(draft);
  const valid = draft.trim() !== "" && isValidTurnLimit(value);
  const dirty = valid && value !== settings?.limit;
  const oneLimit = settings?.mode !== "lanes";

  return (
    <section aria-labelledby="runtime-turns-heading" data-runtime-turns className="space-y-4">
      <SectionHeader
        headingId="runtime-turns-heading"
        title="Turns"
        testId="runtime-turns-header"
        description="How many turns run at once, of every kind: chats, managers, workers, scheduled jobs and Engram. More wait, and your own messages go first. Changes apply at once."
      />
      <div className={SECTION_LIST_CLASS}>
        <AdminSettingRow
          title="Turn limit"
          help="Set at first start from the memory the runtime may use and its processor cores, and kept as you set it. Two of the turns are kept for your messages. Lower it if the runtime runs short of memory or freezes; raise it if messages wait for whole turns before they start. How full it is shows under Resources › Queues."
          data-runtime-turn-limit
          control={(titleId) => (
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (dirty) void setLimit(value);
              }}
            >
              <Input
                aria-labelledby={titleId}
                type="number"
                inputMode="numeric"
                autoComplete="off"
                min={1}
                step={1}
                value={draft}
                placeholder="Not set"
                disabled={!settings || saving}
                aria-invalid={draft !== "" && !valid}
                onChange={(event) => setDraft(event.target.value)}
                className={cn(
                  "h-11 w-24 text-right tabular-nums sm:h-8",
                  draft !== "" && !valid && "border-destructive",
                )}
              />
              <Button type="submit" size="sm" className={ADMIN_ACTION_BUTTON_CLASS} disabled={!dirty || saving}>
                {saving ? "Saving…" : "Save"}
              </Button>
            </form>
          )}
        >
          {problem ? (
            <p role="alert" className="text-xs text-destructive">
              {problem === "read" ? "Couldn't read the turn limit." : "The change was not saved."}
            </p>
          ) : null}
        </AdminSettingRow>
        <AdminSettingRow
          title="One turn limit"
          help="On by default. Off goes back to the older limits, one per lane (main and subagents), where turns wait first in, first out and your messages no longer go first."
          data-runtime-turn-limit-mode
          control={(titleId) => (
            <Switch
              aria-labelledby={titleId}
              className={SWITCH_REACH_CLASS}
              checked={oneLimit}
              disabled={!settings || saving}
              onCheckedChange={(checked) => void setMode(checked ? "global" : "lanes")}
            />
          )}
        />
      </div>
    </section>
  );
}

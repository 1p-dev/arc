import { useId } from "react";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { IDLE_PERCENT_RANGE } from "./compaction-limits";
import {
  cacheLifetimeText,
  defaultWithSource,
  describeIdle,
  idleCheckLines,
  idleFigure,
  idleIsBlocked,
  idleReasonText,
} from "./compaction-text";
import type { CompactionPatch, CompactionRead } from "./compaction-types";
import { SettingNote } from "./SettingNote";
import { SettingRow } from "./SettingRow";
import { WholeNumberField } from "./WholeNumberField";

/**
 * Whether the chat compacts while idle, and past what share of the room. Where
 * it cannot apply (a route's cache too short, unknown or absent, a provider
 * that compacts on its own server, a mode that manages its own context, a
 * channel that shows only part of the conversation) it is shown off, with the
 * reason and the cache's lifetime where that matters, and the switch cannot be
 * turned on; the chat's own value is left as it is. A chat kind that has it off
 * by default (a brand-new chat reads so until its first message), or a setting
 * turned off, is only off: the switch can be turned on. Where idle is at work
 * it ends with the next check's time and the last check's outcome, each only
 * when the runtime gives one.
 */
export function IdleSettingRow({
  read,
  readOnly,
  save,
}: {
  read: CompactionRead;
  readOnly: boolean;
  save: (patch: CompactionPatch) => void;
}) {
  const switchId = useId();
  const stored = read.stored.idle;
  const defaults = read.defaults.idle;
  const idle = read.idle;
  const enabled = stored?.enabled ?? defaults.enabled;
  const percent = stored?.percent ?? defaults.percent;
  const blocked = idleIsBlocked(idle);
  const on = enabled && !blocked;
  // A chat kind's default-off note is about the switch being off: once it is on, it is stale.
  const reason = blocked || !enabled ? idleReasonText(idle) : null;
  const cache = cacheLifetimeText(idle);
  const checks = idleCheckLines(idle, new Date());

  return (
    <SettingRow
      item="idle"
      title="While idle"
      help="Compact a long chat shortly before the provider's cache of it runs out, so your next message costs less."
      defaultText={defaultWithSource(
        describeIdle(defaults),
        read.defaults.sources?.idleEnabled,
        read.defaults.sources?.idlePercent,
      )}
      isSet={stored?.enabled !== undefined || stored?.percent !== undefined}
      locked={readOnly}
      onReset={() => save({ idle: null })}
      control={
        <>
          <div className="flex items-center gap-2">
            <Switch
              id={switchId}
              checked={on}
              disabled={readOnly || blocked}
              onCheckedChange={(next) => save({ idle: { enabled: next } })}
            />
            <Label htmlFor={switchId} className="text-sm font-normal">
              Compact while idle
            </Label>
          </div>
          <WholeNumberField
            value={percent}
            range={IDLE_PERCENT_RANGE}
            suffix="%"
            label="Idle compaction percentage"
            disabled={readOnly || !on}
            onCommit={(next) => save({ idle: { percent: next } })}
          />
        </>
      }
    >
      {reason && <SettingNote tone="info">{reason}</SettingNote>}
      {cache && <p className="text-muted-foreground">{cache}</p>}
      {on && idle.applies && read.effective && (
        <p className="text-foreground">{idleFigure(read.effective.idleThresholdTokens)}</p>
      )}
      {checks.map((line) => (
        <p key={line} className="text-muted-foreground">
          {line}
        </p>
      ))}
    </SettingRow>
  );
}

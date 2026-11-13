import { SegmentedFilter } from "@/components/SegmentedFilter";
import { STARTING_TRIGGER_PERCENT, TRIGGER_PERCENT_RANGE } from "./compaction-limits";
import {
  IMPOSSIBLE_TEXT,
  baseFigure,
  defaultWithSource,
  describeTrigger,
  triggerClampText,
  triggerFigure,
} from "./compaction-text";
import type { CompactionPatch, CompactionRead, TriggerSetting } from "./compaction-types";
import { SettingNote } from "./SettingNote";
import { SettingRow } from "./SettingRow";
import { WholeNumberField } from "./WholeNumberField";

type Mode = "full" | "percent";

/** When the chat compacts: only when full, or past a share of the room above the base prompt. */
export function TriggerSettingRow({
  read,
  locked,
  save,
}: {
  read: CompactionRead;
  /** Nothing here can be changed: a read-only chat, or one these settings do not decide. */
  locked: boolean;
  save: (patch: CompactionPatch) => void;
}) {
  const resolved: TriggerSetting = read.stored.trigger ?? read.defaults.trigger;
  const mode: Mode = resolved === "full" ? "full" : "percent";
  const effective = read.effective;
  const startingPercent =
    read.defaults.trigger !== "full" ? read.defaults.trigger.percent : STARTING_TRIGGER_PERCENT;

  return (
    <SettingRow
      title="When to compact"
      help="Compact only when the chat is full, or once the conversation passes a share of the room."
      defaultText={defaultWithSource(describeTrigger(read.defaults.trigger), read.defaults.sources?.trigger)}
      isSet={read.stored.trigger !== undefined}
      locked={locked}
      onReset={() => save({ trigger: null })}
      control={
        <>
          <SegmentedFilter<Mode>
            label="When to compact"
            value={mode}
            disabled={locked}
            options={[
              { value: "full", label: "When full" },
              { value: "percent", label: "At a percentage" },
            ]}
            onChange={(next) => {
              if (next === mode) return;
              save({ trigger: next === "full" ? "full" : { percent: startingPercent } });
            }}
          />
          {resolved !== "full" && (
            <WholeNumberField
              value={resolved.percent}
              range={TRIGGER_PERCENT_RANGE}
              suffix="%"
              label="Compact at this percentage"
              disabled={locked}
              onCommit={(percent) => save({ trigger: { percent } })}
            />
          )}
        </>
      }
    >
      {effective && read.applies && (
        <>
          <p className="text-foreground">{triggerFigure(effective, resolved)}</p>
          <p className="text-muted-foreground">{baseFigure(effective)}</p>
          {effective.trigger.clamp && (
            <SettingNote tone="warning">
              {triggerClampText(effective.trigger.clamp, effective.trigger.tokens)}
            </SettingNote>
          )}
          {effective.trigger.impossible && <SettingNote tone="warning">{IMPOSSIBLE_TEXT}</SettingNote>}
        </>
      )}
    </SettingRow>
  );
}

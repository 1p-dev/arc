import { useState } from "react";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { SEGMENTED_ITEM_FIGURE_CLASS } from "@/components/segmented-track";
import { STARTING_TRIGGER_PERCENT, TRIGGER_PERCENT_RANGE } from "./compaction-limits";
import { TRIGGER_PICKS, triggerMode, type TriggerMode } from "./compaction-picks";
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

const OPTIONS: ReadonlyArray<{ value: TriggerMode; label: string }> = [
  { value: "full", label: "When full" },
  ...TRIGGER_PICKS.map((percent) => ({ value: String(percent) as TriggerMode, label: `${percent}%` })),
  { value: "other", label: "Other" },
];

/** When the chat compacts: only when full, at a quick pick of 20, 50 or 80%, or past another share of the room above the base prompt. */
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
  const [otherOpen, setOtherOpen] = useState(false);
  const resolved: TriggerSetting = read.stored.trigger ?? read.defaults.trigger;
  const mode = triggerMode(resolved, otherOpen);
  const effective = read.effective;
  const startingPercent =
    read.defaults.trigger !== "full" ? read.defaults.trigger.percent : STARTING_TRIGGER_PERCENT;

  const choose = (next: TriggerMode) => {
    if (next === "full") {
      setOtherOpen(false);
      if (resolved !== "full") save({ trigger: "full" });
    } else if (next === "other") {
      // The box opens on the value the chat has; a chat that compacts when full starts from the default share.
      setOtherOpen(true);
      if (resolved === "full") save({ trigger: { percent: startingPercent } });
    } else {
      setOtherOpen(false);
      const percent = Number(next);
      if (resolved === "full" || resolved.percent !== percent) save({ trigger: { percent } });
    }
  };

  return (
    <SettingRow
      item="trigger"
      title="When to compact"
      help="Compact only when the chat is full, or once the conversation passes a share of the room."
      defaultText={defaultWithSource(describeTrigger(read.defaults.trigger), read.defaults.sources?.trigger)}
      isSet={read.stored.trigger !== undefined}
      locked={locked}
      onReset={() => {
        setOtherOpen(false);
        save({ trigger: null });
      }}
      control={
        <>
          <div className="max-w-full overflow-x-auto scrollbar-none">
            <SegmentedFilter<TriggerMode>
              label="When to compact"
              value={mode}
              disabled={locked}
              options={OPTIONS}
              itemClassName={SEGMENTED_ITEM_FIGURE_CLASS}
              onCard
              onChange={choose}
            />
          </div>
          {mode === "other" && resolved !== "full" && (
            <WholeNumberField
              value={resolved.percent}
              range={TRIGGER_PERCENT_RANGE}
              suffix="%"
              label="Compact at this percentage"
              disabled={locked}
              onCommit={(percent) => {
                setOtherOpen(true);
                save({ trigger: { percent } });
              }}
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

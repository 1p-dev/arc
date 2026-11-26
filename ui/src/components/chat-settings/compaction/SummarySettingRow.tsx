import { useState } from "react";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { SEGMENTED_ITEM_FIGURE_CLASS } from "@/components/segmented-track";
import {
  STARTING_SUMMARY_PERCENT,
  STARTING_SUMMARY_TOKENS,
  SUMMARY_PERCENT_RANGE,
  SUMMARY_TOKENS_RANGE,
} from "./compaction-limits";
import { SUMMARY_PICKS, summaryMode, type SummaryMode } from "./compaction-picks";
import { defaultWithSource, describeSummary, summaryClampText, summaryFigure } from "./compaction-text";
import type { CompactionPatch, CompactionRead, SummarySetting } from "./compaction-types";
import { SettingNote } from "./SettingNote";
import { SettingRow } from "./SettingRow";
import { WholeNumberField } from "./WholeNumberField";

const OPTIONS: ReadonlyArray<{ value: SummaryMode; label: string }> = [
  { value: "tokens", label: "Tokens" },
  ...SUMMARY_PICKS.map((percent) => ({ value: String(percent) as SummaryMode, label: `${percent}%` })),
  { value: "other", label: "Other %" },
];

/**
 * How long the summary that replaces the older conversation is asked to be: a number of tokens, or a quick
 * pick of 2, 5 or 10% of the window, or another share of it.
 */
export function SummarySettingRow({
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
  const resolved: SummarySetting = read.stored.summary ?? read.defaults.summary;
  const mode = summaryMode(resolved, otherOpen);
  const effective = read.effective;
  const defaults = read.defaults.summary;
  const startingTokens: SummarySetting = { tokens: "tokens" in defaults ? defaults.tokens : STARTING_SUMMARY_TOKENS }; // secret-scan-ok -- token count
  const startingShare: SummarySetting = {
    percent: "percent" in defaults ? defaults.percent : STARTING_SUMMARY_PERCENT,
  };

  const choose = (next: SummaryMode) => {
    if (next === "tokens") {
      setOtherOpen(false);
      if (!("tokens" in resolved)) save({ summary: startingTokens }); // secret-scan-ok -- token count
    } else if (next === "other") {
      // The box opens on the share the chat has; a chat that sets tokens starts from the default share.
      setOtherOpen(true);
      if ("tokens" in resolved) save({ summary: startingShare });
    } else {
      setOtherOpen(false);
      const percent = Number(next);
      if (!("percent" in resolved) || resolved.percent !== percent) save({ summary: { percent } });
    }
  };

  return (
    <SettingRow
      item="summary"
      title="Summary size"
      help="How long the summary that replaces the older conversation should be: a number of tokens, or a share of the window. A longer one keeps more, and leaves less room."
      defaultText={defaultWithSource(describeSummary(defaults), read.defaults.sources?.summary)}
      isSet={read.stored.summary !== undefined}
      locked={locked}
      onReset={() => {
        setOtherOpen(false);
        save({ summary: null });
      }}
      control={
        <>
          <div className="max-w-full overflow-x-auto scrollbar-none">
            <SegmentedFilter<SummaryMode>
              label="Summary size, in tokens or as a share of the window"
              value={mode}
              disabled={locked}
              options={OPTIONS}
              itemClassName={SEGMENTED_ITEM_FIGURE_CLASS}
              onCard
              onChange={choose}
            />
          </div>
          {"tokens" in resolved && (
            <WholeNumberField
              value={resolved.tokens}
              range={SUMMARY_TOKENS_RANGE}
              suffix="tokens"
              label="Summary size in tokens"
              disabled={locked}
              onCommit={(tokens) => save({ summary: { tokens } })}
            />
          )}
          {"percent" in resolved && mode === "other" && (
            <WholeNumberField
              value={resolved.percent}
              range={SUMMARY_PERCENT_RANGE}
              suffix="% of the window"
              label="Summary size as a percentage of the window"
              disabled={locked}
              onCommit={(percent) => {
                setOtherOpen(true);
                save({ summary: { percent } });
              }}
            />
          )}
        </>
      }
    >
      {effective && read.applies && (
        <>
          <p className="text-foreground">{summaryFigure(effective, resolved)}</p>
          {effective.summary.clamp && (
            <SettingNote tone="warning">
              {summaryClampText(effective.summary.clamp, effective.summary.tokens)}
            </SettingNote>
          )}
        </>
      )}
    </SettingRow>
  );
}

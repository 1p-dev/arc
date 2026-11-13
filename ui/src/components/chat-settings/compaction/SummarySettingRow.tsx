import { SegmentedFilter } from "@/components/SegmentedFilter";
import {
  STARTING_SUMMARY_PERCENT,
  STARTING_SUMMARY_TOKENS,
  SUMMARY_PERCENT_RANGE,
  SUMMARY_TOKENS_RANGE,
} from "./compaction-limits";
import { defaultWithSource, describeSummary, summaryClampText, summaryFigure } from "./compaction-text";
import type { CompactionPatch, CompactionRead, SummarySetting } from "./compaction-types";
import { SettingNote } from "./SettingNote";
import { SettingRow } from "./SettingRow";
import { WholeNumberField } from "./WholeNumberField";

type Mode = "tokens" | "percent";

/** How long the summary that replaces the older conversation is asked to be: a number of tokens, or a share of the window. */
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
  const resolved: SummarySetting = read.stored.summary ?? read.defaults.summary;
  const mode: Mode = "tokens" in resolved ? "tokens" : "percent";
  const effective = read.effective;
  const defaults = read.defaults.summary;
  const startingTokens: SummarySetting = { tokens: "tokens" in defaults ? defaults.tokens : STARTING_SUMMARY_TOKENS }; // secret-scan-ok -- token count
  const startingShare: SummarySetting = {
    percent: "percent" in defaults ? defaults.percent : STARTING_SUMMARY_PERCENT,
  };

  return (
    <SettingRow
      title="Summary size"
      help="How long the summary that replaces the older conversation should be. A longer one keeps more, and leaves less room."
      defaultText={defaultWithSource(describeSummary(defaults), read.defaults.sources?.summary)}
      isSet={read.stored.summary !== undefined}
      locked={locked}
      onReset={() => save({ summary: null })}
      control={
        <>
          <SegmentedFilter<Mode>
            label="Summary size, as"
            value={mode}
            disabled={locked}
            options={[
              { value: "tokens", label: "Tokens" },
              { value: "percent", label: "Share of the window" },
            ]}
            onChange={(next) => {
              if (next === mode) return;
              save({ summary: next === "tokens" ? startingTokens : startingShare }); // secret-scan-ok -- token count
            }}
          />
          {"tokens" in resolved ? (
            <WholeNumberField
              value={resolved.tokens}
              range={SUMMARY_TOKENS_RANGE}
              suffix="tokens"
              label="Summary size in tokens"
              disabled={locked}
              onCommit={(tokens) => save({ summary: { tokens } })}
            />
          ) : (
            <WholeNumberField
              value={resolved.percent}
              range={SUMMARY_PERCENT_RANGE}
              suffix="% of the window"
              label="Summary size as a percentage of the window"
              disabled={locked}
              onCommit={(percent) => save({ summary: { percent } })}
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

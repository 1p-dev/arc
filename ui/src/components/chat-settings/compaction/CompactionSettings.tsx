import { useId } from "react";
import { Loader2 } from "lucide-react";
import { SECTION_LIST_CLASS, SubsectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { PERCENT_HELP, notApplicableText } from "./compaction-text";
import { IdleSettingRow } from "./IdleSettingRow";
import { SettingNote } from "./SettingNote";
import { SummarySettingRow } from "./SummarySettingRow";
import { TriggerSettingRow } from "./TriggerSettingRow";
import { useCompactionSettings } from "./useCompactionSettings";

/**
 * The tab's settings: the chat's three compaction settings, each with its default, what it comes to in tokens on
 * the chat's current model, and why a value was moved or does not apply. A change is saved at once, through the
 * same writer the agent's tool uses.
 *
 * Laid out as a group of the house's settings (the agent page's Memory and Voice sections): a heading with one line
 * under it, then the rows on one surface with a hairline between them, then the line that holds for all three.
 */
export function CompactionSettings({ sessionKey, readOnly }: { sessionKey: string; readOnly: boolean }) {
  const headingId = useId();
  const { status, read, saving, saveFailed, save, retry } = useCompactionSettings(sessionKey);

  return (
    <section aria-labelledby={headingId} aria-busy={saving || status === "loading"} className="space-y-3">
      <SubsectionHeader
        headingId={headingId}
        // Not "Settings": the pane's title (Compaction › Settings) says that, and a page never repeats its name.
        title="How this chat compacts"
        description={
          <>
            When this chat shortens its older conversation to make room.
            {readOnly ? " This chat is read-only, so the settings are shown and cannot be changed." : null}
          </>
        }
      />

      {status === "loading" && (
        <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
          Loading settings…
        </p>
      )}

      {status === "failed" && (
        <Notice tone="danger" accent role="alert">
          <NoticeTitle>The settings could not be loaded</NoticeTitle>
          <NoticeText>Check the connection and try again.</NoticeText>
          <Button type="button" variant="outline" className="mt-2 h-8 px-3 text-xs" onClick={retry}>
            Try again
          </Button>
        </Notice>
      )}

      {read && (
        <>
          {!read.applies && <SettingNote tone="info">{notApplicableText(read.whyNotApplicable)}</SettingNote>}
          <div data-compaction-settings-rows className={SECTION_LIST_CLASS}>
            <TriggerSettingRow read={read} locked={readOnly || !read.applies} save={save} />
            <SummarySettingRow read={read} locked={readOnly || !read.applies} save={save} />
            <IdleSettingRow read={read} readOnly={readOnly} save={save} />
          </div>
          {saveFailed && (
            <p role="alert" className="text-xs text-destructive">
              That change could not be saved. Try again.
            </p>
          )}
          <p className="max-w-2xl text-xs leading-[18px] text-muted-foreground">
            {PERCENT_HELP} A change applies from this chat's next turn.
          </p>
        </>
      )}
    </section>
  );
}

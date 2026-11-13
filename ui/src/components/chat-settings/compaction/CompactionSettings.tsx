import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { PERCENT_HELP, notApplicableText } from "./compaction-text";
import { IdleSettingRow } from "./IdleSettingRow";
import { SettingNote } from "./SettingNote";
import { SummarySettingRow } from "./SummarySettingRow";
import { TriggerSettingRow } from "./TriggerSettingRow";
import { useCompactionSettings } from "./useCompactionSettings";

/**
 * The tab's first section: the chat's three compaction settings, each with its
 * default, what it comes to in tokens on the chat's current model, and why a
 * value was moved or does not apply. A change is saved at once, through the
 * same writer the agent's tool uses.
 */
export function CompactionSettings({ sessionKey, readOnly }: { sessionKey: string; readOnly: boolean }) {
  const { status, read, saving, saveFailed, save, retry } = useCompactionSettings(sessionKey);

  return (
    <section aria-labelledby="compaction-settings-heading" aria-busy={saving || status === "loading"}>
      <h3 id="compaction-settings-heading" className="text-sm font-semibold text-foreground">
        Settings
      </h3>
      <p className="mt-0.5 text-xs leading-4 text-muted-foreground">
        When this chat shortens its older conversation to make room.
        {readOnly ? " This chat is read-only, so the settings are shown and cannot be changed." : null}
      </p>

      {status === "loading" && (
        <p role="status" className="mt-4 flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
          Loading settings…
        </p>
      )}

      {status === "failed" && (
        <Notice tone="danger" accent role="alert" className="mt-4">
          <NoticeTitle>The settings could not be loaded</NoticeTitle>
          <NoticeText>Check the connection and try again.</NoticeText>
          <Button type="button" variant="outline" className="mt-2 h-8 px-3 text-xs" onClick={retry}>
            Try again
          </Button>
        </Notice>
      )}

      {read && (
        <>
          {!read.applies && (
            <div className="mt-4">
              <SettingNote tone="info">{notApplicableText(read.whyNotApplicable)}</SettingNote>
            </div>
          )}
          <div className="mt-4 divide-y divide-border">
            <TriggerSettingRow read={read} locked={readOnly || !read.applies} save={save} />
            <SummarySettingRow read={read} locked={readOnly || !read.applies} save={save} />
            <IdleSettingRow read={read} readOnly={readOnly} save={save} />
          </div>
          {saveFailed && (
            <p role="alert" className="mt-3 text-xs text-destructive">
              That change could not be saved. Try again.
            </p>
          )}
          <p className="mt-4 text-xs leading-4 text-muted-foreground">
            {PERCENT_HELP} A change applies from this chat's next turn.
          </p>
        </>
      )}
    </section>
  );
}

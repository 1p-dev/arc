/**
 * A read-only copy's settings, for a new copy and an existing one alike:
 * Copy or Live and what readers see. Anyone with the link can read it: "Only
 * people signed in here" was taken out before release (Frank, 16 Nov). On a
 * new one they wait for Make link. On an existing one each is saved at once:
 * Copy or Live takes it again (Live to Copy freezes it at that moment), and
 * what readers see applies at once to a Live copy. On a Copy, turning
 * something off applies at once to the snapshot it has, and turning something
 * on waits for Update copy, which the panel then names.
 *
 * The files are not picked (Frank, 2026-11-16): a copy offers the chat's
 * shared files, those open in its tabs and those its agent links. An existing
 * copy lists them (`ReadonlyCopyFiles`), each with a quiet Don't share or
 * Share that applies at once, Copy or Live; a file the agent shares later is
 * shared unless the operator stops it.
 */

import { Switch } from "@/components/ui/switch";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import type { ReadonlyCopySettings } from "@/gateway/sharesApi";
import type { ReadonlyWaitingPart } from "@/lib/sharing-vocabulary";
import {
  READONLY_COPY_CHANGE_LINE,
  READONLY_COPY_LINE,
  READONLY_FILES_LINE,
  READONLY_LIVE_CHANGE_LINE,
  READONLY_LIVE_LINE,
  readonlyWaitingLine,
} from "./readonly-copy-words";
import type { ReadonlyCopyFile } from "./share-types";
import { ShareSection, ShareSettingRow } from "./ShareSection";

type Follow = "copy" | "live";

/** An existing copy's files: the chat's shared ones, each with a quiet Don't share or Share, applied at once. */
export function ReadonlyCopyFiles({
  files,
  live,
  busy,
  onExclude,
}: {
  files: readonly ReadonlyCopyFile[];
  live: boolean;
  busy: boolean;
  onExclude: (excluded: string[]) => void;
}) {
  const excluded = files.filter((file) => file.excluded).map((file) => file.id);
  const toggle = (file: ReadonlyCopyFile) =>
    onExclude(file.excluded ? excluded.filter((id) => id !== file.id) : [...excluded, file.id]);
  return (
    <ShareSection title="Files">
      {files.length === 0 ? (
        <p data-share-copy-files-empty className="text-xs leading-4 text-muted-foreground">
          No files are shared in this chat yet. Files open in its tabs, and files the agent links, show here.
        </p>
      ) : (
        <ul data-share-copy-files className="min-w-0 divide-y divide-border">
          {files.map((file) => (
            <li key={file.id} data-share-copy-file={file.id} className="flex min-w-0 items-center gap-3 py-1.5">
              <div className="min-w-0 flex-1">
                <p
                  className={`min-w-0 truncate text-sm ${file.excluded ? "text-muted-foreground line-through" : "text-foreground"}`}
                  translate="no"
                >
                  {file.name}
                </p>
                {file.excluded ? <p className="text-xs leading-4 text-muted-foreground">Not shared</p> : null}
              </div>
              <button
                type="button"
                aria-label={`${file.excluded ? "Share" : "Don't share"} ${file.name}`}
                className="shrink-0 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
                disabled={busy}
                onClick={() => toggle(file)}
              >
                {file.excluded ? "Share" : "Don't share"}
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs leading-4 text-muted-foreground">
        {READONLY_FILES_LINE} {live ? "New ones are shared as the agent shares them." : "Update copy brings in new ones."}
      </p>
    </ShareSection>
  );
}

export function ReadonlyCopySettingsSections({
  settings,
  busy,
  existing,
  waiting = [],
  onChange,
}: {
  settings: ReadonlyCopySettings;
  busy: boolean;
  /** An existing copy: each change is saved at once. */
  existing: boolean;
  /** What an existing Copy's settings show that its snapshot does not yet. */
  waiting?: readonly ReadonlyWaitingPart[];
  onChange: (next: Partial<ReadonlyCopySettings>) => void;
}) {
  return (
    <>
      <ShareSection title="Copy or Live">
        <div className="w-fit">
          <SegmentedFilter<Follow>
            label="Copy or Live"
            value={settings.live ? "live" : "copy"}
            disabled={busy}
            onChange={(next) => onChange({ live: next === "live" })}
            options={[
              { value: "copy", label: "Copy" },
              { value: "live", label: "Live" },
            ]}
          />
        </div>
        <p data-share-copy-follow className="text-xs leading-4 text-muted-foreground">
          {settings.live ? READONLY_LIVE_LINE : READONLY_COPY_LINE}
          {existing && settings.live ? " Switching to Copy freezes it as it is then." : ""}
        </p>
      </ShareSection>
      <ShareSection title="What readers see">
        <ShareSettingRow
          title="Show me as Operator"
          description="Readers see Operator instead of your name."
          control={
            <Switch
              aria-label="Show me as Operator"
              checked={settings.operatorLabel === "operator"}
              disabled={busy}
              onCheckedChange={(on) => onChange({ operatorLabel: on ? "operator" : "name" })}
            />
          }
        />
        {existing ? null : (
          <p data-share-copy-files-line className="text-xs leading-4 text-muted-foreground">
            {READONLY_FILES_LINE} Once the link is made, you can stop sharing any of them.
          </p>
        )}
        <p data-share-copy-note className="text-xs leading-4 text-muted-foreground">
          Stored secrets are always hidden, at every update. Images and files other than text are copied as they are.
          {existing ? ` ${settings.live ? READONLY_LIVE_CHANGE_LINE : READONLY_COPY_CHANGE_LINE}` : ""}
        </p>
        {existing && !settings.live && readonlyWaitingLine(waiting) ? (
          <p data-share-copy-pending className="text-xs font-medium leading-4 text-foreground">
            {readonlyWaitingLine(waiting)}
          </p>
        ) : null}
      </ShareSection>
    </>
  );
}

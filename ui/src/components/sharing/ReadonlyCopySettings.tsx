/**
 * A read-only copy's settings, for a new copy and an existing one alike:
 * Copy or Live, who can open it, what readers see, and the files it offers to
 * preview. On a new one they wait for Make link. On an existing one each is
 * saved at once: Copy or Live takes it again (Live to Copy freezes it at that
 * moment), who can open it applies without taking it again, and what readers
 * see applies at once to a Live copy. On a Copy, turning something off applies
 * at once to the snapshot it has, and turning something on waits for Update
 * copy, which the panel then names.
 */

import { useEffect, useId, useState } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { useGateway } from "@/gateway/hooks";
import { listReadonlyFiles, type ReadonlyCopySettings, type ReadonlyFileCandidate, type SharesGateway } from "@/gateway/sharesApi";
import type { ReadonlyWaitingPart } from "@/lib/sharing-vocabulary";
import {
  READONLY_ACCESS_WORDS,
  READONLY_COPY_CHANGE_LINE,
  READONLY_COPY_LINE,
  READONLY_LIVE_CHANGE_LINE,
  READONLY_LIVE_LINE,
  readonlyWaitingLine,
} from "./readonly-copy-words";
import { ShareSection, ShareSettingRow } from "./ShareSection";

type Follow = "copy" | "live";
type Access = ReadonlyCopySettings["access"];

const SOURCE_WORDS: Readonly<Record<ReadonlyFileCandidate["source"], string>> = {
  tab: "Open in a tab",
  attachment: "Attached",
  agent: "Written by the agent",
};

function key(file: { workspaceId: string; path: string }): string {
  return `${file.workspaceId}\u0000${file.path}`;
}

/** The chat's files a copy may offer, read once the operator turns files on. */
function useFileCandidates(sessionKey: string, wanted: boolean): ReadonlyFileCandidate[] | null {
  const gateway = useGateway() as unknown as SharesGateway | null;
  const [files, setFiles] = useState<ReadonlyFileCandidate[] | null>(null);
  useEffect(() => {
    if (!wanted || !gateway || typeof gateway.request !== "function") return;
    let live = true;
    listReadonlyFiles(gateway, sessionKey)
      .then((found) => live && setFiles(found))
      .catch(() => live && setFiles([]));
    return () => {
      live = false;
    };
  }, [gateway, sessionKey, wanted]);
  return files;
}

function FilePicker({
  sessionKey,
  settings,
  busy,
  onChange,
}: {
  sessionKey: string;
  settings: ReadonlyCopySettings;
  busy: boolean;
  onChange: (next: Partial<ReadonlyCopySettings>) => void;
}) {
  const candidates = useFileCandidates(sessionKey, settings.includeFiles);
  if (!settings.includeFiles) return null;
  if (candidates === null) return <p className="py-1 text-xs text-muted-foreground">Reading the chat's files…</p>;
  if (candidates.length === 0) {
    return <p className="py-1 text-xs text-muted-foreground">This chat has no files to offer yet: open one in a tab.</p>;
  }
  const following = settings.files === null;
  const chosen = new Set((following ? candidates.filter((file) => file.inPanel) : (settings.files ?? [])).map(key));
  const toggle = (file: ReadonlyFileCandidate, on: boolean) => {
    const next = candidates.filter((candidate) => (key(candidate) === key(file) ? on : chosen.has(key(candidate))));
    onChange({ files: next.map(({ workspaceId, path }) => ({ workspaceId, path })) });
  };
  return (
    <div data-share-copy-files className="min-w-0 space-y-1 py-1">
      <p className="text-xs leading-4 text-muted-foreground">
        {following
          ? "The files open in this chat's tabs, as they change."
          : "The files ticked below."}{" "}
        {following ? null : (
          <button
            type="button"
            className="underline underline-offset-2 hover:text-foreground"
            disabled={busy}
            onClick={() => onChange({ files: null })}
          >
            Follow the chat's tabs instead
          </button>
        )}
      </p>
      <ul className="min-w-0 divide-y divide-border">
        {candidates.map((file) => (
          <li key={key(file)} data-share-copy-file={file.path} className="flex min-w-0 items-center gap-3 py-2">
            <Checkbox
              aria-label={`Offer ${file.name}`}
              checked={chosen.has(key(file))}
              disabled={busy}
              onCheckedChange={(on) => toggle(file, on === true)}
            />
            <div className="min-w-0 flex-1">
              <p className="min-w-0 truncate text-sm text-foreground" translate="no">
                {file.name}
              </p>
              <p className="min-w-0 truncate text-xs text-muted-foreground" title={file.path} translate="no">
                {SOURCE_WORDS[file.source]} · {file.path}
              </p>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ReadonlyCopySettingsSections({
  sessionKey,
  settings,
  busy,
  existing,
  waiting = [],
  onChange,
}: {
  sessionKey: string;
  settings: ReadonlyCopySettings;
  busy: boolean;
  /** An existing copy: each change is saved at once. */
  existing: boolean;
  /** What an existing Copy's settings show that its snapshot does not yet. */
  waiting?: readonly ReadonlyWaitingPart[];
  onChange: (next: Partial<ReadonlyCopySettings>) => void;
}) {
  const accessId = useId();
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
      <ShareSection title="Who can open it">
        <RadioGroup
          aria-labelledby={`${accessId}-label`}
          value={settings.access}
          disabled={busy}
          onValueChange={(next) => onChange({ access: next === "signed_in" ? "signed_in" : "anyone" })}
          className="gap-1"
        >
          <span id={`${accessId}-label`} className="sr-only">
            Who can open it
          </span>
          {(["anyone", "signed_in"] as Access[]).map((mode) => (
            <label key={mode} className="flex min-w-0 cursor-pointer items-start gap-3 py-1.5">
              <RadioGroupItem value={mode} aria-label={READONLY_ACCESS_WORDS[mode]} className="mt-0.5" />
              <span className="min-w-0">
                <span className="block text-sm text-foreground">{READONLY_ACCESS_WORDS[mode]}</span>
                <span className="block text-xs leading-4 text-muted-foreground">
                  {mode === "anyone"
                    ? "No sign-in. Whoever has the link can read it."
                    : "They sign in to this Player One first, then read it."}
                </span>
              </span>
            </label>
          ))}
        </RadioGroup>
      </ShareSection>
      <ShareSection title="What readers see">
        <ShareSettingRow
          title="Include tool details"
          description="Show each tool step's input and output, not only its name."
          control={
            <Switch
              aria-label="Include tool details"
              checked={settings.includeToolDetails}
              disabled={busy}
              onCheckedChange={(on) => onChange({ includeToolDetails: on })}
            />
          }
        />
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
        <ShareSettingRow
          title="Include files"
          description="Readers can open the chat's files in a preview."
          control={
            <Switch
              aria-label="Include files"
              checked={settings.includeFiles}
              disabled={busy}
              onCheckedChange={(on) => onChange({ includeFiles: on })}
            />
          }
        />
        <FilePicker sessionKey={sessionKey} settings={settings} busy={busy} onChange={onChange} />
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

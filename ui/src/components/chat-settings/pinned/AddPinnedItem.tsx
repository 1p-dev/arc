import { useId, useState } from "react";
import { Loader2, Plus } from "lucide-react";
import { SubsectionHeader } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { utf8ByteLength } from "@/lib/bytes";
import { cn } from "@/lib/utils";
import type { PinnedPlace, PinnedTrigger, PinsChangeAnswer } from "./pins-answer";
import { textTooLongText } from "./pinned-words";
import { PinnedFileField } from "./PinnedFileField";

type Mode = "file" | "text";

const MODES = [
  { value: "file" as const, label: "File" },
  { value: "text" as const, label: "Text" },
];

/** The add button: the house's primary at the field's height, greyed with the muted tones while a change is in flight. */
const ADD_BUTTON =
  "h-[34px] shrink-0 gap-1.5 px-3 text-xs aria-disabled:cursor-not-allowed aria-disabled:bg-muted aria-disabled:text-muted-foreground aria-disabled:hover:bg-muted";

/**
 * Adding to the chat's pinned items: a file from its workspace, by its path, or a short text. One choice of the two
 * (the house's segmented control), then its field and button. What the runtime refuses is said under the field in
 * its own words (a path outside the workspace, a missing file, past the limits), and the field keeps what was typed.
 * Where nothing can reach the chat, the section says why and offers nothing; where only files cannot, Text is open.
 * Where the chat holds as many items as it may, or a text is longer than one may be, the form stays (so focus is not
 * dropped) and says so in place of its hint, and the button does nothing.
 */
export function AddPinnedItem({
  place,
  counted,
  busy,
  onAdd,
}: {
  place: PinnedPlace;
  /** The files, texts and skills the chat holds now. */
  counted: number;
  busy: boolean;
  onAdd: (kind: Mode, value: string, triggers?: readonly PinnedTrigger[]) => Promise<PinsChangeAnswer>;
}) {
  const headingId = useId();
  const fieldId = useId();
  const hintId = useId();
  const triggerId = useId();
  const [mode, setMode] = useState<Mode>(place.filesRefused ? "text" : "file");
  // The button's spinner waits as a page's loader does, so a quick add never flickers it.
  const showBusy = useDelayedTrue(busy, LOADER_DELAY_MS);
  const [path, setPath] = useState("");
  const [text, setText] = useState("");
  const [remindBeforeCompaction, setRemindBeforeCompaction] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const value = mode === "file" ? path.trim() : text;
  const filesClosed = mode === "file" && place.filesRefused !== null;
  const limits = place.limits;
  // Files, texts and skills count towards the limit; tools never do (runtime: session-pins.ts `pinsSizeVerdict`).
  const full = limits !== null && counted >= limits.pins;
  const tooLong = mode === "text" && limits !== null && utf8ByteLength(text) > limits.textBytes;
  const canAdd = !busy && !filesClosed && !full && !tooLong && value.trim().length > 0;

  const submit = async () => {
    if (!canAdd) return;
    setProblem(null);
    const sent = value;
    const triggers: PinnedTrigger[] | undefined = remindBeforeCompaction ? ["pre-compaction"] : undefined;
    const answer = await onAdd(mode, sent, triggers);
    if (answer.ok === false) {
      setProblem(answer.message);
      return;
    }
    // Cleared only if it still holds what was sent: anything typed while the add was in flight stays.
    if (mode === "file") setPath((current) => (current.trim() === sent ? "" : current));
    else setText((current) => (current === sent ? "" : current));
    setRemindBeforeCompaction(false);
  };

  const hint =
    full && limits
      ? `This chat holds the most it can: ${limits.pins} files, texts and skills together. Remove one to add another.`
      : tooLong && limits
        ? textTooLongText(limits.textBytes)
        : mode === "text"
          ? "Given to the model as written. For anything long, add a file instead."
          : place.filesRoot
            ? "Type part of a name to find it, or the whole path from the chat's workspace."
            : "The file's path from the chat's workspace.";

  return (
    <section aria-labelledby={headingId} data-pinned-add className="space-y-3">
      <SubsectionHeader
        headingId={headingId}
        title="Add an item"
        description="A file from this chat's workspace, or a short text."
      />
      {place.refused ? (
        <p data-pinned-refused className="max-w-2xl text-sm text-muted-foreground">
          {place.refused}
        </p>
      ) : (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          {/* In a flex row the track takes its words' width, as the Compaction tab's choices do, not the form's. */}
          <div className="flex">
            <SegmentedFilter
              value={mode}
              onChange={(next) => {
                setMode(next);
                setProblem(null);
              }}
              options={MODES}
              label="What to add"
            />
          </div>
          {filesClosed ? (
            <p className="max-w-2xl text-sm text-muted-foreground">{place.filesRefused}</p>
          ) : (
            <div className="space-y-1.5">
              <label htmlFor={fieldId} className="sr-only">
                {mode === "file" ? "File path" : "Text"}
              </label>
              <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-start">
                {mode === "file" ? (
                  <PinnedFileField
                    id={fieldId}
                    value={path}
                    onChange={(next) => {
                      setPath(next);
                      setProblem(null);
                    }}
                    onSubmit={() => void submit()}
                    filesRoot={place.filesRoot}
                    describedBy={hintId}
                  />
                ) : (
                  <Textarea
                    id={fieldId}
                    value={text}
                    rows={3}
                    aria-describedby={hintId}
                    placeholder="Something the agent should always have in front of it"
                    onChange={(event) => {
                      setText(event.target.value);
                      setProblem(null);
                    }}
                    className="min-h-[76px] min-w-0 flex-1 rounded-[10px] px-3"
                  />
                )}
                <Button
                  type="submit"
                  className={ADD_BUTTON}
                  aria-disabled={!canAdd || undefined}
                  data-pinned-add-button
                >
                  {showBusy ? (
                    <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
                  ) : (
                    <Plus aria-hidden className="h-3.5 w-3.5" />
                  )}
                  {mode === "file" ? "Add file" : "Add text"}
                </Button>
              </div>
              <p
                id={hintId}
                data-pinned-hint
                className={cn(
                  "text-xs leading-[18px]",
                  full || tooLong ? "text-[hsl(var(--tone-warning-fg))]" : "text-muted-foreground",
                )}
              >
                {hint}
              </p>
              <div className="flex items-start justify-between gap-3 pt-2">
                <div className="min-w-0 space-y-0.5">
                  <label htmlFor={triggerId} className="block cursor-pointer text-sm font-medium leading-5 text-foreground">
                    Remind before compaction
                  </label>
                  <p className="text-xs leading-[18px] text-muted-foreground">
                    Ask the agent to review and confirm this item before compacting.
                  </p>
                </div>
                <Switch
                  id={triggerId}
                  checked={remindBeforeCompaction}
                  disabled={busy}
                  data-pinned-pre-compaction-toggle
                  onCheckedChange={setRemindBeforeCompaction}
                />
              </div>
            </div>
          )}
          {problem ? (
            <p role="alert" data-pinned-problem className="text-xs leading-[18px] text-destructive">
              {problem}
            </p>
          ) : null}
        </form>
      )}
    </section>
  );
}

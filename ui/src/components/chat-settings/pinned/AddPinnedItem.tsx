import { useId, useState } from "react";
import { Loader2, Plus } from "lucide-react";
import { SubsectionHeader } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { PinnedPlace, PinsChangeAnswer } from "./pins-answer";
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
 * Where nothing can reach the chat, the section says why and offers nothing; where only files cannot, Text is open;
 * where the chat holds as many as it may, it says so rather than let the runtime refuse in words meant for an agent.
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
  onAdd: (kind: Mode, value: string) => Promise<PinsChangeAnswer>;
}) {
  const headingId = useId();
  const fieldId = useId();
  const hintId = useId();
  const [mode, setMode] = useState<Mode>(place.filesRefused ? "text" : "file");
  const [path, setPath] = useState("");
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  const value = mode === "file" ? path.trim() : text;
  const filesClosed = mode === "file" && place.filesRefused !== null;
  // Files, texts and skills count towards the limit; tools never do (runtime: session-pins.ts `pinsSizeVerdict`).
  const full = place.limits !== null && counted >= place.limits.pins;
  const canAdd = !busy && !filesClosed && !full && value.trim().length > 0;

  const submit = async () => {
    if (!canAdd) return;
    setProblem(null);
    const answer = await onAdd(mode, value);
    if (!answer.ok) {
      setProblem(answer.message);
      return;
    }
    if (mode === "file") setPath("");
    else setText("");
  };

  const hint =
    mode === "text"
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
      ) : full && place.limits ? (
        <p data-pinned-full className="max-w-2xl text-sm text-muted-foreground">
          This chat holds the most it can: {place.limits.pins} files, texts and skills together. Remove one to add
          another.
        </p>
      ) : (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <SegmentedFilter
            value={mode}
            onChange={(next) => {
              setMode(next);
              setProblem(null);
            }}
            options={MODES}
            label="What to add"
          />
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
                  {busy ? (
                    <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
                  ) : (
                    <Plus aria-hidden className="h-3.5 w-3.5" />
                  )}
                  {mode === "file" ? "Add file" : "Add text"}
                </Button>
              </div>
              <p id={hintId} className="text-xs leading-[18px] text-muted-foreground">
                {hint}
              </p>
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

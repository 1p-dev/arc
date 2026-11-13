import { Suspense, useState } from "react";
import type { ControllerRenderProps, FieldPath, FieldValues } from "react-hook-form";

import { SegmentedFilter } from "@/components/SegmentedFilter";
import { FormControl, FormDescription, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Textarea } from "@/components/ui/textarea";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { TEAM_LIMITS } from "./team-limits";

/**
 * The app's markdown editor (Plate), read only, as the preview: the notes drawn the way the editor draws them. It
 * loads on the first Preview, as the file viewer's does, so the teams pages carry none of it (#845).
 */
const MarkdownPreview = lazyWithRetry(() =>
  import("@/components/MarkdownEditor").then((module) => ({ default: module.MarkdownEditor })),
);

type NotesView = "markdown" | "preview";
const VIEWS = [
  { value: "markdown", label: "Markdown" },
  { value: "preview", label: "Preview" },
] as const;

/** The preview's box: the text box's border, corners and six rows, so switching keeps the field's size. */
const BOX = "min-h-[138px] w-full rounded-xl border border-input bg-background px-3 py-2";

/**
 * A team's or a member's description in its sheet: markdown written for agents, which `team_list` hands them with
 * the rest of the team when they choose who does a piece of work. It is written as markdown, with a preview beside
 * it, and kept off the page. The text box stops at the runtime's limit; the runtime's refusal shows under the field.
 * Drawn inside a `FormField`, whose `field` it takes.
 */
export function AgentNotesField<Fields extends FieldValues, Name extends FieldPath<Fields>>({
  field,
  placeholder,
}: {
  field: ControllerRenderProps<Fields, Name>;
  placeholder: string;
}) {
  const [view, setView] = useState<NotesView>("markdown");
  const text = typeof field.value === "string" ? field.value : "";
  return (
    <FormItem>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <FormLabel>Notes for agents (markdown)</FormLabel>
        <SegmentedFilter<NotesView> label="Show the notes as" value={view} onChange={setView} options={VIEWS} />
      </div>
      <FormDescription className="text-xs">Read by agents choosing who does the work.</FormDescription>
      {view === "markdown" ? (
        <FormControl>
          <Textarea {...field} value={text} rows={6} maxLength={TEAM_LIMITS.description} placeholder={placeholder} className="font-mono" />
        </FormControl>
      ) : (
        <div data-agent-notes-preview className={BOX}>
          {text.trim() ? (
            <Suspense fallback={<p role="status" className="text-sm text-muted-foreground">Loading the preview…</p>}>
              {/* Indented a little, so a list's bullets stay inside the box. */}
              <MarkdownPreview value={text} className="prose prose-sm max-w-none pl-3 dark:prose-invert focus:outline-none" />
            </Suspense>
          ) : (
            <p className="text-sm text-muted-foreground">Nothing to preview yet.</p>
          )}
        </div>
      )}
      <FormMessage />
    </FormItem>
  );
}

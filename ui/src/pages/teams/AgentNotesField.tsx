import { useEffect, useState, type ComponentType } from "react";
import type { ControllerRenderProps, FieldPath, FieldValues } from "react-hook-form";

import { ErrorBoundary } from "@/components/ErrorBoundary";
import { MarkdownAssetsContext, type MarkdownAssets } from "@/components/markdown/assets-context";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { FormControl, FormDescription, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Textarea } from "@/components/ui/textarea";
import { TEAM_LIMITS } from "./team-limits";

type Preview = ComponentType<{ value: string; className?: string }>;

/**
 * The app's markdown editor (Plate), read only, as the preview: the notes drawn the way the editor draws them. It
 * loads on the first Preview, so the teams pages carry none of it (#845). Not through lazyWithRetry: a sheet holds
 * text the operator has just typed, and its last resort, reloading the page, would lose it without a word. A load
 * that fails says so in the box instead, and the text stays.
 */
function useMarkdownPreview(wanted: boolean): { Preview?: Preview; failed: boolean } {
  const [state, setState] = useState<{ Preview?: Preview; failed: boolean }>({ failed: false });
  useEffect(() => {
    if (!wanted || state.Preview || state.failed) return;
    let live = true;
    import("@/components/MarkdownEditor").then(
      (module) => live && setState({ Preview: module.MarkdownEditor, failed: false }),
      () => live && setState({ failed: true }),
    );
    return () => {
      live = false;
    };
  }, [wanted, state.Preview, state.failed]);
  return state;
}

/**
 * Notes an agent may have written: a picture from the web, or a `data:` one, never loads (it shows as a chip naming
 * it), as in a card's field, so a planted tracking picture does not load when the operator previews (operator,
 * 2026-11-07, for agent and email text). The notes have no workspace, so a relative picture and a `workspace://` one
 * (whichever workspace it names) show as a chip too.
 */
const NO_PICTURES: MarkdownAssets = {
  baseDir: "",
  remote: false,
  allowsWorkspace: () => false,
  resolveAssetUrl: () => Promise.reject(new Error("Team notes have no workspace.")),
};
const PREVIEW_FAILED = "Could not load the preview. Switch back to Markdown: your text is kept.";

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
 * The sheet says in `help` what the text is: the team's remit, or the agent's role in the team. Drawn inside a
 * `FormField`, whose `field` it takes.
 */
export function AgentNotesField<Fields extends FieldValues, Name extends FieldPath<Fields>>({
  field,
  help,
  placeholder,
}: {
  field: ControllerRenderProps<Fields, Name>;
  help: string;
  placeholder: string;
}) {
  const [view, setView] = useState<NotesView>("markdown");
  const text = typeof field.value === "string" ? field.value : "";
  const { Preview, failed } = useMarkdownPreview(view === "preview" && text.trim() !== "");
  return (
    <FormItem>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <FormLabel>Notes for agents (markdown)</FormLabel>
        <SegmentedFilter<NotesView> label="Show the notes as" value={view} onChange={setView} options={VIEWS} />
      </div>
      <FormDescription className="text-xs">{help}</FormDescription>
      {view === "markdown" ? (
        <FormControl>
          <Textarea {...field} value={text} rows={6} maxLength={TEAM_LIMITS.description} placeholder={placeholder} className="font-mono" />
        </FormControl>
      ) : (
        <div data-agent-notes-preview className={BOX}>
          {!text.trim() ? (
            <p className="text-sm text-muted-foreground">Nothing to preview yet.</p>
          ) : failed ? (
            <p role="alert" className="text-sm text-muted-foreground">{PREVIEW_FAILED}</p>
          ) : Preview ? (
            <ErrorBoundary label="agent-notes-preview" fallback={<p role="alert" className="text-sm text-muted-foreground">{PREVIEW_FAILED}</p>}>
              <MarkdownAssetsContext.Provider value={NO_PICTURES}>
                {/* Indented a little, so a list's bullets stay inside the box. */}
                <Preview value={text} className="prose prose-sm max-w-none pl-3 dark:prose-invert focus:outline-none" />
              </MarkdownAssetsContext.Provider>
            </ErrorBoundary>
          ) : (
            <p role="status" className="text-sm text-muted-foreground">Loading the preview…</p>
          )}
        </div>
      )}
      <FormMessage />
    </FormItem>
  );
}

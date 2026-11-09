import { Textarea } from "@/components/ui/textarea";

/** The longest note the routing table keeps (runtime config/types.model-routing.ts). */
export const AUTO_NOTE_MAX_CHARS = 500;

/**
 * The operator's own guidance for Auto, in their words ("Prefer Claude"): the
 * decision model reads it whenever Auto picks a chat's model, for a chat
 * started on Auto and an Auto pick alike, and for an agent's recommendation
 * (runtime agents/auto-model). Agents set it with the routing tool's
 * set_auto_note. It sits inside the Default tab's Auto pick panel and opens
 * with its switch (AutoPickToggle's children).
 */
export function AutoNoteField(props: { note: string; onChange: (note: string) => void }) {
  return (
    <div className="space-y-1.5" data-auto-note>
      <label htmlFor="auto-note" className="block text-sm font-medium text-foreground">
        Guidance for Auto
      </label>
      <Textarea
        id="auto-note"
        aria-describedby="auto-note-help"
        className="min-h-[60px]"
        rows={2}
        maxLength={AUTO_NOTE_MAX_CHARS}
        placeholder="Prefer Claude. Keep code on Opus."
        value={props.note}
        onChange={(e) => props.onChange(e.target.value)}
      />
      <p id="auto-note-help" className="text-xs text-muted-foreground">
        In your own words, what Auto should weigh when it picks. It reads this before anything else.
      </p>
    </div>
  );
}

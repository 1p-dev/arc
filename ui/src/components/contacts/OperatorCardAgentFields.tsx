import { TimezonePicker } from "@/components/TimezonePicker";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { formatBytes, utf8ByteLength } from "@/lib/bytes";
import { cn } from "@/lib/utils";

/** A refusal the runtime gave for one of these fields, as the editor shows it. */
export type OperatorCardFieldRefusal = {
  message: string;
  /** Valid zones the runtime offered in place of a refused one. */
  suggestions?: string[];
};

/** A language code as a person reads it: `mt` is "Maltese (mt)". */
function languageLabel(code: string): string {
  try {
    const name = new Intl.DisplayNames(["en-GB"], { type: "language" }).of(code);
    return name && name !== code ? `${name} (${code})` : code;
  } catch {
    return code;
  }
}

/**
 * The operator card's fields for agents, which no other contact has: the
 * timezone agents give times in, the language the operator's voice notes are
 * transcribed in (read-only: agents set it from the language they speak with
 * the operator), and the notes every agent reads about the operator (these
 * replaced each agent's USER.md; operator, 2026-09-23). The editor owns the
 * drafts and the save; this draws them and their refusals.
 */
export function OperatorCardAgentFields({
  timezone,
  onTimezoneChange,
  timezoneHint,
  timezoneRefusal,
  language,
  agentNotes,
  onAgentNotesChange,
  agentNotesMaxBytes,
  notesRefusal,
  onReloadNotes,
}: {
  timezone: string;
  onTimezoneChange: (zone: string) => void;
  /** The browser's zone as the gateway last heard it: what agents use while the card has none. */
  timezoneHint?: string;
  timezoneRefusal: OperatorCardFieldRefusal | null;
  /** The card's language (ISO 639-1), set by agents; absent while none is set. */
  language?: string;
  agentNotes: string;
  onAgentNotesChange: (text: string) => void;
  /** The most the notes may hold, from the runtime; no limit is shown without it. */
  agentNotesMaxBytes?: number;
  notesRefusal: (OperatorCardFieldRefusal & { conflict?: boolean }) | null;
  /** Drop the draft and read the notes as they are now (after a conflict). */
  onReloadNotes: () => void;
}) {
  const bytes = utf8ByteLength(agentNotes);
  const overLimit = agentNotesMaxBytes !== undefined && bytes > agentNotesMaxBytes;
  const timezoneDescribedBy = ["operator-timezone-help", timezoneRefusal ? "operator-timezone-error" : null]
    .filter(Boolean)
    .join(" ");
  const notesDescribedBy = [
    "operator-agent-notes-help",
    "operator-agent-notes-size",
    notesRefusal ? "operator-agent-notes-error" : null,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <section className="space-y-3" data-operator-agent-fields="true">
      <h3 className="text-sm font-semibold text-foreground">For your agents</h3>
      <div className="grid gap-1.5">
        <Label id="operator-timezone-label" htmlFor="operator-timezone">Timezone</Label>
        <TimezonePicker
          id="operator-timezone"
          aria-labelledby="operator-timezone-label"
          aria-describedby={timezoneDescribedBy}
          aria-invalid={timezoneRefusal !== null}
          value={timezone}
          onChange={onTimezoneChange}
        />
        <p id="operator-timezone-help" className="text-xs text-muted-foreground">
          {timezone
            ? "Your agents give you times in this zone."
            : timezoneHint
              ? <>Not chosen yet: your agents go by your browser&rsquo;s zone, {timezoneHint}, until you choose one.</>
              : "Not chosen yet: choose one so your agents give you times in your own zone."}
        </p>
        {/* A stable live region, so a refusal that arrives after Save is announced. */}
        <div aria-live="polite">
        {timezoneRefusal ? (
          <div id="operator-timezone-error" className="text-xs text-destructive" data-timezone-refusal="true">
            <p>{timezoneRefusal.message}</p>
            {timezoneRefusal.suggestions && timezoneRefusal.suggestions.length > 0 ? (
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <span className="text-muted-foreground">Did you mean</span>
                {timezoneRefusal.suggestions.map((zone) => (
                  <Button
                    key={zone}
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={() => onTimezoneChange(zone)}
                  >
                    {zone}
                  </Button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        </div>
      </div>
      <div className="grid gap-1.5" data-operator-language="true">
        <span className="text-sm font-medium leading-none">Language</span>
        <p className="text-sm text-foreground">{language ? languageLabel(language) : "Not set yet"}</p>
        <p className="text-xs text-muted-foreground">
          {language
            ? "Your voice notes are transcribed in this language. Your agents set it from the language you speak with them."
            : "Your agents set it from the language you speak with them. Until then, the language of each voice note is detected."}
        </p>
      </div>
      <div className="grid gap-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <Label htmlFor="operator-agent-notes">Notes for agents</Label>
          <span
            id="operator-agent-notes-size"
            className={cn("text-xs tabular-nums", overLimit ? "text-destructive" : "text-muted-foreground")}
          >
            {agentNotesMaxBytes !== undefined
              ? `${formatBytes(bytes)} of ${formatBytes(agentNotesMaxBytes)}`
              : formatBytes(bytes)}
          </span>
        </div>
        <Textarea
          id="operator-agent-notes"
          rows={10}
          spellCheck
          className="min-h-[12rem] text-sm"
          placeholder={"# About me\n- Call me Alex; they/them\n- I work 9 to 5, Monday to Friday"}
          value={agentNotes}
          aria-describedby={notesDescribedBy}
          aria-invalid={overLimit || notesRefusal !== null || undefined}
          onChange={(event) => onAgentNotesChange(event.target.value)}
        />
        <p id="operator-agent-notes-help" className="text-xs text-muted-foreground">
          What every agent should know about you, in Markdown: how you like to work, who is who, what to avoid. Your agents read these and can add to them.
        </p>
        {overLimit ? (
          <p className="text-xs text-destructive">
            Too long to save: shorten them to {formatBytes(agentNotesMaxBytes!)} or less.
          </p>
        ) : null}
        <div aria-live="polite">
        {notesRefusal ? (
          <div id="operator-agent-notes-error" className="text-xs text-destructive" data-notes-refusal="true">
            <p>{notesRefusal.message}</p>
            {notesRefusal.conflict ? (
              <Button type="button" variant="outline" size="sm" className="mt-1.5 h-7 px-2 text-xs" onClick={onReloadNotes}>
                Load the latest notes
              </Button>
            ) : null}
          </div>
        ) : null}
        </div>
      </div>
    </section>
  );
}

import { Loader2 } from "lucide-react";
import type { SkillNoteSource, SkillNoteSourceKind } from "@/monitors/hooks";

/**
 * A skill's notes, shown read-only on its preview.
 *
 * Notes are the corrections agents collect while using a skill, and they are
 * attached to every load of it, so they quietly outrank the skill's own
 * wording. Until this section existed the only way to see them was to ask an
 * agent. Nothing here edits or deletes a note: those belong to the agent that
 * wrote it.
 */

/**
 * Name a set of notes the way its reader thinks of it. An agent's own notes
 * carry that agent's name when the gateway could say whose workspace they came
 * from; without a name, say what it is rather than guess who.
 */
export function noteSourceLabel(
  kind: SkillNoteSourceKind,
  agentId?: string,
): string {
  if (kind === "shared") return "Shared";
  if (kind === "project") return "This project";
  return agentId ? agentId : "One agent's own";
}

export default function SkillNotesSection({
  sources,
  agentId,
  loading,
  error,
}: {
  sources: SkillNoteSource[];
  agentId?: string;
  loading: boolean;
  error: string | null;
}) {
  return (
    <section
      aria-labelledby="skill-notes-heading"
      className="max-h-64 shrink-0 overflow-y-auto border-b border-border bg-card/40 px-4 py-3 sm:px-6"
    >
      <h2
        id="skill-notes-heading"
        className="text-sm font-medium text-foreground"
      >
        Notes
      </h2>
      <p className="mt-1 text-xs text-muted-foreground">
        Corrections your agents have collected while using this skill. They are
        attached every time the skill loads, and they take priority over what
        the skill itself says.
      </p>

      {loading && (
        <p className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3 w-3 animate-spin" />
          Loading notes...
        </p>
      )}
      {error && <p className="mt-2 text-xs text-destructive">{error}</p>}
      {!loading && !error && sources.length === 0 && (
        <p className="mt-2 text-xs text-muted-foreground">No notes yet.</p>
      )}

      {!loading
        && !error
        && sources.map((source) => (
          <div key={source.kind} className="mt-3">
            <p className="text-xs font-medium text-foreground">
              {noteSourceLabel(source.kind, agentId)}
            </p>
            <ul className="mt-1 space-y-1">
              {source.entries.map((entry, index) => (
                <li
                  key={`${source.kind}-${index}`}
                  className="text-xs whitespace-pre-wrap text-muted-foreground"
                >
                  {entry.date && (
                    <span className="mr-1.5 tabular-nums text-muted-foreground/70">
                      {entry.date}
                    </span>
                  )}
                  <span>{entry.text}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
    </section>
  );
}

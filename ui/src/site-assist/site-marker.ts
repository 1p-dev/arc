// ---------------------------------------------------------------------------
// Site Assist -- per-message location marker
// ---------------------------------------------------------------------------
//
// Each message sent from the assist panel ends with a hidden HTML comment
// (the same convention used by the legacy clientId marker):
//
//   <!-- site-context: {"path":"/admin/models","surface":"settings-models",
//        "title":"Model routing","coverage":"partial","markers":["Settings › Models"]} -->
//
// In-message rather than extraSystemPrompt, deliberately:
//   - provable: it lands in the transcript, so delivery is inspectable in the
//     session JSONL instead of an invisible side channel;
//   - cache-friendly: appended with the message, so the prompt prefix stays
//     byte-stable (the surface-presence standing line owns the coarse layer);
//   - self-trailing: history naturally shows where the operator was at each
//     turn -- the newest marker is where they are NOW.
//
// The first message from a newly entered surface also carries the surface
// brief (summary, coverage notes, optional context); repeat messages from the
// same surface stay slim. The `ui-assistant` skill is loaded while Site Assist
// is active; this marker also covers a first send before presence registers.
// The UI strips the comment from display in message-converter.ts, alongside
// the legacy clientId strip.

import type { SiteAssistTurnSnapshot } from "./SiteAssistContext";

export function buildSiteMarker(turn: SiteAssistTurnSnapshot): string {
  const { def, path, markers, surfaceChanged } = turn;
  const payload: Record<string, unknown> = {
    path,
    surface: def.id,
    title: def.title,
    coverage: def.coverage.level,
  };
  if (markers.length) payload.markers = markers;
  if (def.skills?.length) payload.skills = def.skills;
  // A conversation started from a file tab's "Chat about this file" (private-repo/1p/plans/panels/ ruling 37): the file it is
  // about, and whether the person saved it since the last message, on every turn.
  if (turn.file) payload.file = turn.file;
  if (surfaceChanged) {
    payload.summary = def.summary;
    if (def.coverage.notes) payload.coverageNotes = def.coverage.notes;
    if (def.context) payload.context = def.context;
  }
  return `<!-- site-context: ${JSON.stringify(payload)} -->`;
}

/** Append the marker to an outgoing panel message. Slash commands are left
 *  untouched so the runtime command parser sees a clean line. */
export function appendSiteMarker(text: string, marker: string): string {
  if (text.trimStart().startsWith("/")) return text;
  return `${text}\n\n${marker}`;
}

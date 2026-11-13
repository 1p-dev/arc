// What the chat draws of a session's compaction settings being changed, decided on the rows before they are
// folded into the thread.
//
// The runtime tells the agent about a settings change in a line of its next turn's system events ("Compaction
// settings changed: trigger at 50%, summary default, idle default. They apply from the next run."), and the chat
// draws each line as a small grey notice (`system-events`, drawn from the entry's `data.events`). Someone moving
// the settings several times between two turns leaves several of them in a row, each replacing the one before:
// only the newest says what the settings are, and the others are noise above it (Frank, 2026-11-13: show the newest
// alone, no count of how many changes there were).
//
// Two shapes carry them and both are read, by the lines and not by the entry's key. Until now one `system-events`
// entry held a line for each change queued since the last turn. The runtime is moving to an entry for each changed
// setting, rolled up under "system-events:settings:<setting>", whose words for the model are the newest change only
// and whose `data.events` keeps every change for the chat; a person who moved a setting four times between two turns
// has four lines in the one entry. The lines are what the chat draws either way.
//
// Display only. The rows stay in the transcript: the converter drops the older lines from the thread, never from the
// wire, and the agent's own view is the runtime's to keep to the newest.

import type { RawChatMessage } from "./message-converter";

/** "Compaction settings changed: ...", "... changed by the agent: ..." and "Compaction settings reset to the defaults." */
const COMPACTION_SETTINGS_NOTICE = /^\s*Compaction settings (?:changed|reset to the defaults)(?: by the agent)?[.:]/;

export function isCompactionSettingsNotice(text: string): boolean {
  return COMPACTION_SETTINGS_NOTICE.test(text);
}

type EventLine = { at?: unknown; text: string };

/** The lines of a `system-events` entry the chat draws: those with words, which is `SystemEventLines`' own rule. */
function drawnLines(message: RawChatMessage): Array<{ index: number; text: string }> | undefined {
  if (message.system?.type !== "system-events") return undefined;
  const raw: unknown = message.system.data?.events;
  if (!Array.isArray(raw)) return undefined;
  const lines: Array<{ index: number; text: string }> = [];
  raw.forEach((event: unknown, index) => {
    const text = (event as { text?: unknown } | null)?.text;
    if (typeof text === "string" && text.trim().length > 0) lines.push({ index, text });
  });
  return lines;
}

/**
 * Of compaction settings notices that sit next to each other, keeps the newest.
 *
 * "Next to each other" is the order the person sees: any other line of the same entry, and any row that draws
 * something (`rendersRow`), stands between two notices and keeps both; rows that draw nothing do not. An entry left
 * with no line to draw goes, and its sequence numbers move to the next row kept, as the hidden rows' do elsewhere in
 * the converter, so the pagination floor still counts them.
 */
export function collapseCompactionSettingsNotices(
  messages: RawChatMessage[],
  rendersRow: (message: RawChatMessage, index: number) => boolean,
): RawChatMessage[] {
  // Event indexes to drop, by row.
  const dropped = new Map<number, Set<number>>();
  // The newest notice seen that nothing has stood after yet.
  let open: { row: number; event: number } | null = null;

  for (let row = 0; row < messages.length; row++) {
    const lines = drawnLines(messages[row]);
    if (!lines) {
      if (open && rendersRow(messages[row], row)) open = null;
      continue;
    }
    for (const line of lines) {
      if (!isCompactionSettingsNotice(line.text)) {
        open = null;
        continue;
      }
      if (open) {
        const set = dropped.get(open.row) ?? new Set<number>();
        set.add(open.event);
        dropped.set(open.row, set);
      }
      open = { row, event: line.index };
    }
  }
  if (dropped.size === 0) return messages;

  const result: RawChatMessage[] = [];
  let carried: number[] = [];
  for (let row = 0; row < messages.length; row++) {
    const message = messages[row];
    const gone = dropped.get(row);
    if (!gone) {
      result.push(
        carried.length > 0 ? { ...message, coveredSeqs: [...carried, ...(message.coveredSeqs ?? [])] } : message,
      );
      carried = [];
      continue;
    }
    const events = (message.system?.data?.events as unknown[]).filter((_, index) => !gone.has(index));
    const draws = events.some((event) => {
      const text = (event as EventLine | null)?.text;
      return typeof text === "string" && text.trim().length > 0;
    });
    if (!draws) {
      carried.push(...(message.coveredSeqs ?? []), ...(message.transcriptSeqs ?? []));
      continue;
    }
    const system = message.system as NonNullable<RawChatMessage["system"]>;
    result.push({
      ...message,
      system: { ...system, data: { ...system.data, events } },
      ...(carried.length > 0 ? { coveredSeqs: [...carried, ...(message.coveredSeqs ?? [])] } : {}),
    });
    carried = [];
  }
  return result;
}

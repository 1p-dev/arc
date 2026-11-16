// A chat brought in from another assistant (ChatGPT, Claude, anything else):
// what the chat reads off its rows to draw it as that product's.
//
// The runtime writes the chat (runtime/src/backup/conversations/conversation-transcript.ts):
//   - a `chat-import` system entry first, whose data names the source and the
//     time of the import;
//   - each of the source's replies as an assistant reply whose provider is
//     `imported` and which names its source under `importedFrom`.
// A chat imported before replies named their source has only the entry and the
// provider; the converter then takes the source from the entry.
//
// The source's name is the export's, so it is someone else's text: it is read
// as a short plain string and drawn as text, never as markup or a link.

/** The `provider` (and `api`) the runtime stamps on an imported reply. */
export const IMPORTED_REPLY_PROVIDER = "imported";

/** The system entry that opens an imported chat. */
export const CHAT_IMPORT_ENTRY_TYPE = "chat-import";

/** The runtime's own cap on a source's name. */
const SOURCE_MAX_CHARS = 64;

export type UiImportedFrom = {
  /** The product that wrote the reply ("ChatGPT"); absent when nothing on the page names it. */
  source?: string;
};

export function readImportSource(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const source = value.trim().slice(0, SOURCE_MAX_CHARS).trim();
  return source || undefined;
}

export function readImportedFrom(value: unknown): UiImportedFrom | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const source = readImportSource((value as Record<string, unknown>).source);
  return source ? { source } : undefined;
}

/** The name an imported reply is drawn under. */
export function importedReplyName(importedFrom: UiImportedFrom): string {
  return importedFrom.source ?? "Imported reply";
}

// The provider logo a source's name stands for. A name not here is drawn as
// its initials, as any provider without a logo is.
const SOURCE_LOGOS: ReadonlyArray<[RegExp, string]> = [
  [/\b(chat\s*gpt|openai)\b/i, "openai"],
  [/\b(claude|anthropic)\b/i, "anthropic"],
  [/\b(gemini|bard|google)\b/i, "google"],
  [/\b(grok|xai)\b/i, "xai"],
  [/\b(mistral|le\s*chat)\b/i, "mistral"],
  [/\bdeepseek\b/i, "deepseek"],
  [/\b(kimi|moonshot)\b/i, "kimi"],
];

export function importSourceLogo(source: string | undefined): string | undefined {
  if (!source) return undefined;
  return SOURCE_LOGOS.find(([pattern]) => pattern.test(source))?.[1];
}

export type ChatImportNotice = {
  source?: string;
  /** When the chat was brought in; absent when the entry does not say. */
  importedAt?: Date;
};

// An entry written before its data carried the time says it in its text, in
// the runtime's own sentence: "This chat was imported from <source> on <day>."
const NOTICE_DAY = /\bimported from .+? on (\d{4})-(\d{2})-(\d{2})\b/;

/** What the line at the top of an imported chat says, from the entry's data. */
export function readChatImportNotice(data: Record<string, unknown> | undefined, text: string): ChatImportNotice {
  const source = readImportSource(data?.source);
  const at = data?.importedAt;
  if (typeof at === "number" && Number.isFinite(at) && at > 0) {
    return { source, importedAt: new Date(at) };
  }
  const day = NOTICE_DAY.exec(text);
  if (day) {
    const date = new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]));
    if (Number.isFinite(date.getTime())) return { source, importedAt: date };
  }
  return { source };
}

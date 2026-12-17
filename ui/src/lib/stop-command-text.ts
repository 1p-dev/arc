/**
 * Whether the runtime takes a message as a typed stop ("stop", "/stop", "please stop" and the like), as
 * `chat.queue.enqueue` does before it stores anything: a stop with no gateway attachments stops the running turn
 * and never becomes a queue row. The composer uses it so such a send gets no pending queue row either.
 *
 * A copy and not an import: the UI image builds `ui/` without the runtime's sources (`Dockerfile.ui`;
 * `platform-tests/unit/imports-resolve-inside-the-image.test.ts`). It follows `isChatStopCommandText` in
 * `runtime/src/gateway/chat-abort.ts`, which is `isAbortRequestText` in
 * `runtime/src/auto-reply/reply/abort-primitives.ts`, and the parts of `normalizeCommandBody` that reach `/stop`.
 * `stop-command-text.test.ts` compares the word list, the trailing-punctuation rule and the normaliser with the
 * runtime's, so a change there fails until this copy follows it.
 */

const ABORT_TRIGGERS = new Set([
  "stop",
  "esc",
  "abort",
  "wait",
  "exit",
  "interrupt",
  "detente",
  "deten",
  "detén",
  "arrete",
  "arrête",
  "停止",
  "やめて",
  "止めて",
  "रुको",
  "توقف",
  "стоп",
  "остановись",
  "останови",
  "остановить",
  "прекрати",
  "halt",
  "anhalten",
  "aufhören",
  "hoer auf",
  "stopp",
  "pare",
  "stop player one",
  "player one stop",
  "stop action",
  "stop current action",
  "stop run",
  "stop current run",
  "stop agent",
  "stop the agent",
  "stop don't do anything",
  "stop dont do anything",
  "stop do not do anything",
  "stop doing anything",
  "do not do that",
  "please stop",
  "stop please",
]);

const TRAILING_ABORT_PUNCTUATION_RE = /[.!?…,，。;；:：'"’”)\]}]+$/u;

function normalizeAbortTriggerText(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/\s+/g, " ")
    .replace(TRAILING_ABORT_PUNCTUATION_RE, "")
    .trim();
}

/**
 * The runtime's `normalizeCommandBody` as far as a stop goes: a slash command is read from its first line, and
 * `/stop:` reads as `/stop`. Its alias table maps only `/stop` itself to `/stop`, and the stop command takes no
 * arguments, so nothing else it does can turn a message into a stop.
 */
function commandBodyOf(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) return trimmed;
  const newline = trimmed.indexOf("\n");
  const singleLine = newline === -1 ? trimmed : trimmed.slice(0, newline).trim();
  const colonMatch = singleLine.match(/^\/([^\s:]+)\s*:(.*)$/);
  if (!colonMatch) return singleLine;
  const [, command, rest] = colonMatch;
  const normalizedRest = rest.trimStart();
  return normalizedRest ? `/${command} ${normalizedRest}` : `/${command}`;
}

export function isStopCommandText(text: string): boolean {
  const normalized = commandBodyOf(text).trim();
  if (!normalized) return false;
  const normalizedLower = normalized.toLowerCase();
  return (
    normalizedLower === "/stop" ||
    normalizeAbortTriggerText(normalizedLower) === "/stop" ||
    ABORT_TRIGGERS.has(normalizeAbortTriggerText(normalizedLower))
  );
}

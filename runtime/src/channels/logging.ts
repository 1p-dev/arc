export type LogFn = (message: string) => void;

/** A value a message log line may carry: an id, a count, a type or a flag. Never message content. */
export type MessageLogValue = string | number | boolean | null | undefined;

/**
 * One log line describing a channel message without its content.
 *
 * Message content never reaches logs, at any level: not the text, captions, transcripts, quoted or
 * forwarded text, attachment names or contact details. Verbose logging may show ids, chat and message
 * ids, types, sizes, timings and routing metadata only. The body is measured (`len=`), never printed.
 * Put only ids and metadata in `fields`.
 */
export function formatMessageLogSummary(
  label: string,
  params: { body?: string | null; mediaCount?: number; fields?: Record<string, MessageLogValue> },
): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params.fields ?? {})) {
    if (value === undefined || value === null || value === "") {
      continue;
    }
    parts.push(`${key}=${String(value)}`);
  }
  if (params.body != null) {
    parts.push(`len=${params.body.length}`);
  }
  if (params.mediaCount) {
    parts.push(`mediaCount=${params.mediaCount}`);
  }
  return parts.length > 0 ? `${label}: ${parts.join(" ")}` : label;
}

export function logInboundDrop(params: { log: LogFn; channel: string; reason: string; target?: string }): void {
  const target = params.target ? ` target=${params.target}` : "";
  params.log(`${params.channel}: drop ${params.reason}${target}`);
}

export function logTypingFailure(params: {
  log: LogFn;
  channel: string;
  target?: string;
  action?: "start" | "stop";
  error: unknown;
}): void {
  const target = params.target ? ` target=${params.target}` : "";
  const action = params.action ? ` action=${params.action}` : "";
  params.log(`${params.channel} typing${action} failed${target}: ${String(params.error)}`);
}

export function logAckFailure(params: { log: LogFn; channel: string; target?: string; error: unknown }): void {
  const target = params.target ? ` target=${params.target}` : "";
  params.log(`${params.channel} ack cleanup failed${target}: ${String(params.error)}`);
}

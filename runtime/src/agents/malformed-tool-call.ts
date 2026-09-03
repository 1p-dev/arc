export type MalformedToolCallFailure = {
  toolName?: string;
  parseError: string;
};

const JSON_PARSE_ERROR_PATTERNS = [
  /unexpected end of json input/i,
  /in json at position\s+\d+/i,
  /json\.parse/i,
  /json parse error/i,
  /invalid json/i,
  /malformed json/i,
  /unterminated (?:json )?string/i,
  /tool(?: call)? arguments?.*json/i,
  /json.*tool(?: call)? arguments?/i,
];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function cleanText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const text = value.replaceAll(/\s+/g, " ").trim();
  return text ? text.slice(0, maxLength) : undefined;
}

function isToolCall(record: Record<string, unknown>): boolean {
  return record.type === "toolCall" || record.type === "tool_use";
}

function readToolName(record: Record<string, unknown>): string | undefined {
  const direct = cleanText(record.name, 160);
  const name = direct ?? cleanText(asRecord(record.function)?.name, 160);
  return name && /^[a-zA-Z0-9_.:-]+$/.test(name) ? name : undefined;
}

function describeParseError(raw: string): string {
  if (/unexpected end of json input/i.test(raw)) {
    return "Unexpected end of JSON input";
  }
  const position = raw.match(/position\s+(\d+)/i)?.[1];
  const line = raw.match(/line\s+(\d+)/i)?.[1];
  const column = raw.match(/column\s+(\d+)/i)?.[1];
  if (position) {
    return `Malformed JSON at position ${position}${line && column ? ` (line ${line} column ${column})` : ""}`;
  }
  return "Malformed JSON tool arguments";
}

function hasInvalidPartialJson(record: Record<string, unknown>): boolean {
  const partialJson = record.partialJson;
  if (typeof partialJson !== "string" || !partialJson.trim()) {
    return false;
  }
  try {
    JSON.parse(partialJson);
    return false;
  } catch {
    return true;
  }
}

function readToolCalls(message: Record<string, unknown>): Record<string, unknown>[] {
  const calls: Record<string, unknown>[] = [];
  const content = Array.isArray(message.content) ? message.content : [];
  for (const block of content) {
    const record = asRecord(block);
    if (record && isToolCall(record)) {
      calls.push(record);
    }
  }
  const toolCalls = Array.isArray(message.toolCalls) ? message.toolCalls : [];
  for (const call of toolCalls) {
    const record = asRecord(call);
    if (record) {
      calls.push(record);
    }
  }
  return calls;
}

/**
 * Recognise a provider-ended malformed tool call without repairing or
 * executing its incomplete arguments. Only bounded, non-argument metadata is
 * returned for the runtime recovery turn.
 */
export function detectMalformedToolCall(message: unknown): MalformedToolCallFailure | undefined {
  const record = asRecord(message);
  if (!record || record.role !== "assistant" || record.stopReason !== "error") {
    return undefined;
  }
  const parseError = cleanText(record.errorMessage, 500);
  if (!parseError || !JSON_PARSE_ERROR_PATTERNS.some((pattern) => pattern.test(parseError))) {
    return undefined;
  }
  const calls = readToolCalls(record);
  if (calls.length === 0) {
    return undefined;
  }
  const call = calls.findLast(hasInvalidPartialJson) ?? calls.at(-1);
  if (!call) {
    return undefined;
  }
  const toolName = readToolName(call);
  return {
    ...(toolName ? { toolName } : {}),
    parseError: describeParseError(parseError),
  };
}

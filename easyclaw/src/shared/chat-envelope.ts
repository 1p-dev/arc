const ENVELOPE_PREFIX = /^\[([^\]]+)\]\s*/;
const ENVELOPE_CHANNELS = [
  "WebChat",
  "WhatsApp",
  "Telegram",
  "Signal",
  "Slack",
  "Discord",
  "Google Chat",
  "iMessage",
  "Teams",
  "Matrix",
  "Zalo",
  "Zalo Personal",
  "BlueBubbles",
];

const MESSAGE_ID_LINE = /^\s*\[message_id:\s*[^\]]+\]\s*$/i;
const MID_TURN_TEAM_CHAT_MARKER =
  /^\[Team chat: (?:message from agent "[^"\r\n]+"|message from another agent), not the operator\]\r?\n(?:\r?\n)?/;
// AI-facing mid-turn steering markers (src/agents/steering.ts user,
// inter-session, and runtime headers) -- never shown to humans.
const MID_TURN_HEADER_PREFIXES = ["Mid-turn message", "Mid-turn runtime event"];

function isMidTurnHeader(header: string): boolean {
  return MID_TURN_HEADER_PREFIXES.some((prefix) => header.startsWith(prefix));
}

function looksLikeEnvelopeHeader(header: string): boolean {
  if (/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z\b/.test(header)) {
    return true;
  }
  if (/\d{4}-\d{2}-\d{2} \d{2}:\d{2}\b/.test(header)) {
    return true;
  }
  if (isMidTurnHeader(header)) {
    return true;
  }
  return ENVELOPE_CHANNELS.some((label) => header.startsWith(`${label} `));
}

export function stripEnvelope(text: string): string {
  const match = text.match(ENVELOPE_PREFIX);
  if (!match) {
    return text;
  }
  const header = match[1] ?? "";
  if (!looksLikeEnvelopeHeader(header)) {
    return text;
  }
  const stripped = text.slice(match[0].length);
  if (!isMidTurnHeader(header)) {
    return stripped;
  }
  // A mid-turn marker wraps the normal inbound body, which may carry several
  // further leading envelopes (inbound context, channel, timestamp). Strip
  // every recognized one so the display shows the user's text.
  let out = stripped.replace(MID_TURN_TEAM_CHAT_MARKER, "");
  for (;;) {
    const inner = out.match(ENVELOPE_PREFIX);
    if (!inner || !looksLikeEnvelopeHeader(inner[1] ?? "")) {
      break;
    }
    out = out.slice(inner[0].length);
  }
  return out;
}

export function stripMessageIdHints(text: string): string {
  if (!/\[message_id:/i.test(text)) {
    return text;
  }
  const lines = text.split(/\r?\n/);
  const filtered = lines.filter((line) => !MESSAGE_ID_LINE.test(line));
  return filtered.length === lines.length ? text : filtered.join("\n");
}

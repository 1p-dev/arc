// A2A control-token detection: agents end agent-to-agent exchanges by
// replying with a bare protocol token -- "NO_REPLY" (nothing to add after a
// completion event) or "REPLY_SKIP" (end a ping-pong exchange). The tokens and
// the announce-step nudge are plumbing, not operator content, so the webchat
// suppresses them at render time. Kept as pure predicates so they are unit
// testable without mounting the message components.

export const A2A_CONTROL_TOKENS = ["NO_REPLY", "REPLY_SKIP"] as const;

/** True when the trimmed text is exactly an A2A control token. */
export function isA2AControlToken(text: string): boolean {
  return (A2A_CONTROL_TOKENS as readonly string[]).includes(text.trim());
}

/**
 * The literal user-role nudge the A2A flow injects to drive a reply step
 * (sessions-send-tool.a2a.ts). It lands with inter_session provenance and
 * would otherwise render as a teammate message.
 */
export const A2A_ANNOUNCE_STEP_TEXT = "Agent-to-agent announce step.";

/** True when the trimmed text is exactly the A2A announce-step nudge. */
export function isA2AAnnounceStepText(text: string): boolean {
  return text.trim() === A2A_ANNOUNCE_STEP_TEXT;
}

/**
 * True when an assistant message's entire visible content is a single A2A
 * control token: exactly ONE text part whose trimmed text equals the token,
 * and no tool-call/media parts. Reasoning parts are permitted (models may
 * think before emitting the token) -- the whole message is suppressed with
 * them. Strict exact match only: a message that merely CONTAINS a token is
 * real content and must never be hidden.
 */
export function isA2AControlMessage(content: unknown): boolean {
  if (!Array.isArray(content)) {
    return false;
  }
  let textParts = 0;
  let tokenMatch = false;
  for (const part of content) {
    const p = part as { type?: unknown; text?: unknown };
    if (p?.type === "reasoning") {
      continue;
    }
    if (p?.type === "text") {
      textParts += 1;
      tokenMatch = typeof p.text === "string" && isA2AControlToken(p.text);
      continue;
    }
    // Tool-call / media / anything else: real content, never suppress.
    return false;
  }
  return textParts === 1 && tokenMatch;
}

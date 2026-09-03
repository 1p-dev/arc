/**
 * What the model is actually handed on a telephone turn, for the journal.
 *
 * The prompt capture cannot answer this. `llm_input` fires before the caller's
 * typed entry is appended (`run/attempt.ts`, the hook block above
 * `runInputSystemEntryTurn`) and records no history, and the per-session
 * capture file is overwritten by every run on the chat. So a live call could
 * not be read: on 2026-09-03 three phone turns were answered as if the caller
 * had said nothing, and settling why took a transcript, a journal and a
 * reconstruction of the model boundary from its modules.
 *
 * This wrapper sits INNERMOST in the stream-function chain, so it sees the
 * exact message array the provider request is built from, after every
 * sanitizer, merge and adapter above it. It logs one line per message: the
 * role and the first 120 characters of its text, never the whole message and
 * never a tool payload. Off unless `EASY_TELEPHONY_MODEL_CAPTURE=1`, and even
 * then only on a turn whose input is the `caller` entry, so no other chat on
 * the instance can be read through it.
 */
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("phone-lines");

/** Set to "1" to log the model-bound message roles and text prefixes of every phone turn. */
export const TELEPHONY_MODEL_CAPTURE_ENV = "EASY_TELEPHONY_MODEL_CAPTURE";

/** How much of each message is shown. A prefix, never the message. */
export const TELEPHONY_MODEL_CAPTURE_CHARS = 120;

export function telephonyModelCaptureEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[TELEPHONY_MODEL_CAPTURE_ENV] === "1";
}

function blockText(block: unknown): string {
  if (!block || typeof block !== "object") {
    return "";
  }
  const typed = block as { type?: unknown; text?: unknown };
  if (typed.type === "text" && typeof typed.text === "string") {
    return typed.text;
  }
  return typeof typed.type === "string" ? `<${typed.type}>` : "<block>";
}

/** The text of one message, flattened, with non-text blocks named rather than shown. */
export function telephonyMessageText(message: unknown): string {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map(blockText).join(" ");
  }
  return "";
}

/**
 * One line per message: index, role, whether it is a typed entry (and which
 * kind), and the first 120 characters of its text with whitespace collapsed.
 */
export function summarizeTelephonyModelMessages(messages: readonly unknown[]): string[] {
  return messages.map((message, index) => {
    const raw = (message ?? {}) as { role?: unknown; openclawSystem?: { type?: unknown } };
    const role = typeof raw.role === "string" ? raw.role : "?";
    const entryType = typeof raw.openclawSystem?.type === "string" ? ` entry=${raw.openclawSystem.type}` : "";
    const text = telephonyMessageText(message).replace(/\s+/g, " ").trim();
    const shown =
      text.length > TELEPHONY_MODEL_CAPTURE_CHARS ? `${text.slice(0, TELEPHONY_MODEL_CAPTURE_CHARS)}…` : text;
    return `  [${index}] ${role}${entryType} chars=${text.length} ${JSON.stringify(shown)}`;
  });
}

/**
 * Wrap the provider stream function so each request on this run logs its
 * model-bound message list. Install it innermost: every wrapper added after it
 * transforms the context on the way in, and this is the last view before the
 * provider.
 */
export function wrapStreamFnTelephonyModelCapture(
  baseFn: StreamFn,
  params: { runId: string; sessionKey?: string },
): StreamFn {
  let requestIndex = 0;
  return (model, context, options) => {
    const messages = (context as unknown as { messages?: unknown })?.messages;
    if (Array.isArray(messages)) {
      requestIndex += 1;
      const lines = summarizeTelephonyModelMessages(messages);
      log.info(
        `telephone turn model request ${requestIndex}: runId=${params.runId} session=${params.sessionKey ?? "?"} ` +
          `messages=${messages.length}\n${lines.join("\n")}`,
      );
    }
    return baseFn(model, context, options);
  };
}

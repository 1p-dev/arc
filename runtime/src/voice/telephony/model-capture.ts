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
 * never a tool payload. Off unless `PLAYER_ONE_TELEPHONY_MODEL_CAPTURE` is set:
 * give it the call's chat key to read only that chat (`agent:main:main` for
 * an operator number, `agent:main:voice:<callId>` for a stranger's per-call
 * chat), or `1` to read every run on the instance while it is on. Turn it on
 * for a call and off afterwards.
 */
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("phone-lines");

/** A chat key to read that chat's runs, or "1" for every run. Unset is off. */
export const TELEPHONY_MODEL_CAPTURE_ENV = "PLAYER_ONE_TELEPHONY_MODEL_CAPTURE";

/** How much of each message is shown. A prefix, never the message. */
export const TELEPHONY_MODEL_CAPTURE_CHARS = 120;

/**
 * Whether this run's model requests are captured. The environment names the
 * chat, so a live call is read without every other chat on the instance being
 * read with it; "1" is the deliberate catch-all for a call whose per-call chat
 * key is not known in advance.
 */
export function telephonyModelCaptureEnabled(
  sessionKey: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const wanted = env[TELEPHONY_MODEL_CAPTURE_ENV]?.trim();
  if (!wanted) {
    return false;
  }
  return wanted === "1" || wanted === sessionKey;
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
    const raw = (message ?? {}) as { role?: unknown; playerOneSystem?: { type?: unknown } };
    const role = typeof raw.role === "string" ? raw.role : "?";
    const entryType = typeof raw.playerOneSystem?.type === "string" ? ` entry=${raw.playerOneSystem.type}` : "";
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

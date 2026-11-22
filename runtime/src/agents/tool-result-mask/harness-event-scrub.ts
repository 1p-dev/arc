import type { AcpRuntimeEvent } from "../../acp/runtime/types.js";
import { createHarnessTextStream, type HarnessTextStream } from "./harness-text-stream.js";
import { scrubHarnessText } from "./harness-text.js";

/**
 * A harness turn's events masked for a reader that takes them as they come, a channel (`auto-reply/reply/
 * dispatch-acp.ts`, security re-read of lane J, G2): its reply and thinking through a held-back stream
 * (`harness-text-stream.ts`), so no value split across chunks reaches Slack or Telegram, and a step's title, summary,
 * input and output masked whole (`harness-text.ts`). Held text goes out, masked, before the next event that is not
 * text and at the end (`end`).
 */

type Held = { whole: string; stream: HarnessTextStream; event: Extract<AcpRuntimeEvent, { type: "text_delta" }> };

export function createHarnessEventScrub(values: () => readonly string[]) {
  const held = new Map<string, Held>();

  const release = (): AcpRuntimeEvent[] => {
    const out: AcpRuntimeEvent[] = [];
    for (const entry of held.values()) {
      const shown = entry.stream.end(entry.whole);
      if (shown.delta) {
        out.push({ ...entry.event, text: shown.delta });
      }
    }
    held.clear();
    return out;
  };

  return {
    /** The events to pass on for `event`, masked: none while text is held back, held text first before anything else. */
    onEvent(event: AcpRuntimeEvent): AcpRuntimeEvent[] {
      if (event.type === "text_delta") {
        const key = event.stream ?? "output";
        const entry = held.get(key) ?? { whole: "", stream: createHarnessTextStream(values), event };
        // A harness that resends the whole text so far rather than a delta: one that strictly extends it is that.
        entry.whole =
          entry.whole && event.text.startsWith(entry.whole) && event.text.length > entry.whole.length
            ? event.text
            : `${entry.whole}${event.text}`;
        entry.event = event;
        held.set(key, entry);
        const shown = entry.stream.next(entry.whole);
        return shown.delta ? [{ ...event, text: shown.delta }] : [];
      }
      const out = release();
      if (event.type === "tool_call") {
        const current = values();
        out.push({
          ...event,
          text: scrubHarnessText(event.text, current),
          ...(event.title !== undefined ? { title: scrubHarnessText(event.title, current) } : {}),
          ...(event.input !== undefined ? { input: scrubHarnessText(event.input, current) } : {}),
          ...(event.output !== undefined ? { output: scrubHarnessText(event.output, current) } : {}),
        });
        return out;
      }
      if (event.type === "status") {
        out.push({ ...event, text: scrubHarnessText(event.text, values()) });
        return out;
      }
      if (event.type === "error") {
        out.push({ ...event, message: scrubHarnessText(event.message, values()) });
        return out;
      }
      out.push(event);
      return out;
    },
    /** The turn ended: what is still held, masked. */
    end(): AcpRuntimeEvent[] {
      return release();
    },
  };
}

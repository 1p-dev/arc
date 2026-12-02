import type { AssistantMessage, AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  cleanModelSpecialTokens,
  createModelSpecialTokenFilter,
  type ModelSpecialTokenFilter,
} from "../shared/text/model-special-tokens.js";
import { carryInternalServedModel } from "./providers/served-model-capture.js";

const log = createSubsystemLogger("agents/model-special-tokens");

/**
 * The adapter boundary for leaked model special tokens (#683).
 *
 * Every provider stream this runtime takes passes through here, so a token that
 * escapes an inference server's stop handling is gone while it is still only
 * bytes: before the delta is rendered, before the message is persisted, before
 * it is replayed to the model as its own prior speech. The downstream stripper
 * in `extractAssistantText` stays where it is and becomes a no-op for new
 * turns; it still cleans transcripts written before this landed.
 *
 * The rule lives in `shared/text/model-special-tokens.ts` and is applied
 * identically to the streamed deltas and to the finished message, because the
 * preview row and the durable row have to agree.
 *
 * Tool-call arguments are deliberately untouched: they are JSON the model
 * chose, not prose a reader sees, and rewriting them breaks the call.
 */
export function wrapAssistantStreamSpecialTokens<TStream extends AssistantMessageEventStream>(
  stream: TStream,
  model?: { provider?: unknown; id?: unknown },
): TStream {
  const filters = new Map<number, ModelSpecialTokenFilter>();
  let finalRaw: AssistantMessage | undefined;
  let finalClean: AssistantMessage | undefined;
  let warned = false;

  const describe = (): string => {
    const provider = typeof model?.provider === "string" ? model.provider : "unknown";
    const id = typeof model?.id === "string" ? model.id : "unknown";
    return `${provider}/${id}`;
  };

  const filterFor = (index: number): ModelSpecialTokenFilter => {
    let filter = filters.get(index);
    if (!filter) {
      filter = createModelSpecialTokenFilter();
      filters.set(index, filter);
    }
    return filter;
  };

  /**
   * Dropping the tail is the one lossy half of the rule, so it is never silent:
   * a reply that stops early leaves a line naming the model that ended it.
   */
  const warnIfTruncated = (): void => {
    if (warned) {
      return;
    }
    let dropped = 0;
    for (const filter of filters.values()) {
      if (filter.ended) {
        dropped += filter.dropped.trim().length;
      }
    }
    if (dropped === 0) {
      return;
    }
    warned = true;
    log.warn(`end-of-sequence token in text: dropped ${dropped} characters after it model=${describe()}`);
  };

  const cleanBlocks = (message: AssistantMessage): AssistantMessage => {
    if (!Array.isArray(message.content)) {
      return message;
    }
    let changed = false;
    const content = message.content.map((block) => {
      if (!block || typeof block !== "object") {
        return block;
      }
      if (block.type === "text" && typeof block.text === "string") {
        const scan = cleanModelSpecialTokens(block.text);
        if (!scan.changed) {
          return block;
        }
        changed = true;
        return { ...block, text: scan.text };
      }
      if (block.type === "thinking" && typeof block.thinking === "string") {
        const scan = cleanModelSpecialTokens(block.thinking);
        if (!scan.changed) {
          return block;
        }
        changed = true;
        return { ...block, thinking: scan.text };
      }
      return block;
    });
    if (!changed) {
      return message;
    }
    const cleaned = { ...message, content };
    carryInternalServedModel(message, cleaned);
    return cleaned;
  };

  /**
   * Memoised so the `done` event and `result()` hand back the SAME object: the
   * wrappers layered outside this one mutate whichever they are given, and two
   * copies would keep half of their repairs each.
   */
  const cleanFinal = (message: AssistantMessage | undefined): AssistantMessage | undefined => {
    if (!message) {
      return message;
    }
    if (finalRaw !== message) {
      finalRaw = message;
      finalClean = cleanBlocks(message);
    }
    return finalClean;
  };

  /**
   * pi-ai keeps appending to the partial's own blocks, so the cleaned text goes
   * on a copy: truncating the accumulator in place would let the next delta land
   * where the dropped tail used to be and walk straight past the rule.
   */
  const rewritePartial = (event: { partial?: AssistantMessage }, overrideIndex = -1, overrideText = ""): void => {
    const partial = event.partial;
    if (!partial || !Array.isArray(partial.content)) {
      return;
    }
    let changed = false;
    const content = partial.content.map((block, index) => {
      const filter = filters.get(index);
      const text = index === overrideIndex ? overrideText : filter?.changed ? filter.released : undefined;
      if (text === undefined || !block || typeof block !== "object") {
        return block;
      }
      if (block.type === "text" && block.text !== text) {
        changed = true;
        return { ...block, text };
      }
      if (block.type === "thinking" && block.thinking !== text) {
        changed = true;
        return { ...block, thinking: text };
      }
      return block;
    });
    if (changed) {
      event.partial = { ...partial, content };
    }
  };

  const applyToEvent = (value: unknown): void => {
    if (!value || typeof value !== "object") {
      return;
    }
    const event = value as {
      type?: unknown;
      contentIndex?: unknown;
      delta?: unknown;
      content?: unknown;
      partial?: AssistantMessage;
      message?: AssistantMessage;
      error?: AssistantMessage;
    };
    const type = event.type;
    const index = typeof event.contentIndex === "number" ? event.contentIndex : -1;

    if ((type === "text_delta" || type === "thinking_delta") && index >= 0) {
      if (typeof event.delta !== "string") {
        return;
      }
      const filter = filterFor(index);
      // Always take the filter's answer, not only once something has been
      // removed: a token split across two deltas is withheld before it is
      // recognisable, and a raw `<|` handed on here is a leak the next delta can
      // no longer undo.
      const safe = filter.push(event.delta);
      if (safe !== event.delta) {
        event.delta = safe;
      }
      if (filter.changed) {
        rewritePartial(event);
      }
      return;
    }

    if ((type === "text_end" || type === "thinking_end") && index >= 0) {
      const filter = filterFor(index);
      filter.flush();
      // `content` is the block's whole text, and an adapter can send it having
      // sent no delta at all, so the complete-text rule decides this one.
      let blockText: string | undefined = filter.changed ? filter.released : undefined;
      if (typeof event.content === "string") {
        const scan = cleanModelSpecialTokens(event.content);
        if (scan.changed) {
          event.content = scan.text;
          blockText = scan.text;
        }
      }
      if (blockText !== undefined) {
        rewritePartial(event, index, blockText);
      }
      return;
    }

    if (type === "done") {
      event.message = cleanFinal(event.message);
      warnIfTruncated();
      return;
    }
    if (type === "error") {
      event.error = cleanFinal(event.error);
      warnIfTruncated();
    }
  };

  // A plugin-registered api, and every test double, may hand back something
  // thinner than pi-ai's own stream. Patch what is there and leave the rest --
  // an adapter that cannot be read is not one to break on the way past.
  if (typeof stream.result === "function") {
    const originalResult = stream.result.bind(stream);
    stream.result = async () => {
      const message = await originalResult();
      const cleaned = cleanFinal(message) ?? message;
      warnIfTruncated();
      return cleaned;
    };
  }

  if (typeof stream[Symbol.asyncIterator] === "function") {
    const originalIterator = stream[Symbol.asyncIterator].bind(stream);
    (stream as { [Symbol.asyncIterator]: typeof originalIterator })[Symbol.asyncIterator] = function () {
      const iterator = originalIterator();
      return {
        async next() {
          const result = await iterator.next();
          if (!result.done) {
            applyToEvent(result.value);
          }
          return result;
        },
        async return(value?: unknown) {
          return iterator.return?.(value) ?? { done: true as const, value: undefined };
        },
        async throw(error?: unknown) {
          return iterator.throw?.(error) ?? { done: true as const, value: undefined };
        },
      };
    };
  }

  return stream;
}

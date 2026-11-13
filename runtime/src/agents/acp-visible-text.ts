import { isSilentReplyPrefixText, isSilentReplyText, SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";

/**
 * Accumulates the visible assistant text of one ACP turn from streamed chunks.
 *
 * ACP harnesses emit their reply as separate message segments around tool
 * activity ("I'll run it." [tool calls] "Done. The output is ..."). The raw
 * chunks carry no separator at those seams, so naive concatenation glues
 * sentences together ("...report the output.A `hello.py` already exists...").
 * Callers mark a segment boundary whenever a non-output event (tool call,
 * thought, plan update) arrives; the next output chunk is then joined with a
 * paragraph break unless the seam already has whitespace. The separator is
 * part of the returned delta so every downstream consumer (transcript,
 * streaming UI, parent-relay) sees the same text.
 *
 * Also swallows the leading silent-reply token and tolerates ACP backends
 * that emit cumulative snapshots on text_delta-style hooks (accepted only
 * when they strictly extend the buffered text; a snapshot resend never gets
 * a separator inserted).
 */
export function createAcpVisibleTextAccumulator() {
  let pendingSilentPrefix = "";
  let visibleText = "";
  let boundaryPending = false;
  const startsWithWordChar = (chunk: string): boolean => /^[\p{L}\p{N}]/u.test(chunk);

  const resolveNextCandidate = (base: string, chunk: string): string => {
    if (!base) {
      return chunk;
    }
    if (isSilentReplyText(base, SILENT_REPLY_TOKEN) && !chunk.startsWith(base) && startsWithWordChar(chunk)) {
      return chunk;
    }
    // Some ACP backends emit cumulative snapshots even on text_delta-style hooks.
    // Accept those only when they strictly extend the buffered text.
    if (chunk.startsWith(base) && chunk.length > base.length) {
      return chunk;
    }
    return `${base}${chunk}`;
  };

  const mergeVisibleChunk = (base: string, chunk: string): { text: string; delta: string } => {
    if (!base) {
      return { text: chunk, delta: chunk };
    }
    if (chunk.startsWith(base) && chunk.length > base.length) {
      const delta = chunk.slice(base.length);
      return { text: chunk, delta };
    }
    return {
      text: `${base}${chunk}`,
      delta: chunk,
    };
  };

  const needsBoundarySeparator = (base: string, chunk: string): boolean => {
    if (!boundaryPending || !base) {
      return false;
    }
    // A cumulative snapshot resend already contains its own formatting.
    if (chunk.startsWith(base)) {
      return false;
    }
    return !/\s$/.test(base) && !/^\s/.test(chunk);
  };

  return {
    /** A non-output event (tool call, thought, plan) ended the current text segment. */
    markBoundary(): void {
      boundaryPending = true;
    },
    consume(chunk: string): { text: string; delta: string } | null {
      if (!chunk) {
        return null;
      }

      if (!visibleText) {
        boundaryPending = false;
        const leadCandidate = resolveNextCandidate(pendingSilentPrefix, chunk);
        const trimmedLeadCandidate = leadCandidate.trim();
        if (
          isSilentReplyText(trimmedLeadCandidate, SILENT_REPLY_TOKEN) ||
          isSilentReplyPrefixText(trimmedLeadCandidate, SILENT_REPLY_TOKEN)
        ) {
          pendingSilentPrefix = leadCandidate;
          return null;
        }
        if (pendingSilentPrefix) {
          pendingSilentPrefix = "";
          visibleText = leadCandidate;
          return {
            text: visibleText,
            delta: leadCandidate,
          };
        }
      }

      const separated = needsBoundarySeparator(visibleText, chunk) ? `\n\n${chunk}` : chunk;
      boundaryPending = false;
      const nextVisible = mergeVisibleChunk(visibleText, separated);
      visibleText = nextVisible.text;
      return nextVisible.delta ? nextVisible : null;
    },
    finalize(): string {
      return visibleText.trim();
    },
    finalizeRaw(): string {
      return visibleText;
    },
    /** The turn's whole reply was the silent token: held back, a deliberate silence. */
    heldSilentReply(): boolean {
      return !visibleText && isSilentReplyText(pendingSilentPrefix.trim(), SILENT_REPLY_TOKEN);
    },
  };
}

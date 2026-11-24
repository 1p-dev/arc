/**
 * Coalescing for the live text streams at the gateway's delivery boundary.
 *
 * The runner emits one `agent` event per provider chunk, and every one of them
 * carries the WHOLE cleaned reply so far in `data.text` (`data.delta` is the
 * incremental slice beside it). Delivering each of those to every socket makes
 * the bytes on the wire grow with the square of the reply length, times the
 * runs streaming at once, times the open tabs.
 *
 * This is a leading-edge throttle with a trailing flush, keyed per run:
 *
 * - the first event of a quiet run goes out at once, so nothing is added to
 *   first-token latency;
 * - events arriving inside the window are held and MERGED, and one event goes
 *   out when the window ends;
 * - a merged event carries the latest `text`, the held `delta`s concatenated in
 *   order and the `mediaUrls` unioned in order, so a consumer that appends
 *   deltas ends with the same string as one that replaces with `text`;
 * - an event that carries media or audio is not deferred: it merges into what
 *   is held and the merged event goes out immediately;
 * - the two streams (`assistant`, `thinking`) are never merged into each other:
 *   a change of stream sends what is held first, then the new chunk at once.
 *
 * It belongs at the WS/node delivery boundary ONLY. In-process consumers
 * (`onAgentEvent`, `onPartialReply`, the channels, voice, the chat delta buffer
 * and the raw per-run sequence check) keep every event exactly as before.
 */

/**
 * The live-text window. One figure for the whole streaming path: this
 * coalescer and the `chat` delta throttle in `server-chat.ts`, which is also
 * what the UI's chat-sync header comment assumes when it animates text.
 */
export const AGENT_TEXT_WINDOW_MS = 150;

export type AgentTextEventPayload = {
  runId: string;
  seq: number;
  stream: string;
  ts: number;
  data: Record<string, unknown>;
  sessionKey?: string;
};

/** The streams whose events restate the whole reply and so can be coalesced. */
const AGENT_TEXT_STREAMS: ReadonlySet<string> = new Set(["assistant", "thinking"]);

export function isAgentTextStream(stream: string): boolean {
  return AGENT_TEXT_STREAMS.has(stream);
}

function readDelta(data: Record<string, unknown> | undefined): string {
  const delta = data?.delta;
  return typeof delta === "string" ? delta : "";
}

function readMediaUrls(data: Record<string, unknown> | undefined): string[] {
  const urls: string[] = [];
  const many = data?.mediaUrls;
  if (Array.isArray(many)) {
    for (const url of many) {
      if (typeof url === "string" && url) {
        urls.push(url);
      }
    }
  }
  const one = data?.mediaUrl;
  if (typeof one === "string" && one) {
    urls.push(one);
  }
  return urls;
}

/**
 * Does this event carry a part the merge must not hold back? Media and audio
 * render as their own thing in a chat, so they go out on arrival rather than
 * waiting out a window that only exists to spare the wire repeated text.
 */
export function carriesAgentTextAttachment(payload: AgentTextEventPayload): boolean {
  return readMediaUrls(payload.data).length > 0 || Boolean(payload.data?.audioAsVoice);
}

/**
 * Fold `next` onto `held`. The result IS the later event -- its runId, seq, ts,
 * sessionKey, stream and every other data field -- with the two accumulating
 * fields carried across.
 */
export function mergeAgentTextEventPayloads(
  held: AgentTextEventPayload | null,
  next: AgentTextEventPayload,
): AgentTextEventPayload {
  if (!held || held.stream !== next.stream) {
    // Text and thinking are different strings. Nothing of one may be carried
    // into the other: a delta would be corrupted and a text lost.
    return next;
  }
  const heldData = held.data;
  const nextData = next.data;
  const data: Record<string, unknown> = { ...nextData };

  const delta = `${readDelta(heldData)}${readDelta(nextData)}`;
  if (delta) {
    data.delta = delta;
  }

  const mediaUrls: string[] = [];
  const seen = new Set<string>();
  for (const url of readMediaUrls(heldData)) {
    if (!seen.has(url)) {
      seen.add(url);
      mediaUrls.push(url);
    }
  }
  for (const url of readMediaUrls(nextData)) {
    if (!seen.has(url)) {
      seen.add(url);
      mediaUrls.push(url);
    }
  }
  if (mediaUrls.length > 0) {
    data.mediaUrls = mediaUrls;
    delete data.mediaUrl;
  }

  return { ...next, data };
}

export type AgentTextDeliver = (payload: AgentTextEventPayload) => void;

export type AgentTextCoalescer = {
  /** Offer a text event. Delivers now or holds it for the trailing flush. */
  push: (payload: AgentTextEventPayload, deliver: AgentTextDeliver) => void;
  /** Send whatever is held for this run right now, and close its window. */
  flush: (runId: string) => void;
  /**
   * Send what every run of this session holds right now. A durable row for the
   * session (session.message) must not overtake the text that came before it.
   */
  flushSession: (sessionKey: string) => void;
  /** Forget this run without delivering. For cleanup after a flush. */
  drop: (runId: string) => void;
  /** Runs holding state. Test-only view; a finished run must leave none. */
  pendingRunCount: () => number;
};

type CoalescerEntry = {
  timer: ReturnType<typeof setTimeout> | null;
  held: AgentTextEventPayload | null;
  deliver: AgentTextDeliver | null;
};

export function createAgentTextCoalescer(options?: { windowMs?: number }): AgentTextCoalescer {
  const windowMs = options?.windowMs ?? AGENT_TEXT_WINDOW_MS;
  const entries = new Map<string, CoalescerEntry>();

  const arm = (runId: string): ReturnType<typeof setTimeout> => {
    const timer = setTimeout(() => {
      onWindowElapsed(runId);
    }, windowMs);
    // A run that never ends (a drain, an abort with no terminal frame) must not
    // hold the process open: the entry is dropped one idle window later anyway.
    (timer as { unref?: () => void }).unref?.();
    return timer;
  };

  const disarm = (entry: CoalescerEntry) => {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  };

  /** Take what is held and deliver it. Never called with the map mid-write. */
  const emitHeld = (entry: CoalescerEntry) => {
    const held = entry.held;
    const deliver = entry.deliver;
    entry.held = null;
    entry.deliver = null;
    if (held && deliver) {
      deliver(held);
    }
  };

  const onWindowElapsed = (runId: string) => {
    const entry = entries.get(runId);
    if (!entry) {
      return;
    }
    entry.timer = null;
    if (!entry.held) {
      // An idle window: the run streamed nothing here, so it keeps no state.
      entries.delete(runId);
      return;
    }
    entry.timer = arm(runId);
    emitHeld(entry);
  };

  const flush = (runId: string) => {
    const entry = entries.get(runId);
    if (!entry) {
      return;
    }
    disarm(entry);
    entries.delete(runId);
    emitHeld(entry);
  };

  return {
    push: (payload, deliver) => {
      const entry = entries.get(payload.runId);
      if (!entry) {
        // Leading edge: a quiet run's first chunk is never delayed.
        entries.set(payload.runId, { timer: arm(payload.runId), held: null, deliver: null });
        deliver(payload);
        return;
      }
      if (entry.held && entry.held.stream !== payload.stream) {
        // A change of stream inside a window (reply text, then thinking, or
        // back) is a boundary. What is held goes out first and whole, so the
        // last sentence of the text is never swallowed by the thinking that
        // follows it, and the new stream's first chunk is not delayed either.
        // It happens a few times in a reply, so it costs the wire nothing.
        disarm(entry);
        emitHeld(entry);
        entry.timer = arm(payload.runId);
        deliver(payload);
        return;
      }
      entry.held = mergeAgentTextEventPayloads(entry.held, payload);
      entry.deliver = deliver;
      if (carriesAgentTextAttachment(payload)) {
        disarm(entry);
        entry.timer = arm(payload.runId);
        emitHeld(entry);
      }
    },
    flush,
    flushSession: (sessionKey) => {
      // Collected first: delivering is a send, and the map is not walked
      // while it changes. A run with nothing held keeps its window as it is.
      const holding: string[] = [];
      for (const [runId, entry] of entries) {
        if (entry.held?.sessionKey === sessionKey) {
          holding.push(runId);
        }
      }
      for (const runId of holding) {
        flush(runId);
      }
    },
    drop: (runId) => {
      const entry = entries.get(runId);
      if (!entry) {
        return;
      }
      disarm(entry);
      entries.delete(runId);
    },
    pendingRunCount: () => entries.size,
  };
}

/**
 * Chat event debug logger.
 *
 * Captures every agent event with precise timing so we can see exactly what
 * the runtime sends, in what order, and how the UI processes it.
 *
 * Usage:
 *   - chatDebug.log(stream, phase, data)   -- record an event
 *   - chatDebug.getEvents()                -- get all captured events
 *   - chatDebug.clear()                    -- reset
 *   - chatDebug.subscribe(cb)              -- get notified on new events
 *   - chatDebug.enabled                    -- toggle on/off
 *
 * Enable via: localStorage.setItem("chatDebug", "1") then reload,
 * or call chatDebug.enable() from the console.
 */

export interface DebugEvent {
  /** Monotonic index */
  seq: number;
  /** Browser wall-clock time, for correlation with runtime logs. */
  at: string;
  /** Browser wall-clock Unix time, in milliseconds. */
  atMs: number;
  /** Milliseconds since the debug session started */
  ms: number;
  /** Delta ms since previous event */
  delta: number;
  /** Event category */
  category: "ws" | "ui" | "fetch" | "state" | "perf";
  /** Sub-label (e.g. "assistant", "lifecycle:start", "tool:result") */
  label: string;
  /** Session key this event relates to */
  sessionKey?: string;
  /** Run ID */
  runId?: string;
  /** Runtime seq number (if from ws event) */
  gatewaySeq?: number;
  /** Summary text */
  summary: string;
  /** Full data payload (optional, can be large) */
  data?: unknown;
}

type DebugSubscriber = (event: DebugEvent) => void;

class ChatDebugger {
  private _enabled: boolean;
  private _events: DebugEvent[] = [];
  private _seq = 0;
  private _startTime = Date.now();
  private _lastTime = Date.now();
  private _subscribers = new Set<DebugSubscriber>();
  private _maxEvents = 2000;

  constructor() {
    this._enabled =
      (import.meta.env.MODE !== "test" && import.meta.env.VITE_CHAT_DEBUG === "1") ||
      (typeof localStorage !== "undefined" && localStorage.getItem("chatDebug") === "1");
  }

  get enabled() {
    return this._enabled;
  }

  enable() {
    this._enabled = true;
    if (typeof localStorage !== "undefined") {
      localStorage.setItem("chatDebug", "1");
    }
    this.log("ui", "debug:enabled", undefined, "Debug logging enabled");
  }

  disable() {
    this._enabled = false;
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem("chatDebug");
    }
  }

  log(
    category: DebugEvent["category"],
    label: string,
    opts?: {
      sessionKey?: string;
      runId?: string;
      gatewaySeq?: number;
      data?: unknown;
    },
    summary?: string,
  ) {
    if (!this._enabled) return;

    const now = Date.now();
    const ms = now - this._startTime;
    const delta = now - this._lastTime;
    this._lastTime = now;

    const event: DebugEvent = {
      seq: this._seq++,
      at: new Date(now).toISOString(),
      atMs: now,
      ms,
      delta,
      category,
      label,
      sessionKey: opts?.sessionKey,
      runId: opts?.runId,
      gatewaySeq: opts?.gatewaySeq,
      summary: summary ?? label,
      data: opts?.data,
    };

    this._events.push(event);

    // Trim old events if we exceed the cap
    if (this._events.length > this._maxEvents) {
      this._events = this._events.slice(-this._maxEvents);
    }

    // Console output for real-time visibility
    const prefix = `[chat:${category}]`;
    const timing = `+${delta}ms (${ms}ms)`;
    const sessionShort = opts?.sessionKey
      ? opts.sessionKey.slice(-8)
      : "";
    console.log(
      `%c${prefix}%c ${label} %c${timing}%c ${sessionShort} ${event.summary}`,
      categoryStyle(category),
      "color: inherit; font-weight: bold",
      "color: #888",
      "color: #666",
      opts?.data != null ? opts.data : "",
    );

    // Defer subscriber notifications so they don't trigger React setState
    // during render (e.g. when chatDebug.log is called inside useMemo).
    queueMicrotask(() => {
      for (const sub of this._subscribers) {
        try {
          sub(event);
        } catch {
          // subscriber errors don't break logging
        }
      }
    });
  }

  getEvents(): readonly DebugEvent[] {
    return this._events;
  }

  getEventsSince(seq: number): readonly DebugEvent[] {
    const idx = this._events.findIndex((e) => e.seq > seq);
    return idx === -1 ? [] : this._events.slice(idx);
  }

  /**
   * A slice of the buffer as JSON lines, for pasting: `copy(__chatDebug.dump(2870, 3080))`
   * from the console. `match` is a regular expression over label, category and
   * summary (`"progress|lifecycle|merge"`); the payloads are left out.
   */
  dump(fromSeq = 0, toSeq = Number.POSITIVE_INFINITY, match?: string): string {
    const re = match ? new RegExp(match) : null;
    return this._events
      .filter((e) => e.seq >= fromSeq && e.seq <= toSeq)
      .filter((e) => !re || re.test(e.label) || re.test(e.category) || re.test(e.summary))
      .map(({ data: _data, ...rest }) => JSON.stringify(rest))
      .join("\n");
  }

  clear() {
    this._events = [];
    this._seq = 0;
    this._startTime = Date.now();
    this._lastTime = this._startTime;
  }

  subscribe(cb: DebugSubscriber): () => void {
    this._subscribers.add(cb);
    return () => this._subscribers.delete(cb);
  }
}

function categoryStyle(cat: DebugEvent["category"]): string {
  const base = "font-weight: bold; padding: 0 4px; border-radius: 2px;";
  switch (cat) {
    case "ws":
      return `${base} color: #fff; background: #2563eb;`;
    case "ui":
      return `${base} color: #fff; background: #7c3aed;`;
    case "fetch":
      return `${base} color: #fff; background: #059669;`;
    case "state":
      return `${base} color: #fff; background: #d97706;`;
    case "perf":
      return `${base} color: #fff; background: #db2777;`;
    default:
      return base;
  }
}

/** Singleton instance. Access from console via `window.__chatDebug`. */
export const chatDebug = new ChatDebugger();

// Expose on window for console access
if (typeof window !== "undefined") {
  (window as unknown as Record<string, unknown>).__chatDebug = chatDebug;
}

import type { Page } from "@playwright/test";

/**
 * Records the app's websocket traffic from inside the page: every request
 * method and id on the way out, every response or event with its byte size on
 * the way in. Frames are tagged with a phase the test sets, and the phase lives
 * in sessionStorage so a navigation that reloads the document keeps recording
 * under the phase the test chose. Bytes are UTF-8 bytes of the text frame, what
 * the wire carries before compression.
 *
 * Install BEFORE the first navigation: `page.addInitScript` only applies to
 * documents created after the call.
 */

export type WsFrame = {
  dir: "in" | "out";
  phase: string;
  socket: number;
  t: number;
  bytes: number;
  type: string;
  id?: string;
  method?: string;
  event?: string;
  ok?: boolean;
  payloadKeys?: string[];
};

export type MethodSummary = {
  method: string;
  count: number;
  totalBytes: number;
  maxBytes: number;
  errors: number;
  payloadKeys?: string[];
};

export type EventSummary = {
  event: string;
  count: number;
  totalBytes: number;
  maxBytes: number;
};

export type PhaseSummary = {
  phase: string;
  requests: number;
  answered: number;
  methods: MethodSummary[];
  methodNames: string[];
  events: EventSummary[];
  inboundBytes: number;
  largestFrame: { bytes: number; what: string };
};

type RecorderWindow = Window & {
  __wsRecord?: { frames: WsFrame[]; sockets: number };
  gatewayClient?: { request: (method: string, params?: Record<string, unknown>) => Promise<unknown> };
};

export async function installWsRecorder(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const state = { frames: [] as WsFrame[], sockets: 0 };
    (window as RecorderWindow).__wsRecord = state;
    const phase = () => sessionStorage.getItem("__wsPhase") ?? "connect";
    const encoder = new TextEncoder();
    const bytesOf = (data: unknown) =>
      typeof data === "string" ? encoder.encode(data).length : ((data as ArrayBuffer | undefined)?.byteLength ?? 0);
    const parse = (data: unknown): Record<string, unknown> | null => {
      if (typeof data !== "string") return null;
      try {
        return JSON.parse(data) as Record<string, unknown>;
      } catch {
        return null;
      }
    };
    const Native = window.WebSocket;
    const Wrapped = function (this: unknown, ...rest: ConstructorParameters<typeof WebSocket>) {
      const socket = new Native(...rest);
      state.sockets += 1;
      const socketNo = state.sockets;
      const nativeSend = socket.send.bind(socket);
      socket.send = (data: Parameters<WebSocket["send"]>[0]) => {
        const frame = parse(data);
        state.frames.push({
          dir: "out",
          phase: phase(),
          socket: socketNo,
          t: performance.now(),
          bytes: bytesOf(data),
          type: String(frame?.type ?? "?"),
          id: typeof frame?.id === "string" ? frame.id : undefined,
          method: typeof frame?.method === "string" ? frame.method : undefined,
        });
        return nativeSend(data);
      };
      socket.addEventListener("message", (event: MessageEvent) => {
        const frame = parse(event.data);
        const payload = frame?.payload;
        state.frames.push({
          dir: "in",
          phase: phase(),
          socket: socketNo,
          t: performance.now(),
          bytes: bytesOf(event.data),
          type: String(frame?.type ?? "?"),
          id: typeof frame?.id === "string" ? frame.id : undefined,
          event: typeof frame?.event === "string" ? frame.event : undefined,
          ok: typeof frame?.ok === "boolean" ? frame.ok : undefined,
          payloadKeys:
            payload && typeof payload === "object" && !Array.isArray(payload)
              ? Object.keys(payload as Record<string, unknown>).slice(0, 12)
              : undefined,
        });
      });
      return socket;
    } as unknown as typeof WebSocket;
    Wrapped.prototype = Native.prototype;
    Object.assign(Wrapped, Native);
    window.WebSocket = Wrapped;
  });
}

export function setWsPhase(page: Page, phase: string): Promise<void> {
  return page.evaluate((p) => sessionStorage.setItem("__wsPhase", p), phase);
}

/** Drain the current document's frames; call before any navigation that reloads. */
export async function collectWsFrames(page: Page): Promise<WsFrame[]> {
  const frames = await page
    .evaluate(() => (window as RecorderWindow).__wsRecord?.frames ?? [])
    .catch(() => [] as WsFrame[]);
  await page
    .evaluate(() => {
      const record = (window as RecorderWindow).__wsRecord;
      if (record) record.frames = [];
    })
    .catch(() => {});
  return frames;
}

export function wsSocketCount(page: Page): Promise<number> {
  return page.evaluate(() => (window as RecorderWindow).__wsRecord?.sockets ?? 0);
}

/**
 * A phase is settled when the SET of request methods stops growing for
 * `quietMs`. Events (health, presence, resource samples) and polled methods
 * keep flowing for the life of the socket, so "no traffic" never happens.
 * Returns false when the cap was hit first.
 */
export async function waitForMethodSetToSettle(
  page: Page,
  opts: { quietMs: number; maxMs: number; minMs?: number },
): Promise<boolean> {
  const methodCount = () =>
    page.evaluate(
      () =>
        new Set(
          ((window as RecorderWindow).__wsRecord?.frames ?? [])
            .filter((f) => f.type === "req")
            .map((f) => f.method),
        ).size,
    );
  const started = Date.now();
  let last = await methodCount();
  let lastChange = Date.now();
  while (Date.now() - started < opts.maxMs) {
    await page.waitForTimeout(500);
    const now = await methodCount();
    if (now !== last) {
      last = now;
      lastChange = Date.now();
    } else if (Date.now() - lastChange >= opts.quietMs && Date.now() - started >= (opts.minMs ?? 3_000)) {
      return true;
    }
  }
  return false;
}

/** The most recent session, as a chat route, from the app's own client. */
export function mostRecentChatPath(page: Page): Promise<string | null> {
  return page.evaluate(async () => {
    const client = (window as RecorderWindow).gatewayClient;
    if (!client) return null;
    const res = (await client.request("session_index.list", { limit: 1, slim: true }).catch(() => null)) as
      | { payload?: { sessions?: Array<{ sessionKey?: string; key?: string }> } }
      | { sessions?: Array<{ sessionKey?: string; key?: string }> }
      | null;
    const payload = (res as { payload?: unknown })?.payload ?? res;
    const rows = (payload as { sessions?: Array<{ sessionKey?: string; key?: string }> } | null)?.sessions ?? [];
    const key = rows[0]?.sessionKey ?? rows[0]?.key;
    // Session keys map to routes colon-for-slash.
    return typeof key === "string" ? `/chat/${key.split(":").join("/")}` : null;
  });
}

export function summarisePhase(frames: WsFrame[], phase: string): PhaseSummary {
  const out = frames.filter((f) => f.phase === phase);
  const byId = new Map<string, WsFrame>();
  for (const f of out) if (f.dir === "out" && f.type === "req" && f.id) byId.set(f.id, f);
  const perMethod = new Map<string, MethodSummary>();
  let answered = 0;
  for (const f of out) {
    if (f.dir !== "in" || f.type !== "res" || !f.id) continue;
    const req = byId.get(f.id);
    if (!req?.method) continue;
    answered += 1;
    const m = perMethod.get(req.method) ?? {
      method: req.method,
      count: 0,
      totalBytes: 0,
      maxBytes: 0,
      errors: 0,
      payloadKeys: f.payloadKeys,
    };
    m.count += 1;
    m.totalBytes += f.bytes;
    m.maxBytes = Math.max(m.maxBytes, f.bytes);
    if (f.ok === false) m.errors += 1;
    perMethod.set(req.method, m);
  }
  const events = new Map<string, EventSummary>();
  for (const f of out) {
    if (f.dir !== "in" || f.type !== "event" || !f.event) continue;
    const e = events.get(f.event) ?? { event: f.event, count: 0, totalBytes: 0, maxBytes: 0 };
    e.count += 1;
    e.totalBytes += f.bytes;
    e.maxBytes = Math.max(e.maxBytes, f.bytes);
    events.set(f.event, e);
  }
  const inbound = out.filter((f) => f.dir === "in");
  const largest = inbound.reduce<WsFrame | null>((m, f) => (!m || f.bytes > m.bytes ? f : m), null);
  return {
    phase,
    requests: byId.size,
    answered,
    methods: [...perMethod.values()].sort((a, b) => b.totalBytes - a.totalBytes),
    methodNames: [...perMethod.keys()].sort(),
    events: [...events.values()].sort((a, b) => b.totalBytes - a.totalBytes),
    inboundBytes: inbound.reduce((s, f) => s + f.bytes, 0),
    largestFrame: {
      bytes: largest?.bytes ?? 0,
      what: largest
        ? largest.type === "res"
          ? (largest.id && byId.get(largest.id)?.method) || "res"
          : (largest.event ?? largest.type)
        : "none",
    },
  };
}

export function formatPhase(s: PhaseSummary, top = 25): string {
  const lines = [
    `== ${s.phase}: ${s.requests} requests (${s.answered} answered), ${s.methodNames.length} distinct methods, ${s.inboundBytes} inbound bytes, largest frame ${s.largestFrame.bytes} B (${s.largestFrame.what})`,
  ];
  for (const m of s.methods.slice(0, top)) {
    lines.push(
      `  ${String(m.totalBytes).padStart(8)} B  ${m.method}  x${m.count}${m.count > 1 ? ` (max ${m.maxBytes})` : ""}${m.errors ? `  errors=${m.errors}` : ""}`,
    );
  }
  if (s.events.length) {
    lines.push("  events:");
    for (const e of s.events.slice(0, 10)) {
      lines.push(`  ${String(e.totalBytes).padStart(8)} B  ${e.event} x${e.count} (max ${e.maxBytes})`);
    }
  }
  return lines.join("\n");
}

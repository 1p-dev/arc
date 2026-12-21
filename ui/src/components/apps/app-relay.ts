import type { ResponseFrame } from "@/gateway/types";
import { APP_HOST_ERRORS, APP_PORT_KINDS, type AppPortMessage, type AppPortRequest } from "./app-frame-protocol";
import { readAppOpen, type AppOpenAsk } from "./app-open";
import { isAppPopoutMessage, readAppCountMessage, readAppViewMessage } from "./app-view";
import { readVoiceCaptureRequest, type AppVoiceCaptureAsk, type AppVoiceCaptureOutcome } from "./app-voice-capture";

/**
 * The relay between an app's port and the app's own gateway connection, the one way the frame reaches the gateway.
 *
 * It takes the app's transport and nothing else: it has no handle on the page's own connection, so a request can
 * never fall back to it. Two kinds of request are answered here and never sent: `connect` (the connection is the
 * host's, made once with the app's credential) and `apps.session.*` (an app never mints or renews a credential:
 * the runtime's method gate refuses `apps.session.mint` and `renew` to every app client too, `APP_SESSION_METHODS`
 * in `runtime/src/apps/permissions/method-fence.ts`; `apps.session.context` is the host's own call, never the
 * app's). Everything else is the runtime's to allow or refuse, against the app's own credential and scopes.
 *
 * Whatever arrives on the port is the app's, so it is read here once: a malformed request is answered, or dropped
 * when it has no id to answer. The page's own kinds never reach the gateway, and none is answered: an ask to open
 * (`{ t: "open", kind, ref, draft? }`) goes to `onOpen` when `app-open.ts` reads it as one; a view (`{ t: "view",
 * query }`) to `onView` when `app-view.ts` does; a pop-out (`{ t: "popout" }`) to `onPopout`. Each is dropped
 * otherwise.
 */

export type PortLike = {
  postMessage: (message: AppPortMessage) => void;
  onmessage: ((event: MessageEvent) => void) | null;
  close: () => void;
};

export type AppTransport = {
  request: (method: string, params: Record<string, unknown>) => Promise<ResponseFrame>;
};

/** How many requests one app may have waiting at once. */
export const APP_MAX_IN_FLIGHT = 64;
const MAX_ID_CHARS = 128;
const MAX_METHOD_CHARS = 200;

/** `connect` and `apps.session.*` are never relayed, however they are spelt. */
export function isRefusedAppMethod(method: string): boolean {
  const name = method.trim().toLowerCase();
  return name === "connect" || name === "apps.session" || name.startsWith("apps.session.");
}

/** Told apart with `in`: the UI compiles without strictNullChecks, where a boolean discriminant does not narrow. */
type Read = { req: AppPortRequest } | { refuse: { id?: string | number; message: string } };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** A request from the port, or why it is not one. */
export function readPortRequest(data: unknown): Read | null {
  if (!isPlainObject(data) || data.t !== "req") return null;
  const { id, method, params } = data;
  const idOk = (typeof id === "string" && id.length > 0 && id.length <= MAX_ID_CHARS) || (typeof id === "number" && Number.isFinite(id));
  if (!idOk) return { refuse: { message: "A request needs an id: a short string or a number." } };
  const answerId = id as string | number;
  if (typeof method !== "string" || method.trim().length === 0 || method.length > MAX_METHOD_CHARS) {
    return { refuse: { id: answerId, message: "A request needs a method name." } };
  }
  if (params !== undefined && !isPlainObject(params)) {
    return { refuse: { id: answerId, message: "A request's params must be an object." } };
  }
  const req: AppPortRequest = { t: "req", id: answerId, method };
  if (params !== undefined) req.params = params as Record<string, unknown>;
  return { req };
}

export type AppRelay = { send: (message: AppPortMessage) => void; close: () => void };

export type AppRelayOptions = {
  /** The page's answer to an app asking it to open something: the ask is already read, and the page still decides. */
  onOpen?: (ask: AppOpenAsk) => void;
  /** Preflight reachability check for `workspace` asks so apps render plain text until access is known. */
  onCanOpen?: (ask: AppOpenAsk) => Promise<boolean>;
  /** The app says what it shows now, as a query already read and rebuilt (`app-view.ts`). */
  onView?: (query: string) => void;
  /** The app reports a non-negative integer count for one of its declared views (`app-view.ts`). */
  onCount?: (view: string, n: number) => void;
  /** The app asks to move to a window of its own. */
  onPopout?: () => void;
  /** The app asks the host page to capture voice on its own origin (`app-voice-capture.ts`). */
  onVoiceCapture?: (ask: AppVoiceCaptureAsk) => Promise<AppVoiceCaptureOutcome>;
};

export function relayAppPort(port: PortLike, transport: AppTransport, options: AppRelayOptions = {}): AppRelay {
  let closed = false;
  let inFlight = 0;

  const send = (message: AppPortMessage) => {
    if (closed) return;
    try {
      port.postMessage(message);
    } catch {
      /* a payload the port cannot carry is dropped; its request times out in the frame */
    }
  };

  const refuse = (id: string | number, code: string, message: string) =>
    send({ t: "res", id, ok: false, error: { code, message } });

  const relay = (req: AppPortRequest) => {
    if (isRefusedAppMethod(req.method)) {
      return refuse(req.id, APP_HOST_ERRORS.notAllowed, `${req.method} is not open to an app.`);
    }
    if (inFlight >= APP_MAX_IN_FLIGHT) {
      return refuse(req.id, APP_HOST_ERRORS.tooManyRequests, `An app may have ${APP_MAX_IN_FLIGHT} requests waiting at once.`);
    }
    inFlight += 1;
    transport
      .request(req.method, req.params ?? {})
      .then(
        (res) => {
          const error = res.error ? { code: res.error.code, message: res.error.message } : undefined;
          send({ t: "res", id: req.id, ok: res.ok, payload: res.payload, ...(error ? { error } : {}) });
        },
        (error: unknown) => {
          const reason = (error as { reason?: unknown })?.reason;
          refuse(req.id, typeof reason === "string" ? reason : "unavailable", error instanceof Error ? error.message : "No answer.");
        },
      )
      .finally(() => {
        inFlight -= 1;
      });
  };

  port.onmessage = (event: MessageEvent) => {
    if (closed) return;
    const kind = (event.data as { t?: unknown } | null)?.t;
    if (kind === APP_PORT_KINDS.open) {
      const ask = readAppOpen(event.data);
      if (ask !== null) options.onOpen?.(ask);
      return;
    }
    if (kind === APP_PORT_KINDS.canOpen) {
      const msg = event.data as Record<string, unknown>;
      const id = msg.id;
      const idOk = (typeof id === "string" && id.length > 0 && id.length <= MAX_ID_CHARS) || (typeof id === "number" && Number.isFinite(id));
      if (!idOk) return;
      const answerId = id as string | number;
      const ask = readAppOpen({ t: APP_PORT_KINDS.open, kind: msg.kind, ref: msg.ref });
      if (!ask || ask.kind !== "workspace" || !options.onCanOpen) {
        send({ t: APP_PORT_KINDS.canOpenRes, id: answerId, allowed: false });
        return;
      }
      Promise.resolve(options.onCanOpen(ask)).then(
        (allowed) => send({ t: APP_PORT_KINDS.canOpenRes, id: answerId, allowed: allowed === true }),
        () => send({ t: APP_PORT_KINDS.canOpenRes, id: answerId, allowed: false }),
      );
      return;
    }
    if (kind === APP_PORT_KINDS.view) {
      const query = readAppViewMessage(event.data);
      if (query !== null) options.onView?.(query);
      return;
    }
    if (kind === APP_PORT_KINDS.count) {
      const count = readAppCountMessage(event.data);
      if (count !== null) options.onCount?.(count.view, count.n);
      return;
    }
    if (kind === APP_PORT_KINDS.popout) {
      if (isAppPopoutMessage(event.data)) options.onPopout?.();
      return;
    }
    if (kind === APP_PORT_KINDS.voiceCapture) {
      const parsed = readVoiceCaptureRequest(event.data);
      if (!parsed) return;
      if ("refuse" in parsed) {
        if (parsed.refuse.id !== undefined) {
          send({
            t: APP_PORT_KINDS.voiceCaptureRes,
            id: parsed.refuse.id,
            ok: false,
            error: { code: APP_HOST_ERRORS.invalidRequest, message: parsed.refuse.message },
          });
        }
        return;
      }
      if (!options.onVoiceCapture) {
        send({
          t: APP_PORT_KINDS.voiceCaptureRes,
          id: parsed.ask.id,
          ok: false,
          error: { code: "unavailable", message: "Voice capture is not available in this host." },
        });
        return;
      }
      Promise.resolve(options.onVoiceCapture(parsed.ask)).then(
        (outcome) => {
          if ("error" in outcome) {
            send({ t: APP_PORT_KINDS.voiceCaptureRes, id: parsed.ask.id, ok: false, error: outcome.error });
          } else {
            send({ t: APP_PORT_KINDS.voiceCaptureRes, id: parsed.ask.id, ok: true, result: outcome.result });
          }
        },
        (error: unknown) => {
          send({
            t: APP_PORT_KINDS.voiceCaptureRes,
            id: parsed.ask.id,
            ok: false,
            error: { code: "voice_failed", message: error instanceof Error ? error.message : "Voice capture failed." },
          });
        },
      );
      return;
    }
    const read = readPortRequest(event.data);
    if (!read) return;
    if ("refuse" in read) {
      if (read.refuse.id !== undefined) refuse(read.refuse.id, APP_HOST_ERRORS.invalidRequest, read.refuse.message);
      return;
    }
    relay(read.req);
  };

  return {
    send,
    close() {
      if (closed) return;
      closed = true;
      port.onmessage = null;
      try {
        port.close();
      } catch {
        /* already closed */
      }
    },
  };
}

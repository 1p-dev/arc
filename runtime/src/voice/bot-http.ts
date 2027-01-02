/**
 * The voice-bot's call endpoints, called by the runtime on the browser's behalf.
 *
 * A live call starts with `POST /start` on the voice-bot, which answers with the
 * path of the call's audio socket; the browser then opens that socket itself.
 * The browser used to make the `/start` and `/end` requests too, to the
 * voice-bot's public address (`VOICE_BOT_PUBLIC_URL`). On a Kubernetes tenant
 * that address is another origin (`https://voice.<cluster domain>/voice-bot`),
 * and the UI's Content-Security-Policy (`connect-src 'self' ws: wss: blob:`,
 * `gateway/control-ui-csp.ts`) refuses an https request to another origin, so
 * the call ended a few hundred milliseconds after it started and the voice-bot
 * never saw it (#903). Bare-metal installs serve the voice-bot under the UI's
 * own host, which is why they never showed it.
 *
 * The runtime already reaches the voice-bot (its tunnel is a WebSocket to the
 * same service) and already holds the call and mints its voice token, so it
 * makes these requests itself, at the tunnel's address. The browser only opens
 * the `wss:` audio socket, which the policy allows, and the voice token never
 * leaves the server.
 */
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getVoiceBotUrl } from "./config.js";

const log = createSubsystemLogger("voice");

const START_TIMEOUT_MS = 15_000;
const END_TIMEOUT_MS = 5_000;
const STATUS_TIMEOUT_MS = 15_000;

/**
 * The voice-bot's HTTP address, from the tunnel's (`VOICE_BOT_URL`): the scheme
 * made HTTP and the `/tunnel` path dropped, so
 * `ws://voice-bot.player-one-system.svc.cluster.local:7860/tunnel` becomes
 * `http://voice-bot.player-one-system.svc.cluster.local:7860`. The tunnel client
 * appends `/tunnel` to a URL without it, so both spellings name one service.
 */
export function voiceBotHttpUrlFromTunnelUrl(tunnelUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(tunnelUrl.trim());
  } catch {
    return undefined;
  }
  const scheme = ({ "ws:": "http:", "wss:": "https:", "http:": "http:", "https:": "https:" } as const)[
    url.protocol as "ws:" | "wss:" | "http:" | "https:"
  ];
  if (!scheme) {
    return undefined;
  }
  url.protocol = scheme;
  url.pathname = url.pathname.replace(/\/+$/u, "").replace(/\/tunnel$/u, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/u, "");
}

/** What the voice-bot's `/start` answers: its own session id and the audio socket's path. */
export type VoiceBotStartResult = {
  sessionId: string;
  sessionKey?: string;
  callId?: string;
  instanceId?: string;
  /** The audio socket's path under the voice-bot's root, e.g. `/ws/<sessionId>`. */
  wsUrl?: string;
  session?: Record<string, unknown>;
};

/** A voice-bot answer other than 2xx, with its HTTP status. */
export class VoiceBotRequestError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "VoiceBotRequestError";
    this.status = status;
  }
}

/** The voice-bot's own reason when it gave one, else what its HTTP status means. */
function describeVoiceBotStatus(status: number, statusText: string, detail?: string): string {
  if (detail) {
    return detail;
  }
  switch (status) {
    case 401:
    case 403:
      return "The voice bot refused the call's signed start. The runtime's voice tunnel may have reconnected meanwhile; try again in a moment.";
    case 404:
      return "Voice bot endpoint not found. The voice bot may not be deployed at VOICE_BOT_URL.";
    case 422:
      return `The voice bot rejected the call: ${statusText}. Check the agent's voice settings (provider, model, voice).`;
    case 500:
      return "The voice bot had an internal error. It may have crashed; check that it is running.";
    case 502:
    case 503:
    case 504:
      return `The voice bot is unavailable (${status}). It may be starting up or overloaded; try again in a moment.`;
    default:
      return `Voice bot error (${status} ${statusText}).`;
  }
}

/** What a person is told. The address and the cause are for whoever runs this installation, in the log. */
const NO_ANSWER =
  "Arc's voice service didn't answer. Try again in a moment. If it goes on, whoever runs this Arc needs to restart the voice service.";

/** Why the request failed, for the log: a code or the error's kind, never its message, which can quote the whole address. */
function unreachableCause(error: unknown): string {
  const code = (error as { cause?: { code?: unknown } } | undefined)?.cause?.code;
  return typeof code === "string" && code ? code : error instanceof Error ? error.name : "unknown";
}

async function voiceBotRequest<T>(
  path: string,
  init: { method: "GET" | "POST"; body?: unknown },
  timeoutMs: number,
): Promise<T> {
  const tunnelUrl = getVoiceBotUrl();
  const base = tunnelUrl ? voiceBotHttpUrlFromTunnelUrl(tunnelUrl) : undefined;
  if (!base) {
    throw new Error("VOICE_BOT_URL is not set on the runtime, so it cannot reach the voice bot.");
  }
  let response: Response;
  try {
    response = await fetch(`${base}${path}`, {
      method: init.method,
      headers: { "Content-Type": "application/json" },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    // The host alone: the path can carry the call's instance id, which authorises it.
    log.warn(
      `evt=voice-bot-no-answer host=${new URL(base).host} cause=${timedOut ? `timeout after ${timeoutMs}ms` : unreachableCause(error)}. Check that the voice service is running and that VOICE_BOT_URL points at it.`,
    );
    throw new Error(NO_ANSWER, { cause: error });
  }
  if (!response.ok) {
    let detail: string | undefined;
    try {
      const payload = (await response.json()) as { detail?: unknown; error?: unknown; message?: unknown };
      const candidate = payload.detail ?? payload.error ?? payload.message;
      detail = typeof candidate === "string" && candidate.trim() ? candidate.trim() : undefined;
    } catch {
      // Not JSON: the status says enough.
    }
    throw new VoiceBotRequestError(
      describeVoiceBotStatus(response.status, response.statusText, detail),
      response.status,
    );
  }
  return (await response.json()) as T;
}

/**
 * Start a prepared call on the voice-bot. `body` is what the voice-bot builds
 * the call from: the call as the browser may see it (`browserVoiceSession`),
 * this runtime's tunnel id and the call's voice token.
 */
export async function startVoiceBotCall(body: Record<string, unknown>): Promise<VoiceBotStartResult> {
  return await voiceBotRequest<VoiceBotStartResult>(
    "/start",
    { method: "POST", body: { preparedSession: true, body } },
    START_TIMEOUT_MS,
  );
}

/**
 * End a call on the voice-bot. `endGatewaySession: false` discards only one
 * failed audio attempt of a call that goes on (a reconnect).
 */
export async function endVoiceBotCall(locator: {
  sessionId?: string;
  sessionKey?: string;
  callId?: string;
  instanceId?: string;
  endGatewaySession?: boolean;
}): Promise<Record<string, unknown>> {
  return await voiceBotRequest<Record<string, unknown>>("/end", { method: "POST", body: locator }, END_TIMEOUT_MS);
}

/**
 * The voice-bot's view of a call, or null when it holds no such call. The view
 * carries the call's transcript, so the voice-bot shows it only to a caller
 * that names the call's `instanceId`.
 */
export async function getVoiceBotCall(callId: string, instanceId?: string): Promise<Record<string, unknown> | null> {
  const query = instanceId ? `?instanceId=${encodeURIComponent(instanceId)}` : "";
  try {
    return await voiceBotRequest<Record<string, unknown>>(
      `/calls/${encodeURIComponent(callId)}${query}`,
      { method: "GET" },
      STATUS_TIMEOUT_MS,
    );
  } catch (error) {
    if (error instanceof VoiceBotRequestError && error.status === 404) {
      return null;
    }
    throw error;
  }
}

/**
 * Tell a live realtime call an update from the agent (`realtime-update.ts`): the voice model gives
 * it to the caller once. The call's `instanceId` authorises it, as for its view. Resolves with
 * whether the voice-bot gave it to the model; a call it no longer holds is a 404.
 */
export async function tellVoiceBotCall(callId: string, instanceId: string, text: string): Promise<boolean> {
  const result = await voiceBotRequest<{ told?: unknown }>(
    `/calls/${encodeURIComponent(callId)}/update`,
    { method: "POST", body: { instanceId, text } },
    STATUS_TIMEOUT_MS,
  );
  return result.told === true;
}

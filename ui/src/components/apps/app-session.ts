import type { ResponseFrame } from "@/gateway/types";

/**
 * An app's session as the page holds it: the short-lived credential the runtime mints for one open app
 * (`apps.session.mint`), the instance it serves the app's frame under, and when the credential lapses unless renewed
 * (`apps.session.renew`). Both calls go on the page's OWN connection, the operator's, and only from here: an app
 * never sees its credential, and the relay refuses both methods to it (`app-relay.ts`).
 *
 * The answers are read once, here. `src` must be the frame address the contract names, `/__files__/app_<instanceId>/`,
 * so the page can never be told to frame anything else.
 */

export const APPS_SESSION_MINT = "apps.session.mint";
export const APPS_SESSION_RENEW = "apps.session.renew";

/**
 * An Arc app names the project it is opened in (`projectId`), the one project it reaches.
 * When opened as a tab on a configurable page, `pageId` and `itemId` identify the stored item so the runtime
 * resolves whole-site scope server-side from `apps.pages`.
 */
export type AppRefWire =
  | { source: "arc"; name: string; projectId?: string; pageId?: string; itemId?: string }
  | { source: "project"; projectId: string; name: string; pageId?: string; itemId?: string };

export type AppSession = {
  credential: string;
  instanceId: string;
  src: string;
  expiresAt: number;
  siteWide?: true;
};

export type UiRequest = (method: string, params: Record<string, unknown>) => Promise<ResponseFrame>;

export class AppSessionError extends Error {
  readonly code: string;
  readonly reason?: string;
  constructor(message: string, code: string, reason?: string) {
    super(message);
    this.name = "AppSessionError";
    this.code = code;
    this.reason = reason;
  }
}

const INSTANCE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_CREDENTIAL_CHARS = 512;

/** An instant in milliseconds, from a number of milliseconds or an ISO timestamp. */
function readInstant(value: unknown): number | null {
  const ms = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** The frame address for an instance: `/__files__/app_<instanceId>/`, or the instance id itself when it carries the prefix. */
export function isAppFrameSrc(src: unknown, instanceId: string): src is string {
  if (typeof src !== "string" || !INSTANCE_ID.test(instanceId)) return false;
  const folder = instanceId.startsWith("app_") ? instanceId : `app_${instanceId}`;
  return src === `/__files__/${folder}/`;
}

export function readAppSession(payload: unknown): AppSession | null {
  if (!payload || typeof payload !== "object") return null;
  const { credential, instanceId, src, expiresAt, siteWide } = payload as Record<string, unknown>;
  const expires = readInstant(expiresAt);
  if (typeof credential !== "string" || credential.length === 0 || credential.length > MAX_CREDENTIAL_CHARS) return null;
  if (typeof instanceId !== "string" || !isAppFrameSrc(src, instanceId) || expires === null) return null;
  return {
    credential,
    instanceId,
    src,
    expiresAt: expires,
    ...(siteWide === true ? { siteWide: true as const } : {}),
  };
}

/** One call on the page's own connection; a refusal (an error frame, or an answer `{ ok: false }`) is thrown with its sentence. */
async function call(uiRequest: UiRequest, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await uiRequest(method, params);
  const payload = res.payload && typeof res.payload === "object" ? (res.payload as Record<string, unknown>) : {};
  if (res.ok && payload.ok !== false) return payload;
  const message = typeof payload.message === "string" ? payload.message : (res.error?.message ?? "The app could not be opened.");
  const code = typeof payload.code === "string" ? payload.code : (res.error?.code ?? "failed");
  const reason = typeof payload.reason === "string" ? payload.reason : undefined;
  throw new AppSessionError(message, code, reason);
}

export async function mintAppSession(uiRequest: UiRequest, ref: AppRefWire): Promise<AppSession> {
  const session = readAppSession(await call(uiRequest, APPS_SESSION_MINT, { ...ref }));
  if (!session) throw new AppSessionError("The runtime's answer did not name an app session.", "bad_answer");
  return session;
}

/** The credential's new expiry. */
export async function renewAppSession(uiRequest: UiRequest, credential: string): Promise<number> {
  const expires = readInstant((await call(uiRequest, APPS_SESSION_RENEW, { credential })).expiresAt);
  if (expires === null) throw new AppSessionError("The runtime's answer did not say when the session ends.", "bad_answer");
  return expires;
}

/**
 * The runtime mints a credential for 15 minutes. `expiresAt` is on the runtime's clock and the delay on this
 * browser's, so a lifetime longer than that is read as the clocks disagreeing, and a renewal is never sooner than
 * half a minute away, so a browser clock running ahead cannot make it renew in a loop.
 */
const LONGEST_LIFETIME_MS = 15 * 60_000;
const SOONEST_RENEW_MS = 30_000;

/** When to renew: at two-thirds of the lifetime left, measured from now (the mint or the last renewal). */
export function renewDelayMs(expiresAt: number, now: number): number {
  const lifetime = Math.min(Math.max(expiresAt - now, 0), LONGEST_LIFETIME_MS);
  return Math.max(Math.floor((lifetime * 2) / 3), SOONEST_RENEW_MS);
}

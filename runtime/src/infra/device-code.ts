import { createHash, randomInt } from "node:crypto";
import path from "node:path";
import { safeEqualSecret } from "../security/secret-equal.js";
import { withoutControlOrInvisibleCharacters } from "../shared/text/control-characters.js";
import { getPairedDevice } from "./device-pairing.js";
import { normalizeDeviceSignInMethod, type DeviceSignInMethod } from "./device-sign-in-method.js";
import { recordFailedPairingAttempt } from "./pairing-attempts.js";
import {
  createAsyncLock,
  pruneExpiredPending,
  readJsonFile,
  resolvePairingPaths,
  writeJsonAtomic,
} from "./pairing-files.js";
import { generatePairingToken, verifyPairingToken } from "./pairing-token.js";

/**
 * One-time authorisation codes for the browser sign-in Sidekick uses, on the
 * desktop and in the browser extension alike. The companion opens the
 * instance's `/connect-device` page in the user's own browser; on approval the
 * page asks the auth API for a code bound to the PKCE challenge, the redirect
 * the companion named and the state nonce it generated, and the companion
 * redeems that code for its bootstrap tokens without ever seeing a password.
 *
 * The records live in the same store family as the device bootstrap tokens
 * (`devices/` under the state directory, atomic JSON writes, one async lock)
 * so both halves of that flow are revoked, pruned and inspected together.
 */

export const DEVICE_CODE_TTL_MS = 5 * 60 * 1000;

/**
 * Redemption attempts a single code survives. The code itself is 32 random
 * bytes, so this is not what makes guessing hopeless; it is what stops a code
 * that leaked into a URL bar or a log from being ground against a list of
 * candidate verifiers.
 */
export const DEVICE_CODE_MAX_ATTEMPTS = 3;

/** The longest device name a code keeps, the one it is issued for and the one a phone claims it with. */
export const DEVICE_CODE_DEVICE_NAME_MAX_LENGTH = 64;

/** Digits in the confirmation code a claimed QR code shows on the phone and on the page. */
export const DEVICE_CODE_CONFIRMATION_DIGITS = 6;

/**
 * What is signing in. The first three are computers running the desktop
 * companion; `browser` is the Chromium extension, which is not a computer of
 * its own and collects its code at an address the browser reserves for it
 * rather than on a loopback port it cannot open. `ios` and `android` are the
 * Sidekick phone apps, which collect theirs at the app's own address
 * (`DEVICE_CODE_APP_REDIRECT`).
 */
export const DEVICE_CODE_PLATFORMS = ["windows", "macos", "linux", "browser", "ios", "android"] as const;
export type DeviceCodePlatform = (typeof DEVICE_CODE_PLATFORMS)[number];

/** The desktop companion platforms, which listen on a loopback port. */
export const DEVICE_CODE_DESKTOP_PLATFORMS: readonly DeviceCodePlatform[] = ["windows", "macos", "linux"];

export function isDesktopPlatform(platform: DeviceCodePlatform): boolean {
  return DEVICE_CODE_DESKTOP_PLATFORMS.includes(platform);
}

/** The platforms that are a phone app, which is the only thing the app's address is for. */
export const DEVICE_CODE_PHONE_PLATFORMS: readonly DeviceCodePlatform[] = ["ios", "android"];

export function isPhonePlatform(platform: DeviceCodePlatform): boolean {
  return DEVICE_CODE_PHONE_PLATFORMS.includes(platform);
}

/**
 * Where a phone app collects its code: the app's own address, in the
 * reverse-domain form RFC 8252 asks of a native app. The phone's sign-in sheet
 * (ASWebAuthenticationSession, a Custom Tab) hands a navigation to it back to
 * the app that opened the sheet. It is matched whole: one scheme, one path, no
 * host, query or fragment, so nothing else can be dressed up as it.
 */
export const DEVICE_CODE_APP_REDIRECT = "dev.1p.sidekick:/connect";

/**
 * The same way back as a verified https link on 1p.dev. Any Android app may
 * claim a custom scheme; only the Sidekick app may open `https://1p.dev/sidekick-app/...`,
 * because 1p.dev publishes which app that is (`apple-app-site-association`,
 * `assetlinks.json`), and the phone checks. Both are accepted: apps already
 * installed use the scheme. Matched whole, as the scheme is.
 */
export const DEVICE_CODE_APP_LINK_REDIRECT = "https://1p.dev/sidekick-app/connect";

/**
 * Every address a phone app may collect its code at, each matched whole.
 * DEVICE_CODE_APP_REDIRECT comes out once every Sidekick Mobile release in use
 * asks for DEVICE_CODE_APP_LINK_REDIRECT (another Android app may claim a custom
 * scheme, RFC 8252 §8.6); Arc's own pages ask only for the https one.
 */
export const DEVICE_CODE_APP_REDIRECTS: readonly string[] = [DEVICE_CODE_APP_REDIRECT, DEVICE_CODE_APP_LINK_REDIRECT];

export function isAppRedirect(redirectUri: string): boolean {
  return DEVICE_CODE_APP_REDIRECTS.includes(redirectUri);
}

/**
 * The only hosts a `/connect-device` approval may be redirected to on
 * loopback. The companion listens on a random loopback port, so nothing else
 * can be a legitimate destination and anything else is an open redirect.
 */
export const DEVICE_CODE_REDIRECT_HOSTS = ["127.0.0.1", "localhost"] as const;

/**
 * The parent of the address a Chromium extension is given in place of a
 * loopback listener. `isExtensionRedirectUri` in
 * `gateway/player-one-auth-http.ts` pins the whole shape and says why.
 */
export const DEVICE_CODE_EXTENSION_REDIRECT_HOST = "chromiumapp.org";

/**
 * What a code's exchange may mint: the node bootstrap every sign-in pairs
 * with, the operator bootstrap a companion's chat windows sign in with, and
 * the renewal key that keeps a companion signed in.
 */
export const DEVICE_CODE_MINTS = ["node", "operator", "renewal-key"] as const;
export type DeviceCodeMint = (typeof DEVICE_CODE_MINTS)[number];

const NODE_ONLY_GRANT: readonly DeviceCodeMint[] = ["node"];

/**
 * Where this instance sends a browser back to, when it sends it to itself.
 * `isSelfReturnRedirect` is the only reader on the runtime's side; the page's
 * copy is `DEVICE_CONNECT_RETURN_PATH` in `ui/src/lib/device-connect.ts`.
 */
export const DEVICE_CODE_RETURN_PATH = "/connect-device";

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** Plain http to one of the loopback names a companion listens on. */
function isLoopbackUrl(url: URL): boolean {
  return (
    url.protocol === "http:" && (DEVICE_CODE_REDIRECT_HOSTS as readonly string[]).includes(url.hostname.toLowerCase())
  );
}

/**
 * This instance's own `/connect-device` page: the origin that served the page
 * and took the approval, this one path, nothing after it. `ownOrigin` is that
 * origin as the issuing request names it, or null where the request did not
 * say (nothing is then anybody's own page).
 */
export function isSelfReturnRedirect(redirectUri: string, ownOrigin: string | null): boolean {
  const url = parseUrl(redirectUri);
  return (
    ownOrigin !== null &&
    url !== null &&
    url.origin === ownOrigin &&
    url.pathname === DEVICE_CODE_RETURN_PATH &&
    url.search === "" &&
    url.hash === ""
  );
}

/** The port a URL reaches: its own, or the scheme's default. */
function effectivePort(url: URL): string {
  return url.port || (url.protocol === "https:" ? "443" : "80");
}

/**
 * Does a loopback redirect land on the instance itself? True for the
 * instance's own origin at any path, and for any other loopback name on the
 * instance's port, whatever name the instance is reached by (`localhost`,
 * `127.0.0.1`, `127.0.0.2`, `0.0.0.0` or a LAN name): a companion listens on a
 * port of its own and cannot also be listening on the instance's, so a loopback
 * address on that port is the instance, or nothing a companion owns.
 */
function landsOnInstance(url: URL, ownOrigin: string | null): boolean {
  const own = ownOrigin === null ? null : parseUrl(ownOrigin);
  if (!own) {
    return false;
  }
  return url.origin === own.origin || effectivePort(url) === effectivePort(own);
}

/**
 * The grant a code carries, from where its approval goes, what is signing in
 * and which instance issued it (operator ruling 2026-11-12,
 * `private-repo/1p/plans/sidekick/decisions/2026-nov/10-linux.md`).
 *
 * Operator authority goes only to a code that travels to the program that
 * asked for it: a loopback listener on the person's own computer, or the
 * browser extension reading it from the tab it opened on this instance's own
 * page. The rule is by where the code lands, not by how the address looks:
 *
 * - A loopback address is a companion's listener only when it is not this
 *   instance. An instance reached at `http://localhost:PORT` has its own
 *   `/connect-device` on loopback, which a computer with no listener of its
 *   own can ask to come back to, by either loopback name; that page shows the
 *   code to a person, who carries it to a terminal, and a code a person can read is meant for less. So it pairs a node and nothing else.
 * - The instance's own page is the extension's only when the platform says
 *   `browser`. Any other platform that comes back there is the same person
 *   carrying a code by hand, and so is any address outside the three shapes.
 *   The `chromiumapp.org` address nothing has used since 2026-09-20 gets the
 *   node alone too.
 * - The phone app's own address is the app's only when the platform says a
 *   phone. The code goes to the app the phone opens for that address, and the
 *   app redeems it with the verifier of the request it started; an approval
 *   someone was talked into lands in an app that started nothing and is
 *   dropped there. On Android another app can claim the same address, which
 *   is the exposure every native app's sign-in has (RFC 8252, section 8.6):
 *   that app still has to be on the person's own phone and be approved by
 *   them on this page, as any program on a computer is at a loopback port.
 *
 * The extension's sign-in on its own page is due to change in a later release (`docs/technical/runtime/auth.md`, "Browser sign-in for a desktop
 * companion and Chromium extension").
 *
 * Anything this cannot place gets the node alone.
 */
export function deviceCodeGrantFor(params: {
  redirectUri: string;
  platform: DeviceCodePlatform;
  ownOrigin: string | null;
}): DeviceCodeMint[] {
  const url = parseUrl(params.redirectUri);
  if (!url) {
    return [...NODE_ONLY_GRANT];
  }
  const toACompanion =
    isDesktopPlatform(params.platform) && isLoopbackUrl(url) && !landsOnInstance(url, params.ownOrigin);
  const toTheExtension = params.platform === "browser" && isSelfReturnRedirect(params.redirectUri, params.ownOrigin);
  const toThePhoneApp = isPhonePlatform(params.platform) && isAppRedirect(params.redirectUri);
  return toACompanion || toTheExtension || toThePhoneApp ? [...DEVICE_CODE_MINTS] : [...NODE_ONLY_GRANT];
}

export const DEVICE_CODE_DELIVERIES = ["page", "redirect"] as const;
export type DeviceCodeDelivery = (typeof DEVICE_CODE_DELIVERIES)[number];

function normalizeCodeDelivery(value: unknown): DeviceCodeDelivery | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  return (DEVICE_CODE_DELIVERIES as readonly string[]).includes(value) ? (value as DeviceCodeDelivery) : undefined;
}

function resolveDeviceCodeSignInMethod(params: {
  redirectUri: string;
  platform: DeviceCodePlatform;
  ownOrigin: string | null;
  approveAfterClaim?: boolean;
  codeDelivery?: DeviceCodeDelivery;
}): DeviceSignInMethod {
  if (params.approveAfterClaim) {
    return "phone-qr";
  }
  if (isPhonePlatform(params.platform) && isAppRedirect(params.redirectUri)) {
    return "phone-app";
  }
  if (params.platform === "browser" && isSelfReturnRedirect(params.redirectUri, params.ownOrigin)) {
    return params.codeDelivery === "page" ? "extension-page" : "extension-address";
  }
  const url = parseUrl(params.redirectUri);
  if (url && isDesktopPlatform(params.platform) && isLoopbackUrl(url) && !landsOnInstance(url, params.ownOrigin)) {
    return "loopback";
  }
  return "terminal-code";
}

export type DeviceCodeRecord = {
  code: string;
  /** Issue time in epoch ms; the field name the shared pruner reads. */
  ts: number;
  userId: string;
  state: string;
  challenge: string;
  /**
   * Where the approval was sent. Redemption never takes it back and compares
   * it: the code only ever travels to this address, because the page performs
   * that navigation itself and the browser hands a `chromiumapp.org` redirect
   * to the one extension whose id it spells. It is what the code was bound to
   * when it was issued, kept on the record rather than re-checked.
   */
  redirectUri: string;
  deviceName: string;
  platform: DeviceCodePlatform;
  /** What the exchange may mint, recorded at issue (`deviceCodeGrantFor`). */
  grant: DeviceCodeMint[];
  /** How a browser self-return code was delivered to the extension (`"page"` or `"redirect"`). */
  codeDelivery?: DeviceCodeDelivery;
  /** How this device signed in, recorded server-side when the code is issued. */
  signInMethod?: DeviceSignInMethod;
  createdAt: string;
  attempts: number;
  /**
   * A code the issuing page shows as a picture (the "Sign in a phone" QR):
   * the first phone that redeems it only claims it, and it signs in once the
   * person approves that phone on the page. A picture can be passed on, so
   * holding the code and its verifier is not proof enough here.
   */
  approval?: "after-claim";
  /** The phone that claimed an `after-claim` code: the only one it can sign in. */
  claim?: DeviceCodeClaim;
  /** The person approved the claiming phone on the issuing page. Refusing deletes the code, so it is never stored. */
  decision?: "approved";
};

export type DeviceCodeClaim = {
  deviceId: string | null;
  deviceName: string;
  at: number;
  /**
   * Six digits the claiming phone is told and the page shows beside its name.
   * The name is whatever the phone says; the person approves only when the
   * phone in their hand shows the same digits.
   */
  confirmationCode: string;
};

export type DeviceCodeIssueParams = {
  baseDir?: string;
  now?: () => number;
  userId: string;
  state: string;
  challenge: string;
  redirectUri: string;
  deviceName: string;
  platform: DeviceCodePlatform;
  /**
   * The origin of the request that issued the code, which is the page the
   * person approved on: what tells this instance's own address from a
   * companion's loopback listener (`deviceCodeGrantFor`). Null where the
   * request named none.
   */
  ownOrigin: string | null;
  /** Sign in only after the person approves the phone that claims it (see `DeviceCodeRecord.approval`). */
  approveAfterClaim?: boolean;
  /** True when the browser extension takes the code in the approval page via `postMessage`. */
  takenInPage?: boolean;
};

export type DeviceCodeRedeemParams = {
  baseDir?: string;
  now?: () => number;
  code: string;
  codeVerifier: string;
  /** The redeeming device, for an `after-claim` code: it binds the claim. */
  deviceId?: string | null;
  deviceName?: string | null;
};

/**
 * Why a redemption bought nothing. `pending` is not a failure of the code: an
 * `after-claim` code waits for the person, and the phone asks again shortly.
 */
export type DeviceCodeRedeemFailure =
  | "code_invalid"
  | "verifier_mismatch"
  | "too_many_attempts"
  /** A second device presented a claimed code: the picture was passed on, and the code is burnt. */
  | "claim_conflict"
  /** A device that is already paired cannot claim a code: its pairing is not this sign-in's to take over. */
  | "device_paired"
  | "pending";

export type DeviceCodeRedeemResult =
  | { ok: true; record: DeviceCodeRecord }
  | { ok: false; reason: Exclude<DeviceCodeRedeemFailure, "pending"> }
  /** `newClaim` is true on the redemption that made the claim, false while it waits. */
  | { ok: false; reason: "pending"; claim: DeviceCodeClaim; newClaim: boolean };

/** What the issuing page sees of its code. */
export type DeviceCodeStatus =
  | { state: "waiting" }
  | { state: "claimed"; deviceName: string; platform: DeviceCodePlatform; confirmationCode: string }
  | { state: "approved" }
  | { state: "gone" };

type DeviceCodeStateFile = Record<string, DeviceCodeRecord>;

const withLock = createAsyncLock();

function resolveDeviceCodePath(baseDir?: string): string {
  return path.join(resolvePairingPaths(baseDir, "devices").dir, "device-codes.json");
}

function isPlatform(value: unknown): value is DeviceCodePlatform {
  return typeof value === "string" && (DEVICE_CODE_PLATFORMS as readonly string[]).includes(value);
}

/**
 * A stored grant, or undefined when there is none to trust. A record issued
 * before grants existed has none, and one in flight across that deploy then
 * gets the grant its redirect and platform would be issued today, with no own
 * origin to know: a loopback address is a companion's, and the instance's own
 * page is nobody's, so an extension's code in flight across the deploy pairs
 * its node and signs in again for the rest.
 */
function readStoredGrant(value: unknown): DeviceCodeMint[] | undefined {
  if (!Array.isArray(value) || !value.includes("node")) {
    return undefined;
  }
  const known = value.every((mint) => (DEVICE_CODE_MINTS as readonly unknown[]).includes(mint));
  return known ? (value as DeviceCodeMint[]) : undefined;
}

/** The S256 challenge for a verifier: base64url of its SHA-256 digest. */
export function deriveCodeChallenge(codeVerifier: string): string {
  return createHash("sha256").update(codeVerifier).digest("base64url");
}

function normalizeRecord(entry: unknown, fallbackKey: string): DeviceCodeRecord | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return null;
  }
  const record = entry as Partial<DeviceCodeRecord>;
  const code = typeof record.code === "string" && record.code.trim().length > 0 ? record.code : fallbackKey;
  const ts = typeof record.ts === "number" ? record.ts : 0;
  if (
    typeof record.userId !== "string" ||
    typeof record.state !== "string" ||
    typeof record.challenge !== "string" ||
    typeof record.redirectUri !== "string" ||
    typeof record.deviceName !== "string" ||
    !isPlatform(record.platform)
  ) {
    return null;
  }
  const codeDelivery = normalizeCodeDelivery(record.codeDelivery);
  const signInMethod = normalizeDeviceSignInMethod(record.signInMethod);
  return {
    code,
    ts,
    userId: record.userId,
    state: record.state,
    challenge: record.challenge,
    redirectUri: record.redirectUri,
    deviceName: record.deviceName,
    platform: record.platform,
    grant:
      readStoredGrant(record.grant) ??
      deviceCodeGrantFor({ redirectUri: record.redirectUri, platform: record.platform, ownOrigin: null }),
    ...(codeDelivery ? { codeDelivery } : {}),
    ...(signInMethod ? { signInMethod } : {}),
    createdAt: typeof record.createdAt === "string" ? record.createdAt : new Date(ts).toISOString(),
    attempts: typeof record.attempts === "number" && record.attempts > 0 ? record.attempts : 0,
    ...(record.approval === "after-claim" ? { approval: "after-claim" as const } : {}),
    ...(readClaim(record.claim) ? { claim: readClaim(record.claim) } : {}),
    ...(record.decision === "approved" ? { decision: "approved" as const } : {}),
  };
}

/**
 * A claim as stored. One without its confirmation code is read as no claim:
 * the page could not ask about it properly, and the phone claims the code
 * again on its next try.
 */
function readClaim(value: unknown): DeviceCodeClaim | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const claim = value as Partial<DeviceCodeClaim>;
  if (
    typeof claim.deviceName !== "string" ||
    typeof claim.at !== "number" ||
    typeof claim.confirmationCode !== "string" ||
    !/^\d+$/.test(claim.confirmationCode)
  ) {
    return undefined;
  }
  return {
    deviceId: typeof claim.deviceId === "string" ? claim.deviceId : null,
    deviceName: claim.deviceName,
    at: claim.at,
    confirmationCode: claim.confirmationCode,
  };
}

/**
 * A device name a phone sent, fit to show the person: no control, bidi or
 * invisible characters (`shared/text/control-characters.ts`), runs of white
 * space as one space, and no longer than `DEVICE_CODE_DEVICE_NAME_MAX_LENGTH`
 * characters. Empty when nothing visible is left.
 */
export function cleanClaimedDeviceName(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  const visible = withoutControlOrInvisibleCharacters(value).replace(/\s+/g, " ").trim();
  return Array.from(visible).slice(0, DEVICE_CODE_DEVICE_NAME_MAX_LENGTH).join("").trim();
}

function newConfirmationCode(): string {
  return String(randomInt(0, 10 ** DEVICE_CODE_CONFIRMATION_DIGITS)).padStart(DEVICE_CODE_CONFIRMATION_DIGITS, "0");
}

async function loadState(baseDir: string | undefined, nowMs: number): Promise<DeviceCodeStateFile> {
  const raw = (await readJsonFile<DeviceCodeStateFile>(resolveDeviceCodePath(baseDir))) ?? {};
  const state: DeviceCodeStateFile = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return state;
  }
  for (const [key, entry] of Object.entries(raw)) {
    const record = normalizeRecord(entry, key);
    if (record) {
      state[key] = record;
    }
  }
  pruneExpiredPending(state, nowMs, DEVICE_CODE_TTL_MS);
  return state;
}

async function persistState(state: DeviceCodeStateFile, baseDir?: string): Promise<void> {
  await writeJsonAtomic(resolveDeviceCodePath(baseDir), state);
}

export async function issueDeviceCode(params: DeviceCodeIssueParams): Promise<DeviceCodeRecord> {
  // Only a phone app's code can wait for approval: a computer's or an
  // extension's never travels as a picture. Asking for it anywhere else is
  // refused rather than quietly issuing a code that signs in at once.
  if (params.approveAfterClaim && !(isPhonePlatform(params.platform) && isAppRedirect(params.redirectUri))) {
    throw new Error("Only a phone app's code can wait for approval");
  }
  const isBrowserSelfReturn =
    params.platform === "browser" && isSelfReturnRedirect(params.redirectUri, params.ownOrigin);
  if (params.takenInPage !== undefined) {
    if (typeof params.takenInPage !== "boolean" || !isBrowserSelfReturn) {
      throw new Error("takenInPage is only valid for browser self-return sign-in requests");
    }
  }
  const codeDelivery: DeviceCodeDelivery | undefined = isBrowserSelfReturn
    ? params.takenInPage === true
      ? "page"
      : "redirect"
    : undefined;
  const signInMethod = resolveDeviceCodeSignInMethod({
    redirectUri: params.redirectUri,
    platform: params.platform,
    ownOrigin: params.ownOrigin,
    approveAfterClaim: params.approveAfterClaim,
    codeDelivery,
  });
  const now = params.now ?? Date.now;
  return await withLock(async () => {
    const issuedAtMs = now();
    const state = await loadState(params.baseDir, issuedAtMs);
    const record: DeviceCodeRecord = {
      code: generatePairingToken(),
      ts: issuedAtMs,
      userId: params.userId,
      state: params.state,
      challenge: params.challenge,
      redirectUri: params.redirectUri,
      deviceName: params.deviceName,
      platform: params.platform,
      grant: deviceCodeGrantFor(params),
      ...(codeDelivery ? { codeDelivery } : {}),
      signInMethod,
      createdAt: new Date(issuedAtMs).toISOString(),
      attempts: 0,
      ...(params.approveAfterClaim ? { approval: "after-claim" as const } : {}),
    };
    state[record.code] = record;
    await persistState(state, params.baseDir);
    return record;
  });
}

/**
 * Redeem a code once.
 *
 * A match consumes the record before returning it, so a replay of the same
 * code finds nothing. A wrong verifier costs the code one of its attempts and
 * burns it outright on the last one: the companion that owns the verifier
 * never needs a second try, so anything that does is not the companion.
 */
export async function redeemDeviceCode(params: DeviceCodeRedeemParams): Promise<DeviceCodeRedeemResult> {
  const now = params.now ?? Date.now;
  return await withLock(async () => {
    const nowMs = now();
    const providedCode = params.code.trim();
    if (providedCode.length === 0) {
      return { ok: false, reason: "code_invalid" };
    }
    const state = await loadState(params.baseDir, nowMs);
    const found = Object.entries(state).find(([, candidate]) => verifyPairingToken(providedCode, candidate.code));
    if (!found) {
      // Loading prunes anything past its TTL, so expiry arrives here as a code
      // that does not exist -- which is also what a guess looks like, and the
      // caller must not be able to tell those apart.
      return { ok: false, reason: "code_invalid" };
    }
    const [key, record] = found;
    if (!safeEqualSecret(deriveCodeChallenge(params.codeVerifier), record.challenge)) {
      // The attempt rule is shared with the A2A peer pairing; only the store
      // differs. See `./pairing-attempts.ts`.
      const outcome = recordFailedPairingAttempt({
        attempts: record.attempts,
        maxAttempts: DEVICE_CODE_MAX_ATTEMPTS,
      });
      if (outcome.kind === "burn") {
        delete state[key];
        await persistState(state, params.baseDir);
        return { ok: false, reason: "too_many_attempts" };
      }
      state[key] = { ...record, attempts: outcome.attempts };
      await persistState(state, params.baseDir);
      return { ok: false, reason: "verifier_mismatch" };
    }
    if (record.approval === "after-claim") {
      const deviceId = typeof params.deviceId === "string" && params.deviceId.trim() ? params.deviceId.trim() : null;
      if (!deviceId) {
        // The claim binds a device; a redeemer that names none cannot hold one.
        return { ok: false, reason: "code_invalid" };
      }
      if (!record.claim) {
        if ((await getPairedDevice(deviceId, params.baseDir)) !== null) {
          // A device already paired here, this instance's own among them, is
          // not one a QR code may sign in again: the renewal key the code buys
          // would replace that device's own. Nothing is claimed or spent, so
          // the phone the code was made for can still claim it.
          return { ok: false, reason: "device_paired" };
        }
        // The first phone holds the claim; the page now asks about it by name
        // and by the digits the phone is shown.
        const claim: DeviceCodeClaim = {
          deviceId,
          deviceName: cleanClaimedDeviceName(params.deviceName) || record.deviceName,
          at: nowMs,
          confirmationCode: newConfirmationCode(),
        };
        state[key] = { ...record, claim };
        await persistState(state, params.baseDir);
        return { ok: false, reason: "pending", claim, newClaim: true };
      }
      if (record.claim.deviceId !== deviceId) {
        // A second device with the same picture: the code was passed on. Burn it,
        // so the phone the person may approve cannot be swapped in the meantime.
        delete state[key];
        await persistState(state, params.baseDir);
        return { ok: false, reason: "claim_conflict" };
      }
      if (record.decision !== "approved") {
        return { ok: false, reason: "pending", claim: record.claim, newClaim: false };
      }
    }
    delete state[key];
    await persistState(state, params.baseDir);
    return { ok: true, record };
  });
}

function findByCode(state: DeviceCodeStateFile, code: string): [string, DeviceCodeRecord] | undefined {
  const provided = code.trim();
  if (!provided) {
    return undefined;
  }
  return Object.entries(state).find(([, candidate]) => verifyPairingToken(provided, candidate.code));
}

/** What the page that issued an `after-claim` code shows: waiting, a phone to approve, or done. Only its own user's code. */
export async function deviceCodeStatus(params: {
  baseDir?: string;
  now?: () => number;
  code: string;
  userId: string;
}): Promise<DeviceCodeStatus> {
  const now = params.now ?? Date.now;
  return await withLock(async () => {
    const state = await loadState(params.baseDir, now());
    const found = findByCode(state, params.code);
    if (!found || found[1].userId !== params.userId || found[1].approval !== "after-claim") {
      return { state: "gone" };
    }
    const record = found[1];
    if (record.decision === "approved") {
      return { state: "approved" };
    }
    if (record.claim) {
      return {
        state: "claimed",
        deviceName: record.claim.deviceName,
        platform: record.platform,
        confirmationCode: record.claim.confirmationCode,
      };
    }
    return { state: "waiting" };
  });
}

/**
 * The person's answer about the phone that claimed their code. Denying burns
 * the code. Answers the claim that was decided, or null when there was nothing
 * of theirs to decide.
 */
export async function decideDeviceCode(params: {
  baseDir?: string;
  now?: () => number;
  code: string;
  userId: string;
  approve: boolean;
}): Promise<DeviceCodeClaim | null> {
  const now = params.now ?? Date.now;
  return await withLock(async () => {
    const state = await loadState(params.baseDir, now());
    const found = findByCode(state, params.code);
    const claim = found?.[1].claim;
    if (!found || !claim || found[1].userId !== params.userId || found[1].approval !== "after-claim") {
      return null;
    }
    const [key, record] = found;
    if (params.approve) {
      state[key] = { ...record, decision: "approved" };
    } else {
      delete state[key];
    }
    await persistState(state, params.baseDir);
    return claim;
  });
}

/**
 * The issuing page takes back its code before the person approved a phone:
 * "New code", or the page left. A code already approved is left alone, since
 * the phone may be signing in with it that moment. True when a code of this
 * user's was taken back.
 */
export async function withdrawDeviceCode(params: {
  baseDir?: string;
  now?: () => number;
  code: string;
  userId: string;
}): Promise<boolean> {
  const now = params.now ?? Date.now;
  return await withLock(async () => {
    const state = await loadState(params.baseDir, now());
    const found = findByCode(state, params.code);
    if (!found || found[1].userId !== params.userId || found[1].approval !== "after-claim") {
      return false;
    }
    const [key, record] = found;
    if (record.decision === "approved") {
      return false;
    }
    delete state[key];
    await persistState(state, params.baseDir);
    return true;
  });
}

/** Drop every code this person made that is not redeemed yet. */
export async function removeDeviceCodesForUser(params: {
  baseDir?: string;
  now?: () => number;
  userId: string;
}): Promise<number> {
  const now = params.now ?? Date.now;
  return await withLock(async () => {
    const state = await loadState(params.baseDir, now());
    const theirs = Object.keys(state).filter((key) => state[key]?.userId === params.userId);
    for (const key of theirs) {
      delete state[key];
    }
    if (theirs.length > 0) {
      await persistState(state, params.baseDir);
    }
    return theirs.length;
  });
}

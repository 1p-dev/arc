/**
 * The phone apps that may register for notifications, and what a token of
 * each kind looks like.
 *
 * One table, read by `push.register` (which apps and kinds it takes), by the
 * senders (the APNs topic is the app id) and by the docs. An app id that is not
 * here is refused, so a token can only ever be sent with a topic this instance
 * knows.
 *
 * The two ids differ on purpose. An Android package name cannot have a part
 * that starts with a digit, so the Android app is `dev.onep.sidekick` where the
 * iOS bundle is `dev.1p.sidekick.ios`.
 */

export const PUSH_KINDS = ["apns", "apns-sandbox", "fcm"] as const;

/** How a token is delivered: Apple's production or sandbox service, or Firebase Cloud Messaging. */
export type PushKind = (typeof PUSH_KINDS)[number];

/** The provider behind a kind: both APNs kinds go through one sender. */
export type PushProviderFamily = "apns" | "fcm";

export const PUSH_APPS = {
  /** Sidekick iOS. The id is also the APNs topic. */
  "dev.1p.sidekick.ios": { name: "Sidekick iOS", family: "apns" },
  /** Sidekick Android. */
  "dev.onep.sidekick": { name: "Sidekick Android", family: "fcm" },
} as const satisfies Record<string, { name: string; family: PushProviderFamily }>;

export type PushAppId = keyof typeof PUSH_APPS;

export const PUSH_APP_IDS = Object.keys(PUSH_APPS) as PushAppId[];

export function isPushKind(value: unknown): value is PushKind {
  return typeof value === "string" && (PUSH_KINDS as readonly string[]).includes(value);
}

export function isPushAppId(value: unknown): value is PushAppId {
  return typeof value === "string" && Object.hasOwn(PUSH_APPS, value);
}

export function pushFamilyOf(kind: PushKind): PushProviderFamily {
  return kind === "fcm" ? "fcm" : "apns";
}

/** An app takes only the kinds of its own platform: an Android token is never sent with an Apple topic. */
export function pushAppTakesKind(appId: PushAppId, kind: PushKind): boolean {
  return PUSH_APPS[appId].family === pushFamilyOf(kind);
}

/** APNs device tokens are hex; 32 bytes today, and Apple says not to assume the length. */
const APNS_TOKEN_PATTERN = /^[0-9a-f]{32,512}$/;
/** An FCM registration token is printable ASCII with no spaces; Google states no length, so the cap is generous. */
const FCM_TOKEN_PATTERN = /^[\x21-\x7e]{16,4096}$/;

export type PushTokenCheck = { ok: true; token: string } | { ok: false; error: string };

/**
 * The token as it is stored and sent, or why it is not one. An APNs token is
 * lower-cased so the same phone never holds two rows that differ by case; an
 * FCM token is case-sensitive and is kept exactly.
 */
export function checkPushToken(kind: PushKind, raw: string): PushTokenCheck {
  const trimmed = raw.trim();
  if (pushFamilyOf(kind) === "apns") {
    const token = trimmed.toLowerCase(); // secret-scan-ok: the caller's value passed on, no literal
    return APNS_TOKEN_PATTERN.test(token)
      ? { ok: true, token }
      : { ok: false, error: "token is not an APNs device token" };
  }
  return FCM_TOKEN_PATTERN.test(trimmed)
    ? { ok: true, token: trimmed }
    : { ok: false, error: "token is not an FCM registration token" };
}

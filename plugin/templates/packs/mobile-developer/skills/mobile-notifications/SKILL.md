---
name: mobile-notifications
parent: mobile-core
description: "The silent-failure edges of push registration, link verification, and background routing — the traps that ship green and break in production with no error."
metadata: {"openclaw": {"emoji": "🔔", "always": false}}
disable-model-invocation: true
---

# Notifications, links & background — where it fails with no error

mobile-core owns the lifecycle, permission gate, and "reconcile on foreground" rule. This is the platform wiring underneath, where the failure mode is *silence*: no crash, no log, just users reporting the app didn't open.

## Push registration

- **The #1 phantom: APNs environment mismatch.** A token minted against the sandbox APNs gateway returns `BadDeviceToken` (or silent non-delivery) when pushed to production, and vice versa. The token is opaque — you cannot tell which environment it's for. TestFlight/App Store builds use production; Xcode/debug builds use sandbox. Tag every stored token with its environment server-side and route to the matching gateway.
- **Headers silently drop the push, not error it.** Since iOS 13 `apns-push-type` is required and must match the payload (`alert` vs `background`); a background push with `apns-priority: 10` is rejected, and `content-available` pushes *must* use priority 5. Mismatch → APNs may drop with no client-side trace. Use `apns-collapse-id` to coalesce a burst into one.
- **Token cleanup is the server's job, and the provider tells you.** On send, FCM returns `NotRegistered`/`InvalidRegistration` and APNs returns `Unregistered` (410) — delete that token immediately or your "sent" counts lie. FCM GCs registrations stale ~270 days; don't wait for that.
- **`onNewToken` / `didRegister` is the only truth.** Re-register on every cold start, but only POST to your server when the token actually changed. A token can rotate for no app-visible reason (OS update, restore, data clear) — never treat it as permanent.

## Deep / universal link verification

- **iOS fetches AASA from Apple's CDN, not your server.** `app-site-association.cdn-apple.com/a/v1/<domain>` caches 1–6h with no published invalidation — your deploy is invisible to devices for hours. Add `?mode=developer` to the associated-domain entitlement (debug only) to bypass the CDN; diff CDN vs origin in CI so a bad deploy is caught before users are.
- **Any redirect, wrong content-type, or invalid cert = silent ignore.** AASA must be at `/.well-known/apple-app-site-association` over HTTPS, no redirect (even http→https or apex→www), `application/json`, not percent-encoded. iOS logs nothing; the link just opens Safari.
- **Apple's matching is not regex.** `*` = zero-or-more, `?` = exactly-one, `?*` = one-or-more; components evaluate first-match-wins, so `exclude` entries must precede the broad pattern they carve out, or they're dead.
- **Android 11 and below: all-or-nothing verification.** If *any* declared `autoVerify` host fails (unreachable `assetlinks.json`, lowercase or Play-resigned SHA-256 fingerprint mismatch, wrong `relation`), *every* domain falls back to the chooser. Verification is async (~20s post-install, no user-facing error). Re-trigger without reinstall: `adb shell pm verify-app-links --re-verify <pkg>`. With Play App Signing the fingerprint must be Google's re-signing key, not your upload key.

## Background-task routing

- **Force-stop is a hard wall.** A force-stopped Android app (Settings → Force stop, or swipe-away on some OEMs) receives *no* FCM — data or notification — until the user manually relaunches. By design, unrecoverable from your side; it's why OS-rendered notification messages beat data-only for must-arrive payloads.
- **Android 12+ bans notification trampolines.** You cannot `startActivity()` from a Service/BroadcastReceiver on tap — the system blocks it and only logs to Logcat. The tap's `PendingIntent` must target the Activity directly, with explicit mutability.
- **Silent push is opportunistic, with real ceilings.** iOS throttles `content-available`: a burst (~10 in 15s) delivers only the first 2–3, then stalls; Low Power Mode and Background-App-Refresh-off suppress them entirely. `UNNotificationServiceExtension` runs only for *visible* pushes (`mutable-content: 1`), never silent ones.
- **`BGTaskScheduler` is discretionary, and force-quit disables it.** `earliestBeginDate` is a floor, not a schedule; refresh tasks share a ~30s budget per launch; an app unopened for weeks gets deprioritized to never; a user-force-quit app runs nothing until the next manual launch. Register handlers synchronously in `didFinishLaunching` or the background launch drops the task.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_

Go deeper: Apple's "Registering your app with APNs" + "Sending notification requests to APNs" (push-type/priority/environment truth); Just Eat Takeaway's "Universal Links at Scale: The Challenges Nobody Talks About" (the AASA CDN and non-regex matching war stories).

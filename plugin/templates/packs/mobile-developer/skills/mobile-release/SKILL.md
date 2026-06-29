---
name: mobile-release
parent: mobile-core
description: "How to clear the store gate and roll out without bricking prod: the real rejection list, phased-release halt mechanics both stores hide, and where the OTA boundary actually is."
metadata: {"openclaw": {"emoji": "🚀", "always": false}}
disable-model-invocation: true
---

# Release — clearing the gate and rolling out safely

mobile-core owns the store gate as a constraint. This is the operator detail it doesn't carry.

## Pre-flight the rejection that's actually coming

- **Guideline 2.1 (completeness) is ~40% of first-submission rejects** — and it's almost never your code. It's the reviewer hitting a wall: a dead demo account, a backend that's down or geofenced, a feature behind a login they can't reach. Put working creds in App Review notes, keep the staging backend up *through* review, and screen-record the core flow. Reviewers get a few minutes on one device; anything blocking the core experience in that window is an auto-reject.
- **4.3 (spam/duplicate) is the single most-rejected guideline (~28%)** and it bites cross-platform/template/white-label builds hardest — near-identical binaries across a portfolio read as spam. If your app *requires* hardware you make, you must ship Apple a working unit or a full demo mode, or it's a guaranteed 4.3.
- **Do not "submit stripped-down, light it up via OTA/server-flag after approval."** Apple detects post-approval behavior changes; getting caught is a permanent ban, not a re-review. Gate features server-side *before* you submit.

## Phased release: the mechanics both stores bury

- **Apple ramps on a fixed 7-day clock you cannot accelerate or fine-tune:** 1 / 2 / 5 / 10 / 20 / 50 / 100%. It's automatic-updaters only — and **anyone can manually pull the new version from the store at any stage**, so "1%" is never your real blast radius.
- **Apple has no rollback.** Your only lever is *pause* (≤30 days total). To actually fix a bad build you pause, then ship a new binary through review — request an **expedited review** for a crash-level regression; that's the real emergency path, not the phased dial.
- **Play staged rollout is manual %** (you bump it; no daily auto-ramp) and the **cohort is sticky** — halt then resume hits the *same* users, not a fresh sample. Play *can* halt a fully-rolled-out release and even force-downgrade affected installs, which Apple can't.
- **Watch the metric, halt on the number:** crash-free sessions and (Android) ANR. Common gate: pause if crash-free drops >~0.3 pp or a new error signature spikes. 1% for ~1h catches boot loops; 10% for a half-day catches OS/locale crashes; 50% overnight gets full-timezone coverage before 100%.

## The OTA boundary, precisely (Expo/EAS, CodePush-style)

- An OTA update only loads on a binary whose **runtime version matches**. Use the **fingerprint** policy, not a hand-set version: it hashes your native dep graph + config plugins, so a "pure-JS" package that quietly added a native module bumps the runtime version and EAS *refuses* to push the JS to old binaries. Hand-set runtime versions ship that bundle and it crashes on launch.
- **Lowering a rollout % does NOT pull a bad bundle** — devices cache it. Rollback = `update:republish` the last-good group (or repoint the channel to the prior branch); clients only swap on next launch. Keep `fallbackToCacheTimeout` at 0 so a flaky network never blocks startup.
- Pin channels to release trains (`production-2-5`) so you can hotfix 2.4.x users while 2.5 is in review.

## Signing — the irreversible parts

- **Play App Signing: enrolled is permanent.** Losing your *upload* key is recoverable (request a reset, Google re-signs); losing the *app signing* key is not, but with App Signing on, Google holds it for you — that's the point. Bumping target API is a hard Play deadline (Android 14/API 34 floor as of Aug 2025; new builds API 35), not optional — miss it and the app goes undiscoverable on newer OS versions.
- iOS: distribution cert + provisioning profile; let Xcode/EAS-managed signing hold them. Never commit keystores or `.p8`/`.p12` to the repo.

Go deeper: Apple — [Release a version update in phases](https://developer.apple.com/help/app-store-connect/update-your-app/release-a-version-update-in-phases/); Expo — [EAS Update runtime versions](https://docs.expo.dev/eas-update/runtime-versions/).

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_

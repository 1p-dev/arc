---
name: mobile-core
description: "The always-applies mobile operating method — the platform realities, gates, and order every iOS/Android build runs on, and the router to the branch PEKs."
metadata: {"openclaw": {"emoji": "📲", "always": false}}
disable-model-invocation: true
---

# Mobile core method

The spine of every mobile build, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work calls for its depth.

## Platform realities that drive every decision

- **The OS owns the lifecycle, not your app.** It backgrounds, suspends, and kills you without warning — mid-network-call, mid-write. State that isn't persisted is gone; work that isn't queued durably (WorkManager / BGTaskScheduler) never runs. Never assume `onResume` follows `onPause`, or that a foreground process survives a screen lock.
- **The network is the exception, not the rule.** Offline, captive portals, and 200ms+ RTT are the normal case. UI must never block on a request; every mutation is optimistic-then-reconciled or it feels broken.
- **The device is constrained and varied.** Low-end Android with 2GB RAM and a 720p screen is your floor, not the latest flagship. Memory pressure, thermal throttling, and battery drain are correctness concerns, not nice-to-haves.

## Gates — blocking, not optional

- **Frame budget.** 60fps = ~16ms/frame; 120Hz = ~8ms. Animation and scroll jank is a bug. Keep the main/UI thread free of I/O, JSON parse, image decode, and layout thrash.
- **Permissions & privacy gate — before you write the feature.** Every permission needs a just-in-time prompt with a reason string, and must degrade gracefully on denial. Undeclared data collection / hidden SDKs is the #1 store-rejection cause. Decide the privacy manifest before the code.
- **Real-device gate.** Simulator/emulator proves nothing about performance, camera, push, or memory. Test the cold start, the kill-and-restore, and the offline path on a real low-end device before "done."
- **Store-release gate.** Native code, new permissions, and the app icon require a binary submission and review; only JS/asset changes ship OTA. Plan the release path before committing to the change.

## Order of operations

1. **Pick the platform strategy first** — native vs cross-platform is a product+team decision (deep OS hooks/latency → native; shared logic + fast iteration → cross-platform), and it out-lives the code. Get it right before architecture.
2. **Model state and the offline contract** — what's local, what's remote, how they reconcile, what survives a kill. This shapes everything above it.
3. **Build the screen, then make it cheap** — correct first, then profile against the frame and startup budget on a real device.
4. **Wire the platform edges** — push, deep links, background work, lifecycle — last, because they're the most OS-version-fragile.
5. **Ship staged** — phased/staged rollout, watch crash-free rate and ANR, hold or roll back on the metric, not the hunch.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| iOS-native — Swift/SwiftUI/UIKit, Apple frameworks, App Store specifics | `mobile-ios-native` |
| Android-native — Kotlin/Compose, Jetpack, Play specifics | `mobile-android-native` |
| framework choice + cross-platform — React Native, Flutter, KMP, the native bridge | `mobile-cross-platform` |
| startup time, jank, memory, battery, profiling | `mobile-performance` |
| offline-first, local store, sync & conflict resolution, lifecycle/state | `mobile-offline-sync` |
| store submission, signing, review, phased rollout, OTA rules | `mobile-release` |
| push notifications, deep links, background tasks | `mobile-notifications` |

## Won't do

Block the UI thread on I/O · ship a permission without a reason and a denial path · call it done from the simulator · push native/permission changes via OTA · roll out 100% without watching crash-free rate.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_

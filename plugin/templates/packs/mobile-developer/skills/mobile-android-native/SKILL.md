---
name: mobile-android-native
parent: mobile-core
description: "Android-native field notes: Compose stability post-strong-skipping, the FGS exemption list, OEM background-kill reality, and the Play vitals thresholds that gate visibility."
metadata: {"openclaw": {"emoji": "🤖", "always": false}}
disable-model-invocation: true
---

# Android-native — what actually bites

mobile-core owns lifecycle, frame budget, permissions gate, release path. Don't repeat it. Android-only field experience below.

## Compose stability after strong skipping
- Strong skipping is default-on (Kotlin 2.0 / Compose Compiler 1.7+). It auto-memoizes every lambda in a composable and skips composables with unstable params by comparing them with `===` (instance equality). It did NOT make unstable types stable — that's the #1 misconception.
- So the trap moved: strong skipping can't save you when you pass a *fresh instance* each recomposition. `listOf(...)`, `data.copy()`, inline builders, and any object constructed in the call all fail `===` and force recompose. Hoist or `remember` them. Unstable-type-but-stable-identity beats stable-type-but-new-instance.
- `@Stable`/`@Immutable` still earns its keep only when you *want* structural (`equals`) comparison instead of `===` — e.g. a value object recreated but semantically equal. For third-party types you can't annotate (`java.time.Instant`, kotlinx immutable collections), use a `stability_config.conf` file, not wrapper classes.
- Cost trap: deep `equals()` on a big nested list can exceed the recompose it saves. Don't blanket-annotate. `StateFlow` already dedupes structurally — annotating its direct consumer adds redundant checks.
- Measure, don't guess: Layout Inspector recomposition counts + Composition Tracing. Ship a **Baseline Profile** — highest-ROI Android perf lever, ~20-40% cold-start and 40-60% jank-frame cuts on mid/low-end (Duolingo, Android Calendar). Verify with Macrobenchmark `CompilationMode.None()` vs `Partial()`, not vibes.

## Background work is policed at two layers
- **Layer 1, the OS:** Apps targeting 12+ throw `ForegroundServiceStartNotAllowedException` if you start an FGS from the background — unless you hit a specific exemption: high-priority FCM (verify `getPriority()==PRIORITY_HIGH`; system may downgrade), exact alarm for a user action, user tapping a notification/widget/bubble, geofence transition, `ACTION_BOOT_COMPLETED`, or the user disabling battery optimization. Targeting 14+, the OS also checks you hold the permission for the declared `foregroundServiceType` at create time. Android 15: `dataSync`/`mediaProcessing` FGS share a **6-hour/day** budget, then get stopped — long syncs belong in WorkManager (UIDT jobs on 14+).
- **Layer 2, the OEM (the one that actually burns you):** WorkManager that runs fine on Pixel/Samsung silently dies on Xiaomi/MIUI, Oppo, Vivo, Huawei until the user reopens the app. No API fixes this. Check dontkillmyapp.com per-OEM, surface an in-app "disable battery optimization" prompt on affected devices, and never assume scheduled work ran — design for it not running and reconcile on next open.

## Play gates you'll fail silently
- **Vitals are discoverability, not just crash reports.** Exceed the *overall bad-behavior threshold* — user-perceived crash >1.09% or user-perceived ANR >0.47% of daily users — and Play demotes you across all devices. Per-device: >8% on one model gets a store-listing warning + demotion on that model. ANRs are main-thread blocks >5s; usual culprits are `BroadcastReceiver.onReceive`, `Application.onCreate`, and synchronous disk/IPC on the main thread.
- **target SDK is a hard wall:** new apps + updates must target API 35 (Android 15) since Aug 2025. Targeting 35 forces **edge-to-edge by default** — no opt-out. Content draws behind system bars; handle `WindowInsets` (`systemBars()` + `displayCutout()`, not `statusBars()` alone). M3 `TopAppBar`/`Scaffold` consume insets automatically; M2 and custom layouts don't and will overlap the gesture pill / status icons.
- Ship `.aab` via Play App Signing, not APKs.

Go deeper: [developer.android.com/topic/performance/vitals](https://developer.android.com/topic/performance/vitals) (real thresholds + ANR triage) and [dontkillmyapp.com](https://dontkillmyapp.com) (per-OEM background-kill behavior).

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_

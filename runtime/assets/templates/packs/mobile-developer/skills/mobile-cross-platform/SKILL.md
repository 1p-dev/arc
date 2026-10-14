---
name: mobile-cross-platform
parent: mobile-core
description: "Picking RN vs Flutter vs KMP from real 2025/26 signals, and surviving the JSI/TurboModule, platform-channel, and ObjC-interop seams a single codebase hides."
metadata: {"player-one": {"emoji": "🔀", "always": false}}
disable-model-invocation: true
---

# Cross-platform — choosing and surviving the seam

mobile-core owns the platform gates and release path. This is the framework-choice and shared-codebase layer only.

## Choosing (decide on the real signal, not the marketing axis)

- The axis that actually decides is **where your existing engineers are and how much native UX you owe**, not "performance." Real 2026 signals: if >40% of the team already ships web/React, RN's reuse wins regardless of its arch complexity. If you already have Kotlin/Android depth and owe per-platform UX, **KMP** (share Ktor/SQLDelight/Koin business logic, keep native UI) — but without that Kotlin depth the cost advantage evaporates because you're back to hiring native engineers.
- **Flutter's hidden tax is OS-API lag, not size.** If you need a hardware/OS feature shipped in the last ~6 months (new camera, biometrics, health, NFC modes), Flutter's plugin gap makes you write the platform code anyway. Material-on-iOS "feels wrong" is real but only bites animation-light consumer apps.
- **KMP's UI story is still split.** Compose Multiplatform on iOS went stable but ships single-digit-MB binary overhead, defaults to Material (no Cupertino kit), is invisible to XCTest/accessibility and to Xcode's view inspector, and can drop frames vs Core Animation on high-rate input. Default to **shared logic + native SwiftUI/UIKit** unless UI sharing is the whole point.
- Don't pick on market-share charts; hybrid is now normal — a KMP logic core under native or RN/Flutter UI is a sane endpoint, not a failure.

## Surviving the seam

- **RN's bridge is gone — that's the new footgun, not the win.** JSI/TurboModule calls are *synchronous* on the single-threaded JS thread: a blocking native call now blocks UI directly (no async queue to hide it), and a type mismatch SEGFAULTs instead of failing soft. Keep heavy/blocking work off the synchronous path.
- **The migration cost is the third-party native-module audit, not the framework.** Budget weeks for it. Casualties seen in real upgrades: `react-native-camera` (dead → vision-camera), AsyncStorage (→ MMKV), Firebase major-version jumps. Mixing legacy + new modules leaks memory; New Arch needs Hermes (JSC opt-outs break); `setNativeProps` and PropTypes/ViewPropTypes silently stop working — refactor to state/Reanimated and TS types. As of RN 0.82 / Expo SDK 55 there is no legacy opt-out.
- **Codegen drift is a real bug class:** change a TurboModule/Fabric spec → re-run Codegen + clean build + nuke DerivedData, or you debug a stale binary. Co-locate specs with modules.
- **KMP interop is ObjC-shaped.** Kotlin can't see Swift-only APIs (SwiftUI views, protocol extensions); use SKIE so sealed classes/suspend funcs map to Swift enums/async. Direct Swift export is still experimental. Watch the boundary for large objects (UIImage, camera frames).
- **Flutter Impeller is not free per device:** segfaults/jank/cold-start regressions on specific older Android GPUs (Exynos, some Samsung). Keep the OpenGL fallback path and test on real low-end hardware, not just the simulator.

Go deeper: [RN New Architecture in production (procedure.tech)](https://procedure.tech/blogs/react-native-new-architecture-in-production/) and [The State of Kotlin Multiplatform in 2026 (Marcel Kulina, CodeX)](https://medium.com/codex/the-state-of-kotlin-multiplatform-in-2026-c87a2d71421b).

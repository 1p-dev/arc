---
name: mobile-ios-native
parent: mobile-core
description: "iOS-native field notes the docs bury: @Observable/@State init traps, UIViewRepresentable lifetime, the privacy-manifest signature wall, and the signing order that loses days."
metadata: {"openclaw": {"emoji": "🍎", "always": false}}
disable-model-invocation: true
---

# iOS-native — the non-obvious bites

mobile-core owns lifecycle, frame budget, permissions, and the release path. This is the iOS-only field experience the general method doesn't carry.

## State & Observation (the trap everyone walks into)
- `@Observable` + `@State` is **not** a drop-in for `ObservableObject` + `@StateObject`. `@StateObject` takes an `@autoclosure`, so `init` runs **once**. `@State` takes the value directly, so the model's `init` runs on **every view rebuild**. A model that reads UserDefaults or registers a `NotificationCenter` observer in `init` now leaks an observer per rebuild — classic symptom: non-deterministic "last write wins" on app-terminate save. Fix: build the model where it lives once (App struct / a parent that doesn't rebuild), or keep init side-effect-free.
- `@Observable` only re-renders a view for properties that view actually **reads in `body`** — far fewer redraws than `@Published`, but a property mutated off-screen won't wake a view that isn't reading it. SwiftData models require `@Observable`, not `ObservableObject`.

## SwiftUI ↔ UIKit interop
- The `UIViewRepresentable`/`...ControllerRepresentable` **struct is recreated constantly**; the `Coordinator` is the only thing SwiftUI keeps alive. Put delegate conformance and all mutable/delegate state on the Coordinator, never on the struct.
- `updateUIView` runs on every SwiftUI update. Diff before you mutate — set a UIKit property only when the value actually changed, or you get redraw storms and feedback loops.
- Writing SwiftUI `@State`/`@Binding` from inside `updateUIView` (or a UIKit delegate firing during layout) triggers the purple **"Modifying state during view update, undefined behavior"** runtime warning. Hop it: `DispatchQueue.main.async { self.height = ... }`, or move the write to `onPreferenceChange`/`onAppear`. Related: prefer `navigationDestination(item:)` over a get/set `isPresented:` binding — the latter is where the iOS-18-era multi-layer `onChange`/nav bugs live.

## Concurrency (Swift 6 strict, the real shape)
- Prefer `@MainActor` over a custom `actor` for anything touching UIKit/SwiftUI: actors can't have `@objc` methods, and most UIKit interop needs `@objc` delegates. SwiftUI view *bodies* run on the main actor but the view struct doesn't — a `.task {}` capturing a `@State` throws false `@Sendable` warnings; isolate the closure rather than `@preconcurrency`-importing the whole dependency. Migrate leaf modules first with strict checks as warnings, not big-bang.

## Signing & provisioning (the day-losers)
- **Order is fixed:** enable the capability on the App ID in the developer portal **first**, then add it in Xcode, then regenerate the profile. Add it in Xcode-only and the entitlement silently won't work at runtime. Automatic signing *cannot* inject `application-identifier` or `keychain-access-groups` into a profile — App Groups / Keychain sharing force manual profiles. A revoked/expired cert silently invalidates every profile built on it: a previously-green build starts failing with no code change.

## App Store reality (current)
- Privacy is now a **signature wall**, not just a manifest. Each privacy-impacting SDK on Apple's named list (Alamofire, Firebase, etc.) must ship its own `PrivacyInfo.xcprivacy` **and** a code signature; missing either is a hard `ITMS-91061` reject. Xcode merges all manifests into the Privacy Report that feeds the nutrition label — and Apple cross-checks manifest against label, so a mismatch rejects.
- 4.3 "Design: Spam" is the top rejection and is judged on **distinctness**, not bugs — thin/template/saturated-genre apps (astrology, fortune-telling) get auto-killed regardless of polish. It's a product problem, not a fix-and-resubmit one.

Go deeper: Jesse Squires, "The @Observable macro is not a drop-in replacement" (jessesquires.com); Apple "Third-party SDK requirements" (developer.apple.com/support/third-party-SDK-requirements).

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_

---
name: mobile-performance
parent: mobile-core
description: "Profiler-first cold start, jank, memory, and battery: the real enforcement thresholds and the field-data method, not the lab numbers everyone repeats."
metadata: {"player-one": {"emoji": "⚡", "always": false}}
disable-model-invocation: true
---

# Mobile performance — the numbers that get you delisted, and how to actually find them

mobile-core gates the 16ms frame. This file is the field reality: enforcement thresholds, the profiler workflow, and the gotchas you only learn shipping. Lab benchmarks lie; optimize against field percentiles.

**Enforcement thresholds (these cut store visibility, not just vibes).** Play "bad behavior": cold start ≥5s, warm ≥2s, hot ≥1.5s (TTID over 28 days). A *slow session* = >25% of frames slower than 50ms (20fps) — that's the real jank gate, not 16ms. New (enforced Mar 2026): non-exempt partial wake locks >2h cumulative in >5% of sessions. Apple's Organizer surfaces hang rate and disk writes the same way.

**Cold start = baseline profiles + your init, in that order.** On Android the single biggest lever is a **Baseline Profile** (AOT-compiles hot paths, skips JIT) — typically 20-40% faster start, ~30-50% fewer slow frames; without one you ship interpreted. Meta's hard-won rule: include methods in **≥20%** of cold-start traces (not the intuitive 80%+), but watch size — oversized profiles *regress* via memory pressure. Then defer SDK init off the launch path. Measure TTID *and* TTFD (`reportFullyDrawn()`): TTID short = "it's launching", TTFD short = "I can use it".

**iOS pre-main is dyld, not your code.** A big chunk of launch happens before `main()`: loading/rebasing/binding every dynamic framework. The classic win — merge dozens of dynamic frameworks into one (or link static) — has cut launch in half. Verify with `DYLD_PRINT_STATISTICS=1` **after a reboot** (cold dyld cache); warm runs hide the cost. Target ≤6 non-system dylibs.

**Jank = a long task on the main/render thread; iOS measures it as hitch ratio.** Record a Perfetto system trace, open **FrameTimeline** — it marks janky frames and names the offending slice. iOS hitch time ratio: **≤5ms/s good, 5-10 warning, >10 bad** (drops every couple seconds). The work to move off-thread is always the same suspects: JSON parse, image decode/resize (decode to display size, not source — full-res thumbnails are jank + OOM), DB queries, layout. The simulator/emulator will not reproduce thermal- or GPU-bound jank.

**Memory: an OOM is an invisible SIGKILL, not a crash.** iOS jetsam kills on **phys_footprint** exceeding a device limit — measure `task_vm_info.phys_footprint`, never `resident_size`. No crash log; only **MetricKit** (`MXAppExitMetric`) or `ApplicationExitInfo` (Android, API 30) reports it. Leaks (retain cycles, `[weak self]`) vs *abandoned* memory (still reachable, never freed) are different bugs — Instruments Allocations "mark generation" finds the latter, LeakCanary the former.

**Battery = wakeups + radio + GC, found only in field data.** Wi-Fi↔cellular transitions cost ~30% more power; batch network so the radio can sleep. Battery Historian / Vitals expose wakelocks and excessive wakeups; iOS uses Energy Log. The watchdog kills at ~20s on launch (`0x8badf00d`); MetricKit flags hangs >250ms.

**Field-first, not lab.** Wire `ApplicationStartInfo` (API 35) + `ProfilingManager` (auto-captures a trace on regression) and MetricKit day-one. p50 lies; chase p90+.

Go deeper: [Meta — Accelerating Android apps with Baseline Profiles (engineering.fb.com, 2025)](https://engineering.fb.com/2025/10/01/android/accelerating-our-android-apps-with-baseline-profiles/) and [Apple — Understanding hitches in your app](https://developer.apple.com/documentation/xcode/understanding-hitches-in-your-app).

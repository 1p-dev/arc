// Shared helpers for v4 templates and compiled flows.
//
// These wrap the duplication that used to live in every template: config
// loading, smoke-override target construction, __rt.step bookkeeping, and
// the bottom-of-file shutdown handler. A bug in any of these now gets
// fixed once instead of seven times.
//
// Convention: import from this module alongside FlowdownRuntime:
//
//   import { FlowdownRuntime } from "flowdown-runtime";
//   import {
//     loadFlowConfig,
//     smokeOverrideTarget,
//     currentStep,
//     setStep,
//     runArtifact,
//     interpolate,
//   } from "flowdown-runtime/helpers";
//
// (Relative-path equivalent for tests / demos:
//   import { ... } from "../../flowdown/runtime/js/helpers.mjs";)

import { readFileSync } from "node:fs";

// ---------------------------------------------------------------------------
// loadFlowConfig — read the per-flow config the runtime points at via
// FLOWDOWN_FLOW_CONFIG_PATH and merge it over defaults.
//
// The runtime resolves the path:
//   <flow-source-dir>/bindings.json        (production)
//   <flow-source-dir>/bindings.smoke.json  (smoke / test, auto-selected
//     under FLOWDOWN_ACCEPTANCE_SMOKE=1 / FLOWDOWN_TEST_MODE=1)
//
// Operator edits via /manage/flows → Configs take effect on the next run
// with no recompile. Tolerant of missing/malformed files: defaults remain
// valid; the error is logged for diagnostics but never crashes the
// artifact.
// ---------------------------------------------------------------------------

export function loadFlowConfig(defaults = {}) {
  const merged = { ...defaults };
  const configPath = process.env.FLOWDOWN_FLOW_CONFIG_PATH;
  if (configPath) {
    try {
      const text = readFileSync(configPath, "utf8");
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object") Object.assign(merged, parsed);
    } catch (err) {
      console.error(`[loadFlowConfig] could not load ${configPath}: ${err?.message ?? err}`);
    }
  }
  return merged;
}

// ---------------------------------------------------------------------------
// smokeOverrideTarget — compose the target for an ask_human call so that
// smoke tapes can pin the ask to a synthetic session via
// input.mediatorSessionKey, while production callers get the supplied
// target unchanged.
//
// Production target is typically `{kind: "operator"}` (resolved via the
// contacts directory) or `{kind: "channel", channel, to, account}` (for
// customer-facing flows that bypass the directory). Smoke pins to
// `{kind: "session", sessionKey: ...}`.
// ---------------------------------------------------------------------------

export function smokeOverrideTarget(rt, productionTarget) {
  const key = rt?.input?.mediatorSessionKey;
  if (typeof key === "string" && key.trim()) {
    return { kind: "session", sessionKey: key.trim() };
  }
  return productionTarget;
}

// ---------------------------------------------------------------------------
// currentStep / setStep — wrap the __rt.step state-machine cursor reads
// and writes. The compiler-emitted state machine drives the resume-side
// dispatch on the saved step name; these helpers keep the boilerplate
// out of the resume handlers.
// ---------------------------------------------------------------------------

export async function currentStep(rt) {
  const result = await rt.state.get({ key: "__rt.step" });
  return result?.value ?? null;
}

export async function setStep(rt, step) {
  return rt.state.set({ key: "__rt.step", value: step });
}

// ---------------------------------------------------------------------------
// runArtifact — replace the bottom-of-file `main().catch(...)` shutdown
// block. Logs unhandled errors via rt.log, then exits non-zero so the
// runtime marks the run failed and healing analysis can pick it up.
//
// Usage:
//   import { runArtifact } from "flowdown-runtime/helpers";
//   runArtifact(main);
//
// (No need to call main() yourself — runArtifact does the invocation.)
// ---------------------------------------------------------------------------

export function runArtifact(main) {
  Promise.resolve()
    .then(() => main())
    .catch(async (err) => {
      // Best-effort log to the runtime; survive even if the runtime is
      // unreachable (e.g. broken transport during the unhandled error).
      try {
        // Lazy import to avoid forcing the SDK on tests that only need
        // the pure helpers (loadFlowConfig, etc.).
        const mod = await import("./flowdown-runtime.mjs").catch(() => null);
        if (mod?.FlowdownRuntime) {
          const rt = mod.FlowdownRuntime.fromEnv();
          await rt.log({
            level: "error",
            message: "Unhandled error in artifact",
            data: { error: String(err), stack: err?.stack ?? null },
          }).catch(() => {});
        }
      } catch {
        // ignore — we're already in failure mode
      }
      process.exit(1);
    });
}

// ---------------------------------------------------------------------------
// interpolate — substitute {placeholders} in a template string with values
// from a record. Missing keys leave the placeholder in place so misuse is
// visible rather than silently dropping the {key} markers.
//
// Usage:
//   interpolate("Approve refund: {summary}", { summary: "£25 to Alice" })
//     → "Approve refund: £25 to Alice"
// ---------------------------------------------------------------------------

export function interpolate(template, values = {}) {
  if (typeof template !== "string") return template;
  return template.replace(/\{(\w+)\}/g, (match, key) => {
    if (Object.prototype.hasOwnProperty.call(values, key)) {
      const v = values[key];
      return v == null ? "" : String(v);
    }
    return match;
  });
}

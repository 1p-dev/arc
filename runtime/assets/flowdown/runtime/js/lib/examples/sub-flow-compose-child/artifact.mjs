// REFERENCE ARTIFACT (v5) — sub-flow-compose-child (shipping-quote estimator).
//
// A small DIRECT-CALLABLE flow: the parent flow calls it via rt.askFlow,
// and an operator (or the runtime) can also run it directly with a typed
// input. It has an `## Entry Point` input schema (mirrored on the manifest),
// validates its input with validateEntryPointInput, computes a result with
// the PURE business logic, and returns the structured result via rt.result.
//
// This is the CALLEE side of the sub-flow composition shape. There is no
// human in the loop, no ask, no suspend — direct-callable flows run to
// completion in a single invocation and hand back a typed result. The
// parent receives that result as an `ask.completed` event on its resume.
//
// Separation of concerns (same split as the reference flow):
//   artifact.mjs        orchestration: validate input, compute, rt.result
//   business-logic.mjs  PURE domain rules (validate, compute the quote)
//   business-logic.test.mjs  unit tests for the pure rules
//
// Imports are bare specifiers — resolved via the examples/node_modules
// junction to flowdown-runtime, same as the reference flow.

import { FlowdownRuntime } from "flowdown-runtime";
import { loadFlowConfig, runArtifact, validateEntryPointInput } from "flowdown-runtime/helpers";
import { validateQuoteInput, computeQuote } from "./business-logic.mjs";

// --- defaultConfig: every operator-tunable knob lives here ---------------

export const defaultConfig = {
  logLevel: "info",
  defaultPriority: "standard",
};

// --- Entry Point input schema --------------------------------------------
// Mirrors the `## Entry Point` block in the source FLOW.md and the
// `entryPoint.inputSchema` on manifest.json. The artifact re-validates with
// this at the top of main() (validateEntryPointInput applies defaults too)
// so a direct invocation that bypassed the runtime still fails fast on bad
// input.
export const INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["weightKg", "distanceKm"],
  properties: {
    weightKg: { type: "number", description: "Parcel weight in kg (> 0)." },
    distanceKm: { type: "number", description: "Shipping distance in km (> 0)." },
    priority: { type: "string", enum: ["standard", "express"], default: "standard" },
  },
};

// --- main: a direct-callable flow handles rt.reason === "direct" ----------

export async function main(rtOverride) {
  const rt = rtOverride ?? FlowdownRuntime.fromEnv();
  const config = loadFlowConfig(defaultConfig);
  const debug = config.logLevel === "debug";

  await rt.log("info", "quote_child_woke", { reason: rt.reason });

  try {
    // Direct-callable: the only reason a quote child runs is a direct call
    // (from the parent's askFlow, or an operator running it standalone).
    if (rt.reason !== "direct") {
      await rt.log("warn", "unexpected_reason", { reason: rt.reason });
      return rt.result({ ok: false, code: "UNSUPPORTED_REASON", reason: `quote child is direct-callable, got reason "${rt.reason}"` });
    }

    // 1. Schema-validate the entry-point input (applies the priority default).
    let input;
    try {
      input = validateEntryPointInput(rt.input ?? {}, INPUT_SCHEMA);
    } catch (err) {
      await rt.log("warn", "input_schema_invalid", { message: err?.message });
      return rt.result({ ok: false, code: "INVALID_INPUT", reason: err?.message ?? "schema validation failed" });
    }

    // 2. Domain-validate (positivity, known priority) before computing.
    const check = validateQuoteInput(input);
    if (!check.valid) {
      await rt.log("warn", "input_domain_invalid", { errors: check.errors });
      return rt.result({ ok: false, code: "INVALID_INPUT", reason: check.errors.join(", ") });
    }
    if (debug) await rt.log("debug", "input_validated", { weightKg: input.weightKg, distanceKm: input.distanceKm, priority: input.priority });

    // 3. Compute the quote (pure) and return it as the structured result.
    const quote = computeQuote(input);
    await rt.log("info", "quote_computed", { quoteId: quote.quoteId, costMinor: quote.costMinor, etaDays: quote.etaDays });
    return rt.result(quote);
  } catch (err) {
    await rt.log("error", "quote_child_failed", { caughtFrom: "main", message: err?.message, stack: err?.stack });
    return rt.result({ ok: false, code: "FLOW_ERROR", reason: err?.message ?? "unknown" });
  }
}

// Run only when executed directly (node artifact.mjs / smoke / production).
// The guard prevents auto-run on import so tests can drive main(mockRt).
if (import.meta.url === `file://${process.argv[1]}`) runArtifact(main);

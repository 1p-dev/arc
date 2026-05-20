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

// ---------------------------------------------------------------------------
// sanitiseAgentText — defence-in-depth scrub for LLM responses that reach
// a human-visible surface (Zendesk note, email body, Slack message, draft
// reply). Strips tool-call markup the model occasionally echoes back, JSON
// envelopes, markdown fences, and the auto-prepend framing the gateway
// adds when `skills: [...]` is passed.
//
// Usage:
//   const response = await rt.callAgentText(prompt, { agentId, timeoutMs,
//     skills: config.skills });
//   const clean = sanitiseAgentText(response.text ?? "");
//
// The primary leak vector (a <skills_load> directive in the prompt that the
// model echoes back as literal text) was closed by passing `skills:` into
// callAgentText so the gateway auto-prepends bodies instead — see
// flowdown-compiler-credentials § 6 and
// engram/inbox/2026-05-18-skills-as-runtime-injection.md. This helper stays
// as defence-in-depth for the cases the new shape doesn't cover: JSON
// envelopes when prompts say "plain text only", markdown fences, and other-
// agent-profile quirks where the model still emits skills_load-shaped text.
//
// History anchor (the bug this prevents): 2026-05-17 session 47318df3
// posted a Zendesk draft as the literal text
//   <skills_load names="easyone-zendesk-draft-reply" />
//   {"body":"Hi,\n\nThanks for checking..."}
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// validateEntryPointInput — artifact-side schema validation
//
// When the source FLOW.md declares a `## Entry Point`, the compiler embeds
// the parsed JSON Schema on the manifest. The gateway also validates input
// in flow_runs_start before spawning, but the artifact should re-validate
// at the top of main() to:
//   - catch direct artifact invocations that bypassed the gateway
//   - apply defaults for optional fields with `default <value>` modifiers
//   - give the artifact a typed, validated input object to work with
//
// Returns a normalised input object (with defaults applied). Throws on
// validation failure with a clear error so the run fails fast.
//
// Usage at the top of main():
//
//   import { FlowdownRuntime } from "flowdown-runtime";
//   import { validateEntryPointInput } from "flowdown-runtime/helpers";
//   const INPUT_SCHEMA = { type: "object", properties: {...}, required: [...] };
//   const rt = FlowdownRuntime.fromEnv();
//   if (rt.reason === "direct") {
//     const input = validateEntryPointInput(rt.input, INPUT_SCHEMA);
//     // ... use input
//   }
// ---------------------------------------------------------------------------

export function validateEntryPointInput(input, schema) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`Entry point input must be an object, got ${input === null ? "null" : typeof input}`);
  }
  if (!schema || typeof schema !== "object") {
    throw new Error("Entry point schema is missing or invalid");
  }
  const properties = (schema.properties && typeof schema.properties === "object") ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required.filter((r) => typeof r === "string") : [];
  const additionalProps = schema.additionalProperties !== false;
  const errors = [];

  for (const name of required) {
    if (!(name in input)) errors.push(`missing required field "${name}"`);
  }

  // Apply defaults from the schema for fields not present in input.
  const out = { ...input };
  for (const [name, propSchema] of Object.entries(properties)) {
    if (name in out) continue;
    if (propSchema && typeof propSchema === "object" && "default" in propSchema) {
      out[name] = propSchema.default;
    }
  }

  for (const [name, value] of Object.entries(out)) {
    const propSchema = properties[name];
    if (!propSchema) {
      if (!additionalProps) errors.push(`unknown field "${name}" (additionalProperties: false)`);
      continue;
    }
    if (!propSchema || typeof propSchema !== "object") continue;
    const expectedType = typeof propSchema.type === "string" ? propSchema.type : null;
    if (expectedType && !_matchesType(value, expectedType)) {
      errors.push(`field "${name}" expected type ${expectedType}, got ${_actualType(value)}`);
    }
  }

  if (errors.length > 0) {
    throw new Error(`Entry point input validation failed: ${errors.join("; ")}`);
  }
  return out;
}

function _matchesType(value, type) {
  switch (type) {
    case "string":  return typeof value === "string";
    case "number":  return typeof value === "number" && !Number.isNaN(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    case "array":   return Array.isArray(value);
    case "object":  return value !== null && typeof value === "object" && !Array.isArray(value);
    case "null":    return value === null;
    default:        return true;
  }
}

function _actualType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

export function sanitiseAgentText(text, opts = {}) {
  const jsonFields = opts.jsonFields ?? ["replyBody", "body", "text", "message", "content"];
  let out = String(text ?? "").trim();

  // 1. Strip tool-directive tags the model echoes back.
  out = out.replace(/<skills_load\b[^>]*\/?>/gi, "").trim();
  out = out.replace(/<skill_load\b[^>]*\/?>/gi, "").trim();

  // 2. Strip the gateway's skill-body auto-prepend framing if the model
  // echoed it (rare but possible). The framing is:
  //   <<< SKILL: <name> (<source>) >>>
  //   <body>
  //   <<< END SKILL: <name> >>>
  // Drop SKILL ... END SKILL markers, keep the body the markers wrap
  // around. Multi-line, DOT-ALL semantics emulated.
  out = out.replace(/<<<\s*END SKILL:[^>]*>>>/gi, "").trim();
  out = out.replace(/<<<\s*SKILL:[^>]*>>>/gi, "").trim();
  // Drop the preamble marker too if echoed.
  out = out.replace(/^---\s*TASK\s*---\s*/i, "").trim();

  // 3. If the body is wrapped in a JSON envelope, lift the field out.
  const first = out.indexOf("{");
  const last  = out.lastIndexOf("}");
  if (first !== -1 && last > first) {
    const candidate = out.slice(first, last + 1);
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object") {
        for (const f of jsonFields) {
          if (typeof parsed[f] === "string") { out = parsed[f].trim(); break; }
        }
      }
    } catch { /* not JSON, leave as-is */ }
  }

  // 4. Strip surrounding markdown fences.
  out = out.replace(/^```(?:json|text|markdown|md)?\s*/i, "").replace(/```$/i, "").trim();

  // 5. If a half-extracted JSON prefix slipped through, peel it.
  out = out.replace(/^\s*\{\s*"(?:replyBody|body|text|message|content)"\s*:\s*"?/i, "").trim();
  out = out.replace(/"\s*}\s*$/g, "").trim();

  // 6. Unescape literal escape sequences from a JSON-string pass-through.
  out = out.replace(/\\n/g, "\n").replace(/\\"/g, '"').trim();

  return out;
}

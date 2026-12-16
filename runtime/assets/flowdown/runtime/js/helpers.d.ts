// Type declarations for helpers.mjs.

import type { FlowdownRuntime } from "./flowdown-runtime.js";

export type AskTarget =
  | { kind: "operator" }
  | { kind: "contact"; id: string }
  | { kind: "channel"; channel: string; to: string; account?: string }
  | { kind: "session"; sessionKey: string };

/**
 * Read the per-flow config the runtime points at via
 * `FLOWDOWN_FLOW_CONFIG_PATH` and merge it over `defaults`.
 *
 * Tolerant of missing/malformed files: defaults remain valid; the error
 * is logged for diagnostics but never crashes the artifact.
 */
export function loadFlowConfig<T extends Record<string, unknown>>(defaults?: T): T;

/**
 * Compose the target for an `ask_human` call so smoke tapes can pin the
 * ask to a synthetic session via `input.mediatorSessionKey`. Production
 * callers (no override) get `productionTarget` unchanged.
 */
export function smokeOverrideTarget(rt: FlowdownRuntime, productionTarget: AskTarget): AskTarget;

/** Read the compiler-emitted state-machine cursor at `__rt.step`. */
export function currentStep(rt: FlowdownRuntime): Promise<string | null>;

/** Write the compiler-emitted state-machine cursor at `__rt.step`. */
export function setStep(rt: FlowdownRuntime, step: string): Promise<unknown>;

/**
 * Bottom-of-file shutdown handler. Invokes `main`, logs unhandled errors
 * via `rt.log`, then `process.exit(1)`. Replaces the boilerplate
 * `main().catch(...)` block at the bottom of every artifact.
 */
export function runArtifact(main: () => Promise<unknown> | unknown): void;

/**
 * Substitute `{placeholders}` in a template string with values from a
 * record. Missing keys leave the placeholder in place.
 */
export function interpolate(template: string, values?: Record<string, unknown>): string;

/**
 * Validate (and apply defaults to) the input object an artifact received
 * via `PLAYER_ONE_FLOW_INPUT_JSON` against the entry-point schema the compiler
 * embedded at the top of the artifact. Throws if validation fails.
 * Returns a normalised input object with `default <value>` fields filled
 * in for any optional arg the caller omitted. See `flowdown` skill
 * § "Entry Point".
 */
export function validateEntryPointInput<T = Record<string, unknown>>(
  input: unknown,
  schema: Record<string, unknown>,
): T;

/**
 * Defence-in-depth scrub for LLM responses that reach a human-visible
 * surface. Strips `<skills_load>` / `<skill_load>` markup, the runtime's
 * `<<< SKILL: ... >>>` auto-prepend framing if echoed back, JSON envelopes
 * (with configurable field list), and surrounding markdown fences.
 *
 * Use on every `rt.callAgentText` result destined for a Zendesk note, email
 * body, Slack message, draft reply, or `rt.notify_human` body. See
 * `plugin/skills/flowdown-compiler-credentials/SKILL.md` § 6.
 */
export function sanitiseAgentText(
  text: string | null | undefined,
  opts?: { jsonFields?: string[] },
): string;

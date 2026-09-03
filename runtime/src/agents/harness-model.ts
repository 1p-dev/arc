import { curatedModelsForRole } from "../catalog/curated-models.js";
import type { EasyConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { modelKey, type ThinkLevel } from "./model-selection.js";
import { resolveRoute } from "./routing/router.js";

const log = createSubsystemLogger("agents/harness-model");

/**
 * Per coding-harness: the provider its models come from, and whether that account is
 * subscription-billed (plan quota) vs per-token (real $). Subscription harnesses get a
 * silent catalogue default; per-token ones do NOT (no silent spend) unless an operator
 * explicitly routes them. This mirrors the harness auth modes: claude/codex run on the
 * OAuth subscription accounts the credential bridge projects; gemini runs on the `google`
 * API key (per-token), so it must not auto-pick a paid model without operator opt-in.
 */
const HARNESS_MODEL_SPEC: Record<string, { provider: string; subscription: boolean }> = {
  claude: { provider: "anthropic", subscription: true },
  codex: { provider: "openai-codex", subscription: true },
  gemini: { provider: "google", subscription: false },
};

/**
 * Resolve, from the MODEL ROUTER + CURATED CATALOGUE (never a hardcoded id), the model a
 * coding harness should run on. The harness CLIs bypass Easy's model router for their own
 * turns, so we resolve here and inject the result via the acpx `model` config control.
 *
 * Precedence:
 *   1. An operator route on scope `harness:<name>` (resolveRoute source "rule") wins — and
 *      is the only way a per-token harness (gemini) gets an auto model (explicit billing
 *      opt-in). Operators set it with `routing set_rule when:[{provider:"scope",
 *      value:"harness:codex"}] models:[...]`.
 *   2. Else the catalogue's recommended coding model for the harness's OWN provider
 *      (`curatedModelsForRole("coding")` filtered to that provider, flagship-first) —
 *      subscription harnesses only.
 *   3. Else undefined → the harness keeps its own baked default (don't override).
 *
 * Returns a `<provider>/<id>` ref; the acpx layer normalises it to the CLI's accepted
 * format (e.g. codex requires `gpt-5.5[medium]`). Best-effort: never throws.
 */
export function resolveHarnessModel(harness: string, opts?: { cfg?: EasyConfig }): string | undefined {
  return resolveHarnessRoute(harness, opts)?.model;
}

/**
 * The model AND the thinking level a coding harness should run at. The level
 * is the one written on the chain entry that names the model in the operator's
 * `harness:<name>` rule (`provider/model[level]`, canon/chain-entry.ts); a
 * catalogue default carries no level, and the harness then keeps its own
 * default effort. Same precedence and same best-effort contract as
 * `resolveHarnessModel`, which is this function's model half.
 */
export function resolveHarnessRoute(
  harness: string,
  opts?: { cfg?: EasyConfig },
): { model: string; thinking?: ThinkLevel } | undefined {
  try {
    // 1. Operator route on the text-keyed harness scope. Works for ANY harness — the
    //    three known ones AND any future/unknown acpx harness (kimi, opencode, …): an
    //    operator just routes `scope=harness:<name>`. A bare {scope} context only
    //    matches an explicit scope rule (no agent/surface/session predicates set), and
    //    `harness:<name>` is intentionally not a known role, so it never triggers the
    //    generic coding capability fallback (which would be cross-provider).
    const route = resolveRoute({ cfg: opts?.cfg, context: { scope: `harness:${harness}` } });
    if (route.source === "rule" && route.primary) {
      // route.primary is the rule's first model (a ModelRef); route.fallbacks holds
      // ONLY the rest of the chain (chain.raw.slice(1)), so a single-model rule has
      // an empty fallbacks — read primary, not fallbacks[0].
      const key = modelKey(route.primary.provider, route.primary.model);
      const thinking = route.thinking?.[key];
      return { model: key, ...(thinking ? { thinking } : {}) };
    }
    // 2. Catalogue auto-default — only for KNOWN harnesses, where we know the provider
    //    AND whether it's plan-billed. An unknown/future harness with no operator route
    //    falls through here to keep its own baked default (no guessing its provider).
    const spec = HARNESS_MODEL_SPEC[harness];
    if (!spec) {
      return undefined;
    }
    // Subscription-billed harnesses (claude/codex run on plan-quota OAuth accounts) get a
    // silent catalogue default; per-token ones (gemini on the google API key) do NOT —
    // they must be operator-routed (step 1) to opt into the spend.
    if (!spec.subscription) {
      log.info("harness model: no silent default for per-token harness (route to opt in)", {
        harness,
        provider: spec.provider,
      });
      return undefined;
    }
    const recommended = curatedModelsForRole("coding").find((ref) => ref.startsWith(`${spec.provider}/`));
    if (recommended) {
      log.info("harness model: catalogue-recommended default", { harness, model: recommended });
      return { model: recommended };
    }
    return undefined;
  } catch (err) {
    log.info("harness model resolve failed (continuing on baked default)", {
      harness,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

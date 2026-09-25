import {
  curatedModelsForRole,
  curatedProviderAccount,
  curatedRowsForProvider,
  curatedSuccessor,
  harnessModelIdFor,
  isCuratedProvider,
} from "../catalog/curated-models.js";
import type { EasyConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveCanonicalCliHarness } from "./claude-cli-provision.js";
import { modelKey, type ThinkLevel } from "./model-selection.js";
import { resolveRoute } from "./routing/router.js";

const log = createSubsystemLogger("agents/harness-model");

/**
 * Per coding harness: the provider its models come from. Whether that account draws on
 * a plan or bills per token is the catalogue's answer (harnessRunsOnPlan), never a list
 * kept here.
 */
const HARNESS_PROVIDER: Record<string, string> = {
  claude: "anthropic",
  codex: "openai-codex",
  gemini: "google",
};

/**
 * True when a harness's turns draw on a plan rather than bill per token: its provider's
 * account is a plan for every account (`account.plan: "always"`), or a sign-in is a plan
 * (`"oauth"`) and the harness runs on Easy's canonical sign-in (the credential bridge
 * projects it). A plan harness gets a silent catalogue default; a per-token one does NOT
 * (no silent spend) unless an operator routes it. Read from the catalogue in hand.
 */
export function harnessRunsOnPlan(harness: string): boolean {
  const provider = HARNESS_PROVIDER[harness];
  const plan = provider ? curatedProviderAccount(provider)?.plan : undefined;
  return plan === "always" || (plan === "oauth" && resolveCanonicalCliHarness(harness) !== undefined);
}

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
 *      (`curatedModelsForRole("coding")` filtered to that provider, flagship-first),
 *      for a harness on a plan only (harnessRunsOnPlan).
 *   3. Else undefined → the harness keeps its own baked default (don't override).
 *
 * Returns a `<provider>/<id>` ref; `harnessModelIdFor` translates it into the harness
 * CLI's own id before it is sent. Best-effort: never throws.
 */
export function resolveHarnessModel(harness: string, opts?: { cfg?: EasyConfig }): string | undefined {
  return resolveHarnessRoute(harness, opts)?.model;
}

/**
 * The model a coding harness should run on, and where it came from: `rule` is
 * the operator's `harness:<name>` route (a pin), `catalogue` Easy's own default
 * for the harness.
 */
export interface HarnessRoute {
  model: string;
  source: "rule" | "catalogue";
  thinking?: ThinkLevel;
}

/**
 * The model AND the thinking level a coding harness should run at. The level
 * is the one written on the chain entry that names the model in the operator's
 * `harness:<name>` rule (`provider/model[level]`, canon/chain-entry.ts); a
 * catalogue default carries no level, and the harness then keeps its own
 * default effort. Same precedence and same best-effort contract as
 * `resolveHarnessModel`, which is this function's model half.
 */
export function resolveHarnessRoute(harness: string, opts?: { cfg?: EasyConfig }): HarnessRoute | undefined {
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
      return { model: key, source: "rule", ...(thinking ? { thinking } : {}) };
    }
    // 2. Catalogue auto-default — only for KNOWN harnesses, where we know the provider
    //    AND whether it's plan-billed. An unknown/future harness with no operator route
    //    falls through here to keep its own baked default (no guessing its provider).
    const provider = HARNESS_PROVIDER[harness];
    if (!provider) {
      return undefined;
    }
    // A harness on a plan gets a silent catalogue default; a per-token one does not, and
    // must be operator-routed (step 1) to opt into the spend.
    if (!harnessRunsOnPlan(harness)) {
      log.info("harness model: no silent default for per-token harness (route to opt in)", {
        harness,
        provider,
      });
      return undefined;
    }
    const recommended = curatedModelsForRole("coding").find((ref) => ref.startsWith(`${provider}/`));
    if (recommended) {
      log.info("harness model: catalogue-recommended default", { harness, model: recommended });
      return { model: recommended, source: "catalogue" };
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

// ── Picking from what the agent advertises ───────────────────────────────────
// A harness CLI only runs the models its own build knows. Easy's catalogue can
// be ahead of an operator's CLI (or behind it), so the id Easy asks for is
// checked against the list the ACP agent advertises for the session before it
// is sent (agency-agent#852). Nothing here keeps an id list: the candidates are
// the catalogue's rows, translated through harnessModelIdFor, and the agent's
// own list.

/** The model a harness is asked for, and whose choice it was. */
export interface HarnessModelRequest {
  /** A `<provider>/<id>` ref, or an id in the harness's own namespace. */
  ref: string;
  /**
   * `pin`: the operator named it (a `harness:<name>` rule, or the session's
   * own model). `catalogue`: Easy's default for the harness.
   */
  source: "pin" | "catalogue";
}

/** What a harness is sent, and why. */
export interface HarnessModelChoice {
  /** The id to send, in the harness's namespace. Absent: send none, and the agent keeps its own default. */
  model?: string;
  /** The requested model, in the harness's namespace. */
  requested: string;
  /**
   * `unchecked`: the agent stated no list, so the request goes as it is.
   * `requested`: the agent offers it. `newest`: the newest catalogue row the
   * agent offers, in place of a catalogue default it lacks. `agent-default`:
   * nothing is sent.
   */
  outcome: "unchecked" | "requested" | "newest" | "agent-default";
  /** One line for the operator whenever the requested model is not the one used. */
  notice?: string;
}

/** The catalogue provider a ref names, when it names one. */
function curatedProviderOf(ref: string): string | undefined {
  const slash = ref.indexOf("/");
  const provider = slash > 0 ? ref.slice(0, slash).trim() : "";
  return provider && isCuratedProvider(provider) ? provider : undefined;
}

/**
 * The provider's coding rows, newest first by `releasedAt` (undated rows last,
 * in catalogue order), as `<provider>/<id>` refs.
 */
function codingRowsNewestFirst(provider: string): { ref: string; name: string }[] {
  const rows = curatedRowsForProvider(provider);
  return curatedModelsForRole("coding")
    .filter((ref) => ref.startsWith(`${provider}/`))
    .map((ref, order) => {
      const row = rows.find((candidate) => `${provider}/${candidate.id}` === ref);
      return { ref, name: row?.name ?? ref, releasedAt: row?.releasedAt ?? "", order };
    })
    .toSorted((a, b) => (a.releasedAt === b.releasedAt ? a.order - b.order : a.releasedAt < b.releasedAt ? 1 : -1));
}

/**
 * "Update the CLI for <row name>." when the agent advertises an id the
 * catalogue has superseded on the requested model's provider, so the CLI is
 * older than the catalogue; nothing otherwise. The name is the requested row's.
 */
function updateHint(ref: string, advertised: readonly string[]): string {
  const provider = curatedProviderOf(ref);
  if (!provider) {
    return "";
  }
  const id = ref.slice(provider.length + 1);
  const row = curatedRowsForProvider(provider).find((candidate) => candidate.id === id);
  if (!row || !advertised.some((offered) => curatedSuccessor(provider, offered) !== undefined)) {
    return "";
  }
  return ` Update the CLI for ${row.name}.`;
}

/**
 * Choose the model to send a harness from what its ACP agent advertises.
 *
 * - The agent states no list: the request goes as it is (the behaviour before
 *   the check existed).
 * - The agent offers the requested model: it is used.
 * - A pin the agent lacks: nothing is sent, so the agent keeps its own default.
 *   An operator's explicit choice is never swapped for another catalogue row.
 * - A catalogue default the agent lacks: the newest catalogue coding row on the
 *   same provider that the agent offers, else the agent's own default.
 *
 * Every outcome but the first two carries a one-line notice naming what was
 * asked for and what was used.
 */
export function chooseHarnessModel(params: {
  harness: string;
  request: HarnessModelRequest;
  /** The ids the agent advertises for the session; absent or empty when it states none. */
  advertised?: readonly string[];
  /** The agent's current model, when it states one. */
  agentDefault?: string;
}): HarnessModelChoice {
  const requested = harnessModelIdFor(params.harness, params.request.ref);
  const advertised = (params.advertised ?? []).map((id) => id.trim()).filter(Boolean);
  if (advertised.length === 0) {
    return { model: requested, requested, outcome: "unchecked" };
  }
  const offered = new Set(advertised);
  if (offered.has(requested)) {
    return { model: requested, requested, outcome: "requested" };
  }
  const lacks = `This ${params.harness} CLI doesn't offer ${requested}${params.request.source === "pin" ? ", the model pinned for it" : ""}`;
  const hint = updateHint(params.request.ref, advertised);
  if (params.request.source === "catalogue") {
    const provider = curatedProviderOf(params.request.ref);
    const newest = provider
      ? codingRowsNewestFirst(provider)
          .map((row) => harnessModelIdFor(params.harness, row.ref))
          .find((id) => id !== requested && offered.has(id))
      : undefined;
    if (newest) {
      return { model: newest, requested, outcome: "newest", notice: `${lacks}; used ${newest}.${hint}` };
    }
  }
  const agentDefault = params.agentDefault?.trim();
  const used = agentDefault ? `its own default, ${agentDefault}` : "its own default";
  return { requested, outcome: "agent-default", notice: `${lacks}; used ${used}.${hint}` };
}

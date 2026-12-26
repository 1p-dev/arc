import type { AcpAgentSource } from "../acp/runtime/types.js";
import {
  HARNESS_IDS,
  HARNESSES,
  type HarnessDefinition,
  harnessDefinitionOf,
  harnessOwnModelOf,
} from "../canon/harnesses/index.js";
import {
  curatedModelsForRole,
  curatedProviderAccount,
  curatedRowsForProvider,
  curatedSuccessor,
  harnessModelIdFor,
  isCuratedProvider,
} from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveCanonicalCliHarness } from "./claude-cli-provision.js";
import { displayHarnessModelRef, isReportedModelName } from "./harness-chat-model/model-ref.js";
import { harnessRoutingScope } from "./harness-scope.js";
import { modelKey, type ThinkLevel } from "./model-selection.js";
import { readChatRowJudge } from "./routing/chat-row-routability.js";
import { resolveRoute } from "./routing/router.js";

const log = createSubsystemLogger("agents/harness-model");

/**
 * The harnesses with a provider of their own (`claude`, `codex`, `kimi`, `gemini`), from their definitions
 * (`canon/harnesses/`). Whether that account draws on a plan or bills per token is the catalogue's answer
 * (harnessRunsOnPlan), never a list kept here. Kimi Code's is Kimi Code's membership (`kimi`), whose accounts are all
 * on a plan. OpenCode is on no provider of its own: it runs on whatever model and accounts the operator gives it (a
 * `harness:<name>` rule and the harness's own list).
 */
export function knownHarnesses(): string[] {
  return HARNESS_IDS.filter((id) => HARNESSES[id].provider);
}

/** The provider a known harness's own models come from; undefined for a harness only an operator's rule routes. */
export function harnessProviderOf(harness: string): string | undefined {
  return harnessDefinitionOf(harness)?.provider;
}

/**
 * True when a harness's turns draw on a plan rather than bill per token: its provider's
 * account is a plan for every account (`account.plan: "always"`), or a sign-in is a plan
 * (`"oauth"`) and the harness runs on Player One's canonical sign-in (the credential bridge
 * projects it). A plan harness gets a silent catalogue default; a per-token one does NOT
 * (no silent spend) unless an operator routes it. Read from the catalogue in hand.
 */
export function harnessRunsOnPlan(harness: string): boolean {
  const provider = harnessProviderOf(harness);
  const plan = provider ? curatedProviderAccount(provider)?.plan : undefined;
  return plan === "always" || (plan === "oauth" && resolveCanonicalCliHarness(harness) !== undefined);
}

/**
 * Resolve, from the MODEL ROUTER + CURATED CATALOGUE (never a hardcoded id), the model a
 * coding harness should run on. The harness CLIs bypass Player One's model router for their own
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
export function resolveHarnessModel(harness: string, opts?: { cfg?: PlayerOneConfig }): string | undefined {
  return resolveHarnessRoute(harness, opts)?.model;
}

/**
 * The model a coding harness should run on, and where it came from: `rule` is
 * the operator's `harness:<name>` route (a pin), `catalogue` Player One's own default
 * for the harness.
 */
export interface HarnessRoute {
  model: string;
  source: "rule" | "catalogue";
  thinking?: ThinkLevel;
  /** Optional `@profileId` payer-affinity pin from the operator's `harness:<name>` rule. */
  profileId?: string;
}

/**
 * The model AND the thinking level a coding harness should run at. The level
 * is the one written on the chain entry that names the model in the operator's
 * `harness:<name>` rule (`provider/model[level]`, canon/chain-entry.ts); a
 * catalogue default carries no level, and the harness then keeps its own
 * default effort. Same precedence and same best-effort contract as
 * `resolveHarnessModel`, which is this function's model half.
 */
export function resolveHarnessRoute(harness: string, opts?: { cfg?: PlayerOneConfig }): HarnessRoute | undefined {
  try {
    // 1. Operator route on the text-keyed harness scope. Works for ANY harness — the
    //    known ones AND any acpx harness with no provider of its own (opencode, pi, …): an
    //    operator just routes `scope=harness:<name>`. A bare {scope} context only
    //    matches an explicit scope rule (no agent/surface/session predicates set), and
    //    `harness:<name>` is intentionally not a known role, so it never triggers the
    //    generic coding capability fallback (which would be cross-provider).
    const route = resolveRoute({ cfg: opts?.cfg, context: { scope: harnessRoutingScope(harness) } });
    if (route.source === "rule" && route.primary) {
      // route.primary is the rule's first model (a ModelRef); route.fallbacks holds
      // ONLY the rest of the chain (chain.raw.slice(1)), so a single-model rule has
      // an empty fallbacks — read primary, not fallbacks[0].
      const key = modelKey(route.primary.provider, route.primary.model);
      const thinking = route.thinking?.[key];
      return {
        model: key,
        source: "rule",
        ...(thinking ? { thinking } : {}),
        ...(route.primaryProfileId ? { profileId: route.primaryProfileId } : {}),
      };
    }
    // 2. Catalogue auto-default — only for KNOWN harnesses, where we know the provider
    //    AND whether it's plan-billed. An unknown/future harness with no operator route
    //    falls through here to keep its own baked default (no guessing its provider).
    const recommended = harnessCatalogueModels(harness)[0];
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

/**
 * The thinking level written on the chain entry naming `ref` (`provider/model`) in the operator's `harness:<name>`
 * rule, for any entry in the chain (primary or fallback). Best-effort: never throws.
 */
export function resolveHarnessRuleThinking(
  harness: string,
  ref: string,
  opts?: { cfg?: PlayerOneConfig },
): ThinkLevel | undefined {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash >= ref.length - 1) {
    return undefined;
  }
  try {
    const route = resolveRoute({ cfg: opts?.cfg, context: { scope: harnessRoutingScope(harness) } });
    if (route.source !== "rule" || !route.thinking) {
      return undefined;
    }
    const key = modelKey(ref.slice(0, slash), ref.slice(slash + 1));
    return route.thinking[key];
  } catch {
    return undefined;
  }
}

/**
 * Arc's own models for a harness with no rule of the operator's: its family's coding rows, flagship first, that the one
 * rule lets run by themselves for chat (their account not kept out, or the model allowed; the model not blocked), as
 * `<provider>/<id>` refs. Empty for a harness with no family (OpenCode), and for one whose family bills per token: a
 * per-token harness gets no silent default, and must be routed by the operator to opt into the spend. The first is the
 * harness's catalogue default (`resolveHarnessRoute`); the whole list is its built-in routing profile while it has no
 * rule (`agents/routing/profiles.ts`). Throws when the stores cannot be read.
 */
export function harnessCatalogueModels(harness: string): string[] {
  const provider = harnessProviderOf(harness);
  if (!provider) {
    return [];
  }
  if (!harnessRunsOnPlan(harness)) {
    log.info("harness model: no silent default for per-token harness (route to opt in)", { harness, provider });
    return [];
  }
  const routable = routableHarnessRef();
  return curatedModelsForRole("coding").filter((ref) => ref.startsWith(`${provider}/`) && routable(ref));
}

/**
 * Whether the one rule lets a `<provider>/<id>` catalogue ref run by itself
 * for chat (routing/chat-row-routability.ts), read once for one decision.
 */
export function routableHarnessRef(): (ref: string) => boolean {
  const judge = readChatRowJudge();
  return (ref) => {
    const slash = ref.indexOf("/");
    return slash > 0 && judge({ provider: ref.slice(0, slash), model: ref.slice(slash + 1) }).routable;
  };
}

// ── Picking from what the agent advertises ───────────────────────────────────
// A harness CLI only runs the models its own build knows. Player One's catalogue can
// be ahead of an operator's CLI (or behind it), so the id Player One asks for is
// checked against the list the ACP agent advertises for the session before it
// is sent (old tracker #852). Nothing here keeps an id list: the candidates are
// the catalogue's rows, translated through harnessModelIdFor, and the agent's
// own list.

/** The model a harness is asked for, and whose choice it was. */
export interface HarnessModelRequest {
  /** A `<provider>/<id>` ref, or an id in the harness's own namespace. */
  ref: string;
  /**
   * `pin`: the operator named it (a `harness:<name>` rule, or a model picked
   * for the session). `agent-default`: the agent's own default model, which the
   * session started with. `catalogue`: Player One's default for the harness.
   */
  source: "pin" | "agent-default" | "catalogue";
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
 * True when the agent is older than the catalogue: it offers an id the
 * catalogue has superseded on the requested model's provider.
 */
function agentIsBehindCatalogue(ref: string, advertised: readonly string[]): boolean {
  const provider = curatedProviderOf(ref);
  return provider !== undefined && advertised.some((offered) => curatedSuccessor(provider, offered) !== undefined);
}

/** The requested model's catalogue name, when the request names a current row. */
function requestedRowName(ref: string): string | undefined {
  const provider = curatedProviderOf(ref);
  if (!provider) {
    return undefined;
  }
  const id = ref.slice(provider.length + 1);
  return curatedRowsForProvider(provider).find((candidate) => candidate.id === id)?.name;
}

/**
 * Why a model that was sent is not the one in use: the harness `refused` it, or
 * it could not be set (`not-set`: no model control, or the request failed).
 */
export type HarnessModelFailure = "refused" | "not-set";

/** The definition of a harness on its own sign-in, whose models are its account's, not its CLI's. */
function ownSignInDefinition(harness: string): HarnessDefinition | undefined {
  const definition = harnessDefinitionOf(harness);
  return definition?.models.own ? definition : undefined;
}

/**
 * The notice's first half: who lacks the model, named by what the operator can
 * change (old tracker #852). An adapter Player One runs for itself is Player One's, so it
 * "doesn't offer ... yet" when it is behind the catalogue, and the operator is
 * never told to update a CLI for it. A CLI on PATH is the operator's own. With
 * no source, the agent is named and nothing is blamed. A harness on its own
 * sign-in offers what its account does, on whichever computer it runs.
 */
function whoLacks(params: {
  harness: string;
  requested: string;
  source: HarnessModelRequest["source"];
  agentSource?: AcpAgentSource;
  behind: boolean;
  failure?: HarnessModelFailure;
}): string {
  const whose =
    params.source === "pin"
      ? ", the model pinned for it"
      : params.source === "agent-default"
        ? ", this agent's default model"
        : "";
  const lacks = (who: string, yet = "") => {
    switch (params.failure) {
      case "refused":
        return `${who} refused ${params.requested}${whose}`;
      case "not-set":
        return `${who} couldn't be set to ${params.requested}${whose}`;
      default:
        return `${who} doesn't offer ${params.requested}${yet}${whose}`;
    }
  };
  const own = ownSignInDefinition(params.harness);
  if (own) {
    return lacks(params.failure ? own.displayName : `${own.displayName}'s signed-in account`);
  }
  switch (params.agentSource?.kind) {
    case "bundled":
      return lacks(
        `Arc's bundled ${params.harness} adapter (${params.agentSource.package})`,
        params.behind ? " yet" : "",
      );
    case "path":
      return lacks(`The ${params.agentSource.command} CLI on this machine`);
    default:
      return lacks(`The ${params.harness} agent`);
  }
}

/** " Update your <cli> CLI for <row name>.": only for a CLI on PATH that is behind the catalogue. */
function updateAdvice(params: { ref: string; agentSource?: AcpAgentSource; behind: boolean }): string {
  if (params.agentSource?.kind !== "path" || !params.behind) {
    return "";
  }
  const name = requestedRowName(params.ref);
  return name ? ` Update your ${params.agentSource.command} CLI for ${name}.` : "";
}

/**
 * Choose the model to send a harness from what its ACP agent advertises.
 *
 * - The agent states no list: the request goes as it is (the behaviour before
 *   the check existed).
 * - The agent offers the requested model: it is used.
 * - A pin, or the agent's own default model, that the harness lacks: nothing is
 *   sent, so the harness keeps its own default. A model someone chose is never
 *   swapped for another catalogue row.
 * - A catalogue default the agent lacks: the newest catalogue coding row on the
 *   same provider that the agent offers and that the one rule lets run by
 *   itself (`routable`; it is an automatic choice too), else the agent's own
 *   default.
 * - A model that was sent and not taken (`failure`): the harness is on its own
 *   default already, and only the notice is chosen.
 *
 * Every outcome but the first two carries a one-line notice naming what was
 * asked for and what was used, worded by how the agent is launched
 * (`agentSource`).
 */
export function chooseHarnessModel(params: {
  harness: string;
  request: HarnessModelRequest;
  /** The ids the agent advertises for the session; absent or empty when it states none. */
  advertised?: readonly string[];
  /** The agent's current model, when it states one. */
  agentDefault?: string;
  /** How the backend launches the agent, for the notice's wording; absent when it cannot say. */
  agentSource?: AcpAgentSource;
  /** Set once the model was sent and not taken; `advertised` and `agentDefault` are then what the agent states now. */
  failure?: HarnessModelFailure;
  /** Whether a `<provider>/<id>` row may run by itself for chat. Absent: read from the stores when needed. */
  routable?: (ref: string) => boolean;
  /** The harness's id for the requested ref; `harnessModelIdFor` by default, the session's own behind the endpoint. */
  modelIdFor?: (ref: string) => string;
}): HarnessModelChoice {
  const ref =
    displayHarnessModelRef(params.request.ref) ?? (params.request.ref.trim().startsWith("@") ? "" : params.request.ref);
  const requested = (params.modelIdFor ?? ((id: string) => harnessModelIdFor(params.harness, id)))(ref);
  const advertised = (params.advertised ?? []).map((id) => id.trim()).filter(Boolean);
  const offered = new Set(advertised);
  const agentDefault = params.agentDefault?.trim();
  if (!params.failure) {
    if (advertised.length === 0) {
      return { model: requested, requested, outcome: "unchecked" };
    }
    if (offered.has(requested)) {
      return { model: requested, requested, outcome: "requested" };
    }
  }
  // It runs the model it was asked for already, perhaps under another provider's name: nothing to say. Only where no
  // other model would be sent, so this never changes which one runs.
  const sendsNoOther = params.failure !== undefined || params.request.source !== "catalogue";
  if (sendsNoOther && agentDefault && agentDefault.slice(agentDefault.lastIndexOf("/") + 1) === requested) {
    return { requested, outcome: "requested" };
  }
  const own = ownSignInDefinition(params.harness);
  const shown = (id: string) => (own ? harnessOwnModelOf(own, id)?.name : undefined) ?? id;
  const behind = agentIsBehindCatalogue(ref, advertised);
  const lacks = whoLacks({
    harness: params.harness,
    requested: own ? (requestedRowName(ref) ?? shown(requested)) : requested,
    source: params.request.source,
    agentSource: params.agentSource,
    behind,
    // A model missing from the list it states is said as that, however the harness turned it down.
    ...(params.failure && (advertised.length === 0 || offered.has(requested)) ? { failure: params.failure } : {}),
  });
  // Updating the CLI adds no model to a harness's own account.
  const hint = own ? "" : updateAdvice({ ref, agentSource: params.agentSource, behind });
  if (params.request.source === "catalogue" && !params.failure) {
    const provider = curatedProviderOf(ref);
    const routable = params.routable ?? (provider ? routableHarnessRef() : () => false);
    const newest = provider
      ? codingRowsNewestFirst(provider)
          .filter((row) => routable(row.ref))
          .map((row) => harnessModelIdFor(params.harness, row.ref))
          .find((id) => id !== requested && offered.has(id))
      : undefined;
    if (newest) {
      return { model: newest, requested, outcome: "newest", notice: `${lacks}; used ${newest}.${hint}` };
    }
  }
  // The chat keeps this line: the harness's own words are named only when they have a model name's shape.
  const used =
    agentDefault && isReportedModelName(agentDefault) ? `its own default, ${shown(agentDefault)}` : "its own default";
  return { requested, outcome: "agent-default", notice: `${lacks}; used ${used}.${hint}` };
}

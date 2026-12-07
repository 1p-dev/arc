import type { EnrichedRouterModel, RouterModelUpstream } from "../router-provider.types.js";
import type { RouterIdentityHint } from "./mapping.js";

/**
 * Upstream channels behind a CLIProxyAPI-style router that publish model ids of their own.
 *
 * CLIProxyAPI lists each model id once, with `owned_by` naming the company or,
 * for Antigravity, the channel. Antigravity serves Claude, Gemini and GPT-OSS
 * under ids such as `claude-opus-5-5-high` or `gemini-4-neon-xhigh`. Those dash
 * suffixes are part of Antigravity's own id, not effort pins: each id takes a
 * dynamic effort ladder up to its suffix, and runs on the Antigravity account
 * pool rather than the maker's. (CLIProxyAPI's only pinned-effort form is
 * `model(level)`.)
 *
 * A bare id is never read as Antigravity's on `owned_by` alone: an id that two
 * pools serve (`claude-opus-5-5` on both the Claude and Antigravity accounts) is
 * listed once with whichever pool registered last as its owner.
 */

export const ANTIGRAVITY_UPSTREAM: RouterModelUpstream = { kind: "antigravity", label: "Antigravity" };

const EFFORT_SUFFIX_RE = /^(?<base>.+?)-(?<effort>minimal|low|medium|high|xhigh|max)$/i;
const VARIANT_SUFFIX_RE = /^(?<base>.+?)-(?<variant>tiered|thinking)$/i;

export const ROUTER_CHANNEL_MAKER_BY_PREFIX: ReadonlyArray<readonly [prefix: string, maker: string]> = [
  ["claude-", "anthropic"],
  ["gemini-", "google"],
  ["gpt-oss-", "openai"],
];

/** Non-effort variant qualifiers that stay on the display name (`Gemini 3.8 Flash (Tiered)`). */
const NON_EFFORT_VARIANT_NAMES: Readonly<Record<string, string>> = {
  tiered: "Tiered",
};

export type RouterChannelReading = {
  upstream: RouterModelUpstream;
  /** The id without its channel/effort suffix (`claude-opus-5-5` for `claude-opus-5-5-high`). */
  baseId: string;
  /** Which maker row the id stands for, when its prefix names a maker. */
  identityHint?: RouterIdentityHint;
  /** The level the id's ladder stops at (`-low`, `-medium`, `-high`, `-xhigh`). */
  effortCeiling?: NonNullable<EnrichedRouterModel["effortCeiling"]>;
  /** A non-effort variant shown after the maker's name (`Tiered`). */
  variantName?: string;
  /** True when the id names a distinct non-effort variant (`-tiered` or `-thinking`). */
  isVariant?: boolean;
  /** The channel cannot switch thinking off for this id (Antigravity's Gemini ids take no zero budget). */
  withoutOff?: boolean;
};

/** What an id's channel suffix says, for Antigravity's own ids; undefined for every other id. */
export function readRouterUpstreamChannel(raw: { id: string; ownedBy?: string }): RouterChannelReading | undefined {
  if (raw.ownedBy?.trim().toLowerCase() !== ANTIGRAVITY_UPSTREAM.kind) {
    return undefined;
  }
  let base = raw.id.trim();
  let effortCeiling: NonNullable<EnrichedRouterModel["effortCeiling"]> | undefined;
  let variantKey: string | undefined;

  const effortMatch = EFFORT_SUFFIX_RE.exec(base);
  if (effortMatch?.groups?.base && effortMatch.groups.effort) {
    base = effortMatch.groups.base;
    effortCeiling = effortMatch.groups.effort.toLowerCase() as NonNullable<EnrichedRouterModel["effortCeiling"]>;
  }
  const variantMatch = VARIANT_SUFFIX_RE.exec(base);
  if (variantMatch?.groups?.base && variantMatch.groups.variant) {
    base = variantMatch.groups.base;
    variantKey = variantMatch.groups.variant.toLowerCase();
  }
  if (!effortCeiling && !variantKey) {
    return undefined;
  }
  const lowerBase = base.toLowerCase();
  const maker = ROUTER_CHANNEL_MAKER_BY_PREFIX.find(([prefix]) => lowerBase.startsWith(prefix))?.[1];
  const variantName = variantKey ? NON_EFFORT_VARIANT_NAMES[variantKey] : undefined;
  return {
    upstream: ANTIGRAVITY_UPSTREAM,
    baseId: base,
    ...(maker ? { identityHint: { baseId: base, makerProvider: maker } } : {}),
    ...(effortCeiling ? { effortCeiling } : {}),
    ...(variantName ? { variantName } : {}),
    ...(variantKey ? { isVariant: true } : {}),
    ...(maker === "google" ? { withoutOff: true } : {}),
  };
}


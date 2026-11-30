import type {
  EnrichedRouterModel,
  RouterIdentityHint,
  RouterModelUpstream,
} from "player-one/plugin-sdk/router-provider";

/**
 * Upstream channels behind CLIProxyAPI that publish model ids of their own.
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

const ANTIGRAVITY: RouterModelUpstream = { kind: "antigravity", label: "Antigravity" };

const CHANNEL_SUFFIX_RE = /^(?<base>.+?)-(?<suffix>high|xhigh|medium|tiered|thinking)$/i;

const MAKER_BY_PREFIX: ReadonlyArray<readonly [prefix: string, maker: string]> = [
  ["claude-", "anthropic"],
  ["gemini-", "google"],
  ["gpt-oss-", "openai"],
];

/** Suffixes that top a dynamic ladder; the rest name a variant of their own. */
const CEILING_SUFFIXES: Readonly<Record<string, NonNullable<EnrichedRouterModel["effortCeiling"]>>> = {
  high: "high",
  xhigh: "xhigh",
};

const VARIANT_NAMES: Readonly<Record<string, string>> = {
  medium: "Medium",
  tiered: "Tiered",
  thinking: "Thinking",
};

export type CliProxyChannelReading = {
  upstream: RouterModelUpstream;
  /** Which maker row the id stands for, when its prefix names a maker. */
  identityHint?: RouterIdentityHint;
  /** The level the id's ladder stops at (`-high`, `-xhigh`). */
  effortCeiling?: NonNullable<EnrichedRouterModel["effortCeiling"]>;
  /** A variant shown after the maker's name, so it never reads as a copy (`Tiered`). */
  variantName?: string;
  /** The channel cannot switch thinking off for this id (Antigravity's Gemini ids take no zero budget). */
  withoutOff?: boolean;
};

/** What an id's channel suffix says, for Antigravity's own ids; undefined for every other id. */
export function readCliProxyUpstreamChannel(raw: { id: string; ownedBy?: string }): CliProxyChannelReading | undefined {
  if (raw.ownedBy?.trim().toLowerCase() !== ANTIGRAVITY.kind) {
    return undefined;
  }
  const match = CHANNEL_SUFFIX_RE.exec(raw.id.trim());
  const base = match?.groups?.base;
  const suffix = match?.groups?.suffix?.toLowerCase();
  if (!base || !suffix) {
    return undefined;
  }
  const lowerBase = base.toLowerCase();
  const maker = MAKER_BY_PREFIX.find(([prefix]) => lowerBase.startsWith(prefix))?.[1];
  const effortCeiling = CEILING_SUFFIXES[suffix];
  const variantName = VARIANT_NAMES[suffix];
  return {
    upstream: ANTIGRAVITY,
    ...(maker ? { identityHint: { baseId: base, makerProvider: maker } } : {}),
    ...(effortCeiling ? { effortCeiling } : {}),
    ...(variantName ? { variantName } : {}),
    ...(maker === "google" ? { withoutOff: true } : {}),
  };
}

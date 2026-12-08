/**
 * `player-one/plugin-sdk/player-one-plans`: where the platform's AI plans come
 * from (A-1201-11, Player One AI).
 *
 * Arc itself never asks the platform. The Player One Cloud operator package
 * (`1p-dev/arc-platform`, `extensions/player-one-cloud/index.mjs`) registers a
 * plan source with its own Admin client and the instance identity; Arc's
 * gateway calls `check()` once when the install is claimed (its first platform sign-in) and after that only
 * when someone asks (the Add an account card, the providers tool). With no
 * source registered (a self-hosted install) Arc makes no call, writes nothing
 * and shows nothing at boot.
 *
 * The registry is process-global (`Symbol.for`), because the plugin loader can
 * evaluate `src` twice, once per module graph, and the operator package and the
 * gateway must meet in one registry.
 */
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export {
  isApprovedPlayerOneWireUrl,
  normalizePlayerOneApprovedRootUrl,
  normalizePlayerOneApprovedWireUrl,
  PLAYER_ONE_APPROVED_PROXY_HOSTS,
  PLAYER_ONE_APPROVED_PROXY_ORIGINS,
  PLAYER_ONE_DEFAULT_PROXY_HOST,
  PLAYER_ONE_PROVIDER_BASE_URL,
  resolvePlayerOneApprovedSubscriptionUrl,
} from "../agents/providers/player-one-proxy-hosts.js";

/** The real model behind a plan, as the platform names it. Arc shows it as Player One AI only. */
export type PlayerOnePlanModel = {
  /** A catalogue reference (`<maker>/<model>`) or the provider's own id. */
  ref: string;
  wire?: "anthropic-messages" | "openai-responses" | "openai-completions" | "google-generative-ai";
  contextWindow?: number;
  maxOutput?: number;
  input?: Array<"text" | "image">;
  reasoning?: boolean;
  effortLevels?: string[];
  /** The plan's fixed effort, one of `effortLevels`. */
  effort?: string;
};

/** Whether a Player One AI plan is the free trial or a paid plan. Unknown values count as absent. */
export type PlayerOnePlanTier = "free-trial" | "paid";

export type PlayerOnePlan = {
  id: string;
  /** Shown on the card and in the account name ("Player One · <name>"). */
  name: string;
  /** Optional plan tier (`"free-trial"` or `"paid"`). Omitted or unknown values default to free-trial wording. */
  tier?: PlayerOnePlanTier;
  /** The model's shown name (default "Player One AI"). */
  displayName?: string;
  status?: "active" | "exhausted" | "suspended";
  /** Default `https://providers.1p.dev`. */
  baseUrl?: string;
  /** The CLIProxyAPI client key. Stored only in the Vault item; never logged or shown. */
  key?: string;
  /** A fingerprint of the key, for logs. */
  keyId?: string;
  model?: PlayerOnePlanModel;
  /** Server tools the plan includes (`[]` for a trial). */
  tools?: string[];
  warnAtPercent?: number;
  buyUrl?: string;
  connectUrl?: string;
};

export type PlayerOnePlanCheck =
  | { status: "ok"; plans: PlayerOnePlan[] }
  | { status: "none"; plansUrl?: string }
  | { status: "unreachable" };

export type PlayerOnePlanEvent = { type: "own-account-connected"; planIds: string[]; at: number };

export type PlayerOnePlanSource = {
  /** Who registered it, for logs (`player-one-cloud`). */
  id: string;
  check: () => Promise<PlayerOnePlanCheck>;
  notify?: (event: PlayerOnePlanEvent) => Promise<void>;
};

type PlanSourceState = { source: PlayerOnePlanSource | undefined };

const PLAN_SOURCE_STATE = Symbol.for("player-one.playerOnePlanSourceState");

const state = resolveGlobalSingleton<PlanSourceState>(PLAN_SOURCE_STATE, () => ({ source: undefined }));

/**
 * Register the install's plan source. There is one: a second registration while one is held is refused (it
 * throws), so no plugin can quietly replace the platform's source. Returns the function that unregisters it.
 */
export function registerPlayerOnePlanSource(source: PlayerOnePlanSource): () => void {
  if (!source || typeof source.check !== "function" || typeof source.id !== "string" || !source.id.trim()) {
    throw new Error("registerPlayerOnePlanSource needs { id, check }");
  }
  if (state.source && state.source !== source) {
    throw new Error(`a Player One plan source is already registered (${state.source.id})`);
  }
  state.source = source;
  return () => {
    if (state.source === source) {
      state.source = undefined;
    }
  };
}

/** The registered plan source, or undefined on an install that has none (self-hosted). */
export function getPlayerOnePlanSource(): PlayerOnePlanSource | undefined {
  return state.source;
}

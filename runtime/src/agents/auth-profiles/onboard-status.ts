/**
 * `onboard.status`'s projection: what this install has been onboarded with.
 *
 * Reads the auth-profile stores across every agent dir, the provider rows in
 * `providers.db`, the legacy provider env vars and the config's own provider
 * blocks, and folds them into the one `OnboardStatus` the UI and the `models`
 * and `whoami` tools render. It is a READ: nothing here writes.
 *
 * Moved out of `plugin/src/onboard-auth.ts` in plugin-migration chunk 11, unit
 * 1. The closure is 19 declarations, and every one of the five helpers it uses
 * was SHARED with the code that stays behind -- `loadAuthStore` alone had four
 * other call sites -- so they come across whole and `onboard-auth.ts` reaches
 * them back through the `player-one/plugin-sdk/player-one-onboard-status` seam until the
 * rest of that file follows.
 *
 * The `onboard.status` RPC did NOT move with it. Its handler also calls
 * `backfillAccountProfiles`, which reaches the provider account-fetch surface
 * (the anthropic and xai HTTP calls, the codex JWT decode) -- that is unit 3,
 * and the handler moves in the same commit as the code it calls rather than
 * dragging it here (coordinator ruling, 2026-08-30).
 */

import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import type { AccountKind } from "../../canon/account-kind.js";
import { authProfileDeclinedPlan, authProfileOnPlan } from "../../canon/account-plan.js";
import type { AgentUseState } from "../../canon/agent-use.js";
import { isProviderSwitchedOff, resolveOperatorDisabledProviderIds } from "../../canon/availability.js";
import type { BillingPhrase } from "../../canon/billing-phrase.js";
import { PLAYER_ONE_CONFIG_FILENAME } from "../../canon/config-path.js";
import { ownSignInHarnessOfProvider } from "../../canon/harnesses/index.js";
import {
  MACHINE_SIGN_IN_METADATA,
  machineSignInHarnessOfProvider,
  type MachineSignInStatus,
} from "../../canon/machine-sign-in.js";
import type { OwnerBillingView } from "../../canon/owner-billing.js";
import {
  isSamePath,
  resolvePlayerOneCanonicalAuthDir,
  resolvePlayerOneConfigPath as getConfigPath,
  resolvePlayerOneStateDir as getStateDir,
} from "../../canon/paths.js";
import { PLAYER_ONE_PLAN_PROVIDER_ID } from "../../canon/player-one-plans.js";
import type { ProviderAccount, ProviderLinks } from "../../catalog/catalogue-format.js";
import type { ProviderOfferKind } from "../../catalog/provider-offers.js";
import { getRuntimeConfigSnapshot, loadConfig, readConfigSourceForProjection } from "../../config/io.js";
import { isPlainRouterPathSegment, readRouterPanelMeta } from "../../gateway/router-panel/config.js";
import { isPlatformCredentialEnvironmentKey } from "../../vault/platform-credential-env.js";
import { resolveHostCloudCredential } from "../host-cloud-credentials.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { isUserAddressProvider } from "../providers/known-providers.js";
import { getRouterAccountProfile } from "../providers/router-account-profile-cache.js";
import { getRouterDerivedAccounts, isRouterDerivedProfile } from "../providers/router-management-view.js";
import type { RouterDerivedAccount } from "../providers/router-provider.types.js";
import { evaluateStoredCredentialEligibility } from "./credential-state.js";
import { parseMachineSignInCredential } from "./machine-sign-in-credential.js";
import type { LastSignInAttempt } from "./oauth-connect-last-attempt.js";
import { accountOwnerBillingView } from "./owner-billing-read.js";
import {
  accountKindOfStoredProfile,
  billingPhraseOfStoredProfile,
  chatRoutabilityOfProfile,
  isPlaceStepOpen,
} from "./routability.js";
import { loadAuthProfileStoreForAgent } from "./store.js";
import { isAuthSingleStore } from "./symlinks.js";
import type {
  AuthProfileCredential as CoreAuthProfileCredential,
  AuthProfileStore as CoreAuthProfileStore,
} from "./types.js";

/**
 * The row's place, verdict and reason for chat, how the account bills, and whether the last step of adding it is
 * still open (its uses that can bill are held off). A place for every other kind is `providers.usedFor`'s answer.
 * The store here is the loose projection of the real one.
 */
/** The row facts of a stored sign-in held on a computer, or undefined when the entry is not a well-formed one. */
function machineSignInRowOf(entry: Record<string, unknown>): MachineSignInRow | undefined {
  const account = parseMachineSignInCredential(entry);
  if (!account) {
    return undefined;
  }
  const facts = account.metadata ?? {};
  const computerName = facts[MACHINE_SIGN_IN_METADATA.computerName];
  const plan = facts[MACHINE_SIGN_IN_METADATA.plan];
  const onlyHarness = ownSignInHarnessOfProvider(account.provider) ?? machineSignInHarnessOfProvider(account.provider);
  return {
    nodeId: account.nodeId,
    status: account.status,
    statusAt: account.statusAt,
    ...(computerName ? { computerName } : {}),
    ...(account.email ? { email: account.email } : {}),
    ...(account.email && facts[MACHINE_SIGN_IN_METADATA.emailTold] === "1" ? { emailUnchecked: true as const } : {}),
    ...(plan ? { plan } : {}),
    ...(onlyHarness ? { onlyHarness } : {}),
  };
}

function routabilityFields(
  store: AuthProfileStore,
  profileId: string,
): Pick<
  ProviderInfo,
  "place" | "routable" | "notRoutableReason" | "billing" | "accountKind" | "placeStepOpen" | "ownerBilling"
> {
  const core = store as unknown as CoreAuthProfileStore;
  const answer = chatRoutabilityOfProfile({ store: core, profileId });
  if (!answer) {
    return {};
  }
  const accountKind = accountKindOfStoredProfile(core, profileId);
  const ownerBilling = accountOwnerBillingView(core, profileId);
  return {
    ...(answer.place ? { place: answer.place } : {}),
    routable: answer.routable,
    ...(answer.reason ? { notRoutableReason: answer.reason } : {}),
    billing: billingPhraseOfStoredProfile(core, profileId),
    // The account's own kind, from its credential and its provider's catalogue facts: the tag the pages draw.
    ...(accountKind ? { accountKind } : {}),
    ...(isPlaceStepOpen(core, profileId) ? { placeStepOpen: true as const } : {}),
    ...(ownerBilling ? { ownerBilling } : {}),
  };
}

/** The plugin reached this through the seam's zero-arg alias; keep the shape. */
const getCanonicalAuthDir = (): string => resolvePlayerOneCanonicalAuthDir();

// node:sqlite is loaded via createRequire (not a static import) so esbuild
// leaves it as a runtime require rather than trying to bundle a built-in --
// the read of providers.db below is read-only.
const nodeRequire = createRequire(import.meta.url);

const AUTH_PROFILE_FILENAME = "auth-profiles.json";
const AUTH_STORE_VERSION = 1;

/**
 * Parsed account identity attached to an OAuth provider profile.
 *
 * Collected server-side at sign-in (and re-collected on token refresh) from
 * each provider's own profile surface -- never reconstructed in the browser,
 * and crucially never carrying the access token. Stored alongside the
 * credential in auth-profiles.json (keyed by the same profileId) so it is
 * removed in lock-step when the provider is removed.
 *
 * The shape is normalised across providers; the *collection* differs per
 * provider (Anthropic has an undocumented profile endpoint, ChatGPT encodes
 * identity in the OAuth id_token JWT), which is why each has its own collector.
 */
export type AccountProfile = {
  /** Provider the identity belongs to, e.g. "anthropic" or "openai-codex". */
  provider: string;
  /** OAuth profiles carry a real per-user identity; api_key ones do not. */
  profileSource: "oauth" | "api_key";
  email?: string;
  name?: string;
  /** Normalised plan key, e.g. "free" | "pro" | "max" | "plus" | "team". */
  plan?: string;
  /** Human label for the plan, e.g. "Pro", "Max", "Plus". */
  planLabel?: string;
  /** Organisation / workspace name where the provider exposes one. */
  orgName?: string;
  /** Provider rate-limit tier where exposed (Anthropic). */
  rateTier?: string;
  /** Stable provider-side account id (Anthropic uuid / ChatGPT workspace id). */
  accountId?: string;
  /** Provider-side user id, where OAuth exposes one (ChatGPT). */
  userId?: string;
  /** Provider-side account-membership id, where OAuth exposes one (ChatGPT). */
  accountUserId?: string;
  /** When the profile was last fetched (epoch ms). */
  fetchedAt: number;
  /**
   * Public expiry of the OAuth credential used for this fetch. Vault-backed
   * profiles expose expiry without exposing token material, so status can spot
   * rotations cheaply and resolve the secret only when a refresh is needed.
   */
  credentialExpiresAt?: number;
  /**
   * Fingerprint (truncated sha256) of the access token this identity was
   * parsed from. Legacy inline credentials compare it directly; vault-backed
   * credentials use `credentialExpiresAt` as their cheap public rotation marker.
   * Metadata writes still bind to the exact resolved token under the store lock.
   */
  tokenFingerprint?: string;
  /**
   * Raw, provider-specific profile fields (non-sensitive -- never tokens) kept
   * verbatim so the UI can surface or reinterpret them without a runtime change.
   * Shape differs per provider; the normalised fields above cover the common
   * display path, `details` is the escape hatch for everything else.
   */
  details?: Record<string, unknown>;
};

export type AuthProfileStore = {
  version: number;
  profiles: Record<string, unknown>;
  order?: Record<string, string[]>;
  lastGood?: Record<string, string>;
  usageStats?: Record<string, unknown>;
  /** Operator removals, keyed by profileId. The runtime's external CLI sync
   *  consults this so a removed credential is not resurrected from the host
   *  CLI's login; a reconnect or a different CLI account clears the entry. */
  externalCliRemoved?: Record<string, { accountId?: string; email?: string; removedAt: number }>;
  /** Parsed account identities, keyed by profileId (e.g. "anthropic:default"). */
  accounts?: Record<string, AccountProfile>;
  /** Durable operator disable per profile (canon availability, ruling 19);
   *  `until` absent = permanent until re-enabled. Written by the runtime's
   *  providers.setAccountDisabled / clearAccountDisabled pair. */
  operatorDisabled?: Record<string, { setAt: number; until?: number; note?: string }>;
  /** Where the operator placed each account they placed (routable model lists plan). */
  accountPlace?: Record<string, "routable" | "not_routable">;
  /** An account's places for every kind but chat, and whether the last step of adding it is open. */
  accountKindPlaces?: Record<string, { places?: Record<string, "routable" | "not_routable">; stepOpenAt?: number }>;
};

/**
 * Resolve the default agent dir from the state dir.
 * Standard layout: <stateDir>/agents/default/agent
 */
function resolveDefaultAgentDir(stateDir: string): string {
  return path.join(stateDir, "agents", "default", "agent");
}

/**
 * Find all runtime config files across known directories.
 *
 * The config may live in stateDir (legacy/bare-metal) or ~/.1p/
 * (Docker/K8s). Returns deduplicated paths to existing files only.
 */
export function findConfigFiles(stateDir: string, env?: NodeJS.ProcessEnv): string[] {
  const searchDirs = new Set<string>();
  searchDirs.add(stateDir);
  searchDirs.add(getStateDir(env));

  const found: string[] = [];
  for (const dir of searchDirs) {
    const p = path.join(dir, PLAYER_ONE_CONFIG_FILENAME);
    if (fs.existsSync(p)) {
      found.push(p);
    }
  }
  return found;
}

/**
 * List all agent dirs where auth-profiles.json should be written.
 *
 * The runtime resolves auth store paths using `agentDir` from the config
 * (without an `/agent` suffix), while pi-ai uses `<agentDir>/agent`.
 * We must write to BOTH locations so the gateway's runtime snapshot and
 * pi-ai's on-demand reads both see the same data.
 */
export function listAgentDirs(stateDir: string, env?: NodeJS.ProcessEnv): string[] {
  const dirs = new Set<string>();

  // Always include the default agent dir (pi-ai convention: with /agent)
  dirs.add(resolveDefaultAgentDir(stateDir));

  const addAgentsFromList = (list: unknown): void => {
    if (!Array.isArray(list)) {
      return;
    }
    for (const rawAgent of list) {
      if (!rawAgent || typeof rawAgent !== "object") {
        continue;
      }
      const agent = rawAgent as { agentDir?: unknown; id?: unknown };
      const agentDir = typeof agent.agentDir === "string" && agent.agentDir ? agent.agentDir : undefined;
      const agentId = typeof agent.id === "string" && agent.id ? agent.id : undefined;
      if (agentDir) {
        // Config-specified dir (runtime reads auth-profiles.json here)
        dirs.add(agentDir);
      }
      // Also include the pi-ai convention: <agentDir>/agent or <root>/agents/<id>/agent
      const piDir = agentDir
        ? path.join(agentDir, "agent")
        : agentId
          ? path.join(stateDir, "agents", agentId, "agent")
          : null;
      if (piDir) {
        dirs.add(piDir);
      }
    }
  };

  // Prefer the in-memory runtime snapshot / cached config for the active stateDir instead of re-reading every agent config file per request.
  const isDefaultStateDir = !env && isSamePath(stateDir, getStateDir());
  if (isDefaultStateDir) {
    try {
      const config = getRuntimeConfigSnapshot() ?? loadConfig();
      addAgentsFromList(config.agents?.list);
    } catch {
      // Config unreadable -- fall back to filesystem scan
    }
  } else {
    // Read config to find the agentDir the runtime actually uses per agent.
    for (const configPath of findConfigFiles(stateDir, env)) {
      try {
        const config = readConfigSourceForProjection(configPath);
        const agentsSection =
          config.agents && typeof config.agents === "object" ? (config.agents as { list?: unknown }) : undefined;
        addAgentsFromList(agentsSection?.list);
      } catch {
        // Config unreadable -- fall back to filesystem scan
      }
    }
  }

  // Filesystem scan as fallback (catches agents not yet in config)
  const agentsRoot = path.join(stateDir, "agents");
  try {
    const entries = fs.readdirSync(agentsRoot, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory() && !e.isSymbolicLink()) {
        continue;
      }
      dirs.add(path.join(agentsRoot, e.name, "agent"));
    }
  } catch {
    // agentsRoot doesn't exist yet
  }

  return [...dirs];
}

export function loadAuthStore(agentDir: string): AuthProfileStore {
  const filePath = path.join(agentDir, AUTH_PROFILE_FILENAME);
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.profiles) {
      return parsed as AuthProfileStore;
    }
  } catch {
    // File doesn't exist or is invalid -- start fresh.
  }
  return { version: AUTH_STORE_VERSION, profiles: {} };
}

/** Well-known LLM provider env vars the runtime recognises. Covers every legacy
 *  env-path built-in (anthropic, openai, openrouter, google[GEMINI+GOOGLE], xai)
 *  so each can surface a one-click MIGRATE to the modern store, and Bedrock's
 *  API key, which no Bedrock request reads from the environment either
 *  (operator, 2026-11-13; agents/aws-credentials.ts). */
const LLM_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "XAI_API_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
];

export type ProviderInfo = {
  /** Unique identifier, e.g. "anthropic:default" or "env:OPENAI_API_KEY". */
  id: string;
  /** Provider name, e.g. "anthropic", "openai-codex", "openrouter". */
  provider: string;
  /** Where the credential comes from. */
  source: "profile" | "env" | "config";
  /** Credential type (profiles, and "api_key" on config rows). */
  type?: string;
  /** config rows only: the entry holds no key (a keyless local endpoint such
   *  as Ollama), so its "api_key" type names the connection, not a key the
   *  operator pays through. Present only then. */
  keyless?: true;
  /** Masked key/token preview, e.g. "sk-ant-...3f2a". */
  preview?: string;
  /** Parsed account identity for OAuth profiles (email, plan, org). */
  account?: AccountProfile;
  /** Operator-defined name for this provider account. */
  customName?: string;
  /** Standing operator disable for this account (canon availability, ruling
   *  19). `until` null = permanent ("until you re-enable"), else epoch ms.
   *  Expiry is read-side: a stale timed entry may still appear here briefly;
   *  the row should treat `until <= now` as not disabled. */
  disabled?: { until: number | null; setAt: number; note?: string };
  /**
   * Whether Player One may pick this account by itself for chat (canon/account-
   * routability.ts): `place` is where the operator put it, when they did;
   * `routable` the verdict; `notRoutableReason` why not, at the account's level.
   */
  place?: "routable" | "not_routable";
  routable?: boolean;
  notRoutableReason?: "placed_not_routable";
  /** How this account bills, in one of the five phrases (canon `billing-phrase.ts`). */
  billing?: BillingPhrase;
  /** The account's kind ("api", "subscription" or "included", canon `account-kind.ts`), when the rule has an answer. */
  accountKind?: AccountKind;
  /** The last step of adding this account is still open: its uses that can bill are held off until it confirms them. */
  placeStepOpen?: true;
  /** The operator switched this row's PROVIDER off (providers store
   *  `enabled: false`; #488). Provider-level intent, broader than the
   *  per-account `disabled` above: enforced at route compile and run-primary
   *  admission alike, so a true here means no model of this provider can be
   *  picked, pinned or auto-selected. Always present; computed runtime-side
   *  through the canon derivation with alias normalisation, so consumers never
   *  re-derive it. */
  providerSwitchedOff: boolean;
  /** Canonical provider id for dispatch + the providers store (e.g.
   *  GEMINI_API_KEY -> "google"). Set on env-source rows so a migrated
   *  auth-profile lines up with what dispatch actually consults. */
  canonicalProvider?: string;
  /** env rows only: where the key lives. "config" = 1p.json env.vars
   *  (config-removable, migrates hot); "process" = baked container/systemd env
   *  (migratable to the store, but the env var itself is not config-removable). */
  envSource?: "config" | "process";
  /** env rows only: true when this legacy env credential can be migrated to the
   *  store -- a real env value is present AND no auth-profile for the canonical
   *  provider exists yet (false once already migrated). */
  migratable?: boolean;
  /** profile rows only: the operator marked this account as on a plan when
   *  connecting it (canon/account-plan.ts). Present only when on. On a
   *  provider whose accounts are on a plan unless declined, the gateway also
   *  sets it for an account never answered. */
  accountPlan?: true;
  /** profile rows only: the operator unticked "this account is on a plan"
   *  (a stored "off"). Present only then. */
  accountPlanDeclined?: true;
  /** The account notes and switches of the catalogue provider this row belongs
   *  to (terms note, billing note, whether an account can be on a plan).
   *  Attached by the gateway's onboard.status handler, which resolves the
   *  row's provider id, so a consumer never re-derives it; absent when the
   *  provider's catalogue file declares none. */
  catalogueAccount?: ProviderAccount;
  /** How the catalogue provider this row belongs to bills (its `billing`, or
   *  what its account block implies), attached by the same handler for every
   *  provider the catalogue has a file for; absent for one it has none for.
   *  With `catalogueAccount` and this row's own credential it decides the
   *  account's kind, "API", "Subscription" or "Included". */
  catalogueBilling?: { perToken: boolean; plan: boolean };
  /** The catalogue provider is the platform's own, provided with Player One (its
   *  file's `included`). Present only then. */
  catalogueIncluded?: true;
  /** The page links of the catalogue provider this row belongs to (status,
   *  pricing, terms and the rest; never the models endpoint), attached by the
   *  same handler; absent when the provider's catalogue file declares none. */
  catalogueLinks?: Omit<ProviderLinks, "modelsEndpoint">;
  /** The kinds of model the catalogue provider this row belongs to offers
   *  (catalog/provider-offers.ts), attached by the same handler, so the card
   *  lists them; absent when its file offers none or there is no file. */
  catalogueKinds?: ProviderOfferKind[];
  /** This account's last sign-in attempt, when it failed or never finished
   *  within the last day and nothing has signed the account in since. Read
   *  from the durable trail by the gateway's onboard.status handler, so the
   *  card can say so after the sign-in window that showed the error is gone. */
  lastSignIn?: LastSignInAttempt;
  /**
   * profile rows of a sign-in held on a computer only (`type: "machine"`, canon `machine-sign-in.ts`): the facts its
   * row shows. It holds no secret, so it has no preview; it never routes and never bills, so `routable` is false and
   * `billing` is in your plan.
   */
  machineSignIn?: MachineSignInRow;
  /**
   * The account's "Let my agents use it" switch (canon `agent-use.ts`), on a sign-in some coding harness's list holds:
   * added by `onboard.status` (`gateway/server-methods/onboard-agent-use.ts`), absent on every other row.
   */
  agentUse?: AgentUseState;
  /**
   * Operator-set billing configuration on a router or custom connection (A-1129-01, canon `owner-billing.ts`).
   * Present only when the account supports owner-set billing.
   */
  ownerBilling?: OwnerBillingView;
  /**
   * A provider whose connect card takes a user-set router address (CLIProxyAPI) has no address on its providers.db
   * row, so nothing can reach the router. Present only then.
   */
  needsAddress?: true;
  /** The router address of such a provider, as scheme, host and path only (`displayableRouterAddress`). */
  baseUrl?: string;
  /**
   * Such a router has its management key linked (`meta.routerPanel`), so changing its address unlinks that key instead
   * of sending it to the new host: the address card says so before it saves. Present only then; never the key or its
   * Vault id.
   */
  routerKeyLinked?: true;
  /**
   * Static usage kind declared by the provider's manifest (`providerUsage[id].usageKind`), attached by `onboard.status`
   * so the header can keep a placeholder tile before `usage.status` answers.
   */
  usageKind?: "router-accounts" | "cpa-key-billing";
  /** Display label for that usage tile (`resolveUsageProviderLabel`), attached beside `usageKind`. */
  usageLabel?: string;
  /**
   * The account is a CLIProxyAPI router's, by its provider id or, for a named instance (`cliproxy-2`), its stored
   * type: Accounts shows the router's own controls (`routers.panel.status`) in its window.
   */
  routerType?: "cliproxy";
  /**
   * Cached upstream families behind a linked router (same `router-upstreams` source the model picker uses, without
   * account labels or secrets), so per-family router tiles keep placeholders before `usage.status` answers.
   */
  routerUpstreams?: Array<{
    id: string;
    company: string;
    kind: "subscription" | "api" | "included" | "unknown";
    label: string;
    plan?: string;
  }>;
  /**
   * The account is derived from one account behind a router (`cliproxy:a1`, full-integration S3/S6): the router's own
   * label for it (an email, operator-only surfaces), its type and plan, and whether the router has switched it off.
   * Only the prefix when the router's latest read doesn't list it. Such an account is removed in the router, not here.
   */
  routerAccount?: {
    prefix: string;
    /** The router's own handle for the account (CLIProxyAPI's `auth_index`), as `usage.status` keys its accounts. */
    ref?: string;
    type?: string;
    label?: string;
    plan?: string;
    disabledInRouter?: true;
    /** The router still lists this account with zero models right now; nothing routes to it until models return. */
    notServing?: true;
    /** The router reports the account's sign-in failed and needs re-auth in the router's own panel. */
    signInFailed?: true;
    /** The router reports the account is blocked on quota. */
    quotaBlocked?: true;
    /** The router reports the account is unavailable. */
    unavailable?: true;
    /** When the router will try the account again (epoch ms). */
    retryAt?: number;
    /** The router connection's own account it comes from (`metadata.routerDerivedFrom`). */
    from: string;
  };
};

/** What the Accounts row of a sign-in held on a computer shows. */
export type MachineSignInRow = {
  /** The Sidekick node that holds the sign-in. */
  nodeId: string;
  /** The computer's name at the last read, when known. */
  computerName?: string;
  /** The account's address, when the person told it. */
  email?: string;
  /** The address is what the person told, which nothing checked. Present only then. */
  emailUnchecked?: true;
  status: MachineSignInStatus;
  /** When `status` was last set (ms since epoch). */
  statusAt: number;
  /** The plan worked out from the limits the last read showed ("Pro or Ultra"), when known. */
  plan?: string;
  /** The one harness that uses it (`antigravity`): it serves nothing else in Arc. */
  onlyHarness?: string;
  /**
   * The whole account is at its Google limit until then (ms since epoch): every bucket group was out at the last read.
   * Shown on the row, since provider health skips these accounts. Never moved onto another computer's account.
   */
  restingUntil?: number;
};

export type OnboardStatus = {
  /** True if at least one LLM connection exists (an auth profile, or a keyless
   *  local endpoint). An environment key is never one: it is listed as an env
   *  row, ready to import, and calls no provider until it is (plan
   *  one-provider-connection, phase 7). */
  hasCredentials: boolean;
  /** Which connections were found. */
  sources: string[];
  /** Structured info about each configured provider. */
  providers: ProviderInfo[];
  /** Per-provider account (auth-profile) failover order: provider id -> ordered
   *  profile ids. The same order resolveAuthProfileOrder + the model-fallback
   *  engine use, so the UI can show accounts in -- and persist -- fallback order. */
  accountOrder?: Record<string, string[]>;
  /** Per-provider LAST-GOOD account: provider id -> the profile id that most
   *  recently served a request successfully (store.lastGood, written by the
   *  engine after each run). This is the closest signal to "which account is
   *  live": it is the account that actually answered last for that provider,
   *  so whoami/providers_info use it to name + mark the current account instead
   *  of guessing the first-listed one. Provider-scoped (not per-session), so on
   *  a busy instance it reflects the latest run across sessions for that brand. */
  lastGood?: Record<string, string>;
};

/** Mask a key/token for display: show first 6 + last 4 chars. */
function formatKeyPreview(value: string): string {
  if (value.length <= 12) {
    return "***";
  }
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

/** Map env var name to a provider name for display. */
const ENV_VAR_PROVIDER: Record<string, string> = {
  ANTHROPIC_API_KEY: "anthropic",
  OPENAI_API_KEY: "openai",
  OPENROUTER_API_KEY: "openrouter",
  GEMINI_API_KEY: "gemini",
  GOOGLE_API_KEY: "google",
  XAI_API_KEY: "xai",
  AWS_BEARER_TOKEN_BEDROCK: "amazon-bedrock",
};

/** Map env var name to the CANONICAL provider id used by dispatch + the
 *  providers store (KNOWN_PROVIDERS). GEMINI_API_KEY resolves to "google" (not
 *  "gemini") so a migrated auth-profile is the one dispatch consults. */
export const ENV_VAR_CANONICAL_PROVIDER: Record<string, string> = {
  ANTHROPIC_API_KEY: "anthropic",
  OPENAI_API_KEY: "openai",
  OPENROUTER_API_KEY: "openrouter",
  GEMINI_API_KEY: "google",
  GOOGLE_API_KEY: "google",
  XAI_API_KEY: "xai",
  AWS_BEARER_TOKEN_BEDROCK: "amazon-bedrock",
};

/** One providers.db row as onboard.status reads it: connection facts only, never a credential. */
type StoreProviderRow = {
  id: string;
  type: string;
  baseUrl?: string;
  discovery: boolean;
  enabled: boolean;
  meta?: Record<string, unknown>;
};

/**
 * A stored router address as the Accounts page may show it: scheme, host, port and path, with any user info, query
 * and fragment dropped, and every path segment that is not a plain word or version shown as
 * `***` (`isPlainRouterPathSegment`), so nothing that rides in a URL besides the address (a key in a path, `;token=`) reaches the page. Undefined
 * when the stored value is not an http(s) URL.
 */
export function displayableRouterAddress(baseUrl: string): string | undefined {
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return undefined;
    }
    const segments = url.pathname
      .split("/")
      .filter((segment) => segment.length > 0)
      .map((segment) => (isPlainRouterPathSegment(segment) ? segment : "***"));
    const pathname = segments.length > 0 ? `/${segments.join("/")}` : "";
    return `${url.protocol}//${url.host}${pathname}`;
  } catch {
    return undefined;
  }
}

/**
 * The address facts of each provider whose connect card takes a user-set router address (`isUserAddressProvider`,
 * CLIProxyAPI today), by provider id: `needsAddress` when its row holds none, so no request can reach the router, and
 * `baseUrl` (host and path only) when it holds one. Every other provider gets nothing here.
 */
function readRouterAddressFacts(rows: readonly StoreProviderRow[]): ReadonlyMap<string, RouterAddressFacts> {
  const facts = new Map<string, RouterAddressFacts>();
  for (const row of rows) {
    const id = row.id.trim().toLowerCase();
    // A named router instance (old F8: `cliproxy-2`, type `cliproxy`) is a router by its stored type.
    const namedRouter = row.type.trim().toLowerCase() === "cliproxy";
    if (!isUserAddressProvider(id)) {
      // Its address facts (Needs address, Change) stay with the connect card's own provider; the window still gets
      // the router's controls.
      if (namedRouter) {
        facts.set(id, { routerType: "cliproxy" });
      }
      continue;
    }
    const shown = row.baseUrl ? displayableRouterAddress(row.baseUrl) : undefined;
    const linked = readRouterPanelMeta(row.meta)?.managementKeyVaultItemId ? { routerKeyLinked: true as const } : {};
    facts.set(id, {
      ...(id === "cliproxy" || namedRouter ? { routerType: "cliproxy" as const } : {}),
      ...(row.baseUrl ? (shown ? { baseUrl: shown } : {}) : { needsAddress: true as const }),
      ...linked,
    });
  }
  return facts;
}

type RouterAddressFacts = {
  routerType?: "cliproxy";
  needsAddress?: true;
  baseUrl?: string;
  routerKeyLinked?: true;
};

/**
 * Enabled provider ids held in the providers store (`<state>/providers.db`).
 *
 * Model-system v2 moved provider CONNECTION out of `models.providers` and into
 * this store. On a tenant the retired connection scrub cleaned, or a provider
 * connected through the RPC (which writes the store only), the connection does
 * not appear in the config at all, yet the runtime still serves it via the
 * runtime overlay
 * (runtime config/io.ts `applyProvidersOverlay`). onboard.status reads the raw
 * config, so without folding the store in, a scrubbed-but-runnable provider
 * (e.g. a keyless-local ollama) reads as "no credentials" and onboarding is
 * wrongly re-triggered on a fully configured tenant (issue #94).
 *
 * Read-only, connection-only (the store never holds credentials), enabled rows
 * only -- mirrors the overlay. Fail-open: any error (no db, no table, locked)
 * yields an empty set, so onboarding falls back to the config/profile/env view.
 */
function readStoreProviderRows(stateDir: string): StoreProviderRow[] {
  try {
    const sqlite = nodeRequire("node:sqlite") as typeof import("node:sqlite");
    const db = new sqlite.DatabaseSync(path.join(stateDir, "providers.db"), { readOnly: true });
    try {
      const rows = db
        .prepare(`SELECT id, type, base_url, discovery, enabled, meta_json FROM providers`)
        .all() as Array<{
        id: string;
        type: string | null;
        base_url: string | null;
        discovery: number | null;
        enabled: number;
        meta_json: string | null;
      }>;
      return rows.map((r) => {
        const meta = parseRowMeta(r.meta_json);
        return {
          id: r.id,
          type: r.type ?? "",
          ...(typeof r.base_url === "string" && r.base_url.trim() ? { baseUrl: r.base_url.trim() } : {}),
          discovery: (r.discovery ?? 0) !== 0,
          enabled: r.enabled !== 0,
          ...(meta ? { meta } : {}),
        };
      });
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

/** A row's `meta_json` as an object, or nothing when it is absent or not a JSON object. */
function parseRowMeta(raw: string | null): Record<string, unknown> | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function enabledStoreProviderIds(rows: readonly StoreProviderRow[]): string[] {
  return rows.filter((row) => row.enabled).map((row) => row.id);
}

/**
 * The operator-off provider set (#488), through the canon derivation with the
 * runtime's alias-aware normaliser -- computed ONCE here so every row's
 * `providerSwitchedOff` agrees with what route compile and run-primary
 * admission enforce. Fail-open like the rows read: no store, no disables.
 */
function operatorDisabledProviders(rows: readonly StoreProviderRow[]): ReadonlySet<string> {
  return resolveOperatorDisabledProviderIds(rows, normalizeProviderIdForAuth);
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]", "[::ffff:7f00:1]", "[::ffff:127.0.0.1]"]);

function isLoopbackUrl(value: unknown): boolean {
  if (typeof value !== "string" || !value.trim()) {
    return false;
  }
  try {
    return LOOPBACK_HOSTS.has(new URL(value.trim()).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Whether a models.providers entry runs with no key, by the keyless sources
 * chat's dispatch accepts (model-auth.ts), read here without loading it:
 * Ollama (its local models are found without an entry's key), Bedrock on the
 * host's AWS chain, Vertex on the host's Google credentials, and a custom
 * endpoint on this machine with an API and models of its own and no other
 * auth mode, which dispatch gives its local marker.
 */
function runsWithoutKey(id: string, entry: Record<string, unknown>): boolean {
  const provider = normalizeProviderIdForAuth(id);
  if (provider === "ollama" || provider === "amazon-bedrock" || entry.auth === "aws-sdk") {
    return true;
  }
  if (resolveHostCloudCredential(provider)) {
    return true;
  }
  return (
    (entry.auth === undefined || entry.auth === "api-key") &&
    isLoopbackUrl(entry.baseUrl) &&
    typeof entry.api === "string" &&
    entry.api.trim().length > 0 &&
    Array.isArray(entry.models) &&
    entry.models.length > 0
  );
}

/**
 * Check whether the runtime has any LLM credentials configured.
 * Looks at three sources:
 * 1. auth-profiles.json across all agent dirs (tokens, OAuth, API keys)
 * 2. Well-known LLM env vars in the current process environment
 * 3. models.providers in the runtime config + the providers store (the v2
 *    connection home; see enabledStoreProviderIds) -- operator-configured
 *    providers, whether they still live in the config or have been scrubbed
 *    into the store.
 */
export function checkOnboardStatus(stateDir: string): OnboardStatus {
  const sources: string[] = [];
  const providers: ProviderInfo[] = [];
  const seenProfileIds = new Set<string>();
  // Accounts derived from the accounts behind a router (full-integration S3), by profile id, as stored.
  const derivedProfiles: Record<string, unknown> = {};
  // Every stored profile, as the router's list is read against them: a derived account's marker names its connection.
  const storedProfiles: Record<string, unknown> = {};
  // Per-provider account failover order (store.order), merged across agent dirs
  // (first store with an entry wins; single-store has just one). Returned so the
  // UI can render + persist accounts in the same order the fallback engine uses.
  const accountOrder: Record<string, string[]> = {};
  // Per-provider last-good account (store.lastGood), merged across agent dirs the
  // same way as accountOrder (first store with an entry wins). This is the account
  // that actually served the most recent successful request for the provider.
  const lastGood: Record<string, string> = {};
  // The provider arm of operator intent (#488), derived ONCE for every row.
  // providers.db is read once: the provider switch, the router address facts and the store-only connections below.
  const storeRows = readStoreProviderRows(stateDir);
  const disabledProviders = operatorDisabledProviders(storeRows);

  // 1. Check every provider auth profile. auth-profiles is the model-provider
  // credential store, so a hard-coded provider allowlist goes stale whenever a
  // bundled or operator-installed provider is added.

  // Resolve auth dirs the SAME way the runtime's centralized handler does
  // (runtime resolveAuthStorePath): under single-store (the system default)
  // every agent resolves the ONE canonical store; otherwise read the per-agent
  // state-dir copies. This mirrors handleOnboardAuthRemove below and is
  // environment-correct without reconstructing assumptions: on k8s the canonical
  // is HOME-relative and is the only authoritative copy (the state-dir paths are
  // just symlink bridges), while on bare-metal the state-dir default usually IS
  // the canonical. Reading only the state-dir paths missed the credential on a
  // single-store tenant whose per-agent symlink bridge was absent, wrongly
  // forcing onboarding (old tracker #103).
  const agentDirs = isAuthSingleStore() ? [getCanonicalAuthDir()] : listAgentDirs(stateDir);
  for (const agentDir of agentDirs) {
    // RULING 1 (operator, 2026-08-30): the runtime's onboard handlers read
    // through the runtime loader in `canonical-no-external-sync` mode. That
    // mode is what makes this safe -- the DEFAULT mode syncs external CLI
    // credentials, and a status READ must not write. Loads are disk-read-only
    // either way (`persistOnMutation` is a flag a later LOCKED mutation acts
    // on, and the cache write is in-memory), so what the mode buys is that no
    // CLI row appears in a read that never asked for one.
    //
    // The raw reader it replaces had no validation and no reconcile -- the
    // duplicated authority the canon audit lists as D. It stays exported for
    // the WRITERS still in onboard-auth.ts, which are units 2-6 and not this
    // ruling's business.
    const store = loadAuthProfileStoreForAgent(agentDir, {
      mode: "canonical-no-external-sync",
    }) as AuthProfileStore;
    for (const [prov, ids] of Object.entries(store.order ?? {})) {
      if (accountOrder[prov] || !Array.isArray(ids)) {
        continue;
      }
      const seen = new Set<string>();
      const liveIds = ids.filter((profileId) => {
        if (typeof profileId !== "string" || !profileId) {
          return false;
        }
        if (seen.has(profileId)) {
          return false;
        }
        if (!store.profiles[profileId]) {
          return false;
        }
        seen.add(profileId);
        return true;
      });
      if (liveIds.length > 0) {
        accountOrder[prov] = liveIds;
      }
    }
    for (const [prov, profileId] of Object.entries(store.lastGood ?? {})) {
      if (lastGood[prov] || typeof profileId !== "string" || !profileId) {
        continue;
      }
      if (store.profiles[profileId]) {
        lastGood[prov] = profileId;
      }
    }
    for (const [profileId, cred] of Object.entries(store.profiles)) {
      if (seenProfileIds.has(profileId)) {
        continue;
      }
      const c = cred as Record<string, unknown>;
      if (!c || typeof c !== "object") {
        continue;
      }
      storedProfiles[profileId] = c;
      if (isRouterDerivedProfile(store.profiles, profileId)) {
        derivedProfiles[profileId] = c;
      }
      const provider = typeof c.provider === "string" ? c.provider.trim().toLowerCase() : "";
      if (!provider) {
        continue;
      }
      if (c.type === "machine") {
        const parsedRow = machineSignInRowOf(c);
        if (!parsedRow) {
          continue;
        }
        const restingUntil = (store.usageStats?.[profileId] as { usageCooldownUntil?: unknown } | undefined)
          ?.usageCooldownUntil;
        const row: MachineSignInRow =
          typeof restingUntil === "number" && restingUntil > Date.now() ? { ...parsedRow, restingUntil } : parsedRow;
        seenProfileIds.add(profileId);
        sources.push(`profile:${profileId}`);
        const operatorDisable = store.operatorDisabled?.[profileId];
        providers.push({
          id: profileId,
          provider,
          providerSwitchedOff: isProviderSwitchedOff(provider, disabledProviders, normalizeProviderIdForAuth),
          source: "profile",
          type: "machine",
          disabled: operatorDisable
            ? {
                until: operatorDisable.until ?? null,
                setAt: operatorDisable.setAt,
                ...(operatorDisable.note ? { note: operatorDisable.note } : {}),
              }
            : undefined,
          routable: false,
          billing: "in_your_plan",
          accountKind: "subscription",
          machineSignIn: row,
        });
        continue;
      }
      if (c.type !== "api_key" && c.type !== "token" && c.type !== "oauth") {
        continue;
      }

      // Auth profiles may hold plaintext legacy material or a native vault
      // reference. Use the runtime's same eligibility rule as dispatch so a
      // migrated credential remains visible without reading its secret.
      const eligibility = evaluateStoredCredentialEligibility({
        credential: c as CoreAuthProfileCredential,
      });
      if (!eligibility.eligible) {
        continue;
      }

      // Infrastructure-managed profiles authenticate dedicated runtime
      // services such as Groq transcription. They are not operator-connected
      // chat providers and must not satisfy or appear in provider onboarding.
      const metadata =
        c.metadata && typeof c.metadata === "object" ? (c.metadata as Record<string, unknown>) : undefined;
      if (typeof metadata?.vaultManaged === "string" && metadata.vaultManaged.startsWith("managed-infrastructure-")) {
        continue;
      }

      let preview: string | undefined;
      if (c.type === "api_key") {
        preview = typeof c.key === "string" && c.key.trim() ? formatKeyPreview(c.key) : "Vault key";
      } else if (c.type === "token") {
        preview = typeof c.token === "string" && c.token.trim() ? formatKeyPreview(c.token) : "Vault token";
      } else {
        preview = "OAuth token";
      }

      seenProfileIds.add(profileId);
      sources.push(`profile:${profileId}`);
      const operatorDisable = store.operatorDisabled?.[profileId];
      providers.push({
        id: profileId,
        provider,
        providerSwitchedOff: isProviderSwitchedOff(provider, disabledProviders, normalizeProviderIdForAuth),
        source: "profile",
        type: c.type,
        preview,
        account: store.accounts?.[profileId],
        customName:
          typeof metadata?.displayName === "string" && metadata.displayName.trim()
            ? metadata.displayName.trim()
            : undefined,
        ...(authProfileOnPlan({ metadata }) ? { accountPlan: true as const } : {}),
        ...(authProfileDeclinedPlan({ metadata }) ? { accountPlanDeclined: true as const } : {}),
        disabled: operatorDisable
          ? {
              until: operatorDisable.until ?? null,
              setAt: operatorDisable.setAt,
              ...(operatorDisable.note ? { note: operatorDisable.note } : {}),
            }
          : undefined,
        ...routabilityFields(store, profileId),
      });
    }
  }

  // Read the runtime config ONCE here: env.vars (for the env-source split in
  // step 2) and models.providers (step 3). A missing/unreadable config leaves
  // both empty -- credentials may still come from profiles, env, or the store.
  let configEnvVars: Record<string, unknown> = {};
  let configProviders: Record<string, unknown> = {};
  try {
    const cfg = JSON.parse(fs.readFileSync(getConfigPath(), "utf-8")) as {
      env?: { vars?: Record<string, unknown> };
      models?: { providers?: Record<string, unknown> };
    };
    configEnvVars = cfg.env?.vars ?? {};
    configProviders = cfg.models?.providers ?? {};
  } catch {
    // No readable config.
  }

  // Canonical providers already backed by an auth-profile (step 1). An env var
  // for one of these is already migrated, so it must NOT offer MIGRATE again.
  const providersWithProfile = new Set(providers.filter((p) => p.source === "profile").map((p) => p.provider));

  // 2. Check well-known env vars -- the LEGACY credential path. Each present
  //    value is classified so the UI can offer a one-click MIGRATE to the store:
  //    envSource = "config" (key is in 1p.json env.vars -> removable, hot)
  //    vs "process" (baked into the container/systemd env -> migratable to the
  //    store, but the var itself cannot be removed from config). migratable is
  //    false once an auth-profile for the canonical provider already exists.
  //    Only a present VALUE emits a row, so a keyless curated catalogue id never
  //    looks like a migratable env credential. A platform credential
  //    (GOOGLE_API_KEY, Fold's embedding key) is never the operator's account:
  //    it gets no row, so it is not listed, previewed, offered for MIGRATE or
  //    counted as a credential.
  for (const envVar of LLM_ENV_VARS) {
    const value = process.env[envVar]?.trim();
    if (!value || isPlatformCredentialEnvironmentKey(envVar)) {
      continue;
    }
    const canonical = ENV_VAR_CANONICAL_PROVIDER[envVar] ?? envVar.toLowerCase();
    // Listed, never counted: an environment key calls no provider (operator,
    // 2026-11-12), so a first boot with only one shows the onboarding gate,
    // whose Providers list offers it for one-click import.
    providers.push({
      id: `env:${envVar}`,
      provider: ENV_VAR_PROVIDER[envVar] ?? envVar.toLowerCase(),
      providerSwitchedOff: isProviderSwitchedOff(canonical, disabledProviders, normalizeProviderIdForAuth),
      canonicalProvider: canonical,
      source: "env",
      preview: formatKeyPreview(value),
      envSource: Object.prototype.hasOwnProperty.call(configEnvVars, envVar) ? "config" : "process",
      migratable: !providersWithProfile.has(canonical),
    });
  }

  // 3. Check config-level model providers (models.providers in 1p.json).
  // An entry carries an endpoint, never a key (an inline key is retired, plan
  // one-provider-connection, phase 7): a keyed endpoint is counted through its
  // connection in step 1, and an entry counts here only when it runs with no
  // key (a local server, Ollama, Bedrock on the host's AWS chain).
  // configProviders was read above (alongside env.vars) so step 2 and step 3
  // share a single config read.

  // Fold the providers store in (model-system v2 connection home): a connection
  // that lives only in providers.db -- seeded and then scrubbed out of
  // 1p.json before the scrub was retired, or written straight to the store
  // by providers.connect -- does not show in `configProviders`, yet the runtime still
  // serves it via the runtime overlay. Config wins -- only add ids the config
  // lacks -- mirroring applyProvidersOverlay. The store carries connection only
  // (never a credential), so each overlaid entry is keyless and the curated-
  // keyless skip below still applies: a scrubbed keyless ollama counts (it is
  // non-curated and genuinely runnable), a keyless curated catalogue id does not.
  const storeOnlyProviderIds = new Set<string>();
  for (const id of enabledStoreProviderIds(storeRows)) {
    if (!Object.prototype.hasOwnProperty.call(configProviders, id)) {
      configProviders[id] = {};
      storeOnlyProviderIds.add(id);
    }
  }

  const seenProviders = new Set(providers.map((p) => p.provider));
  // inject-curated-models writes models.providers.{anthropic,openai,openai-codex}
  // (its PROVIDER_SPECS) with NO apiKey, purely so the curated default models
  // stay dispatchable. Such a keyless entry is a CATALOGUE entry, not a usable
  // credential on its own: it can only run if a matching auth profile / env var
  // exists -- which sources #1 and #2 count, and when present seenProviders
  // skips this entry below. A keyless curated entry with NO matching auth must
  // NOT count, else a fresh install reports hasCredentials=true and the
  // onboarding gate is wrongly suppressed (the user lands in a chat that can't
  // run). We skip ONLY those curated ids -- operator-configured providers (own
  // apiKey/ref) and keyless LOCAL providers (e.g. ollama, which is genuinely
  // runnable without auth) still count, so we never hide a working setup.
  const curatedProviderIds = new Set(["anthropic", "openai", "openai-codex"]);
  for (const [id, entry] of Object.entries(configProviders)) {
    if (!entry || typeof entry !== "object" || seenProviders.has(id)) {
      continue;
    }
    // An inline key in the config is retired and never used (plan
    // one-provider-connection, phase 7; config/retired-provider-keys.ts), so a
    // config entry is a keyless endpoint: it counts only when it is not one of
    // the curated catalogue ids above, and, when it came from 1p.json, only when
    // it runs without a key (a local server, Ollama, the host's AWS chain). A
    // remote endpoint whose inline key was removed has no connection: it does
    // not suppress the onboarding gate, and the re-add notice names it.
    // Player One Provider keeps a providers.db row solely to hold `meta.planCheck`
    // (`removedPlanIds`, `plans`, `okRevision`) even after every plan account is
    // removed, and never runs keyless. Skip it here so an unkeyed marker row does
    // not appear as a ghost account or suppress onboarding.
    if (curatedProviderIds.has(id) || normalizeProviderIdForAuth(id) === PLAYER_ONE_PLAN_PROVIDER_ID) {
      continue;
    }
    if (!storeOnlyProviderIds.has(id) && !runsWithoutKey(id, entry as Record<string, unknown>)) {
      continue;
    }
    sources.push(`config:${id}`);
    providers.push({
      id: `${id}:config`,
      provider: id,
      providerSwitchedOff: isProviderSwitchedOff(id, disabledProviders, normalizeProviderIdForAuth),
      source: "config",
      type: "api_key",
      keyless: true as const,
      preview: "configured",
    });
  }

  // A router saved without its address reads "Needs address" on Accounts rather than looking connected, and one
  // with an address shows it (host and path) in its window. Derived accounts behind the router are ordinary accounts
  // and never carry the router's own address, management-key state, or router panel controls.
  const addressFacts = readRouterAddressFacts(storeRows);
  for (const row of providers) {
    const isDerived = row.source === "profile" && Object.hasOwn(derivedProfiles, row.id);
    const facts = row.source === "env" || isDerived ? undefined : addressFacts.get(row.provider.trim().toLowerCase());
    if (facts?.needsAddress) {
      row.needsAddress = true;
    }
    if (facts?.baseUrl) {
      row.baseUrl = facts.baseUrl;
    }
    if (facts?.routerKeyLinked) {
      row.routerKeyLinked = true;
    }
    if (facts?.routerType) {
      row.routerType = facts.routerType;
    }
  }

  // Each account derived from one behind a router names itself as the router does, says when the router has switched
  // it off or reported a sign-in/quota/availability state, and that it is removed in the router (full-integration S6).
  const derivedByProvider = new Map<string, RouterDerivedAccount[]>();
  for (const row of providers) {
    if (row.source !== "profile" || !Object.hasOwn(derivedProfiles, row.id)) {
      continue;
    }
    const provider = row.provider.trim().toLowerCase();
    let listed = derivedByProvider.get(provider);
    if (!listed) {
      try {
        listed = getRouterDerivedAccounts(provider, { storedProfiles });
      } catch {
        listed = [];
      }
      derivedByProvider.set(provider, listed);
    }
    const account = listed.find((candidate) => candidate.profileId === row.id);
    const link = {
      from: readRouterDerivedFrom(derivedProfiles[row.id]),
    };
    const cachedProfile = matchingRouterAccountProfile(
      account,
      account ? getRouterAccountProfile(provider, account.ref) : undefined,
    );
    const routerPlan = account?.plan ?? cachedProfile?.planLabel;
    row.routerAccount = account
      ? {
          prefix: account.prefix,
          ref: account.ref,
          type: account.type,
          ...(account.label ? { label: account.label } : {}),
          ...(routerPlan ? { plan: routerPlan } : {}),
          ...(account.disabledInRouter
            ? { disabledInRouter: true as const }
            : account.notServing || account.models.length === 0
              ? { notServing: true as const }
              : {}),
          ...(account.requiresSignIn ? { signInFailed: true as const } : {}),
          ...(account.quotaBlocked ? { quotaBlocked: true as const } : {}),
          ...(account.unavailable ? { unavailable: true as const } : {}),
          ...(account.nextRetryAt !== undefined ? { retryAt: account.nextRetryAt } : {}),
          ...link,
        }
      : { prefix: readRouterPrefix(derivedProfiles[row.id]), ...link };
    if (!row.account && account?.signIn) {
      const derivedAccount = buildRouterDerivedAccountProfile(account, cachedProfile);
      if (derivedAccount) {
        row.account = derivedAccount;
      }
    }
  }

  return { hasCredentials: sources.length > 0, sources, providers, accountOrder, lastGood };
}

const ROUTER_CODEX_PLAN_LABELS: Readonly<Record<string, string>> = {
  free: "Free",
  plus: "Plus",
  pro: "Pro",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
  edu: "Edu",
};

function brandedRouterCodexPlan(planType: string | undefined): string | undefined {
  const key = planType?.trim().toLowerCase();
  if (!key) {
    return undefined;
  }
  const known = ROUTER_CODEX_PLAN_LABELS[key];
  if (known) {
    return `ChatGPT ${known}`;
  }
  const cleaned = key
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
  return cleaned ? `ChatGPT ${cleaned}` : undefined;
}

function brandedRouterClaudePlan(plan: string | undefined): string | undefined {
  const key = plan?.trim().toLowerCase();
  if (!key) {
    return undefined;
  }
  if (key === "max" || key === "pro" || key === "free") {
    return `Claude ${key.charAt(0).toUpperCase()}${key.slice(1)}`;
  }
  return plan?.trim() || undefined;
}

function routerUpstreamProviderId(type: string): string {
  const kind = type.trim().toLowerCase();
  if (kind === "claude" || kind.startsWith("claude-") || kind === "anthropic" || kind.startsWith("anthropic-")) {
    return "anthropic";
  }
  if (kind === "codex" || kind.startsWith("codex-") || kind === "openai-codex") {
    return "openai-codex";
  }
  if (kind === "antigravity") {
    return "google-antigravity";
  }
  if (kind === "xai" || kind.startsWith("xai-") || kind === "grok" || kind.startsWith("grok-")) {
    return "xai";
  }
  if (kind === "kimi" || kind.startsWith("kimi-") || kind.startsWith("kimi_")) {
    return "kimi-coding";
  }
  return kind;
}

/**
 * Drop a cached vendor profile when the router's latest management view reports a different account email for the same
 * `auth_index` (e.g. an auth file re-signed into another Claude account while the cached profile still holds the
 * previous identity).
 */
function matchingRouterAccountProfile(
  account: RouterDerivedAccount | undefined,
  cached: ReturnType<typeof getRouterAccountProfile>,
): ReturnType<typeof getRouterAccountProfile> {
  if (!cached) {
    return undefined;
  }
  const liveEmail = account?.email?.trim().toLowerCase();
  const cachedEmail = cached.email?.trim().toLowerCase();
  if (liveEmail && cachedEmail && liveEmail !== cachedEmail) {
    return undefined;
  }
  return cached;
}

/**
 * Synthesize an `AccountProfile` for an OAuth sign-in behind a router from its management view + cached vendor
 * profile (Codex `email`/`plan_type`/`chatgpt_account_id`, Antigravity `email`/tier, Claude `/api/oauth/profile`).
 * Leaves out fields the router strips (e.g. Codex `email_verified`, `userId`, `computeResidency`).
 */
function buildRouterDerivedAccountProfile(
  account: RouterDerivedAccount,
  rawCached: ReturnType<typeof getRouterAccountProfile>,
): AccountProfile | undefined {
  const cached = matchingRouterAccountProfile(account, rawCached);
  const upstreamProvider = routerUpstreamProviderId(account.type);
  const fetchedAt = cached?.fetchedAt ?? account.observedAt ?? 0;

  if (upstreamProvider === "openai-codex") {
    const planType = (account.plan ?? cached?.plan)?.trim().toLowerCase() || undefined;
    const planLabel = brandedRouterCodexPlan(planType) ?? cached?.planLabel;
    const email = account.email ?? cached?.email;
    const accountId = cached?.accountId;
    const details: Record<string, unknown> = {
      ...cached?.details,
      ...(planType ? { planType } : {}),
    };
    if (!email && !planType && !planLabel && !accountId) {
      return undefined;
    }
    return {
      provider: upstreamProvider,
      profileSource: "oauth",
      ...(email ? { email } : {}),
      ...(planType ? { plan: planType } : {}),
      ...(planLabel ? { planLabel } : {}),
      ...(accountId ? { accountId } : {}),
      fetchedAt,
      ...(Object.keys(details).length > 0 ? { details } : {}),
    };
  }

  if (upstreamProvider === "anthropic") {
    const email = account.email ?? cached?.email;
    const plan = cached?.plan ?? account.plan;
    const planLabel = cached?.planLabel ?? brandedRouterClaudePlan(account.plan);
    const accountId = cached?.accountId;
    if (
      !email &&
      !cached?.name &&
      !plan &&
      !planLabel &&
      !cached?.orgName &&
      !cached?.rateTier &&
      !accountId &&
      !cached?.details
    ) {
      return undefined;
    }
    return {
      provider: upstreamProvider,
      profileSource: "oauth",
      ...(email ? { email } : {}),
      ...(cached?.name ? { name: cached.name } : {}),
      ...(plan ? { plan } : {}),
      ...(planLabel ? { planLabel } : {}),
      ...(cached?.orgName ? { orgName: cached.orgName } : {}),
      ...(cached?.rateTier ? { rateTier: cached.rateTier } : {}),
      ...(accountId ? { accountId } : {}),
      fetchedAt,
      ...(cached?.details ? { details: cached.details } : {}),
    };
  }

  const email = account.email ?? cached?.email;
  const plan = cached?.plan ?? account.plan;
  const planLabel = cached?.planLabel ?? account.plan;
  const accountId = cached?.accountId;
  if (!email && !cached?.name && !plan && !planLabel && !accountId && !cached?.details) {
    return undefined;
  }
  return {
    provider: upstreamProvider,
    profileSource: "oauth",
    ...(email ? { email } : {}),
    ...(cached?.name ? { name: cached.name } : {}),
    ...(plan ? { plan } : {}),
    ...(planLabel ? { planLabel } : {}),
    ...(accountId ? { accountId } : {}),
    fetchedAt,
    ...(cached?.details ? { details: cached.details } : {}),
  };
}

/** The connection a derived account's profile comes from (`metadata.routerDerivedFrom`, S3). */
function readRouterDerivedFrom(stored: unknown): string {
  const metadata = (stored as { metadata?: { routerDerivedFrom?: unknown } } | undefined)?.metadata;
  return typeof metadata?.routerDerivedFrom === "string" ? metadata.routerDerivedFrom.trim() : "";
}

/** The prefix a derived account's profile was made for (`metadata.routerPrefix`, S3), or "" when it says none. */
function readRouterPrefix(stored: unknown): string {
  const metadata = (stored as { metadata?: { routerPrefix?: unknown } } | undefined)?.metadata;
  return typeof metadata?.routerPrefix === "string" ? metadata.routerPrefix : "";
}

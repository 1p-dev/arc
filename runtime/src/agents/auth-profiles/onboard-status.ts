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
import { authProfileDisplayName } from "../../canon/account-name.js";
import { authProfileDeclinedPlan, authProfileOnPlan } from "../../canon/account-plan.js";
import type { AccountUseState } from "../../canon/account-use.js";
import type { AgentUseState } from "../../canon/agent-use.js";
import { isProviderSwitchedOff, resolveOperatorDisabledProviderIds } from "../../canon/availability.js";
import { credentialDrawsPaidExtra, type BillingPhrase } from "../../canon/billing-phrase.js";
import { PLAYER_ONE_CONFIG_FILENAME } from "../../canon/config-path.js";
import { ownSignInHarnessOfProvider } from "../../canon/harnesses/index.js";
import {
  MACHINE_SIGN_IN_METADATA,
  machineSignInHarnessOfProvider,
  parseMachineSignInPlanAt,
  type MachineSignInStatus,
} from "../../canon/machine-sign-in.js";
import type { OwnerBillingView } from "../../canon/owner-billing.js";
import {
  isSamePath,
  resolvePlayerOneCanonicalAuthDir,
  resolvePlayerOneConfigPath as getConfigPath,
  resolvePlayerOneStateDir as getStateDir,
} from "../../canon/paths.js";
import { isPlayerOnePlanProvider } from "../../canon/player-one-plans.js";
import { providerConsumerLabel } from "../../canon/provider-account-subject.js";
import { isProviderExtensionInstalled, isRuntimeNativeProvider } from "../../canon/provider-extension-installed.js";
import type { ProviderAccount, ProviderLinks } from "../../catalog/catalogue-format.js";
import { curatedProviderAccount, isCuratedProvider } from "../../catalog/curated-models.js";
import type { ProviderOfferKind } from "../../catalog/provider-offers.js";
import { getRuntimeConfigSnapshot, loadConfig, readConfigSourceForProjection } from "../../config/io.js";
import { isPlainRouterPathSegment, readRouterPanelMeta } from "../../gateway/router-panel/config.js";
import { isCatalogueHookProviderId } from "../../plugins/catalogue-hook-providers.js";
import type { PluginManifestRecord } from "../../plugins/manifest-registry.js";
import { selectActiveProviderManifestRecords } from "../../plugins/providers.js";
import type { ProviderConnectCardMeta, ProviderHeaderChipMode, ProviderUiMeta } from "../../plugins/types.js";
import { isPlatformCredentialEnvironmentKey } from "../../vault/platform-credential-env.js";
import { AMAZON_BEDROCK_PROVIDER_ID, isBedrockConverseApi } from "../amazon-bedrock-region.js";
import { bedrockHostCredentialsEnabled } from "../aws-credentials.js";
import { HOST_CLOUD_PROVIDERS, resolveHostCloudCredential } from "../host-cloud-credentials.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { hasEmptyDiscoveredModelList } from "../providers/discovery-cache.js";
import { getKnownProvider, isUserAddressProvider } from "../providers/known-providers.js";
import { wouldTurnOnEndPlayerOneFreeTrial } from "../providers/player-one-plans-own-chat.js";
import { SWITCH_ONLY_META_KEY } from "../providers/store.js";
import { getVirtualAccountAdapter, type VirtualAccountVia } from "../providers/virtual-account-adapter.js";
import { evaluateStoredCredentialEligibility } from "./credential-state.js";
import { keyNeverUsedReason, retiredProviderNotice } from "./extension-ready.js";
import { parseMachineSignInCredential } from "./machine-sign-in-credential.js";
import { storedProfileBill, storedProfilePlanOverage } from "./may-bill.js";
import type { LastSignInAttempt } from "./oauth-connect-last-attempt.js";
import { accountOwnerBillingView } from "./owner-billing-read.js";
import {
  accountKindOfStoredProfile,
  billingPhraseOfStoredProfile,
  chatRoutabilityOfProfile,
  isPlaceStepOpen,
  planQuestionOpen,
} from "./routability.js";
import { loadAuthProfileStoreForAgent } from "./store.js";
import { isAuthSingleStore } from "./symlinks.js";
import type {
  AuthProfileCredential as CoreAuthProfileCredential,
  AuthProfileStore as CoreAuthProfileStore,
} from "./types.js";
import { formatVirtualAccountPlanLabel, isVirtualAccountCredential } from "./virtual-account-fields.js";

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
  const customName = authProfileDisplayName(account);
  const plan = facts[MACHINE_SIGN_IN_METADATA.plan];
  const planAt = plan ? parseMachineSignInPlanAt(facts) : undefined;
  const onlyHarness = ownSignInHarnessOfProvider(account.provider) ?? machineSignInHarnessOfProvider(account.provider);
  return {
    nodeId: account.nodeId,
    status: account.status,
    statusAt: account.statusAt,
    ...(computerName ? { computerName } : {}),
    ...(customName ? { customName } : {}),
    ...(account.email ? { email: account.email } : {}),
    ...(account.email && facts[MACHINE_SIGN_IN_METADATA.emailTold] === "1" ? { emailUnchecked: true as const } : {}),
    ...(plan ? { plan } : {}),
    ...(planAt !== undefined ? { planAt } : {}),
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

export type ProviderExtensionStatus = "installed" | "extension_not_installed";

export type { ProviderHeaderChipMode };

export type ProviderDisplayMeta = {
  displayName?: string;
  logo?: string;
  familyId?: string;
};

/** Optional UI metadata block declared on a provider extension manifest (`1p.plugin.json`). */
export type ManifestProviderUiMeta = ProviderUiMeta;

/** Optional connect-card metadata declared on a provider extension manifest (`1p.plugin.json`). */
export type ManifestProviderConnectCard = ProviderConnectCardMeta;

/** Structural extension of PluginManifestRecord for additive Step 6 manifest metadata. */
export type ActiveProviderManifestEntry = Pick<
  PluginManifestRecord,
  | "id"
  | "origin"
  | "providers"
  | "providerLabels"
  | "providerUsage"
  | "providerSignIn"
  | "providerAuthChoices"
  | "providerAuthEnvVars"
  | "providerCatalogWithoutAuth"
  | "providerAttachments"
  | "providerReplaces"
  | "operatorExtension"
> & {
  uiMeta?: ManifestProviderUiMeta | Record<string, ManifestProviderUiMeta>;
  connectCards?: readonly ManifestProviderConnectCard[];
};

export type CheckOnboardStatusOptions = {
  /** Test seam: override active provider plugin manifests without touching the filesystem. */
  activePlugins?: readonly ActiveProviderManifestEntry[];
};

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
  /** Keyless config rows only: where the endpoint runs, as `"this machine"` for
   *  a loopback address or the host name alone elsewhere (`displayableEndpointLocation`).
   *  Never holds a scheme, path, port, query, fragment, or userinfo, stays absent
   *  when no address is known or the row uses host Google Cloud credentials, and is
   *  stripped for sandboxed agents (`providers-sandbox-emails.ts`). */
  endpointLocation?: string;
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
  /** On a switched-off row: switching it on can add to a bill its chip doesn't show, and which sentence the page puts
   *  beside the switch (`switchOnBillingOf`). */
  switchOnCanBill?: SwitchOnBilling;
  /** On a switched-off row: switching the provider back on would make an own chat account routable for chat while
   *  a Player One free trial account is stored (`wouldTurnOnEndPlayerOneFreeTrial`), ending the free trial. */
  switchOnEndsTrial?: true;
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
   * The account's use switches (canon `account-use.ts`, Use in Arc, T-1206), each where the account carries it: "Use in
   * Arc", "Let my agents use it", "Unattended work", "Other people's use". Added by `onboard.status`
   * (`gateway/server-methods/onboard-account-use.ts`). `agentUse` above is kept one release as an alias of `uses.agents`.
   */
  uses?: OnboardAccountUses;
  /** The account is paused in its router (the router's own `disabled` field), for every app on that router. */
  routerPaused?: boolean;
  /** The router flagged this account as needing sign-in again (`display.status === "sign_in_failed"`). */
  routerSignInFailed?: true;
  /** Whether the provider trains on what this account sends, from its catalogue file, by account kind. */
  training?: OnboardAccountTraining;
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
  usageKind?: "cpa-key-billing";
  /** Display label for that usage tile (`resolveUsageProviderLabel`), attached beside `usageKind`. */
  usageLabel?: string;
  /**
   * The account is a CLIProxyAPI router's, by its provider id or, for a named instance (`cliproxy-2`), its stored
   * type: Accounts shows the router's own controls (`routers.panel.status`) in its window.
   */
  routerType?: "cliproxy";
  /**
   * Generic VirtualAccountAdapter transport binding carried on migrated virtual accounts (absent on direct rows).
   */
  via?: VirtualAccountVia;
  /** Parent router connection is currently in an unreachable backoff hold (20 s router-down indicator). */
  routerDown?: true;
  /**
   * The router refused this connection's management key: usage, sync and naming stay unsent until this time (epoch
   * ms). Display only; chat and Test go out with the client key and are never blocked by it (T-1209).
   */
  routerManagementHeldUntil?: number;
  /** Upstream adapter reports this synced virtual account is switched off in its manager. */
  disabledInRouter?: true;
  /**
   * The vendor suspended this account: the router reports it (status `tos_violation`), or Arc's last call was
   * refused with the vendor's suspension code. Surfaces say "suspended by the provider" with the appeal link,
   * never "reconnect". `appealUrl` is https-only, checked where it was read.
   */
  suspendedByProvider?: { appealUrl?: string };
  /** Upstream adapter reports zero served models for this synced virtual account right now. */
  notServing?: true;
  /** Paid extra usage is active on this subscription sign-in (D-1204). */
  paidExtra?: true;
  /**
   * Cached upstream families behind a linked router (built from virtual accounts and adapter snapshots, without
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
  /**
   * Whether the provider extension (or required subscription attachment / router adapter) backing this stored account
   * is currently installed (`03-step-6-data-driven-ui.md` §2B).
   */
  extensionStatus?: ProviderExtensionStatus;
  /** Plain-word hint shown when `extensionStatus === "extension_not_installed"`. Never contains internal IDs. */
  missingExtensionHint?: string;
  /** True when the provider itself has been retired (not merely uninstalled), so the UI does not advise reinstalling. */
  extensionRetired?: true;
  /** Reconnecting this account via `providers.connect` ends the operator's stored free Player One AI trial. */
  reconnectEndsTrial?: true;
  /** Reconnecting with "on a plan" enabled ends the operator's stored free Player One AI trial. */
  reconnectEndsTrialIfOnPlan?: true;
  /** Arc could not read its account store to tell whether reconnecting this account ends a free Player One AI trial. */
  reconnectEndsTrialUnknown?: true;
  /** True on an API key its provider never uses: no extension would make it serve, so the UI advises none. */
  keyNeverUsed?: true;
  /** Header status tile rendering mode derived from the active provider extension manifest. */
  headerChipMode?: ProviderHeaderChipMode;
  /** Display name, logo token, and service family derived from the active provider extension manifest. */
  providerDisplay?: ProviderDisplayMeta;
};
/**
 * What can bill once a switched-off provider is on: `ollama_cloud`, only the models an Ollama passes on to Ollama Cloud;
 * `any_use`, whatever it serves (the host's own cloud login, an endpoint elsewhere, a router's accounts).
 */
export type SwitchOnBilling = "any_use" | "past_plan" | "ollama_cloud" | "unknown_past_plan";

/** What the Accounts row of a sign-in held on a computer shows. */
export type MachineSignInRow = {
  /** The Sidekick node that holds the sign-in. */
  nodeId: string;
  /** The computer's name at the last read, when known. */
  computerName?: string;
  /** Operator-defined name (`metadata.displayName` on the machine sign-in account). */
  customName?: string;
  /** The account's address, when the person told it. */
  email?: string;
  /** The address is what the person told, which nothing checked. Present only then. */
  emailUnchecked?: true;
  status: MachineSignInStatus;
  /** When `status` was last set (ms since epoch). */
  statusAt: number;
  /** The plan worked out from the limits the last read showed ("Pro or Ultra"), when known. */
  plan?: string;
  /** When `plan` was last observed from a session (ms since epoch). */
  planAt?: number;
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
  api?: string;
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

const HOST_GOOGLE_CREDENTIAL_PROVIDERS = new Set(["google-vertex", "anthropic-vertex"]);

function isLoopbackHostname(host: string): boolean {
  const bare = host.endsWith(".") ? host.slice(0, -1) : host;
  if (LOOPBACK_HOSTS.has(bare) || bare === "::1") {
    return true;
  }
  return /^127\.(?:[0-9]{1,3}\.){2}[0-9]{1,3}$/.test(bare) || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(bare);
}

/**
 * Where a keyless endpoint runs: `"this machine"` for a loopback address, or the host name alone elsewhere.
 * Never returns a full URL, scheme, path, query, fragment, port (numeric or named), or anything before `@`,
 * and rejects non-http(s) or malformed addresses by returning `undefined`.
 */
export function displayableEndpointLocation(baseUrl: unknown): string | undefined {
  if (typeof baseUrl !== "string") {
    return undefined;
  }
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return undefined;
    }
    const rawHost = url.hostname.trim().toLowerCase();
    const host = rawHost.endsWith(".") ? rawHost.slice(0, -1) : rawHost;
    if (!host) {
      return undefined;
    }
    if (isLoopbackHostname(host)) {
      return "this machine";
    }
    return host;
  } catch {
    return undefined;
  }
}

/**
 * Resolve `endpointLocation` for a keyless config/store row (`source: "config"`, `keyless: true`), on and off alike.
 * Config `baseUrl` wins over `providers.db`'s `base_url` when present (mirroring `applyProvidersOverlay`). Rows backed
 * by the host's own Google Cloud credentials or router connections get nothing here.
 */
function resolveKeylessEndpointLocation(
  providerId: string,
  configProviders: Readonly<Record<string, unknown>>,
  storeRows: readonly StoreProviderRow[],
): string | undefined {
  const normalizedId = normalizeProviderIdForAuth(providerId);
  if (HOST_GOOGLE_CREDENTIAL_PROVIDERS.has(normalizedId) || resolveHostCloudCredential(normalizedId) !== null) {
    return undefined;
  }
  if (isUserAddressProvider(normalizedId)) {
    return undefined;
  }
  const storeRow =
    storeRows.find((r) => r.id === providerId) ??
    storeRows.find((r) => normalizeProviderIdForAuth(r.id) === normalizedId);
  if (storeRow?.type.trim().toLowerCase() === "cliproxy") {
    return undefined;
  }
  const configEntry = configProviders[providerId];
  const configBaseUrl =
    configEntry &&
    typeof configEntry === "object" &&
    typeof (configEntry as { baseUrl?: unknown }).baseUrl === "string" &&
    (configEntry as { baseUrl: string }).baseUrl.trim()
      ? (configEntry as { baseUrl: string }).baseUrl
      : undefined;
  return displayableEndpointLocation(configBaseUrl ?? storeRow?.baseUrl);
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
 * The provider rows held in the providers store (`<state>/providers.db`), switched off ones included.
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
 * Read-only, connection-only (the store never holds credentials). Only enabled
 * rows count as a connection, as in the overlay (`checkOnboardStatus`).
 * Fail-open: any error (no db, no table, locked)
 * yields an empty set, so onboarding falls back to the config/profile/env view.
 */
function readStoreProviderRows(stateDir: string): StoreProviderRow[] {
  try {
    const sqlite = nodeRequire("node:sqlite") as typeof import("node:sqlite");
    const db = new sqlite.DatabaseSync(path.join(stateDir, "providers.db"), { readOnly: true });
    try {
      const rows = db
        .prepare(`SELECT id, type, api, base_url, discovery, enabled, meta_json FROM providers`)
        .all() as Array<{
        id: string;
        type: string | null;
        api: string | null;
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
          ...(r.api ? { api: r.api } : {}),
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

/**
 * The store rows that hold a connection, switched on or off: an off one keeps its Accounts row, where the operator
 * switches it back on. A row that only holds the switch of a sign-in is no connection of its own.
 */
function connectionStoreRows(rows: readonly StoreProviderRow[]): StoreProviderRow[] {
  return rows.filter((row) => row.enabled || row.meta?.[SWITCH_ONLY_META_KEY] !== true);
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

type ResolvedManifestProviderFacts = {
  installed: boolean;
  supportsOAuth: boolean;
  supportsMachineSignIn: boolean;
  catalogWithoutAuth: boolean;
  usageAuthMode?: string;
  signInOnlyMeter?: boolean;
  uiMeta?: ManifestProviderUiMeta;
  label?: string;
};

type ActiveProviderManifestSnapshot = {
  loaded: boolean;
  isOverride: boolean;
  providers: Map<string, ResolvedManifestProviderFacts>;
  envVars: Array<{ envVar: string; displayProvider: string; canonicalProvider: string }>;
};

const VALID_HEADER_CHIP_MODES = new Set<ProviderHeaderChipMode>(["usage", "token-count", "sign-in", "none"]);

function isProviderUiMetaRecord(
  value: ManifestProviderUiMeta | Record<string, ManifestProviderUiMeta> | undefined,
): value is Record<string, ManifestProviderUiMeta> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  return !("displayName" in value || "logo" in value || "familyId" in value || "headerChipMode" in value);
}

function readUiMetaForProvider(
  uiMeta: ManifestProviderUiMeta | Record<string, ManifestProviderUiMeta> | undefined,
  normalizedProvider: string,
  ownedProviders: readonly string[],
): ManifestProviderUiMeta | undefined {
  if (!uiMeta || typeof uiMeta !== "object") {
    return undefined;
  }
  if (isProviderUiMetaRecord(uiMeta)) {
    for (const [key, entry] of Object.entries(uiMeta)) {
      if (normalizeProviderIdForAuth(key) === normalizedProvider && entry && typeof entry === "object") {
        return entry;
      }
    }
    return undefined;
  }
  if (ownedProviders.length <= 1 || ownedProviders.includes(normalizedProvider)) {
    return uiMeta;
  }
  return undefined;
}

function mergeUiMeta(
  base: ManifestProviderUiMeta | undefined,
  overlay: ManifestProviderUiMeta | undefined,
): ManifestProviderUiMeta | undefined {
  if (!overlay) {
    return base;
  }
  const merged: ManifestProviderUiMeta = { ...base };
  if (typeof overlay.displayName === "string" && overlay.displayName.trim()) {
    merged.displayName = overlay.displayName.trim();
  }
  if (typeof overlay.logo === "string" && overlay.logo.trim()) {
    merged.logo = overlay.logo.trim();
  }
  if (typeof overlay.familyId === "string" && overlay.familyId.trim()) {
    merged.familyId = overlay.familyId.trim();
  }
  if (overlay.headerChipMode && VALID_HEADER_CHIP_MODES.has(overlay.headerChipMode)) {
    merged.headerChipMode = overlay.headerChipMode;
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function collectOwnedProviderIds(plugin: ActiveProviderManifestEntry): string[] {
  const ids = new Set<string>();
  for (const raw of [
    ...(plugin.providers ?? []),
    ...Object.keys(plugin.providerLabels ?? {}),
    ...(plugin.providerReplaces ?? []),
  ]) {
    const normalized = normalizeProviderIdForAuth(raw);
    if (normalized && !isCatalogueHookProviderId(normalized)) {
      ids.add(normalized);
    }
  }
  return [...ids];
}

function loadActiveProviderManifestEntries(): {
  loaded: boolean;
  plugins: ActiveProviderManifestEntry[];
} {
  try {
    const config = getRuntimeConfigSnapshot() ?? loadConfig();
    const plugins = selectActiveProviderManifestRecords({ config }) as ActiveProviderManifestEntry[];
    return { loaded: true, plugins };
  } catch {
    return { loaded: false, plugins: [] };
  }
}

function buildActiveProviderManifestSnapshot(
  overridePlugins?: readonly ActiveProviderManifestEntry[],
): ActiveProviderManifestSnapshot {
  const isOverride = overridePlugins !== undefined;
  const source = isOverride ? { loaded: true, plugins: [...overridePlugins] } : loadActiveProviderManifestEntries();

  const providers = new Map<string, ResolvedManifestProviderFacts>();
  if (!source.loaded) {
    return {
      loaded: false,
      isOverride,
      providers,
      envVars: LLM_ENV_VARS.map((envVar) => ({
        envVar,
        displayProvider: ENV_VAR_PROVIDER[envVar] ?? envVar.toLowerCase(),
        canonicalProvider: ENV_VAR_CANONICAL_PROVIDER[envVar] ?? envVar.toLowerCase(),
      })),
    };
  }

  // Apply base plugins first (bundled / non-bundled), then operator overrides/attachments so
  // operator extensions win on uiMeta and can attach OAuth/sign-in capabilities onto a public API-key base.
  const orderedPlugins = source.plugins.toSorted((a, b) => {
    const rank = (p: ActiveProviderManifestEntry) =>
      p.operatorExtension === true ? 2 : p.origin === "bundled" ? 0 : 1;
    return rank(a) - rank(b);
  });

  const ensureFacts = (providerId: string): ResolvedManifestProviderFacts => {
    const existing = providers.get(providerId);
    if (existing) {
      return existing;
    }
    const fresh: ResolvedManifestProviderFacts = {
      installed: false,
      supportsOAuth: false,
      supportsMachineSignIn: false,
      catalogWithoutAuth: false,
    };
    providers.set(providerId, fresh);
    return fresh;
  };

  for (const plugin of orderedPlugins) {
    const ownedIds = collectOwnedProviderIds(plugin);
    const attachedIds = (plugin.providerAttachments ?? [])
      .map((raw) => normalizeProviderIdForAuth(raw))
      .filter((id) => Boolean(id) && !isCatalogueHookProviderId(id));
    const touchedIds = new Set<string>([...ownedIds, ...attachedIds]);

    for (const providerId of touchedIds) {
      const facts = ensureFacts(providerId);
      if (ownedIds.includes(providerId)) {
        facts.installed = true;
      }
      if (plugin.providerCatalogWithoutAuth === true && ownedIds.includes(providerId)) {
        facts.catalogWithoutAuth = true;
      }
      for (const [rawId, label] of Object.entries(plugin.providerLabels ?? {})) {
        if (normalizeProviderIdForAuth(rawId) === providerId && label.trim()) {
          facts.label = label.trim();
        }
      }
      for (const [rawId, usage] of Object.entries(plugin.providerUsage ?? {})) {
        if (normalizeProviderIdForAuth(rawId) === providerId && usage) {
          facts.usageAuthMode = usage.authMode;
          if (usage.signInOnlyMeter === true) {
            facts.signInOnlyMeter = true;
          }
        }
      }
      for (const [rawId, signIn] of Object.entries(plugin.providerSignIn ?? {})) {
        if (normalizeProviderIdForAuth(rawId) === providerId && signIn) {
          if (signIn.webOAuth || signIn.refreshOAuth || signIn.deviceSignIn) {
            facts.supportsOAuth = true;
          }
          if (signIn.harnessSignIn) {
            facts.supportsMachineSignIn = true;
          }
        }
      }
      for (const choice of plugin.providerAuthChoices ?? []) {
        if (normalizeProviderIdForAuth(choice.provider) !== providerId) {
          continue;
        }
        if (choice.kind === "oauth" || choice.kind === "device_code" || choice.kind === "token") {
          facts.supportsOAuth = true;
        }
      }
      for (const card of plugin.connectCards ?? []) {
        const cardProvider = card.provider ? normalizeProviderIdForAuth(card.provider) : undefined;
        if (cardProvider && cardProvider !== providerId) {
          continue;
        }
        if (
          !cardProvider &&
          touchedIds.size > 1 &&
          !ownedIds.includes(providerId) &&
          !attachedIds.includes(providerId)
        ) {
          continue;
        }
        if (card.auth === "oauth" || card.auth === "device_code" || card.auth === "token") {
          facts.supportsOAuth = true;
        }
        if (card.auth === "assistant_setup") {
          facts.supportsMachineSignIn = true;
        }
        if (card.auth === "keyless") {
          facts.catalogWithoutAuth = true;
        }
      }
      const uiMeta = readUiMetaForProvider(plugin.uiMeta, providerId, [...touchedIds]);
      facts.uiMeta = mergeUiMeta(facts.uiMeta, uiMeta);
    }
  }

  // Derive legacy env-import candidates strictly from active provider manifests so uninstalled
  // providers never surface stale env-import rows in onboard.status.
  const envVars: Array<{ envVar: string; displayProvider: string; canonicalProvider: string }> = [];
  const seenEnvVars = new Set<string>();
  const addEnvVar = (envVar: string, canonicalProvider: string) => {
    const trimmed = envVar.trim();
    if (!trimmed || seenEnvVars.has(trimmed)) {
      return;
    }
    seenEnvVars.add(trimmed);
    envVars.push({
      envVar: trimmed,
      displayProvider: ENV_VAR_PROVIDER[trimmed] ?? canonicalProvider,
      canonicalProvider,
    });
  };
  for (const envVar of LLM_ENV_VARS) {
    const canonical = normalizeProviderIdForAuth(ENV_VAR_CANONICAL_PROVIDER[envVar] ?? envVar.toLowerCase());
    if (providers.get(canonical)?.installed) {
      addEnvVar(envVar, canonical);
    }
  }
  for (const plugin of orderedPlugins) {
    for (const [rawProvider, vars] of Object.entries(plugin.providerAuthEnvVars ?? {})) {
      const canonical = normalizeProviderIdForAuth(rawProvider);
      if (!canonical || !providers.get(canonical)?.installed) {
        continue;
      }
      for (const envVar of vars ?? []) {
        // Keep the curated LLM env-import set bounded to known API-key env vars so auxiliary
        // CLI/token vars (e.g. ANTHROPIC_OAUTH_TOKEN, GH_TOKEN) do not appear as fake API-key rows.
        if (Object.prototype.hasOwnProperty.call(ENV_VAR_CANONICAL_PROVIDER, envVar)) {
          addEnvVar(envVar, canonical);
        }
      }
    }
  }

  return { loaded: true, isOverride, providers, envVars };
}

function isKnownCatalogOrPluginProvider(providerId: string): boolean {
  return Boolean(getKnownProvider(providerId) || isCuratedProvider(providerId));
}

/** The `missingExtensionHint` sentence: the UI shows it on its own or ahead of a further sentence, so it ends in a full stop. */
function missingHintForProvider(providerId: string, opts?: { subscription?: boolean; label?: string }): string {
  const retired = retiredProviderNotice(providerId);
  if (retired) {
    return retired;
  }
  const label = opts?.label?.trim() || providerConsumerLabel(providerId);
  if (opts?.subscription) {
    if (label.toLowerCase().includes("subscription")) {
      return `${label} extension is not installed.`;
    }
    return `${label} subscription extension is not installed.`;
  }
  return `${label} extension is not installed.`;
}

function resolveRowExtensionMetadata(
  row: ProviderInfo,
  manifestSnapshot: ActiveProviderManifestSnapshot,
): Pick<
  ProviderInfo,
  | "extensionStatus"
  | "missingExtensionHint"
  | "extensionRetired"
  | "keyNeverUsed"
  | "headerChipMode"
  | "providerDisplay"
> {
  const normalized = normalizeProviderIdForAuth(row.canonicalProvider ?? row.provider);
  const facts = manifestSnapshot.providers.get(normalized);

  const displayName = facts?.uiMeta?.displayName ?? (getKnownProvider(normalized) ? undefined : facts?.label);
  const providerDisplay: ProviderDisplayMeta | undefined =
    displayName || facts?.uiMeta?.logo || facts?.uiMeta?.familyId
      ? {
          ...(displayName ? { displayName } : {}),
          ...(facts?.uiMeta?.logo ? { logo: facts.uiMeta.logo } : {}),
          ...(facts?.uiMeta?.familyId ? { familyId: facts.uiMeta.familyId } : {}),
        }
      : undefined;

  const keyUnused = row.source === "profile" && row.type === "api_key" ? keyNeverUsedReason(normalized) : undefined;
  let extensionStatus: ProviderExtensionStatus = "installed";
  let missingExtensionHint: string | undefined;

  if (manifestSnapshot.loaded) {
    const checkInstalled = (
      targetId: string,
      credType?: "api_key" | "oauth" | "token" | "device_code" | "machine",
    ): boolean => {
      if (!manifestSnapshot.isOverride) {
        return isProviderExtensionInstalled(targetId, credType);
      }
      if (isRuntimeNativeProvider(targetId)) {
        return credType === undefined || credType === "api_key";
      }
      const targetFacts = manifestSnapshot.providers.get(targetId);
      if (!targetFacts?.installed) {
        return false;
      }
      if (credType === "oauth") {
        return targetFacts.supportsOAuth;
      }
      if (credType === "machine") {
        return targetFacts.supportsMachineSignIn;
      }
      return true;
    };

    if (row.via) {
      const adapterId = normalizeProviderIdForAuth(row.via.adapter);
      const adapterInstalled = getVirtualAccountAdapter(row.via.adapter) !== undefined || checkInstalled(adapterId);
      if (!adapterInstalled) {
        extensionStatus = "extension_not_installed";
        missingExtensionHint = missingHintForProvider(adapterId, { label: row.via.label });
      }
    } else if (row.type === "machine") {
      if (!checkInstalled(normalized, "machine")) {
        extensionStatus = "extension_not_installed";
        missingExtensionHint = missingHintForProvider(normalized, { label: displayName });
      }
    } else if (row.source === "profile") {
      if (isRuntimeNativeProvider(normalized)) {
        extensionStatus = "installed";
      } else if (row.type === "oauth") {
        if (!checkInstalled(normalized, "oauth")) {
          extensionStatus = "extension_not_installed";
          missingExtensionHint = missingHintForProvider(normalized, {
            subscription: true,
            label: displayName,
          });
        }
      } else if (isKnownCatalogOrPluginProvider(normalized)) {
        if (!checkInstalled(normalized)) {
          extensionStatus = "extension_not_installed";
          missingExtensionHint = keyUnused
            ? `${keyUnused}.`
            : missingHintForProvider(normalized, { label: displayName });
        }
      }
    } else if (
      row.source === "config" &&
      isKnownCatalogOrPluginProvider(normalized) &&
      !isRuntimeNativeProvider(normalized)
    ) {
      if (!checkInstalled(normalized)) {
        extensionStatus = "extension_not_installed";
        missingExtensionHint = missingHintForProvider(normalized, { label: displayName });
      }
    }
  }

  let headerChipMode: ProviderHeaderChipMode;
  if (row.type === "machine") {
    headerChipMode = "sign-in";
  } else if (row.via) {
    headerChipMode = "usage";
  } else if (facts?.usageAuthMode === "router-management") {
    headerChipMode = "none";
  } else if (facts?.signInOnlyMeter && row.type === "api_key") {
    headerChipMode = "token-count";
  } else if (facts?.uiMeta?.headerChipMode) {
    headerChipMode =
      facts.uiMeta.headerChipMode === "none" && (facts.catalogWithoutAuth || row.keyless)
        ? "token-count"
        : facts.uiMeta.headerChipMode;
  } else if (facts?.usageAuthMode) {
    headerChipMode = "usage";
  } else if (facts?.catalogWithoutAuth || row.keyless) {
    headerChipMode = "token-count";
  } else {
    headerChipMode = "none";
  }

  const extensionRetired =
    extensionStatus === "extension_not_installed" && !row.via && Boolean(retiredProviderNotice(normalized));

  return {
    extensionStatus,
    ...(missingExtensionHint ? { missingExtensionHint } : {}),
    ...(extensionRetired ? { extensionRetired: true as const } : {}),
    ...(extensionStatus === "extension_not_installed" && keyUnused ? { keyNeverUsed: true as const } : {}),
    headerChipMode,
    ...(providerDisplay ? { providerDisplay } : {}),
  };
}

/**
 * Whether a models.providers entry runs with no key, by the keyless sources
 * chat's dispatch accepts (model-auth.ts), read here without loading it:
 * providers whose manifest declares `providerCatalogWithoutAuth` (such as Ollama),
 * Bedrock on the host's AWS chain, Vertex on the host's Google credentials, and
 * a custom endpoint on this machine with an API and models of its own and no
 * other auth mode, which dispatch gives its local marker.
 */
function runsWithoutKey(
  id: string,
  entry: Record<string, unknown>,
  manifestSnapshot?: ActiveProviderManifestSnapshot,
): boolean {
  const provider = normalizeProviderIdForAuth(id);
  const manifestFacts = manifestSnapshot?.providers.get(provider);
  if (manifestFacts?.catalogWithoutAuth) {
    return true;
  }
  if (!manifestSnapshot?.loaded && (provider === "ollama" || provider === "amazon-bedrock")) {
    return true;
  }
  if (entry.auth === "aws-sdk") {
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

/** How one provider is connected, from its 1p.json entry (no `type`) or its providers.db row. */
type ConnectionFacts = { type?: string; api?: unknown; auth?: unknown; baseUrl?: unknown };

/** An Ollama under any name, wherever it runs. Ollama Cloud speaks the same API and is a provider of its own. */
function isOllamaServer(provider: string, connections: readonly ConnectionFacts[]): boolean {
  if (provider === "cloud-ollama") {
    return false;
  }
  return (
    provider === "ollama" ||
    connections.some((c) => (c.type === undefined ? c.api === "ollama" : c.type.trim().toLowerCase() === "ollama"))
  );
}

/**
 * What can bill once a switched-off row's provider is on, where the row's own billing chip doesn't say it; undefined
 * for nothing. An account's chip says how it bills, except for an Ollama's cloud models, an account on a
 * plan-unless-declined provider that can still bill (`any_use`, since pre-v4.1.1 connections saved "on a plan" from a
 * default-on switch and a pay-as-you-go account can bill from the first use), a plan whose catalogue entry marks
 * per-token extra charges (`past_plan`, billing only beyond the plan), and a plan whose extra charges are unknown to
 * Arc (`unknown_past_plan`, via `storedProfilePlanOverage`). A row without an account has no chip: it can bill unless
 * it is an endpoint whose every known address is on this machine and that doesn't sign its calls with the host's cloud
 * login. An environment key calls nothing, but its provider may run on that login.
 */
function switchOnBillingOf(
  row: ProviderInfo,
  connections: readonly ConnectionFacts[],
  bedrockLogin: boolean,
  store?: CoreAuthProfileStore,
): SwitchOnBilling | undefined {
  const provider = normalizeProviderIdForAuth(row.canonicalProvider ?? row.provider);
  if (isOllamaServer(provider, connections)) {
    return "ollama_cloud";
  }
  if (row.source === "profile") {
    if (!store) {
      return undefined;
    }
    if (planQuestionOpen(store, row.id)) {
      return "any_use";
    }
    const planOverage = storedProfilePlanOverage(store, row.id);
    if (!planOverage) {
      return undefined;
    }
    // Pre-v4.1.1 accounts on a plan-unless-declined provider saved accountPlan="on" from a switch
    // that defaulted on, so "beyond your plan" can be untrue for a Pay as you go account.
    if (curatedProviderAccount(store.profiles?.[row.id]?.provider ?? "")?.planUnlessDeclined === true) {
      return "any_use";
    }
    return planOverage === "charges" ? "past_plan" : "unknown_past_plan";
  }
  const awsSdk = connections.some((c) => c.auth === "aws-sdk");
  if (row.source === "env") {
    const hostLogin =
      provider === AMAZON_BEDROCK_PROVIDER_ID ? bedrockLogin : resolveHostCloudCredential(provider) !== null;
    return awsSdk || hostLogin ? "any_use" : undefined;
  }
  const addresses = connections.map((c) => c.baseUrl).filter(Boolean);
  const onThisMachine = addresses.length > 0 && addresses.every(isLoopbackUrl);
  const signsWithHostLogin =
    awsSdk ||
    HOST_CLOUD_PROVIDERS.has(provider) ||
    connections.some((c) => typeof c.api === "string" && isBedrockConverseApi(c.api));
  return onThisMachine && !signsWithHostLogin ? undefined : "any_use";
}

/**
 * Check whether the runtime has any LLM credentials configured.
 * Looks at three sources:
 * 1. auth-profiles.json across all agent dirs (tokens, OAuth, API keys)
 * 2. Well-known LLM env vars in the current process environment
 * 3. models.providers in the runtime config + the providers store (the v2
 *    connection home; see readStoreProviderRows) -- operator-configured
 *    providers, whether they still live in the config or have been scrubbed
 *    into the store.
 */
export function checkOnboardStatus(stateDir: string, options?: CheckOnboardStatusOptions): OnboardStatus {
  const manifestSnapshot = buildActiveProviderManifestSnapshot(options?.activePlugins);
  const sources: string[] = [];
  const providers: ProviderInfo[] = [];
  const seenProfileIds = new Set<string>();
  const virtualProfileIds = new Set<string>();
  const profileStoreById = new Map<string, CoreAuthProfileStore>();
  const loadedStores: CoreAuthProfileStore[] = [];
  const now = Date.now();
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
    const coreStore = store as unknown as CoreAuthProfileStore;
    loadedStores.push(coreStore);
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
      if (isVirtualAccountCredential(c as CoreAuthProfileCredential)) {
        virtualProfileIds.add(profileId);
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
        profileStoreById.set(profileId, coreStore);
        sources.push(`profile:${profileId}`);
        const operatorDisable = store.operatorDisabled?.[profileId];
        providers.push({
          id: profileId,
          provider,
          providerSwitchedOff: isProviderSwitchedOff(provider, disabledProviders, normalizeProviderIdForAuth),
          source: "profile",
          type: "machine",
          ...(parsedRow.customName ? { customName: parsedRow.customName } : {}),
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
      profileStoreById.set(profileId, coreStore);
      sources.push(`profile:${profileId}`);
      const operatorDisable = store.operatorDisabled?.[profileId];
      const virtualCred = isVirtualAccountCredential(c as CoreAuthProfileCredential)
        ? (c as CoreAuthProfileCredential & {
            via: VirtualAccountVia;
            accountKind: AccountKind;
            display?: {
              email?: string;
              plan?: string;
              orgName?: string;
              accountId?: string;
              status?: string;
              suspension?: { appealUrl?: string };
            };
          })
        : undefined;
      const virtualDisplay = virtualCred?.display;
      const rawStoredAccount = store.accounts?.[profileId];
      const storedViaRef =
        typeof rawStoredAccount?.details?.viaRef === "string" ? rawStoredAccount.details.viaRef.trim() : undefined;
      const validStoredAccount = virtualCred
        ? storedViaRef === virtualCred.via.ref
          ? rawStoredAccount
          : undefined
        : rawStoredAccount;
      const mergedAccount = (() => {
        if (!virtualCred) {
          return validStoredAccount;
        }
        const isApiVirtual = virtualCred.accountKind === "api";
        const email = virtualDisplay?.email ?? validStoredAccount?.email;
        const orgName = virtualDisplay?.orgName ?? validStoredAccount?.orgName;
        const accountId = virtualDisplay?.accountId ?? validStoredAccount?.accountId;
        const rawPlan = isApiVirtual
          ? undefined
          : (virtualDisplay?.plan ?? validStoredAccount?.planLabel ?? validStoredAccount?.plan);
        const planLabel = formatVirtualAccountPlanLabel(provider, rawPlan);
        const plan = isApiVirtual ? undefined : (virtualDisplay?.plan ?? validStoredAccount?.plan);
        if (!validStoredAccount && !email && !planLabel && !orgName && !accountId) {
          return undefined;
        }
        const { plan: _droppedPlan, planLabel: _droppedPlanLabel, ...storedRest } = validStoredAccount ?? {};
        return {
          ...storedRest,
          provider,
          profileSource: isApiVirtual ? ("api_key" as const) : ("oauth" as const),
          fetchedAt: validStoredAccount?.fetchedAt ?? 0,
          ...(email ? { email } : {}),
          ...(plan ? { plan } : {}),
          ...(planLabel ? { planLabel } : {}),
          ...(orgName ? { orgName } : {}),
          ...(accountId ? { accountId } : {}),
        };
      })();
      const routability = routabilityFields(store, profileId);
      const virtualConnectionHealth = virtualCred
        ? getVirtualAccountAdapter(virtualCred.via.adapter)?.connectionHealth(virtualCred.via.connectionProfileId)
        : undefined;
      const routerDown =
        virtualConnectionHealth &&
        !virtualConnectionHealth.healthy &&
        virtualConnectionHealth.reason === "connection_unreachable"
          ? (true as const)
          : undefined;
      const routerManagementHeldUntil = virtualCred
        ? getVirtualAccountAdapter(virtualCred.via.adapter)?.managementHold?.(virtualCred.via.connectionProfileId)
            ?.until
        : undefined;
      const disabledInRouter = virtualDisplay?.status === "disabled_upstream" ? (true as const) : undefined;
      const routerSignInFailed = virtualDisplay?.status === "sign_in_failed" ? (true as const) : undefined;
      const failureStats = store.usageStats?.[profileId] as
        | { disabledReason?: unknown; disabledUntil?: unknown }
        | undefined;
      const suspendedByProvider = virtualDisplay?.suspension
        ? { ...virtualDisplay.suspension }
        : failureStats?.disabledReason === "suspended" &&
            typeof failureStats.disabledUntil === "number" &&
            failureStats.disabledUntil > Date.now()
          ? {}
          : undefined;
      const notServing = virtualDisplay?.status === "not_serving" ? (true as const) : undefined;
      const paidExtra =
        routability.accountKind === "subscription" && credentialDrawsPaidExtra({ provider, metadata })
          ? (true as const)
          : undefined;
      providers.push({
        id: profileId,
        provider,
        providerSwitchedOff: isProviderSwitchedOff(provider, disabledProviders, normalizeProviderIdForAuth),
        source: "profile",
        type: c.type,
        preview,
        account: mergedAccount,
        customName:
          typeof metadata?.displayName === "string" && metadata.displayName.trim()
            ? metadata.displayName.trim()
            : undefined,
        ...(authProfileOnPlan({ metadata }) ? { accountPlan: true as const } : {}),
        ...(authProfileDeclinedPlan({ metadata }) ? { accountPlanDeclined: true as const } : {}),
        ...(virtualCred ? { via: virtualCred.via } : {}),
        ...(routerDown ? { routerDown } : {}),
        ...(routerManagementHeldUntil !== undefined ? { routerManagementHeldUntil } : {}),
        ...(disabledInRouter ? { disabledInRouter } : {}),
        ...(routerSignInFailed ? { routerSignInFailed } : {}),
        // The router's own `disabled` field, which "Pause in the router too" sets (Use in Arc 03 row 15).
        ...(disabledInRouter ? { routerPaused: true } : {}),
        ...(suspendedByProvider ? { suspendedByProvider } : {}),
        ...(notServing ? { notServing } : {}),
        ...(paidExtra ? { paidExtra } : {}),
        disabled: operatorDisable
          ? {
              until: operatorDisable.until ?? null,
              setAt: operatorDisable.setAt,
              ...(operatorDisable.note ? { note: operatorDisable.note } : {}),
            }
          : undefined,
        ...routability,
      });
    }
  }

  // Read the runtime config ONCE here: env.vars (for the env-source split in
  // step 2) and models.providers (step 3). A missing/unreadable config leaves
  // both empty -- credentials may still come from profiles, env, or the store.
  let configEnvVars: Record<string, unknown> = {};
  let configProviders: Record<string, unknown> = {};
  let bedrockLogin = bedrockHostCredentialsEnabled(undefined);
  try {
    const cfg = JSON.parse(fs.readFileSync(getConfigPath(), "utf-8")) as {
      env?: { vars?: Record<string, unknown> };
      models?: { providers?: Record<string, unknown>; bedrockDiscovery?: { enabled?: boolean } };
    };
    bedrockLogin = bedrockHostCredentialsEnabled({ models: { bedrockDiscovery: cfg.models?.bedrockDiscovery } });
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
  for (const { envVar, displayProvider, canonicalProvider: canonical } of manifestSnapshot.envVars) {
    const value = process.env[envVar]?.trim();
    if (!value || isPlatformCredentialEnvironmentKey(envVar)) {
      continue;
    }
    // Listed, never counted: an environment key calls no provider (operator,
    // 2026-11-12), so a first boot with only one shows the onboarding gate,
    // whose Providers list offers it for one-click import.
    providers.push({
      id: `env:${envVar}`,
      provider: displayProvider,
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
  // A switched-off one is listed by the same rule, so it can be switched back on, but never counted: it serves nothing.
  const storeOnlyProviderIds = new Set<string>();
  const listedNotCounted = new Set<string>();
  for (const { id, enabled } of connectionStoreRows(storeRows)) {
    if (!Object.prototype.hasOwnProperty.call(configProviders, id)) {
      configProviders[id] = {};
      storeOnlyProviderIds.add(id);
      if (!enabled) {
        listedNotCounted.add(id);
      }
    }
  }

  const seenProviders = new Set(providers.map((p) => p.provider));
  // Keyless catalogue entries left in 1p.json or unkeyed marker rows in
  // providers.db are NOT runnable credentials unless the provider actually runs
  // without a key (e.g. a manifest declaring `providerCatalogWithoutAuth`, AWS
  // SDK / GCP ADC host credentials, or a loopback custom endpoint). Derive this
  // dynamically from curated-models + active manifests instead of a static list.
  for (const [id, entry] of Object.entries(configProviders)) {
    if (!entry || typeof entry !== "object" || seenProviders.has(id)) {
      continue;
    }
    const normalizedId = normalizeProviderIdForAuth(id);
    if (isPlayerOnePlanProvider(normalizedId)) {
      continue;
    }
    const keylessAllowed = runsWithoutKey(id, entry as Record<string, unknown>, manifestSnapshot);
    if (isCuratedProvider(normalizedId) && !keylessAllowed) {
      continue;
    }
    if (!storeOnlyProviderIds.has(id) && !keylessAllowed) {
      continue;
    }
    if (!listedNotCounted.has(id)) {
      sources.push(`config:${id}`);
    }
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
  // with an address shows it (host and path) in its window. Virtual accounts behind an adapter are ordinary accounts
  // and never carry the router's own address, management-key state, or router panel controls.
  const addressFacts = readRouterAddressFacts(storeRows);
  const uncountedRouterSources = new Set<string>();
  const connectionsOf = (provider: string): ConnectionFacts[] => {
    const wanted = normalizeProviderIdForAuth(provider);
    const entries = Object.entries(configProviders).filter(
      ([id, entry]) => entry && typeof entry === "object" && normalizeProviderIdForAuth(id) === wanted,
    );
    return [
      ...entries.map(([, entry]) => {
        const { api, auth, baseUrl } = entry as Record<string, unknown>;
        return { api, auth, baseUrl };
      }),
      ...storeRows.filter((row) => normalizeProviderIdForAuth(row.id) === wanted),
    ];
  };
  for (const row of providers) {
    const isVirtual = row.source === "profile" && virtualProfileIds.has(row.id);
    const facts = row.source === "env" || isVirtual ? undefined : addressFacts.get(row.provider.trim().toLowerCase());
    const accountDisabled =
      !row.providerSwitchedOff &&
      row.source === "profile" &&
      row.disabled !== undefined &&
      (row.disabled.until === null || row.disabled.until > now);
    if (row.providerSwitchedOff || accountDisabled) {
      const store = row.source === "profile" ? profileStoreById.get(row.id) : undefined;
      const base =
        row.providerSwitchedOff && facts?.routerType
          ? "any_use"
          : switchOnBillingOf(row, connectionsOf(row.canonicalProvider ?? row.provider), bedrockLogin, store);
      const billing =
        base ??
        (accountDisabled && store && storedProfileBill(store, row.id) === "bills"
          ? billingPhraseOfStoredProfile(store, row.id) === "plan_can_cost_extra"
            ? "past_plan"
            : "any_use"
          : undefined);
      if (billing) {
        row.switchOnCanBill = billing;
      }
      const target = {
        providerId: row.canonicalProvider ?? row.provider,
        profileId: row.id,
        providerStayedOff: row.providerSwitchedOff === true,
        accountStayedOff: accountDisabled,
      };
      if (
        loadedStores.some((s) =>
          wouldTurnOnEndPlayerOneFreeTrial({
            store: s,
            rows: storeRows,
            target,
            now,
            switchedOffProviders: disabledProviders,
          }),
        )
      ) {
        row.switchOnEndsTrial = true;
      }
    }
    if (facts?.needsAddress) {
      row.needsAddress = true;
    }
    if (facts?.baseUrl) {
      row.baseUrl = facts.baseUrl;
    }
    if (facts?.routerKeyLinked) {
      row.routerKeyLinked = true;
      const storeRow = storeRows.find((r) => r.id.trim().toLowerCase() === row.provider.trim().toLowerCase());
      if (row.source === "profile" && storeRow?.baseUrl && hasEmptyDiscoveredModelList(storeRow.id, storeRow.baseUrl)) {
        uncountedRouterSources.add(`profile:${row.id}`);
      }
    }
    if (facts?.routerType) {
      row.routerType = facts.routerType;
      if (row.source === "profile") {
        const adapter = getVirtualAccountAdapter(facts.routerType);
        const health = adapter?.connectionHealth(row.id);
        if (health && !health.healthy && health.reason === "connection_unreachable") {
          row.routerDown = true;
        }
        const managementHold = adapter?.managementHold?.(row.id);
        if (managementHold) {
          row.routerManagementHeldUntil = managementHold.until;
        }
      }
    }
    if (row.source === "config" && row.keyless === true && !facts?.routerType) {
      const endpointLocation = resolveKeylessEndpointLocation(row.provider, configProviders, storeRows);
      if (endpointLocation) {
        row.endpointLocation = endpointLocation;
      }
    }
    Object.assign(row, resolveRowExtensionMetadata(row, manifestSnapshot));
  }

  const countedSources = sources.filter((source) => !uncountedRouterSources.has(source));
  const hasCredentials = countedSources.length > 0; // secret-scan-ok: boolean readiness flag
  return { hasCredentials, sources: countedSources, providers, accountOrder, lastGood };
}

/** One account's use switches on its Accounts row (`uses`); a switch the account does not carry is absent. */
export type OnboardAccountUses = {
  arc?: AccountUseState & { setterName?: string };
  agents?: AgentUseState;
  unattended?: AccountUseState & { setterName?: string };
  others?: AccountUseState & { setterName?: string };
};

/** One account's training facts on its Accounts row (`training`), from its catalogue file's `account.training`. */
export type OnboardAccountTraining = {
  trains: "yes" | "no" | "if_on" | "unknown";
  setting?: string;
  steps?: string[];
  link?: string;
  checkedAt?: string;
};

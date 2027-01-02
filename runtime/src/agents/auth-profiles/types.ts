import type { AccountKind } from "../../canon/account-kind.js";
import type { AccountPlace, AccountYes, RoutableKind } from "../../canon/account-routability.js";
import type { AccountUseSetting } from "../../canon/account-use.js";
import type { AgentUseSetting } from "../../canon/agent-use.js";
import type { MachineSignInProvider, MachineSignInStatus } from "../../canon/machine-sign-in.js";
import type { OwnerBillingSetting } from "../../canon/owner-billing.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SecretRef } from "../../config/types.secrets.js";
import type {
  VirtualAccountDisplay,
  VirtualAccountDisplayStatus,
  VirtualAccountFields,
  VirtualAccountVia,
} from "../providers/virtual-account-adapter.js";

export type { VirtualAccountDisplay, VirtualAccountDisplayStatus, VirtualAccountFields, VirtualAccountVia };

export type ApiKeyCredential = {
  type: "api_key";
  provider: string;
  key?: string;
  keyRef?: SecretRef;
  email?: string;
  /** Optional provider-specific metadata (e.g., account IDs, runtime IDs). */
  metadata?: Record<string, string>;
  /** True canon account kind when backed by a VirtualAccountAdapter (`"api" | "subscription" | "included"`, NEVER `"api_key"`). */
  accountKind?: AccountKind;
  /** Canonical model IDs currently served by this virtual account (empty when 0-model / not serving). */
  servedModels?: string[];
  /** Routing kinds this virtual account can actually serve over its adapter wire. */
  servedKinds?: RoutableKind[];
  /** Optional map when adapter wire ID differs from canonical ID (e.g. Antigravity suffixes). */
  wireModelIds?: Record<string, string>;
  /** Standard non-secret display profile for virtual accounts (redacted at non-operator read boundaries). */
  display?: VirtualAccountDisplay;
  /** Generic transport binding for virtual accounts (absent on direct accounts). */
  via?: VirtualAccountVia;
};

/** An `ApiKeyCredential` backed by a `VirtualAccountAdapter` carrying all required virtual-account fields. */
export type VirtualAccountCredential = ApiKeyCredential & VirtualAccountFields;

export type TokenCredential = {
  /**
   * Static bearer-style token (often OAuth access token / PAT).
   * Not refreshable by Player One (unlike `type: "oauth"`).
   */
  type: "token";
  provider: string;
  token?: string;
  tokenRef?: SecretRef;
  /** Optional expiry timestamp (ms since epoch). */
  expires?: number;
  email?: string;
  /** Migration and provider-specific non-secret metadata. */
  metadata?: Record<string, string>;
};

export type OAuthCredential = {
  type: "oauth";
  provider: string;
  /** Legacy plaintext fields. Vault-backed profiles omit both at rest. */
  access?: string;
  refresh?: string;
  expires: number;
  oauthRef?: SecretRef;
  clientId?: string;
  email?: string;
  /** Migration and provider-specific non-secret metadata. */
  metadata?: Record<string, string>;
  [key: string]: unknown;
};

export type ResolvedOAuthCredential /* secret-scan-ok */ = OAuthCredential & {
  access: string;
  refresh: string;
};

/**
 * A sign-in held on a computer (canon `machine-sign-in.ts`): Google Antigravity's own sign-in, kept by agy on one paired
 * computer. It holds NO secret and is never a credential: nothing resolves, refreshes, syncs, scans, routes or bills
 * it. Its id is `google-antigravity:<nodeId>` (`~<home>` after it for a home of its own); the last read on that computer sets `status` and `statusAt`.
 */
export type MachineSignInCredential = {
  type: "machine";
  provider: MachineSignInProvider;
  /** The Sidekick node that holds the sign-in. */
  nodeId: string;
  /**
   * The CLI's home there when it is a folder of its own under the account's home (`agent_harness.sign_in_home`);
   * none for the account's own home. Part of the id: `<provider>:<nodeId>~<home>`.
   */
  home?: string;
  /** The account's address, as the person told it (`metadata.emailTold`); nothing checks it. */
  email?: string;
  status: MachineSignInStatus;
  /** When `status` was last set (ms since epoch). */
  statusAt: number;
  /** Non-secret facts: the plan worked out from the limits, the computer's name at the last read. */
  metadata?: Record<string, string>;
};

export type AuthProfileCredential = ApiKeyCredential | TokenCredential | OAuthCredential | MachineSignInCredential; // secret-scan-ok: a type

/** A credential that holds (or points at) a secret: every type but a sign-in held on a computer. */
export type SecretBearingCredential = Exclude<AuthProfileCredential, MachineSignInCredential>; // secret-scan-ok: a type

// Canon fact 2: owned by canon/reason-policy.ts (FailoverReason minus the
// pre-flight context_too_small verdict); re-exported here for consumers.
import type { OperatorDisable } from "../../canon/availability.js";
import type { AuthProfileFailureReason } from "../../canon/reason-policy.js";
export type { AuthProfileFailureReason, OperatorDisable };

/** Durable refresh-exchange state bound to one exact OAuth refresh credential. */
export type OAuthRefreshFailureState = {
  /** SHA-256 fingerprint; never the refresh credential itself. */
  credentialHash: string;
  kind: "in_flight" | "terminal" | "transient";
  /** Unique durable owner for an in-flight provider exchange. */
  attemptId?: string;
  /** A forced retry must not forget an earlier terminal decision on failure. */
  terminalBeforeAttempt?: boolean;
  /** Safe machine-readable terminal reason when one is known exactly. */
  code?: "refresh_not_supported";
  attemptCount: number;
  failedAt: number;
  /** Transient failures may be retried at or after this timestamp. */
  retryAt?: number;
  /**
   * When this credential's current run of failed refreshes began; a success or
   * a new credential starts a new one. States an older build wrote lack it, and
   * their run counts from `failedAt`.
   */
  firstFailedAt?: number;
  /**
   * When the operator was told this run of transient failures had lasted a day
   * (#14, oauth-transient-streak.ts). Set once per run and persisted, so a
   * restart neither repeats the notice nor forgets it was sent.
   */
  transientNoticeAt?: number;
};

/** Per-profile usage statistics for round-robin and cooldown tracking */
export type ProfileUsageStats = {
  /**
   * When this profile last SERVED a turn. Written by the rotation bookkeeping
   * and read by `resolveAuthProfileOrder` to round-robin oldest-first.
   *
   * NOT a liveness signal, and it is the instrument most likely to be misread
   * as one, because it sits in the same file as the profiles (#514, found on
   * mai 2026-08-20). An OAuth bundle can refresh without serving and serve
   * without refreshing, so this field and the vault item's `updated_at` — which
   * moves when credential MATERIAL is written, i.e. on every token refresh —
   * can rank the same accounts in opposite orders. They did: the profile
   * this field called six hours stale was the most actively refreshing
   * credential on the instance, and was nearly disabled as idle on the strength
   * of it.
   *
   * Neither field answers "is this credential live" alone. Ask what you
   * actually need: "which account served most recently" is this field; "which
   * credential was most recently written" is the vault record; "is anything
   * using it right now" is neither, and needs the live session state.
   */
  lastUsed?: number;
  cooldownUntil?: number;
  disabledUntil?: number;
  disabledReason?: AuthProfileFailureReason;
  /**
   * The provider's own code for the refusal that disabled this account, when
   * its error named one (Anthropic's `oauth_not_allowed_for_organization`): the
   * health card words a cause it knows instead of "Reconnect". Cleared with
   * `disabledReason`.
   */
  disabledCode?: string;
  errorCount?: number;
  failureCounts?: Partial<Record<AuthProfileFailureReason, number>>;
  lastFailureAt?: number;
  /**
   * Deliberate per-account usage cooldown (meter window at 100% or a genuine
   * rate-limit burst), distinct from the transient `cooldownUntil` failover
   * backoff. Unlike `cooldownUntil`, this sidelines the account even for the
   * aggregator providers (openrouter/kilocode) that bypass transient backoff.
   */
  usageCooldownUntil?: number;
  /** Why the usage cooldown was set (e.g. "meter", "burst") — for the UI/RPC. */
  usageCooldownReason?: string;
  /**
   * When the current active `usageCooldownUntil` window began (ms since epoch).
   * Cleared whenever `usageCooldownUntil` expires or is lifted so health/attention
   * surfaces report the current limit's start rather than an older `lastFailureAt`
   * from days earlier, without perturbing `cooldown/reconcile.ts`'s `lastFailureAt`
   * guard on meter-only cooldowns.
   */
  usageCooldownStartedAt?: number;
  /**
   * The earliest this account may be PROBED again: a floor the provider itself
   * stated, taken from a 429's `Retry-After`.
   *
   * The cooldown above says when the account is expected back. This says how
   * often we are allowed to go and check, which is a different question and the
   * one that was unanswered. The in-memory probe throttle keyed by provider
   * (`_probeThrottleInternals`) does not survive a restart and does not see the
   * account at all, so a caller that retries the whole walk -- the passthrough
   * lane retrying a ModelFallbackFailureError -- bought a fresh probe on every
   * attempt. Measured on mai 2026-08-31: ~12 probe+429 pairs in 80 seconds
   * against a provider that had answered `retryAfter=86400s` each time.
   *
   * Absent means "no floor recorded": probing follows the existing rules. This
   * field only ever WITHHOLDS a probe, never authorises one.
   */
  nextProbeAt?: number;
  /** Provider refresh backoff/suppression for the current OAuth credential. */
  oauthRefreshFailure?: OAuthRefreshFailureState;
  /**
   * Bounded per-model cooldowns on this account, separate from account-wide
   * `cooldownUntil` and connection-level `connectionHealth`. Expired entries are
   * pruned on read/write.
   */
  modelCooldowns?: Record<string, ProfileModelCooldown>;
};

/** One per-model cooldown window recorded under `ProfileUsageStats.modelCooldowns`. */
export type ProfileModelCooldown = {
  until: number;
  /** The refusal stated `until`. Absent: Arc's own pause, or not known. */
  untilGiven?: true;
  reason: string;
  traceId?: string;
  upstreamError?: string;
};

/**
 * Identity of a credential the operator explicitly removed; see
 * {@link AuthProfileStore.externalCliRemoved}.
 *
 * An entry is written ONLY when a live row was deleted from `profiles`: every
 * writer guards on the credential being there first, and a removal that finds
 * nothing writes nothing. So a tombstone is proof that the account WAS
 * connected and was then removed at `removedAt`. It is never a record of an
 * add the store refused -- reading it that way turned an operator's own
 * removal into a phantom writer defect (#528). Pinned by integrity.test.ts,
 * "writes a removal tombstone only for a profile that was actually there".
 */
export type RemovedProfileTombstone = {
  accountId?: string;
  userId?: string;
  accountUserId?: string;
  /** The organization the account paid through, where the provider names one (Claude). */
  organizationId?: string;
  email?: string;
  removedAt: number;
};

export type AuthProfileStore = {
  version: number;
  /**
   * Format stamp written by every Arc store save. Legacy fixed-payload CLI
   * writers drop this field, allowing Arc to detect a foreign rewrite.
   */
  arcFormat?: number;
  profiles: Record<string, AuthProfileCredential>;
  /**
   * Optional per-agent preferred profile order overrides.
   * This lets you lock/override auth rotation for a specific agent without
   * changing the global config.
   */
  order?: Record<string, string[]>;
  lastGood?: Record<string, string>;
  /** Usage statistics per profile for round-robin rotation */
  usageStats?: Record<string, ProfileUsageStats>;
  /**
   * Operator removals, keyed by profileId, recording the removed credential's
   * account identity. The external CLI sync consults this so an explicitly
   * removed credential is not resurrected from the host CLI's login: the SAME
   * account stays out until the operator reconnects (which clears the entry);
   * a DIFFERENT account logging into the CLI clears it and resumes syncing.
   *
   * SHARED with the plugin (its removal flow writes it too), so it is
   * deliberately absent from GATEWAY_STORE_KEYS and rides the foreign-key
   * carry in store.ts -- do not add it to the owned-keys set without also
   * threading it through every load/save/merge reconstruction there.
   */
  externalCliRemoved?: Record<string, RemovedProfileTombstone>;
  /**
   * Durable operator intent per profile: this account is not to be used
   * (canon availability, rulings 19/21). Runtime-owned; deliberately OUTSIDE
   * `usageStats` so failure-bookkeeping resets can never touch it. Lifted
   * only by an explicit re-enable or a deliberate reconnect
   * (`applyAuthProfileUpdate`) -- never by automatic sync or bootstrap paths,
   * which write profiles directly.
   */
  operatorDisabled?: Record<string, OperatorDisable>;
  /**
   * Where the operator placed each account they placed (routable model lists
   * plan, phase 1): `routable` is picked automatically and as failover,
   * `not_routable` only when chosen on purpose. Kept with the credentials,
   * beside the account order and the account switch. An account never placed
   * has no entry and takes the default (canon/account-routability.ts). Not an
   * off switch: a not-routable account still serves when named.
   */
  accountPlace?: Record<string, AccountPlace>;
  /**
   * An account's place for every kind but chat, and whether the last step of
   * adding it is still open (routing experience, section 05). Chat's place is
   * `accountPlace` above, kept as it always was so the previous image reads it
   * after a rollback; the reader (`readAccountPlace` in routability.ts) is the
   * one way to ask either. Kept with the credentials beside it, for the same
   * reasons: not inside `usageStats`, and not the switch.
   */
  accountKindPlaces?: Record<string, AccountKindPlaces>;
  /**
   * The operator's yes to each account's uses, kind by kind (production sweep, phase 2: Frank, 2026-11-16, the yes to
   * every use that bills is recorded): who, when, from where and how the use billed then (canon `AccountYes`). Written
   * only by the place writer (account-place.ts) and the upgrade (account-yes.ts); read by `readAccountPlace`.
   */
  accountYes?: Record<string, Partial<Record<RoutableKind, AccountYes>>>;
  /**
   * When the upgrade recorded every use already automatic (ms). From then on a use that bills is automatic only with
   * a recorded yes (canon `placeWithOperatorYes`); absent, the places alone answer, as before.
   */
  accountYesSince?: number;
  /**
   * Each sign-in account's "Let my agents use it" switch, where somebody set it (canon `agent-use.ts`): whether
   * coding-harness agents may use it, who set it and when. Kept here, beside the operator's other intent per account,
   * and not on the credential, so a refresh, a reconnect or a sign-in read that writes the credential anew never drops
   * it. An account with no entry takes its provider's default. Written only by `agent-use.ts` in this folder.
   */
  agentUse?: Record<string, AgentUseSetting>;
  /**
   * Each account's "Use in Arc" switch, where somebody set it (canon `account-use.ts`, T-1206): off, Arc never uses the
   * account, for any kind or caller, picked or not. Kept beside `agentUse`, never on the credential, for the same
   * reasons. An account with no entry takes its provider's default. Written only by `account-use.ts` in this folder and
   * the upgrade (`account-use-upgrade.ts`).
   */
  arcUse?: Record<string, AccountUseSetting>;
  /** Each account's "Unattended work" switch, where somebody set it (canon `account-use.ts`). As `arcUse`. */
  unattendedUse?: Record<string, AccountUseSetting>;
  /** Each account's "Other people's use" switch, where somebody set it (canon `account-use.ts`). As `arcUse`. */
  othersUse?: Record<string, AccountUseSetting>;
  /**
   * When the upgrade to the account-use switches ran (ms): it recorded, once, "Use in Arc" off for every account whose
   * provider's default is off, and "Unattended work" and "Other people's use" on for every account that carries them
   * (`account-use-upgrade.ts`). Absent: not yet run.
   */
  accountUseSince?: number;
  /**
   * Operator-set billing mode for router and custom connections, with optional per-model overrides (A-1129-01, D-1130,
   * canon `owner-billing.ts`). Kept here beside `accountPlace` and `agentUse` so reconnects, token refreshes and
   * `providers.set` never drop or spoof it. Written only by `owner-billing.ts` through operator-only RPCs.
   */
  ownerBilling?: Record<string, OwnerBillingSetting>;
};

/** One account's entry in {@link AuthProfileStore.accountKindPlaces}. */
export type AccountKindPlaces = {
  /** The place for each kind other than chat the account was placed for. A kind with no entry is routable. */
  places?: Partial<Record<Exclude<RoutableKind, "chat">, AccountPlace>>;
  /**
   * When the account was added with its uses that can bill held (a number: the
   * time). Present until the last step of adding confirms them. A held use is
   * stored not routable, so nothing reads this to decide a choice; the pages
   * read it to offer the step again.
   */
  stepOpenAt?: number;
  /**
   * With the step open: every use waits for the operator's answer, one that
   * cannot bill included (a router moved to another address, router-moved.ts).
   */
  everyUseWaits?: true;
  /**
   * The operator corrected the account to be on a plan and left Chat off: a coding harness doesn't start on it by itself
   * though it no longer bills. Gone once Chat is switched on (`gateway/harness-pool/corrected-plan.ts`).
   */
  harnessesWaitForChat?: true;
  /**
   * When the account was added, its last step answered, or an answer about it corrected, whichever is latest (ms). The
   * upgrade notice's grant from before that is not for it (gateway/routable-keys-notice.ts).
   */
  settledAt?: number;
};

export type AuthProfileIdRepairResult = {
  config: PlayerOneConfig;
  changes: string[];
  migrated: boolean;
  fromProfileId?: string;
  toProfileId?: string;
};

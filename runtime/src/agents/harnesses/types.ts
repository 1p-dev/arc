import type { AgentUseProviderFacts } from "../../canon/agent-use.js";
import type { HarnessCapabilities, HarnessDefinition } from "../../canon/harnesses/index.js";
import type { MachineSignInProvider, MachineSignInStatus, MachineSignInTarget } from "../../canon/machine-sign-in.js";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import type { ProviderHarnessQuotaGroup, ProviderMachineSignInLineFacts } from "../../plugins/types.js";
import type { HarnessEndpointModels } from "../../seat-keys/harness-session-registry.js";
import type { HarnessTurnUsage } from "../../sessions/harness-turn-usage.js";
import type { AgentHarnessRow } from "../agent-harness/store.js";
import type { MachineSignInCredential } from "../auth-profiles/types.js";
import type { OwnSignInSetup } from "./setup-own-sign-in.js";
import type { HarnessSetupCheck } from "./setup-readiness.js";

/** What a routed session's harness is pointed at: the endpoint surface's address, the session's key and its models. */
export type EndpointSettingsInput = {
  baseUrl: string;
  token: string;
  models?: HarnessEndpointModels;
  /** The agent whose session it is (the session key's), for a harness that keeps a home per agent (Gemini CLI). */
  agentId?: string;
  /**
   * The session reports to the harness's maker (`gateway/harness-pool/reporting.ts`): its settings keep the maker's
   * defaults. False or absent, the settings Arc writes turn its reports off (`HarnessDefinition.reporting.off.config`).
   */
  reporting?: boolean;
  /**
   * Short stable tag for the session (`harnessSessionTag`), provided when a session needs an isolated per-session
   * settings home instead of the shared endpoint home (for example, Codex writing large `developer_instructions` into
   * a per-session `CODEX_HOME/config.toml`).
   */
  sessionTag?: string;
  /**
   * Config overrides that did not fit in an environment variable and are written into the session's settings file
   * (Codex's `developer_instructions` when `CODEX_CONFIG` would exceed `MAX_CONFIG_ENV_BYTES`).
   */
  configOverrides?: Readonly<Record<string, string>>;
};

/**
 * What a harness does with its definition (`canon/harnesses/`): the part that is code, one file per harness here, read
 * through `harnessBehaviour(id)`. The surface its session speaks to, its model naming and slots, and everything else
 * that is a fact rather than an act stay in its definition.
 */
/**
 * Where a routed session's settings home is, on the machine the harness runs on (this installation's state dir, or
 * Arc's folder on a paired computer): the harness's root of them, and the session's folder in it.
 */
export type EndpointSettingsHome = { root: string; dir: string };

export type HarnessBehaviour = {
  /** How its session is pointed at Arc's endpoint; absent for a harness whose wire the endpoint does not serve. */
  endpoint?: {
    /** The variables it reads its endpoint, key and model from, its settings home being `home`. */
    environment: (params: EndpointSettingsInput, home: EndpointSettingsHome) => Record<string, string>;
    /** The folder in its root its settings go in, for a harness that keeps them apart (by provider, or by agent). */
    part?: (params: EndpointSettingsInput) => string | undefined;
    /**
     * A per-session folder inside its root, owned exclusively by one session and removed when that session ends (for
     * example, Codex's per-session `CODEX_HOME` when instructions travel in `config.toml` instead of `CODEX_CONFIG`).
     */
    sessionPart?: (params: EndpointSettingsInput) => string | undefined;
    /**
     * What it reads from its own settings home, written there before it starts, wherever it runs; names paths in
     * `home`. No file holds a secret.
     */
    files?: (params: EndpointSettingsInput, home: EndpointSettingsHome) => Promise<Record<string, string>>;
    /**
     * Settings handed to the harness for this session alone, beside its environment (Claude Code's programmatic
     * settings tier, `_meta.claudeCode.options.settings`); undefined when it needs none. No value holds a secret.
     */
    sessionSettings?: (params: EndpointSettingsInput) => Record<string, unknown> | undefined;
  };
  /**
   * The folder in its root of endpoint homes (`<state>/<harness>/arc-endpoint`, or Arc's folder for it on a paired
   * computer) that is one agent's alone, for a harness that keeps a home per agent (Gemini CLI): the agent's removal
   * deletes it, so a new agent of the id is given nothing of it (`agent-homes.ts`). A single folder name, never a
   * path, and never another agent's.
   */
  agentHome?: (agentId: string) => string;
};

/**
 * The paired computer a sign-in of the person's own is held on, as the agent's row names it, and the CLI's home there
 * when the row gives the agent one of its own (`sign_in_home`); no `home` is the account's own home.
 */
export type HarnessSignInComputer = { name: string; nodeId: string; home?: string };

/**
 * A rest at the provider's limit: the sign-in runs nothing until `until`. `untilIfUnread` is set when only the turn's
 * own text said so: the quota is read on the computer first, and that is how long it rests when it can't be read.
 */
export type HarnessSignInRest = { until: number; reason: string; untilIfUnread?: number };

/**
 * What changes the account Arc keeps for a sign-in held on a computer: a failure of the sign-in itself, a turn that
 * ended well, a limit that rests the account, the plan a session named, or what the person told the setup.
 */
export type HarnessSignInChange =
  | { kind: "failed"; status: Extract<MachineSignInStatus, "expired" | "needs-verifying"> }
  | { kind: "turn-ok" }
  | { kind: "resting"; rest: HarnessSignInRest }
  | { kind: "plan"; name: string }
  | { kind: "told"; status?: MachineSignInStatus; email?: string };

/** Where a session's changes to the account go; tests give their own. */
export type HarnessSignInWrite = (params: {
  nodeId: string;
  home?: string;
  computerName?: string;
  now: number;
  change: HarnessSignInChange;
}) => Promise<unknown>;

/**
 * The status corner's usage entry for a sign-in held on a computer: one per paired computer and home a harness agent on
 * it runs on (the harness keeps one sign-in per home, shared by every agent there), in the shape of a provider usage
 * snapshot, keyed by the account Arc keeps for it there.
 */
export type OwnSignInUsageEntry = Omit<ProviderUsageSnapshot, "provider" | "profileId"> & {
  provider: string;
  /** The account Arc keeps for the sign-in there, `<provider>:<nodeId>` (`~<home>` after it), whether or not it exists yet. */
  profileId: string;
  /**
   * The mark: this entry is a harness's own sign-in on a computer. `status` is its account's, when there is one; `email`
   * is what the person told, with `emailTold` when nothing checked it.
   */
  signIn: {
    harness: string;
    nodeId: string;
    /** The CLI's home on the computer when it is one of its own; none for the account's own home. */
    home?: string;
    computerName: string;
    /** Operator-defined name for this sign-in (`metadata.displayName` on the machine sign-in account). */
    customName?: string;
    agentIds: string[];
    /** Project ids the sign-in's agents belong to (derived server-side on `usage.status`). */
    projectIds?: string[];
    status?: MachineSignInStatus;
    email?: string;
    emailTold?: true;
    /** An older account whose first probe took another email than it was told: "check this account", never refused. */
    identityCheck?: true;
    /**
     * A probe saw another account signed in than the expected one (`since`, epoch ms): its starts and resumes are
     * refused until the operator confirms (`harnesses.signIns.confirmIdentity`). Carries two emails: operator only.
     */
    identityDrift?: { expected: string; seen: string; since: number };
    /** Restored from a backup and not yet read by a probe on this installation (the next start reads it). */
    identityRecheckDue?: true;
    /** Status of the on-machine quota read (`"ok"` or `"not_reported"`; absent before first attempt). */
    quotaStatus?: "ok" | "not_reported";
    /** Reason when `quotaStatus === "not_reported"` (e.g. `"unsupported_version"` for agy < 1.5.30). */
    quotaReason?: string;
  };
  /** The sign-in is at its limit until `until`. */
  resting?: HarnessSignInRest;
};

/** One session's view of its sign-in: what its opens and turns say of it. Never throws into the session. */
export type HarnessSignInWatch = {
  /** An open failed: a failure of the sign-in itself is the account's. */
  openFailed: (error: unknown) => void;
  /** A turn failed: a failure of the sign-in, or the provider's limit, is the account's. */
  turnFailed: (error: unknown) => void;
  /** Whether a turn's failure is the provider's limit, and when it lifts, where the failure says so. */
  limitOf?: (error: unknown) => { resetsAt?: number } | undefined;
  /** A turn ended well: the sign-in works. */
  turnSucceeded: () => void;
  /** What the session's status adds about the sign-in (its rest); nothing when there is nothing to say. */
  details: (now: number) => Record<string, unknown>;
};

/**
 * The sign-in and usage hook of a harness on the person's own sign-in on a paired computer (`own-sign-in-on-machine`,
 * Antigravity CLI): everything Arc does with that sign-in. Shared code calls it, read through `harnessSignIn(id)`
 * (`sign-in.ts`), and never names the harness. Where the harness may run, and that it never goes through Arc's
 * endpoint, is its definition's `login.kind`, read through `harnessRunsOnOwnSignIn`.
 */
export type HarnessSignIn = {
  /** The provider of the account Arc keeps for the sign-in on each computer: the extension's provider id. */
  provider: MachineSignInProvider;
  /** How a sentence names that account ("Google Antigravity account"). */
  accountWords: string;
  /** Optional prefix for expired sign-in start refusals (e.g. "the Google sign-in of"). */
  expiredRefusalPrefix?: string;
  /** Optional data-only harness capabilities for future central orchestration (T-f557a90b9645). */
  capabilities?: HarnessCapabilities;
  /**
   * The account on each computer carries the "Let my agents use it" switch (canon `agent-use.ts`): a harness agent on
   * it takes work only from a person's own chat while the switch is off (`harness-permissions/agent-use.ts`). What it
   * says is the account's default and the note beside the switch, which the catalogue gives every provider with a file
   * and this hook gives its own provider, which has none.
   */
  agentUseSwitch?: AgentUseProviderFacts;
  /** The sentence a start or a turn on `computer` is refused with while its sign-in rests; none while it can run. */
  restingRefusal: (params: {
    agentId: string;
    computer: HarnessSignInComputer;
    now: number;
    refused: "start" | "turn";
    /** When true, the words name neither the computer nor the sign-in's home. */
    redactLocations?: boolean;
  }) => string | undefined;
  /** One session's view of its sign-in. */
  watch: (params: {
    sessionKey: string;
    agentId: string;
    computer: HarnessSignInComputer;
    now: () => number;
    write?: HarnessSignInWrite;
  }) => HarnessSignInWatch;
  /** A session opened on `computer` with this `session/new` answer: what it says of the sign-in (its plan). */
  sessionOpened: (params: {
    sessionKey: string;
    computer: HarnessSignInComputer;
    answer: unknown;
    now: number;
    write?: HarnessSignInWrite;
  }) => void;
  /** What a turn used, from its prompt answer's `usage`: Arc's endpoint never sees the harness's calls. */
  turnUsage: (usage: unknown) => HarnessTurnUsage | undefined;
  /** The status corner's usage entries, one per computer and home a harness agent of it runs on. */
  usageEntries: () => OwnSignInUsageEntry[];
  /** The account Arc keeps for the sign-in `target` names, when there is one. */
  account: (target: MachineSignInTarget) => MachineSignInCredential | undefined;
  /** Keeps what the person told the setup on that account, and answers the account as stored after it. */
  tell: (params: {
    nodeId: string;
    home?: string;
    computerName: string;
    told: { email?: string; status?: MachineSignInStatus };
  }) => Promise<MachineSignInCredential | undefined>;
  /** `harness_setup`'s words for it: the one way it runs, and its account check. */
  setup: {
    option: (harness: HarnessDefinition) => string;
    accountCheck: (
      harness: HarnessDefinition,
      row: AgentHarnessRow | undefined,
      read: OwnSignInSetup | undefined,
    ) => HarnessSetupCheck;
  };
  /** Optional `providers` tool single-line account description for a machine sign-in row. */
  formatAccountLine?: (facts: ProviderMachineSignInLineFacts) => string;
  /** Parse stdout of the harness's read-only usage command (`canon.usage.args`) into model-group buckets. */
  parseUsageOutput?: (stdout: string) => ProviderHarnessQuotaGroup[] | undefined;
  /** Choose which reported quota group governs a start on `model` (undefined when default/unpinned). */
  quotaGroupForModel?: (
    model: string | undefined,
    groups: readonly ProviderHarnessQuotaGroup[],
  ) => ProviderHarnessQuotaGroup | undefined;
};

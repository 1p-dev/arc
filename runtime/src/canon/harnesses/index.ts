/**
 * Canon fact: the coding harnesses Arc runs, one definition each (`types.ts` says what a definition holds). Every
 * place that needs a fact about a harness reads it here: its name, logo, install, ACP launch, login, provider,
 * endpoint route, model naming and slots, settings home, hand-over, reach and MCP quirks. Copies that cannot import
 * it (the UI's) are pinned by `harnesses.ui-parity.test.ts`, the setup skills' install lines by
 * `harnesses.setup-skills.test.ts`.
 */
import { ANTIGRAVITY_HARNESS } from "./antigravity.js";
import { CLAUDE_HARNESS } from "./claude.js";
import { CODEX_HARNESS } from "./codex.js";
import { COPILOT_HARNESS } from "./copilot.js";
import { KIMI_HARNESS } from "./kimi.js";
import { OPENCODE_HARNESS } from "./opencode.js";
import { HARNESS_IDS, type HarnessDefinition, type HarnessId } from "./types.js";

export { ANTIGRAVITY_HARNESS } from "./antigravity.js";
export { CLAUDE_HARNESS } from "./claude.js";
export { CODEX_ACP_EFFORT_CONFIG_ID, CODEX_ACP_VERSION, CODEX_HARNESS } from "./codex.js";
export { COPILOT_HARNESS } from "./copilot.js";
export { KIMI_HARNESS } from "./kimi.js";
export { OPENCODE_HARNESS } from "./opencode.js";
export {
  harnessOwnDefaultModel,
  harnessOwnModelCatalogue,
  harnessOwnModelDefaultEffort,
  harnessOwnModelNote,
  harnessOwnModelOf,
  harnessOwnModelRef,
  harnessOwnModelValue,
} from "./own-models.js";
export { HARNESS_EFFORT_CATEGORY, HARNESS_IDS, HARNESS_LOGIN_KINDS, HARNESS_TRANSPORT_MODES } from "./types.js";
export type {
  HarnessArcMcpRoute,
  HarnessCapabilities,
  HarnessDefinition,
  HarnessEffort,
  HarnessEndpointModelNaming,
  HarnessEndpointSurface,
  HarnessEndpointWire,
  HarnessId,
  HarnessLoginKind,
  HarnessMachineSignInProbeSpec,
  HarnessMachineSignInStoreId,
  HarnessMachineSignInStoreKind,
  HarnessMachineSignInStoreSpec,
  HarnessMcpQuirk,
  HarnessModelControlNaming,
  HarnessModelSlots,
  HarnessNoticeKind,
  HarnessOwnModel,
  HarnessProcess,
  HarnessReach,
  HarnessReporting,
  HarnessSessionIdSource,
  HarnessSettingDelivery,
  HarnessSteeringMode,
  HarnessSubagentSessionsForm,
  HarnessTransportMode,
} from "./types.js";

const DEFINITIONS = {
  claude: CLAUDE_HARNESS,
  codex: CODEX_HARNESS,
  kimi: KIMI_HARNESS,
  opencode: OPENCODE_HARNESS,
  copilot: COPILOT_HARNESS,
  antigravity: ANTIGRAVITY_HARNESS,
} as const satisfies Record<HarnessId, HarnessDefinition>;

export const HARNESSES: Readonly<Record<HarnessId, HarnessDefinition>> = DEFINITIONS;

/** The harnesses whose login is Arc's canonical OAuth account, as a type read from their definitions (`claude`, `codex`). */
export type CanonicalLoginHarnessId = {
  [K in HarnessId]: (typeof DEFINITIONS)[K]["login"]["kind"] extends "canonical-oauth" ? K : never;
}[HarnessId];

/** True for a harness whose login is Arc's canonical OAuth account, projected into its home. */
export function isCanonicalLoginHarness(id: HarnessId): id is CanonicalLoginHarnessId {
  return HARNESSES[id].login.kind === "canonical-oauth";
}

/**
 * The harnesses whose sessions can go through Arc's endpoint (those with an `endpoint`; a harness with no sign-in of
 * its own runs only there), in the canon's order: the ones Admin > Harnesses always has a tab for, each with its own
 * account pool.
 */
export const ENDPOINT_HARNESS_IDS: readonly HarnessId[] = HARNESS_IDS.filter((id) => HARNESSES[id].endpoint);

/**
 * Harnesses as a tool's words list them: `claude (Claude Code), codex (Codex) or opencode (OpenCode)`, or by id alone.
 */
export function harnessRoster(ids: readonly HarnessId[], form: "names" | "ids" = "names"): string {
  const words = ids.map((id) => (form === "names" ? `${id} (${HARNESSES[id].displayName})` : id));
  return new Intl.ListFormat("en-GB", { type: "disjunction" }).format(words);
}

/**
 * The variable every harness routed through Arc's endpoint reads the session's endpoint key from, named by its
 * settings rather than written into them; also the name the remote-seat recipes use.
 */
export const HARNESS_ENDPOINT_KEY_ENV = "P1_SEAT_KEY";

/**
 * The variable that names the Unix socket Arc's MCP bridge exchanges a session's MCP lines over
 * (`acp/harness-client/arc-mcp-bridge-script.ts`): the gateway's own on this installation, Sidekick's on a paired
 * computer. It holds a path, never a secret; the bridge's entry and the session's process both carry it.
 */
export const HARNESS_ARC_MCP_RELAY_ENV = "PLAYER_ONE_MCP_RELAY";

/** True for a built-in harness's routing name, exactly as spelled. */
export function isHarnessId(value: unknown): value is HarnessId {
  return typeof value === "string" && (HARNESS_IDS as readonly string[]).includes(value);
}

/** A routing name as written anywhere (`" Claude "`), as the harness it names; undefined for any other. */
export function harnessIdOf(value: string | undefined): HarnessId | undefined {
  const id = value?.trim().toLowerCase();
  return isHarnessId(id) ? id : undefined;
}

export function harnessDefinition(id: HarnessId): HarnessDefinition {
  return HARNESSES[id];
}

/** The definition of the harness a routing name names, however it is cased; undefined for any other name. */
export function harnessDefinitionOf(value: string | undefined): HarnessDefinition | undefined {
  const id = harnessIdOf(value);
  return id ? HARNESSES[id] : undefined;
}

/**
 * True for a harness that runs on the person's own sign-in on one paired computer (`own-sign-in-on-machine`, Antigravity
 * CLI): never through Arc's endpoint, and only on that computer. However the name is cased; false for any other.
 */
export function harnessRunsOnOwnSignIn(value: string | undefined): boolean {
  return harnessDefinitionOf(value)?.transportMode === "machine-signed-in";
}

/** True for a harness whose chats take an account a person names (`endpoint.changesAccount`). */
export function harnessTakesNamedAccount(value: string | undefined): boolean {
  return harnessDefinitionOf(value)?.endpoint?.changesAccount !== undefined;
}

/** The technical transport mode declared for a harness, or undefined for an unknown harness id. */
export function harnessTransportModeOf(value: string | undefined): "endpoint-routed" | "machine-signed-in" | undefined {
  return harnessDefinitionOf(value)?.transportMode;
}

/** True for an endpoint-routed harness (Mode 1: consumes an Account Pool by reference). */
export function isEndpointRoutedHarness(value: string | undefined): boolean {
  return harnessDefinitionOf(value)?.transportMode === "endpoint-routed";
}

/** True for a machine-signed-in harness (Mode 2: runs on paired Sidekick machines). */
export function isMachineSignedInHarness(value: string | undefined): boolean {
  return harnessDefinitionOf(value)?.transportMode === "machine-signed-in";
}

/**
 * The provider of the account a harness on its own sign-in keeps on each computer (`google-antigravity` for
 * Antigravity CLI), however the name is cased; undefined for any other harness.
 */
export function ownSignInProviderOf(value: string | undefined): string | undefined {
  const login = harnessDefinitionOf(value)?.login;
  return login?.kind === "own-sign-in-on-machine" ? login.provider : undefined;
}

/** The harness whose own sign-in on a computer `provider`'s accounts are (`antigravity` for `google-antigravity`). */
export function ownSignInHarnessOfProvider(provider: string): HarnessId | undefined {
  return HARNESS_IDS.find((id) => ownSignInProviderOf(id) === provider);
}

/**
 * Whether a Vault binding may authenticate the harness a routing name names: any harness but one whose login is Arc's
 * canonical OAuth account projected into it, or one whose sign-in stays on its own computer and never in the Vault,
 * and any agent command Arc does not define. A stale binding left for either is refused, so the login it reads is
 * only its own.
 */
export function harnessAllowsVaultBinding(value: string | undefined): boolean {
  const kind = harnessDefinitionOf(value)?.login.kind;
  return kind !== "canonical-oauth" && kind !== "own-sign-in-on-machine";
}

/** The harness whose login is Arc's canonical OAuth account of `provider` (`anthropic` is Claude Code's), if any. */
export function canonicalLoginHarnessOf(provider: string): CanonicalLoginHarnessId | undefined {
  return HARNESS_IDS.filter(isCanonicalLoginHarness).find((id) => HARNESSES[id].provider === provider);
}

/** A harness's name as the pages say it; the name itself for one Arc does not define. */
export function harnessDisplayName(value: string): string {
  return harnessDefinitionOf(value)?.displayName ?? value;
}

/** Whether a session of this harness needs an adapter process of its own (`per-session` or no `sessionEnv`). */
export function harnessUsesOwnProcess(definition: Pick<HarnessDefinition, "acp">): boolean {
  return definition.acp.process === "per-session" || definition.acp.sessionEnv === undefined;
}

/**
 * How a harness session receives its Vault key files' paths:
 * - `"env"`: in `P1_KEY_FILE_<NAME>` environment variables (every harness on this installation, a shared-adapter
 *   harness such as Claude Code on a paired computer, which takes per-session env in `session/new`, and an own-process
 *   harness on a paired computer whose Sidekick advertises `sidekick.process:open-keys`).
 * - `"prompt"`: in the prompt header (`Arc: your key files on this computer: ...`) because an own-process harness on an
 *   older Sidekick without `sidekick.process:open-keys` starts its stream before `process.stream.key.put` writes its
 *   key files, so its process environment never holds `P1_KEY_FILE_<NAME>`.
 */
export type HarnessKeyFileDelivery = "env" | "prompt";

/** How a harness session receives its Vault key files' paths on this installation or on a paired computer. */
export function harnessKeyFileDelivery(params: {
  harness: string | Pick<HarnessDefinition, "acp"> | undefined;
  onComputer: boolean;
  /** Whether the paired computer's Sidekick advertises `sidekick.process:open-keys`. */
  openKeys?: boolean;
}): HarnessKeyFileDelivery {
  if (!params.onComputer) {
    return "env";
  }
  const definition = typeof params.harness === "string" ? harnessDefinitionOf(params.harness) : params.harness;
  if (!definition) {
    return "env";
  }
  if (!harnessUsesOwnProcess(definition)) {
    return "env";
  }
  return params.openKeys ? "env" : "prompt";
}

/**
 * Canon fact: the coding harnesses Arc runs, one definition each (`types.ts` says what a definition holds). Every
 * place that needs a fact about a harness reads it here: its name, logo, install, ACP launch, login, provider,
 * endpoint route, model naming and slots, settings home, hand-over, reach and MCP quirks. Copies that cannot import
 * it (the UI's) are pinned by `harnesses.ui-parity.test.ts`, the setup skills' install lines by
 * `harnesses.setup-skills.test.ts`.
 */
import { CLAUDE_HARNESS } from "./claude.js";
import { CODEX_HARNESS } from "./codex.js";
import { GEMINI_HARNESS } from "./gemini.js";
import { KIMI_HARNESS } from "./kimi.js";
import { OPENCODE_HARNESS } from "./opencode.js";
import { PI_HARNESS } from "./pi.js";
import { HARNESS_IDS, type HarnessDefinition, type HarnessId } from "./types.js";

export { CLAUDE_HARNESS } from "./claude.js";
export { CODEX_ACP_EFFORT_CONFIG_ID, CODEX_ACP_VERSION, CODEX_HARNESS } from "./codex.js";
export { GEMINI_HARNESS } from "./gemini.js";
export { KIMI_HARNESS } from "./kimi.js";
export { OPENCODE_HARNESS } from "./opencode.js";
export { PI_HARNESS } from "./pi.js";
export { HARNESS_IDS, HARNESS_LOGIN_KINDS } from "./types.js";
export type {
  HarnessArcMcpRoute,
  HarnessDefinition,
  HarnessEndpointModelNaming,
  HarnessEndpointSurface,
  HarnessEndpointWire,
  HarnessId,
  HarnessLoginKind,
  HarnessMcpQuirk,
  HarnessModelControlNaming,
  HarnessModelSlots,
  HarnessAcpQuirk,
  HarnessProcess,
  HarnessReach,
  HarnessSettingDelivery,
} from "./types.js";

const DEFINITIONS = {
  claude: CLAUDE_HARNESS,
  codex: CODEX_HARNESS,
  kimi: KIMI_HARNESS,
  opencode: OPENCODE_HARNESS,
  pi: PI_HARNESS,
  gemini: GEMINI_HARNESS,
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
 * The harnesses whose sessions can go through Arc's endpoint (those with an `endpoint`), in the canon's order: the
 * ones Admin > Harnesses always has a tab for, each with its own account pool.
 */
export const ENDPOINT_HARNESS_IDS: readonly HarnessId[] = HARNESS_IDS.filter((id) => HARNESSES[id].endpoint);

/** Harnesses as a tool's words list them: `claude (Claude Code), codex (Codex) or pi (Pi)`, or by id alone. */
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
 * The variable that holds the path of a session's owner-only file with the `Authorization` header a `settings-home`
 * harness sends to Arc's MCP (Pi's `mcp.json` reads it with `!cat`), named by the settings, never holding the value.
 */
export const HARNESS_ARC_MCP_AUTH_FILE_ENV = "P1_ARC_MCP_AUTH_FILE";

/**
 * Whether Arc's own MCP reaches a session of the harness where it runs (`HarnessArcMcpRoute`): on a paired computer
 * only inside its ACP connection, since no key that opens Arc's tools goes to a computer (decision 11); a harness that
 * takes it from Arc's settings home only when the session runs on that home, through Arc's endpoint; any other route
 * on this installation.
 */
export function harnessArcMcpReaches(
  definition: HarnessDefinition,
  where: { onComputer: boolean; onArcSettingsHome: boolean },
): boolean {
  const route = definition.mcp.arcMcp;
  if (where.onComputer) {
    return route === "over-acp";
  }
  return route === "settings-home" ? where.onArcSettingsHome : route !== "none";
}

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
 * Whether a Vault binding may authenticate the harness a routing name names: any harness but one whose login is Arc's
 * canonical OAuth account projected into it, and any agent command Arc does not define. A stale binding left for a
 * canonical harness is refused, so the projected login is the only one it reads.
 */
export function harnessAllowsVaultBinding(value: string | undefined): boolean {
  return harnessDefinitionOf(value)?.login.kind !== "canonical-oauth";
}

/** The harness whose login is Arc's canonical OAuth account of `provider` (`anthropic` is Claude Code's), if any. */
export function canonicalLoginHarnessOf(provider: string): CanonicalLoginHarnessId | undefined {
  return HARNESS_IDS.filter(isCanonicalLoginHarness).find((id) => HARNESSES[id].provider === provider);
}

/** A harness's name as the pages say it; the name itself for one Arc does not define. */
export function harnessDisplayName(value: string): string {
  return harnessDefinitionOf(value)?.displayName ?? value;
}

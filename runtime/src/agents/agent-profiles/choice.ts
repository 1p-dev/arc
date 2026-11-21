/**
 * The profile and tools a creator names for a new agent, checked once at the
 * tool boundary (`agent_create` and `agent_forge`). Everything after this
 * reads a `CreationProfileChoice` and never the raw arguments.
 *
 * A creating agent chooses among the lean profiles only, so that an agent
 * made for background work starts with less than one made for talking with a
 * person. It can take tools away from the profile and add none, so a choice
 * never gives the new agent more than creation without a profile does.
 *
 * Profile ids are taken exactly as the table writes them: a near spelling
 * ("Worker", a full-width "ｗｏｒｋｅｒ", the former tool group "coder", the role hint
 * "sandbox") is refused with the id to use, never mapped, so what is checked
 * is what is stored.
 *
 * Tool names are checked against the tools this instance knows and reduced to
 * the spelling the tool policy matches them on, so an alias (`bash`, `EXEC`,
 * `oc_exec`) cannot pass as a different tool. A wildcard or a `group:` entry
 * is refused: it would stand for tools nobody named.
 */

import { normalizeToolName } from "../tool-policy-shared.js";
import { isAgentProfileId, type AgentProfileId } from "./table.js";

/** The lean profiles, which are the ones a creating agent may name. */
export const CREATABLE_AGENT_PROFILE_IDS = ["worker", "coding", "public"] as const satisfies readonly AgentProfileId[];

/** Them as a sentence names them: "worker, coding or public". */
export const CREATABLE_AGENT_PROFILE_LIST = `${CREATABLE_AGENT_PROFILE_IDS.slice(0, -1).join(", ")} or ${CREATABLE_AGENT_PROFILE_IDS.at(-1)}`;

type CreatableProfileId = (typeof CREATABLE_AGENT_PROFILE_IDS)[number];

function isCreatableProfileId(value: string): value is CreatableProfileId {
  return (CREATABLE_AGENT_PROFILE_IDS as readonly string[]).includes(value);
}

/** Profiles of agents that talk with the operator, which the operator creates. */
const OPERATOR_CREATED_PROFILE_IDS: readonly string[] = ["main", "coordinator"] satisfies AgentProfileId[];

/** The longest list of tool names one creation takes, a little over the widest group. */
export const MAX_CREATION_TOOL_NAMES = 256;

const PROFILE_ID_MAX = 64;
/** A tool's name as the policy stores it: a plain identifier, as a permission request takes it. */
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

/** What the creator chose, for an agent outside a jail. A sandboxed agent keeps today's rules and has none. */
export type CreationProfileChoice = {
  /** `harness` comes only with a harness block (`agent-harness/`), never as a named profile. */
  profile: Exclude<CreatableProfileId, "public"> | "harness";
  /** Tool names to take away, in the policy's spelling. */
  deny: string[];
};

export type CreationProfileRefusal = { ok: false; error: string; message: string };

export type ParsedCreationProfile = { ok: true; choice?: CreationProfileChoice } | CreationProfileRefusal;

function refuse(error: string, message: string): CreationProfileRefusal {
  return { ok: false, error, message };
}

/** A value quoted back in a refusal: short, on one line. */
function quoted(value: string): string {
  const line = value.replace(/\p{Cc}/gu, " ");
  return `'${line.length > 40 ? `${line.slice(0, 40)}...` : line}'`;
}

function parseProfileId(raw: unknown): { ok: true; profile: CreatableProfileId } | CreationProfileRefusal {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > PROFILE_ID_MAX) {
    return refuse("unknown_profile", `profile is the id of an agent profile: ${CREATABLE_AGENT_PROFILE_LIST}.`);
  }
  if (isCreatableProfileId(raw)) {
    return { ok: true, profile: raw };
  }
  if (raw === "harness") {
    return refuse(
      "profile_comes_with_harness",
      "An agent that runs on a coding harness is made with the harness block, which gives it the harness profile; it is not named as a profile.",
    );
  }
  if (OPERATOR_CREATED_PROFILE_IDS.includes(raw)) {
    return refuse(
      "profile_operator_creates",
      `An agent with the ${raw} profile is one the operator creates, not another agent. Choose ${CREATABLE_AGENT_PROFILE_LIST}, or leave profile out.`,
    );
  }
  if (isAgentProfileId(raw)) {
    return refuse(
      "profile_reserved",
      `The ${raw} profile belongs to Arc's own ${raw} agent and is fixed by its id. Choose ${CREATABLE_AGENT_PROFILE_LIST}.`,
    );
  }
  // A near spelling of an id is refused as that id would be, and a creatable
  // one is named: never mapped, so the id checked is the id stored.
  const folded = raw.normalize("NFKC").trim().toLowerCase();
  if (isCreatableProfileId(folded)) {
    return refuse(
      "profile_spelling",
      `Profile ids are written exactly as listed: use '${folded}', not ${quoted(raw)}.`,
    );
  }
  if (folded !== raw && isAgentProfileId(folded)) {
    return parseProfileId(folded);
  }
  return refuse("unknown_profile", `There is no agent profile ${quoted(raw)}. Choose ${CREATABLE_AGENT_PROFILE_LIST}.`);
}

function parseDeniedTools(
  raw: unknown,
  isKnownTool: (name: string) => boolean,
): { ok: true; names: string[] } | CreationProfileRefusal {
  if (raw === undefined) {
    return { ok: true, names: [] };
  }
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) {
    return refuse("invalid_tools", "tools.deny is a list of tool names.");
  }
  if (raw.length > MAX_CREATION_TOOL_NAMES) {
    return refuse(
      "too_many_tools",
      `tools.deny names ${raw.length} tools; one creation takes at most ${MAX_CREATION_TOOL_NAMES}.`,
    );
  }
  const names = new Set<string>();
  for (const item of raw) {
    const name = item.trim();
    if (name.includes("*") || name.toLowerCase().startsWith("group:")) {
      return refuse(
        "tool_pattern",
        `tools.deny takes tools by name, one each; ${quoted(name)} stands for tools nobody named.`,
      );
    }
    if (!TOOL_NAME.test(name)) {
      return refuse("invalid_tools", `${quoted(name)} in tools.deny is not a tool name.`);
    }
    // The policy matches on this spelling; a name the instance knows only by
    // another spelling is taken by the one it knows.
    const known = isKnownTool(name) ? name : isKnownTool(normalizeToolName(name)) ? normalizeToolName(name) : null;
    if (!known) {
      return refuse(
        "unknown_tool",
        `There is no tool ${quoted(name)} on this instance; find the right name with context_search (attach: ["tools"]).`,
      );
    }
    names.add(known);
  }
  return { ok: true, names: [...names].toSorted() };
}

/**
 * Check a creation's `profile` and `tools` arguments. No profile and no tools
 * is creation as it was before profiles, and returns no choice. A sandboxed
 * agent may name the public profile, which is its own, and nothing else; its
 * tools stay its jail's.
 */
export function parseCreationProfile(
  input: { profile?: unknown; tools?: unknown; sandbox?: unknown },
  deps: { isKnownTool: (name: string) => boolean },
): ParsedCreationProfile {
  const sandboxed = input.sandbox === true;
  // A null is an argument left out, as a model often writes one.
  const profile = input.profile ?? undefined;
  const toolsArg = input.tools ?? undefined;
  if (profile === undefined) {
    return toolsArg === undefined
      ? { ok: true }
      : refuse(
          "tools_need_profile",
          "tools are taken from a profile: name the profile too ('worker' is the profile of an ordinary agent).",
        );
  }
  const parsed = parseProfileId(profile);
  if (!parsed.ok) {
    return parsed;
  }
  if (sandboxed) {
    if (parsed.profile !== "public") {
      return refuse(
        "sandbox_profile_is_public",
        "A sandboxed agent's profile is public: pass profile 'public' or leave it out.",
      );
    }
    if (toolsArg !== undefined) {
      return refuse(
        "sandbox_tools_fixed",
        "A sandboxed agent's tools are fixed by its jail; leave tools out. Its owner asks for changes with permission_request.",
      );
    }
    return { ok: true };
  }
  if (parsed.profile === "public") {
    return refuse(
      "public_needs_sandbox",
      "public is the profile of a sandboxed, customer-facing agent: pass sandbox: true with it (read the agent-sandboxed skill first), or choose worker or coding.",
    );
  }
  const tools = toolsArg ?? {};
  if (typeof tools !== "object" || Array.isArray(tools)) {
    return refuse("invalid_tools", "tools is an object with deny, a list of tool names.");
  }
  const extra = Object.keys(tools).find((key) => key !== "deny");
  if (extra !== undefined) {
    return refuse(
      "invalid_tools",
      `tools takes deny, not ${quoted(extra)}: creation takes tools from a profile and adds none.`,
    );
  }
  const deny = parseDeniedTools((tools as { deny?: unknown }).deny, deps.isKnownTool);
  if (!deny.ok) {
    return deny;
  }
  return { ok: true, choice: { profile: parsed.profile, deny: deny.names } };
}

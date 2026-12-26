/**
 * The two tools an agent messages a teammate's session with, and when a
 * policy holds the second in place of the first.
 *
 * `teammate` starts chats, sends and waits. `teammate_send` only sends to a
 * session that exists (tools/teammate-send-tool.ts). The main, coordinator
 * and worker groups hold both, and which one a session takes is its own
 * (team-chat/reply-tool.ts; Frank, 2026-11-11: "we can prefer teammate send
 * for most cases"). Creation with the coding profile holds `teammate_send` in
 * `teammate`'s place (agent-profiles/table.ts, `inPlaceOf`; Frank: "coders
 * aren't starting sub tasks usually").
 *
 * `teammate` is on the floor an ordinary agent keeps whatever its policy says,
 * so a deny alone never takes it away. The floor exists so that such an agent
 * can always answer a teammate, and `teammate_send` does that. A policy that
 * denies `teammate` and grants `teammate_send` therefore keeps the send-only
 * form and nothing of `teammate`: the three places that hold the floor
 * (visibility.ts, allowlist.ts, registry/provision-tool-policy.ts) all ask
 * `holdsTeammateSendInstead`, so they cannot disagree. Since the groups hold
 * both, an agent of one that denies `teammate` on its Tools tab holds the
 * send-only form in its place too; any other policy keeps `teammate` on the
 * floor. The send-only form is on the floor only for the held-in-place shape:
 * an instance allowlist that names `teammate` and not `teammate_send` leaves
 * an agent that holds both with `teammate` alone in its runs, while the texts
 * that read its policy still name `teammate_send`. No default instance has
 * such an allowlist.
 *
 * The floor follows the tool (required-runtime-tools.ts): for that policy
 * `teammate_send` is the name the runtime's policy pipeline may not drop, as
 * `teammate` is for every other ordinary agent.
 *
 * The texts that name a tool to an agent name the one it holds: the reply
 * route of an incoming team message (team-chat/reply-tool.ts) and the refusal
 * of a load (`teammateToolHeldInPlaceOf`, read by tools-load-gate.ts).
 */

export const TEAMMATE_TOOL_NAME = "teammate";
export const TEAMMATE_SEND_TOOL_NAME = "teammate_send";

type PolicyLists = {
  readonly allow?: readonly string[];
  readonly alsoAllow?: readonly string[];
  readonly deny?: readonly string[];
};

function isSameToolName(entry: string, target: string): boolean {
  const lower = entry.trim().toLowerCase();
  return lower === target || lower === `oc_${target}`;
}

/** Whether this policy holds `teammate_send` in place of `teammate`: it denies the one by name and grants the other. */
export function holdsTeammateSendInstead(policy: PolicyLists | null | undefined): boolean {
  if (
    !policy?.deny?.some((name) => isSameToolName(name, TEAMMATE_TOOL_NAME)) ||
    policy.deny.some((name) => isSameToolName(name, TEAMMATE_SEND_TOOL_NAME))
  ) {
    return false;
  }
  return Boolean(
    policy.alsoAllow?.some((name) => isSameToolName(name, TEAMMATE_SEND_TOOL_NAME)) ||
    policy.allow?.some((name) => isSameToolName(name, TEAMMATE_SEND_TOOL_NAME)),
  );
}

/**
 * For a name of the pair that an agent's allowlist does not hold: the other
 * one, when the allowlist holds it. A coding agent asked for `teammate` holds
 * `teammate_send` in its place, and an agent with `teammate` that is asked for
 * `teammate_send` (the `arc` toolset names both, so that either kind of agent
 * is equipped by one load) already sends with `teammate`. Neither is a gap in
 * the policy to take to the operator.
 */
export function teammateToolHeldInPlaceOf(
  name: string,
  allowlist: ReadonlySet<string> | null | undefined,
): string | undefined {
  const other =
    name === TEAMMATE_TOOL_NAME
      ? TEAMMATE_SEND_TOOL_NAME
      : name === TEAMMATE_SEND_TOOL_NAME
        ? TEAMMATE_TOOL_NAME
        : undefined;
  return other && allowlist && !allowlist.has(name) && allowlist.has(other) ? other : undefined;
}

/**
 * What an agent does about a refused name of the pair when it holds the other
 * (`held`). A lowercase phrase that reads where `policyDeniedRemedy`'s does
 * (not-found.ts), which hands out this one when told what the agent holds.
 */
export function heldInPlaceRemedy(held: string): string {
  return held === TEAMMATE_SEND_TOOL_NAME
    ? `use ${TEAMMATE_SEND_TOOL_NAME}, which this agent holds in its place: load it with tools_load if it is not loaded, then ` +
        `${TEAMMATE_SEND_TOOL_NAME}(sessionKey or label, message) sends to a session that exists. It starts no chat and waits for no reply`
    : `use ${TEAMMATE_TOOL_NAME}, which this agent holds and which sends with action "send"`;
}

/**
 * Of the names toolsets expanded to, the one of the pair this session does not
 * take, when the toolsets name both, the agent holds both, and the call does
 * not name it on its own. The `arc` toolset names both so that one load equips
 * any session; each session loads the one it takes (`taken`,
 * team-chat/reply-tool.ts), so that nobody carries both by default. An agent
 * that holds one of them loads that one by the gate alone, and one that holds
 * neither is told of both, as before. A name asked for by name is always loaded.
 */
export function spareTeammateToolOfToolsets(
  fromToolsets: Iterable<string>,
  named: readonly string[],
  taken: () => string,
  allowlist: ReadonlySet<string> | null,
): string | undefined {
  const expanded = new Set(fromToolsets);
  if (!expanded.has(TEAMMATE_TOOL_NAME) || !expanded.has(TEAMMATE_SEND_TOOL_NAME)) {
    return undefined;
  }
  if (allowlist && !(allowlist.has(TEAMMATE_TOOL_NAME) && allowlist.has(TEAMMATE_SEND_TOOL_NAME))) {
    return undefined;
  }
  const spare = taken() === TEAMMATE_TOOL_NAME ? TEAMMATE_SEND_TOOL_NAME : TEAMMATE_TOOL_NAME;
  return named.includes(spare) ? undefined : spare;
}

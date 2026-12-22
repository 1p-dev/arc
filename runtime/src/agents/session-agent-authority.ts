import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { isEngramAgentId } from "../engram/runtime-policy.js";
import { isValidAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import { isRegisteredAgentId, resolveSessionAgentId } from "./agent-scope.js";
import { harnessSessionKeyAuthority } from "./harness-permissions/index.js";
import { isImportedAgentId } from "./policy/imported-agents.js";

/** Canonical authority check for a session principal at an execution boundary. */
export function isAuthorizedSessionAgent(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  entry?: SessionEntry;
}): boolean {
  const parsed = parseAgentSessionKey(params.sessionKey);
  if (params.sessionKey.trim().toLowerCase().startsWith("agent:") && !parsed) {
    return false;
  }
  if (parsed && !isValidAgentId(parsed.agentId)) {
    return false;
  }
  const agentId = resolveSessionAgentId({ sessionKey: params.sessionKey, config: params.cfg });
  if (isEngramAgentId(agentId) || agentId === "passthrough") {
    return false;
  }
  // An imported (`a2a`) agent is registered and rostered, and executes on the
  // instance that published it. Registration and dispatch eligibility are
  // separate claims, so it is refused here for the same reason `passthrough`
  // is: it exists, and no local session authority can start it. Section 02's
  // adapter dispatches it through the remote path, which does not come via
  // this check. Refusing centrally is what keeps chat, teammate delivery,
  // subagent spawn, ACP spawn, session input, tool invocation and the node
  // event surfaces from each needing their own guard and each being the one
  // that gets forgotten.
  if (isImportedAgentId(agentId)) {
    return false;
  }
  // An ACP chat, and a harness agent's key that is no ACP chat, are the
  // harness rules' to answer (`harness-permissions/session.ts`), here for every
  // door at once.
  const harness = harnessSessionKeyAuthority({
    sessionKey: params.sessionKey,
    entry: params.entry,
    agentId,
    cfg: params.cfg,
  });
  if (harness !== "not_a_harness_key") {
    return harness === "allowed";
  }
  return isRegisteredAgentId(params.cfg, agentId);
}

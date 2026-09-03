import { isRegisteredAgentId } from "../agents/agent-scope.js";
import { loadConfig } from "../config/config.js";
import { registerProjectEntityPresenceCheck } from "./entity-presence.js";

/**
 * Teach the project store which agents still exist.
 *
 * Jobs and contact lists are registered by the orchestration plugin because it
 * owns their tables. Agents have no such owner outside the runtime, so without
 * this the store treated every agent id as unknown and accepted membership for
 * ids that never named an agent. Registration -- the composed `agents.list`
 * projection -- is the only existence authority: a session key, a workspace
 * directory or an existing membership row is not proof that an agent exists.
 */
export function registerAgentProjectEntityPresenceCheck(): void {
  registerProjectEntityPresenceCheck("agent", (entityId) => {
    // A throw reads as "unknown", which leaves membership writable.
    const config = loadConfig();
    const registrations = config.agents?.list;
    // An absent or empty list is the shape of a configuration that has not
    // composed its agents rather than an instance without any, and boot
    // sanitization can produce exactly that by dropping a schema-invalid
    // `agents` entry. Answering "absent" from it would let the boot purge
    // delete every agent membership on the instance, so say nothing instead.
    if (!Array.isArray(registrations) || registrations.length === 0) {
      throw new Error("agent_registrations_unavailable");
    }
    return isRegisteredAgentId(config, entityId);
  });
}

// The name an imported conversation has here.
//
// Derived from the source and the source's own id for the chat, so importing the
// same export twice names the same chats, and the second import is a collision
// the plan skips rather than a set of duplicates. The key has the web chat's
// shape (`agent:<agentId>:aa:<uuid>`, what the browser mints for every chat a
// person starts), so an imported chat carries on as a web chat: cards, approvals
// and tabs reach it like any other.

import { v5 as uuidv5 } from "uuid";
import { PASSTHROUGH_OPERATOR_SCOPE } from "../../agents/policy/system-agents.js";

// Fixed namespaces, one per derived id. Changing either renames every chat
// imported before the change, so a second import would duplicate them.
const CHAT_KEY_NAMESPACE = "6f1c3e2a-9b7d-4d2e-8a55-3c0f7e1b9d42";
const SESSION_ID_NAMESPACE = "b2d8e4f6-1a3c-4e5b-9d7f-0c2e4a6b8d10";

function sourceName(source: string, sourceId: string): string {
  // JSON keeps the two fields apart whatever they contain: no separator a
  // source id could also hold can make two conversations one name.
  return JSON.stringify([source.trim().toLowerCase(), sourceId]);
}

/** `agent:<agentId>:aa:<uuid>` for one conversation of one source. */
export function importedChatKey(agentId: string, source: string, sourceId: string): string {
  return `agent:${agentId}:${PASSTHROUGH_OPERATOR_SCOPE}:${uuidv5(sourceName(source, sourceId), CHAT_KEY_NAMESPACE)}`;
}

/**
 * The transcript generation an imported chat starts with. Stable for the same
 * reason; the restore seam mints a fresh one when the slot is taken.
 */
export function importedSessionId(source: string, sourceId: string): string {
  return uuidv5(sourceName(source, sourceId), SESSION_ID_NAMESPACE);
}

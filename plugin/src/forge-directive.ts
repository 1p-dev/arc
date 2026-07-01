/**
 * Forge session flag + system-prompt directive.
 *
 * `forgeActiveSessions` is a process-local hot-cache of sessions where the
 * operator has the forge catalogue open (set by the `forge.session.activate`
 * RPC). It drives forge/create-agent skill force-loading for this gateway
 * lifetime. Live pane awareness no longer rides a server-side rider: it travels
 * as a hidden `site-context` marker in the user message (built in the UI from
 * forgeContextBus), so custom-prompt mode can't drop it and the prompt prefix
 * stays cache-stable.
 */

import * as nodePath from "path";
import * as os from "os";

export const forgeActiveSessions = new Map<string, number>();

export function isForgeSession(sessionKey: string): boolean {
  if (!sessionKey) return false;
  return forgeActiveSessions.has(sessionKey);
}

export function buildForgeSessionDirective(): string {
  // Emit absolute paths so main doesn't guess a prefix and hit ENOENT (cwd at
  // runtime is the agent workspace, not the openclaw root).
  const openclawHome = nodePath.join(os.homedir(), ".openclaw");
  const forgeSkillPath = nodePath.join(openclawHome, "skills-main", "forge", "SKILL.md");
  const forgeCataloguePath = nodePath.join(openclawHome, "skills-main", "forge", "CATALOGUE.md");
  return [
    "## Forge session",
    "The operator has the Agent Forge catalogue open (a read-only browse/select pane in the right panel). Help them pick and create an agent; don't drift into generic assistant chat.",
    "",
    "The pane's live state (mode, filter, selected template) arrives as a hidden `site-context` marker on the operator's latest message -- read it before replying.",
    "",
    "**Required first step (before replying)**:",
    `1. \`read_file\` \`${forgeSkillPath}\` -- the governing behaviour spec (the catalogue verbs, and how creation works via the \`agent_forge\` tool once the operator picks one).`,
    `2. \`read_file\` \`${forgeCataloguePath}\` -- the full catalogue of bundled agent templates. This is the ONLY matching surface when the operator describes what they need ("a blog writer", "something for app store") -- pick 3-6 best-fit ids and call \`forge.gallery.filter(templateIds: [<ids>])\`. Never pass \`query\` with a raw phrase -- the server rejects it.`,
    "3. Follow the create-agent skill for the conversation flow and decision tree.",
    "",
    "Paths are absolute -- do not add prefixes. Read both files fresh each forge session; do not guess template ids from memory.",
  ].join("\n");
}

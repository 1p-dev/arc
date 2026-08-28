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
import { getConfigHome } from "openclaw/plugin-sdk/easy-paths";

export const forgeActiveSessions = new Map<string, number>();

export function isForgeSession(sessionKey: string): boolean {
  if (!sessionKey) return false;
  return forgeActiveSessions.has(sessionKey);
}

export function buildForgeSessionDirective(): string {
  // Emit absolute paths so main doesn't guess a prefix and hit ENOENT (cwd at
  // runtime is the agent workspace, not the openclaw root).
  const openclawHome = getConfigHome();
  const forgeSkillPath = nodePath.join(openclawHome, "skills-main", "forge", "SKILL.md");
  return [
    "## Forge session",
    "The operator has the Agent Forge catalogue open (a read-only browse/select pane in the right panel). Help them pick and create an agent; don't drift into generic assistant chat.",
    "",
    "The pane's live state (mode, filter, selected template) arrives as a hidden `site-context` marker on the operator's latest message -- read it before replying.",
    "",
    "**Required first step (before replying)**:",
    `1. \`read_file\` \`${forgeSkillPath}\` -- the governing behaviour spec (the catalogue verbs, and how creation works via the \`agent_forge\` tool once the operator picks one).`,
    '2. When the operator describes what they need ("a blog writer", "something for app store"), match with `context_search({ keywords: "<their words>", providers: { forge_templates: 20, fts5: 0, skills: 0, flows: 0, triggers: 0, tools: 0, fold: 0 }, verbose: true, relaxed: true })` -- it returns the full section for each matching template (and any existing team agents that already cover the need). Reason over the sections, pick the 3-6 genuinely best-fit ids, and call `forge.gallery.filter(templateIds: [<ids>])`. Never guess ids; never pass `query` with a raw phrase to the filter -- the server rejects it.',
    "3. Follow the create-agent skill for the conversation flow and decision tree.",
    "",
    "The skill path is absolute -- do not add a prefix. Read it fresh each forge session; never guess template ids from memory -- the template search is the matching surface.",
  ].join("\n");
}

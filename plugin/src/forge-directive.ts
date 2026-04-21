/**
 * Forge session state + system-prompt directive.
 *
 * Two process-local maps back the forge flow:
 *   - `forgeActiveSessions` is a hot-cache of sessions currently marked
 *     as forge. Durable state lives in session_index (kind = "forge");
 *     this map just keeps prompt-time lookups cheap within one gateway
 *     lifetime.
 *   - `forgeSessionStates` is the live pane state published by the UI
 *     via the `forge.session.state` RPC. Read to compose a rich live
 *     rider into the system prompt (custom-prompt mode discards the
 *     client's extraSystemPrompt, so the UI cannot inject it directly).
 */

import * as nodePath from "path";
import * as os from "os";
import { sessionIndexGet } from "./session-index.js";

export const forgeActiveSessions = new Map<string, number>();

export function isForgeSession(sessionKey: string): boolean {
  if (!sessionKey) return false;
  if (forgeActiveSessions.has(sessionKey)) return true;
  return sessionIndexGet(sessionKey)?.kind === "forge";
}

export interface ForgeSessionState {
  mode: "gallery" | "preview" | "blank" | "building" | null;
  selectedTemplate: {
    id: string;
    name: string;
    title: string;
    description?: string;
    domain?: string;
    sandbox?: boolean;
  } | null;
  filter: { query?: string; domains?: string[]; templateIds?: string[] } | null;
  draft: {
    id?: string;
    name?: string;
    title?: string;
    description?: string;
    domain?: string;
    sandbox?: boolean;
    owner?: string;
    channel?: string;
    roleBody?: string;
  } | null;
  ts: number;
}

export const forgeSessionStates = new Map<string, ForgeSessionState>();

export function buildForgeSessionDirective(sessionKey?: string): string {
  // Emit the absolute paths so main doesn't guess prefix and land on ENOENT.
  // cwd at runtime is the agent workspace, not the openclaw root, so relative
  // paths would need a ../../ prefix that is fragile.
  const openclawHome = nodePath.join(os.homedir(), ".openclaw");
  const forgeSkillPath = nodePath.join(openclawHome, "skills-main", "forge", "SKILL.md");
  const forgeCataloguePath = nodePath.join(openclawHome, "skills-main", "forge", "CATALOGUE.md");
  const base = [
    "## Forge session",
    "This session is the Agent Forge. The operator is choosing, shaping, or creating an agent. Stay in forge-flow mode; don't drift into generic assistant chat.",
    "",
    "**Modes**: `gallery` (browse templates) → `preview` (one tile selected) → operator clicks **Forge this** and the commit fires. `blank` is a separate form for building from scratch. There is no editable building-card step between preview and commit -- any overrides main wants (sandbox toggle, channel, owner) go through `forge.set_field` while the pane is in preview, and are applied at commit time.",
    "",
    "**Required first step (before replying)**:",
    `1. \`read_file\` \`${forgeSkillPath}\` -- the governing behaviour spec (modes, panel_command verbs, operator patterns).`,
    `2. \`read_file\` \`${forgeCataloguePath}\` -- the full catalogue of bundled agent templates, one section per template. This is the ONLY matching surface when the operator describes what they need (\"a blog writer\", \"something for app store\") -- pick 3-6 best-fit ids from it and call \`forge.gallery.filter(templateIds: [<ids>])\`. Never pass \`query\` with a raw phrase -- the server will reject it.`,
    "3. Follow the create-agent skill for the conversation flow and decision tree.",
    "",
    "Paths above are absolute -- do not add prefixes or guess variants. Both files must be read fresh each Forge session; do not guess template ids from memory.",
  ];
  const state = sessionKey ? forgeSessionStates.get(sessionKey) : null;
  if (!state || !state.mode) {
    base.push("");
    base.push("No pane state published yet -- operator has just opened the Forge. Read the two files above, then wait for them to describe what they want or pick a tile.");
    return base.join("\n");
  }

  base.push("");
  base.push(`**Current Forge pane state** (published by the UI):`);
  base.push("");
  base.push(`- Mode: \`${state.mode}\``);

  if (state.mode === "gallery") {
    if (state.filter && (state.filter.query || state.filter.domains?.length || state.filter.templateIds?.length)) {
      base.push("- Active gallery filter:");
      if (state.filter.query) base.push(`  - query: "${state.filter.query}"`);
      if (state.filter.domains?.length) base.push(`  - domains: ${state.filter.domains.join(", ")}`);
      if (state.filter.templateIds?.length) base.push(`  - templateIds: ${state.filter.templateIds.join(", ")}`);
    } else {
      base.push("- No filter active; all tiles are visible.");
    }
    base.push("- If the operator describes a need this turn, read CATALOGUE.md if you haven't already, pick ids, and call `forge.gallery.filter(templateIds: [...])`. If they name a template directly, call `forge.select_template(templateId: \"<id>\")` to jump to preview.");
  } else if (state.mode === "preview" && state.selectedTemplate) {
    const t = state.selectedTemplate;
    base.push(`- The operator is previewing: **${t.name}** -- ${t.title}`);
    base.push(`- Template id: \`${t.id}\``);
    if (t.description) base.push(`- Description: ${t.description}`);
    if (t.sandbox) base.push(`- Customer-facing (sandboxed) by default`);
    base.push("");
    base.push(`Refer to them by name ("${t.name}") in replies. If the operator wants overrides (sandboxed variant, channel, owner), apply them via \`forge.set_field\` BEFORE they press Forge this -- set_field in preview mode stashes values for the commit payload, so sandbox/channel/etc. get applied when the button fires. Do NOT call \`forge.start_building\` (legacy, no-op). The operator presses "Forge this"; do not commit on their behalf.`);
  } else if (state.mode === "blank" && state.draft) {
    const d = state.draft;
    base.push(`- Blank form state:`);
    base.push(`  - Name: ${d.name || "(empty)"}`);
    base.push(`  - Role: ${d.title || "(empty)"}`);
    base.push(`  - Purpose: ${d.description || "(empty)"}`);
    base.push(`  - Audience: ${d.sandbox ? "Customer-facing (sandboxed)" : "Internal"}`);
    if (d.roleBody?.trim()) {
      base.push(`  - Personality / Approach / Role body:`);
      base.push("```markdown");
      base.push(d.roleBody);
      base.push("```");
    } else {
      base.push(`  - Personality / Approach / Role: empty`);
    }
  } else if (state.mode === "building" && state.draft) {
    const d = state.draft;
    base.push(`- Draft being built:`);
    if (d.name) base.push(`  - Name: ${d.name}`);
    if (d.title) base.push(`  - Role: ${d.title}`);
    if (d.description) base.push(`  - Purpose: ${d.description}`);
    if (d.sandbox) base.push(`  - Customer-facing (sandboxed)`);
    if (d.channel) base.push(`  - Channel: ${d.channel}`);
    if (state.selectedTemplate) base.push(`  - Seeded from: ${state.selectedTemplate.name}`);
    if (d.roleBody?.trim()) {
      base.push("");
      base.push("Current ROLE.md body:");
      base.push("```markdown");
      base.push(d.roleBody);
      base.push("```");
    }
  }
  return base.join("\n");
}

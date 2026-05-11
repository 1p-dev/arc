/**
 * skills_load -- load one or more skills by exact name.
 *
 * Resolution order (see ../skill-resolution.ts):
 *   1. Workspace-local SKILL.md (agent workspace, depth 1-2)
 *   2. ~/.openclaw/skills-<role>/<name>/SKILL.md  (role-scoped)
 *   3. ~/.openclaw/skills/<name>/SKILL.md         (global synced)
 *   4. ~/.openclaw/skill-data/<name>/SKILL.md     (child skills)
 *
 * Each hit returns the raw SKILL.md with a one-line source header. If a
 * `NOTES.md` sits next to the SKILL.md, its contents are appended under a
 * `## Skill Notes` section so accumulated lessons surface every time the
 * skill loads.
 *
 * When multiple skills are requested, every hit is concatenated into a
 * single result (each block separated by `---`) and every miss is rolled
 * into a single trailing suggestions block.
 *
 * On a single miss with no other hits: returns fuzzy-search suggestions
 * so the agent can retry with one of the exact names.
 *
 * This tool does NOT promote the skill into the system prompt. Use
 * skills_promote for that.
 */

import { searchSkills, type SearchableSkill } from "../skills-sync.js";
import { resolveAgentSkillRole } from "../agent-role.js";
import { resolveEffectiveHintedSkills } from "../prompt-config.js";
import { resolveSkill, readSkillNotes } from "../skill-resolution.js";

function formatHit(name: string, source: string, filePath: string, content: string, notes: string | null): string {
  const head = `# Skill: ${name}\nSource: ${source} (\`${filePath}\`)\n\n${content}`;
  if (!notes || !notes.trim()) return head;
  const sep = content.endsWith("\n") ? "" : "\n";
  return `${head}${sep}\n## Skill Notes\n\nLessons accumulated from earlier sessions. Treat these as authoritative corrections to the skill body above.\n\n${notes.trim()}\n`;
}

function collectNames(params: Record<string, unknown>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  if (Array.isArray(params.skills)) {
    for (const n of params.skills) push(n);
  } else if (typeof params.skills === "string") {
    // tolerate `skills` passed as a string
    push(params.skills);
  }
  if (Array.isArray(params.skill)) {
    for (const n of params.skill) push(n);
  } else {
    push(params.skill);
  }
  return out;
}

function formatSuggestions(name: string, suggestions: SearchableSkill[]): string {
  if (suggestions.length === 0) {
    return [
      `## No skill matched "${name}"`,
      "",
      "No close matches. Try:",
      "- `skills_search` with a capability description (e.g. \"send email\", \"design a form\")",
      "- `skills_refresh` if you recently installed a skill",
      "- the `skill-catalogue` skill for discovery guidance",
    ].join("\n");
  }
  const lines = suggestions.map((s) => {
    const src = s.isWorkspaceLocal ? "workspace" : s.tier === "deferred" ? "global/deferred" : "global";
    const desc = s.description ? ` — ${s.description}` : "";
    return `- **${s.name}** [${src}]${desc}\n  \`${s.path}\``;
  });
  return [
    `## No skill matched "${name}"`,
    "",
    "Closest matches — retry with one of these exact names:",
    "",
    ...lines,
  ].join("\n");
}

export function createSkillsLoadTool(workspaceDir?: string, agentId?: string) {
  const agentRole = agentId ? resolveAgentSkillRole(agentId) ?? undefined : undefined;
  const hintedSkillsPromise = agentId
    ? resolveEffectiveHintedSkills(agentId, workspaceDir)
    : Promise.resolve(undefined);
  return {
    name: "skills_load",
    label: "Load Skill",
    description:
      "Load one or more skills by exact name. Whenever you know you need more than one skill, pass them together in `skills` (array) -- a single call returns every skill's SKILL.md plus its NOTES.md (accumulated lessons from prior sessions) in one merged result, separated by `---`. Do NOT make sequential `skills_load` calls when you already know the names. A single `skill` (string) is still accepted for the one-skill case. Misses fall back to fuzzy-match suggestions so you can retry with the exact names. Workspace-local skills take precedence over global skills.",
    parameters: {
      type: "object",
      properties: {
        skill: {
          type: "string",
          description:
            "Exact name of a single skill to load (e.g. 'frontend-design'). For multiple skills, prefer `skills`.",
        },
        skills: {
          type: "array",
          items: { type: "string" },
          description:
            "Array of exact skill names to load in one call (e.g. ['frontend-design', 'refero-styles']). Each hit is concatenated into one response with its own header and merged NOTES.md. Use this whenever you know you need more than one skill -- it saves a round trip.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const names = collectNames(params);
      if (names.length === 0) {
        return "skills_load: error | provide `skill` (string) or `skills` (non-empty array of strings)";
      }

      const resolved = await Promise.all(
        names.map(async (name) => {
          const hit = await resolveSkill(name, workspaceDir, agentId);
          if (!hit) return { name, hit: null as null };
          const notes = await readSkillNotes(hit.dir);
          return { name, hit, notes };
        }),
      );

      const hits = resolved.filter((r): r is { name: string; hit: NonNullable<typeof r.hit>; notes: string | null } => r.hit !== null);
      const misses = resolved.filter((r) => r.hit === null).map((r) => r.name);

      // Single-skill backward-compatible shape: when caller asked for exactly
      // one name, return exactly what the old tool returned (no header, no
      // separator) -- agents that depended on the old format keep working.
      if (names.length === 1) {
        const only = resolved[0];
        if (only.hit) {
          return formatHit(only.name, only.hit.source, only.hit.skillFile, only.hit.content, only.notes ?? null);
        }
        const hintedSkills = await hintedSkillsPromise;
        const suggestions = await searchSkills(only.name, 8, workspaceDir, agentRole, hintedSkills);
        // Single-miss legacy heading uses `#`, not `##`.
        const body = formatSuggestions(only.name, suggestions).replace(/^## /, "# ");
        return body;
      }

      const sections: string[] = [];
      if (hits.length > 0) {
        const summary =
          hits.length === names.length
            ? `Loaded ${hits.length} skill(s): ${hits.map((h) => h.name).join(", ")}`
            : `Loaded ${hits.length}/${names.length} skill(s): ${hits.map((h) => h.name).join(", ")} (missed: ${misses.join(", ")})`;
        sections.push(`> ${summary}`);
        for (const h of hits) {
          sections.push(formatHit(h.name, h.hit.source, h.hit.skillFile, h.hit.content, h.notes ?? null));
        }
      }

      if (misses.length > 0) {
        const hintedSkills = await hintedSkillsPromise;
        const missBlocks = await Promise.all(
          misses.map(async (name) => formatSuggestions(name, await searchSkills(name, 6, workspaceDir, agentRole, hintedSkills))),
        );
        if (hits.length === 0) {
          // All misses -- lead with a top-level heading so agents notice.
          sections.push(`# No skills matched: ${misses.join(", ")}`, ...missBlocks);
        } else {
          sections.push(...missBlocks);
        }
      }

      return sections.join("\n\n---\n\n");
    },
  };
}

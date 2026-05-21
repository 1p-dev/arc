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
 * Pass `persistent: true` to also pin every successfully-loaded skill into
 * the session's force-loaded set -- the SKILL.md content is rebuilt into the
 * system prompt on every future turn (survives compaction). This subsumes
 * the old `skills_promote` tool. Default false: one-shot inline (content
 * lives in this turn's tool result and may be compacted away).
 */

import { searchSkills, type SearchableSkill } from "../skills-sync.js";
import { resolveAgentSkillRole } from "../agent-role.js";
import { resolveEffectiveHintedSkills } from "../prompt-config.js";
import { resolveSkill, readSkillNotes } from "../skill-resolution.js";
import { loadSkill } from "../skills-visibility.js";

function formatHit(name: string, source: string, filePath: string, content: string, notes: string | null): string {
  const head = `# Skill: ${name}\nSource: ${source} (\`${filePath}\`)\n\n${content}`;
  if (!notes || !notes.trim()) return head;
  const sep = content.endsWith("\n") ? "" : "\n";
  return `${head}${sep}\n## Skill Notes\n\n${notes.trim()}\n`;
}

function formatPreview(name: string, source: string, filePath: string, content: string): string {
  // Frontmatter (everything up to and including the closing `---`) + first ~10 body lines.
  const lines = content.split("\n");
  let bodyStart = 0;
  if (lines[0]?.trim() === "---") {
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].trim() === "---") { bodyStart = i + 1; break; }
    }
  }
  const frontmatter = lines.slice(0, bodyStart).join("\n");
  const bodyLines = lines.slice(bodyStart).filter((l, i, arr) => l.trim() !== "" || (i > 0 && arr[i-1].trim() !== ""));
  const previewBody = bodyLines.slice(0, 12).join("\n");
  const truncatedMarker = bodyLines.length > 12 ? `\n\n_… preview truncated (${bodyLines.length - 12} more body lines; call skills_load without preview to see full). Skill is ${content.length.toLocaleString()} chars._` : "";
  return `# Skill: ${name} (preview)\nSource: ${source} (\`${filePath}\`)\n\n${frontmatter}\n\n${previewBody}${truncatedMarker}`;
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

export function createSkillsLoadTool(workspaceDir?: string, agentId?: string, registrationSessionKey?: string) {
  const agentRole = agentId ? resolveAgentSkillRole(agentId) ?? undefined : undefined;
  const hintedSkillsPromise = agentId
    ? resolveEffectiveHintedSkills(agentId, workspaceDir)
    : Promise.resolve(undefined);
  return {
    name: "skills_load",
    label: "Load Skill",
    description:
      "Load one or more skills by exact name. Max 3 skills per call (load more in follow-up calls). Returns each skill's SKILL.md plus its NOTES.md in one merged result.\n\n" +
      "Pass `preview: true` to get only the frontmatter + first ~10 body lines of each skill — cheap scan to decide whether to load the full skill. Use this when you're not sure a skill is the right one.\n\n" +
      "Pass `persistent: true` to pin each loaded skill into the session's force-loaded set (rebuilt into the system prompt every turn, survives compaction).\n\n" +
      "Workspace-local skills take precedence over global. Misses fall back to fuzzy-match suggestions.",
    parameters: {
      type: "object",
      properties: {
        skill: {
          type: "string",
          description: "Exact name of a single skill to load. For multiple, prefer `skills` (max 3).",
        },
        skills: {
          type: "array",
          items: { type: "string" },
          maxItems: 3,
          description: "Array of exact skill names to load in one call (max 3). For 4+ skills, make multiple calls.",
        },
        preview: {
          type: "boolean",
          description: "When true, return only frontmatter + first ~10 body lines per skill. Cheap scan before committing to a full load.",
        },
        persistent: {
          type: "boolean",
          description: "When true, pins every loaded skill into the system prompt for the rest of this session. Ignored when preview:true.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>, ctx?: any) {
      const sessionKey = ctx?.sessionKey || registrationSessionKey || "";
      const preview = params.preview === true;
      const persistent = params.persistent === true && !preview;
      const names = collectNames(params);
      if (names.length === 0) {
        return "skills_load: error | provide `skill` (string) or `skills` (non-empty array of strings)";
      }
      if (names.length > 3) {
        return `skills_load: error | max 3 skills per call (got ${names.length}: ${names.join(", ")}). Split into multiple calls.`;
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

      // Persistent mode: pin every successful hit into SessionEntry.loadedSkills
      // so SKILL.md content is rebuilt into the system prompt on every future
      // turn (subsumes the old skills_promote tool). Skipped silently if no
      // sessionKey / agentId -- one-shot still works.
      const persistedNames: string[] = [];
      if (persistent && sessionKey && agentId) {
        for (const h of hits) {
          await loadSkill(agentId, sessionKey, h.name);
          persistedNames.push(h.name);
        }
      }
      const persistFooter = persistedNames.length > 0
        ? `\n\n---\n\n_Pinned for the rest of this session (${persistedNames.length} skill${persistedNames.length === 1 ? "" : "s"}): ${persistedNames.join(", ")}. Content rebuilt into the system prompt on every future turn._`
        : "";

      // Single-skill backward-compatible shape: when caller asked for exactly
      // one name, return exactly what the old tool returned (no header, no
      // separator) -- agents that depended on the old format keep working.
      if (names.length === 1) {
        const only = resolved[0];
        if (only.hit) {
          const body = preview
            ? formatPreview(only.name, only.hit.source, only.hit.skillFile, only.hit.content)
            : formatHit(only.name, only.hit.source, only.hit.skillFile, only.hit.content, only.notes ?? null);
          return body + persistFooter;
        }
        const hintedSkills = await hintedSkillsPromise;
        const suggestions = await searchSkills(only.name, 8, workspaceDir, agentRole, hintedSkills);
        // Single-miss legacy heading uses `#`, not `##`.
        const body = formatSuggestions(only.name, suggestions).replace(/^## /, "# ");
        return body;
      }

      const sections: string[] = [];
      if (hits.length > 0) {
        const modeTag = preview ? " (preview)" : "";
        const summary =
          hits.length === names.length
            ? `Loaded ${hits.length} skill(s)${modeTag}: ${hits.map((h) => h.name).join(", ")}`
            : `Loaded ${hits.length}/${names.length} skill(s)${modeTag}: ${hits.map((h) => h.name).join(", ")} (missed: ${misses.join(", ")})`;
        sections.push(`> ${summary}`);
        for (const h of hits) {
          sections.push(preview
            ? formatPreview(h.name, h.hit.source, h.hit.skillFile, h.hit.content)
            : formatHit(h.name, h.hit.source, h.hit.skillFile, h.hit.content, h.notes ?? null));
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

      return sections.join("\n\n---\n\n") + persistFooter;
    },
  };
}

/**
 * save_memory: where a save goes, and the skill-notes route.
 *
 * `{}` and `{ target_slug }` only route (the memory provider design's second
 * seam, private-repo/1p/plans/memory-space-providers/sections/05-two-seams-sources-and-saves.md).
 * They take no note and write nothing:
 *   - `{}` answers with the route (`memory-save/route.ts`): the memory systems
 *     in use, each once with how to save there, then every Memory Space the
 *     agent may save to, most specific first. When exactly one Space is
 *     writable and it is the project's own (not one from a project above),
 *     that Space's full guide is returned instead.
 *   - `{ target_slug }` returns one Space's guide from its system: READ.md,
 *     WRITE.md and the guarded Workspace target. An unchanged repeat in the
 *     same conversation returns a short reuse notice instead.
 * The agent then saves with that system's own tools: on this instance, a
 * dated inbox note through the guarded `workspace_write_file`.
 *
 * `{ skill, lesson }` and `{ skill, notes }` write a skill's NOTES.md, the
 * only route with side effects (below the router). `lesson`
 * alone is refused: the v1 engram/memory.md fallback is gone.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { listSources } from "../../context-sources/service.js";
import { resolveMemorySystemScopePolicies } from "../../knowledge/memory-system-access-store.js";
import {
  newMemorySpaceWriteContract,
  repairedMemorySpaceWriteContract,
} from "../../knowledge/memory-system-scaffold.js";
import { getMemorySystem, type MemorySystemRow } from "../../knowledge/memory-systems.js";
import { INSTANCE_SAVE_SYSTEM } from "../../memory-providers/fold-community/index.js";
import {
  PUBLIC_NOTE,
  renderSingleSystemGuideForConversation,
  type GuideSpace,
} from "../../memory-providers/fold-community/save-how.js";
import {
  MemoryWorkspaceTargetError,
  resolveMemoryWorkspaceTarget,
  resolveMemoryWorkspaceTargets,
  type MemoryWorkspaceResolution,
  type MemoryWorkspaceTarget,
} from "../../memory-providers/fold-community/save-target.js";
import { saveRoute, spaceDescription, writeScopeLabel } from "../../memory-save/route.js";
import type { RouteFacts, RouteMemory, SaveLocation, SaveRoute } from "../../memory-save/types.js";
import { memorySpaceCard, type MemorySpaceCard } from "../../memory-space-registry/card.js";
import { descriptionBesideSteps, isProviderDescription } from "../../memory-space-registry/describe.js";
import { quotedInput } from "../../memory-space-registry/refusal.js";
import { listInstanceMemorySpaces, listMemorySpaces } from "../../memory-space-registry/registry.js";
import { isRepositorySaveSystem, REPOSITORY_MEMORY_NOTE } from "../../memory-space-registry/repository-save.js";
import { resolveMemorySpaceRef } from "../../memory-space-registry/resolve-ref.js";
import { spaceLabel, titleBeside } from "../../memory-space-registry/space-label.js";
import { memorySpaceSources } from "../../memory-space-registry/space-sources.js";
import {
  appendProjectSkillNote,
  appendProjectSkillOverlayNote,
  readProjectSkillNotesAt,
  replaceProjectSkillNotes,
  replaceProjectSkillOverlayNotes,
} from "../../projects/skills-store.js";
import { getSessionProjectId } from "../../projects/store.js";
import { WorkspaceCallerContext } from "../../workspaces/access.js";
import { isAgentJailed } from "../policy/local-resource-principal.js";
import {
  appendSkillNote,
  readSkillNoteSources,
  replaceSkillNotes,
  sharedSkillNotesDir,
  userSkillNotesDir,
  type SkillNoteSources,
} from "../skills/notes.js";
import { isSkillName, resolveSkillWithContext } from "../skills/resolution.js";
import { clearFailures } from "./turn-failures.js";

/** The instance's own spaces, as the one registry of memory spaces lists them. */
function instanceSpaces(): MemorySystemRow[] {
  return listInstanceMemorySpaces().map((space) => space.system);
}

/** One of the instance's own spaces as every output shows it (its ref and description), and whether search reaches it. */
type InstanceView = { card: MemorySpaceCard; searchable: boolean };

/** Each of the instance's own spaces' view, by slug; searchable by the mapping search reads (`space-sources.ts`). */
function instanceViews(): Map<string, InstanceView> {
  try {
    const spaces = listInstanceMemorySpaces();
    const { sourceOf } = memorySpaceSources(spaces, listSources());
    return new Map(
      spaces.map(
        (space) => [space.slug, { card: memorySpaceCard(space), searchable: sourceOf.has(space.id) }] as const,
      ),
    );
  } catch {
    // Without the registry's view the route still names each space by its slug and summary.
    return new Map();
  }
}

/** What a space's guide says beyond its row: its ref, and whether it is searchable (read from its binding when the registry cannot say). */
function guideSpaceOf(row: MemorySystemRow, views: ReadonlyMap<string, InstanceView>): GuideSpace {
  const view = views.get(row.slug);
  return {
    ref: view?.card.ref ?? null,
    searchable: view?.searchable ?? Boolean(row.fold_project || row.fold_project_id),
  };
}

/**
 * The slug a `target_slug` names: the slug itself, or one of the instance's
 * own spaces or a connected memory named by its ref or an older form
 * (`resolve-ref.ts`), so a ref the route gave is taken back.
 */
function targetSlugOf(input: string, memories: readonly RouteMemory[]): string {
  if (!input || getMemorySystem(input) || memories.some((memory) => memory.space === input)) {
    return input;
  }
  const byRef = memories.find((memory) => memory.ref === input);
  if (byRef) {
    return byRef.space;
  }
  try {
    const spaces = listMemorySpaces();
    const sources = listSources();
    const resolved = resolveMemorySpaceRef(input, {
      spaces,
      sources,
      spaceSources: memorySpaceSources(spaces, sources),
      listStep: "call save_memory({}) for the spaces you may save to",
    });
    if (resolved.ok && resolved.target.kind === "space") {
      const { space, sourceId } = resolved.target;
      return space.kind === "instance" ? space.slug : (sourceId ?? input);
    }
  } catch {
    // An unreadable registry leaves the name as given, refused below by what it is not.
  }
  return input;
}

/**
 * What a `target_slug` that names none of the instance's own spaces gets, when
 * it is (or could be) a connected memory: a refusal naming a memory the caller
 * can see and why it takes no save, or a note for the unknown-name answer when
 * the caller is offered no connected memory at all, which names none
 * (`save-refusal.ts`). `sourceId` is what `targetSlugOf` gave.
 */
async function connectedAnswerOf(
  sourceId: string,
  facts: { agentId?: string; projectId?: string; policies?: RouteFacts["policies"] },
): Promise<import("../../memory-providers/accounts/save-refusal.js").ConnectedSaveAnswer> {
  const [{ listConnectedMemories }, { connectedSaveAnswer }, { agentHasLocalResourcePrincipal }] = await Promise.all([
    import("../../memory-providers/accounts/connected.js"),
    import("../../memory-providers/accounts/save-refusal.js"),
    import("../policy/local-resource-principal.js"),
  ]);
  const caller = {
    ...facts,
    sandboxed: facts.agentId ? !agentHasLocalResourcePrincipal(facts.agentId) : false,
  };
  let memory: ReturnType<typeof listConnectedMemories>[number] | undefined;
  try {
    memory = listConnectedMemories().find((entry) => entry.sourceId === sourceId || entry.id === sourceId);
  } catch {
    // Without the registry's view the name is answered as unknown.
    memory = undefined;
  }
  return connectedSaveAnswer(memory, caller);
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

export function createSaveMemoryTool(workspaceDir?: string, context: WorkspaceCallerContext = {}) {
  const { agentId, sessionKey } = context;
  return {
    name: "save_memory",
    label: "Save Memory",
    description:
      "Save a learning. Call this directly when a save trigger fires; no memory search or memory skill load is required first. A skill note must relate to that skill AND be needed on every load of it, since every load pays for it; anything else is a Memory Space save, found by search when it matters. Job facts, outputs, paths, IDs, dates and status stay in the task or session record. Each NOTES.md is capped at 4 KiB persisted UTF-8, a budget, not space to fill; consolidate rather than splitting material across notes, scopes or skills. Two destinations:\n" +
      "- `{ skill, lesson }`: appends one future-facing correction or addition to that skill's NOTES.md. Project-owned skills always use their project bundle; other skills default to shared notes and may use agent scope, or scope: \"project\" on a project chat for a project-specific lesson about a shared skill (a note overlay -- the skill stays shared). The response includes the file's current text so you can spot stale or duplicated entries.\n" +
      "- `{ skill, notes }`: bulk edit — replaces that skill's NOTES.md for the resolved scope with exactly this text. Send the entries to keep (edited as needed); anything omitted is deleted, and an empty string clears the file.\n" +
      "- `{ target_slug }`: returns that memory system's READ.md + WRITE.md + guarded Workspace target. Create ordinary durable notes only in its inbox and retain intact source/reference files only in its library.\n" +
      "- `{}`: answers where to save and how: the memory systems in use, each once with how to save there, then every Memory Space you may save to, most specific first, with what it holds, when to use it and its system. Save with the tools it names. If only one exists, its full guide is returned; reuse it.\n\n" +
      "`{ lesson }` alone is refused — pick `skill` or `target_slug`.",
    parameters: {
      type: "object",
      properties: {
        target_slug: {
          type: "string",
          description:
            "Optional. Memory system slug (for example 'engram' or 'player-one-support-kb'). The tool requires effective primary, project, global or retained legacy write access, then returns READ.md, WRITE.md and the root path.",
        },
        skill: {
          type: "string",
          description:
            "Optional. Exact name of the skill this future-facing guidance belongs to (e.g. 'flowdown-compiler-node'). When set with `lesson`, the guidance is appended to that skill's NOTES.md immediately. Mutually exclusive with `target_slug`.",
        },
        lesson: {
          type: "string",
          description:
            "One clear, future-facing correction or addition that could belong in the skill body, and that is needed on every load of it. Distil incidents into reusable guidance. If it relates to the skill but is not needed every time, it is a Memory Space save instead. Usage history stays in the task or session record. Required for the skill-notes route (`skill` + `lesson`). Max 1200 chars, and the resulting NOTES.md must fit the 4 KiB persisted UTF-8 file limit. Ignored for memory-system routes (those use the LLM-written file body, not this param).",
        },
        kind: {
          type: "string",
          description:
            "Optional short tag rendered in brackets before the entry, e.g. [mistake], [constraint], [edge case], [workflow], [tool behaviour]. Only used for the skill-notes route.",
        },
        notes: {
          type: "string",
          description:
            "Skill notes only, with `skill`. Bulk edit: replaces the skill's NOTES.md for the resolved scope with exactly this text. Start from the complete `current_notes` a previous save returned, keep only concise reusable rules that are still true, and merge or drop the rest. The replacement plus its stored final newline must fit the 4 KiB persisted UTF-8 file limit. An empty string clears the file. Mutually exclusive with `lesson`.",
        },
        scope: {
          type: "string",
          enum: ["shared", "agent", "project"],
          description:
            'Skill notes only. Omit normally: project-owned skills use project scope; others use shared. Use agent only for a private note. On a chat with an active project, scope: "project" also works for a SHARED skill: it writes a project note overlay (the skill stays shared, the note stays the project\'s). Copy a skill into the project only when the project needs different behaviour, not different notes.',
        },
        refresh: {
          type: "boolean",
          description: "Memory systems only. Set true when the earlier full guide is no longer in context.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        // save_memory is available to every agent except passthrough.
        // Effective primary/project/global/legacy access is the boundary here,
        // not a blanket sandbox refusal. Reality check for JAILED agents
        // though: the memory-system route only returns a READ/WRITE guide, and
        // the jail floor has no guarded Workspace write tools to act on
        // it -- so a sandboxed agent cannot complete a memory-system save.
        // Its real channels are suggestion_record (to its owner) and READS
        // via sandbox_memory_search / sandbox_search_get_file. The skill-
        // notes route refuses them itself.
        const targetSlugInput = typeof params.target_slug === "string" ? params.target_slug.trim() : "";
        const lessonRaw = typeof params.lesson === "string" ? params.lesson.trim() : "";
        const skillName = typeof params.skill === "string" ? params.skill.trim() : "";
        const refreshGuide = params.refresh === true;
        const projectId = context.projectId?.trim() || (sessionKey ? getSessionProjectId(sessionKey) : undefined);

        // ---- Skill notes (writes) ------------------------------------------
        if (skillName) {
          return await saveSkillNote({
            skillName,
            lessonRaw,
            kind: typeof params.kind === "string" ? params.kind : "note",
            scopeRaw: typeof params.scope === "string" ? params.scope.trim() : "",
            notesEdit: typeof params.notes === "string" ? params.notes : undefined,
            targetSlug: targetSlugInput,
            now: new Date(),
            projectId,
            workspaceDir,
            agentId,
            sessionKey,
          });
        }

        let policies: RouteFacts["policies"];
        try {
          policies = resolveMemorySystemScopePolicies(projectId);
        } catch {
          // Primary ownership and legacy direct grants remain resolvable if
          // project/global policy storage is temporarily unavailable.
          policies = undefined;
        }
        // Memories connected from a memory account (Fold, a Fold Community
        // server) that this project may update, each under its provider's own
        // save system. Never a reason to fail the tool: without them the route
        // is the Memory Spaces' alone.
        const memories = await import("../../memory-providers/accounts/connected.js")
          .then(({ connectedSaveMemories }) => connectedSaveMemories(agentId, projectId))
          .catch(() => []);
        const views = instanceViews();
        const routeOf = (spaces: readonly MemorySystemRow[], withMemories = true) =>
          saveRoute(
            { agentId },
            {
              spaces,
              policies,
              systemOf: () => INSTANCE_SAVE_SYSTEM,
              refOf: (row) => views.get(row.slug)?.card.ref ?? null,
              titleOf: (row) => views.get(row.slug)?.card.title ?? row.title ?? row.slug,
              descriptionOf: (row) => views.get(row.slug)?.card.description ?? spaceDescription(row),
              memories: withMemories ? memories : [],
            },
          );
        const guideContext = { agentId, sessionId: context.sessionId, refresh: refreshGuide };

        // ---- One Space's guide (no write) ----------------------------------
        if (targetSlugInput) {
          const targetSlug = targetSlugOf(targetSlugInput, memories);
          const memory = memories.find((entry) => entry.space === targetSlug);
          if (memory) {
            // A memory kept by a provider is saved to with that provider's own
            // skill and tools; this tool only says which.
            return renderMemoryGuide(memory);
          }
          const row = getMemorySystem(targetSlug);
          if (!row) {
            // A connected memory, such as a repository space, that this caller
            // may not save to is refused by its ref and why, never as a missing
            // system under its source's old-style id (T-179ebcb758ad).
            const answer = await connectedAnswerOf(targetSlug, { agentId, projectId, policies }).catch(() => null);
            if (answer && "refused" in answer) {
              return err("write_access_denied", answer.refused);
            }
            const writable = routeOf(instanceSpaces()).locations;
            const writableNames = [
              ...writable.map((location) => `\`${location.space}\``),
              ...memories.map((memory) => `\`${memory.ref ?? memory.space}\``),
            ];
            const writableList = writableNames.length
              ? writableNames.join(", ")
              : "(none — ask the operator to grant access via the Memories UI)";
            return err(
              "system_not_found",
              `No memory system named ${quotedInput(targetSlugInput)}. Writable to you: ${writableList}.${answer && "note" in answer ? ` ${answer.note}` : ""}`,
            );
          }
          // This is write guidance, so read-only `use` must not reveal a path
          // the caller is then instructed to mutate. The file boundary repeats
          // the same Memory-aware check; this guard keeps routing honest too.
          const location = routeOf([row], false).locations[0];
          if (!location) {
            return err(
              "write_access_denied",
              `Agent "${agentId ?? "(unknown)"}" cannot write to "${targetSlug}". Use a manage project/global connection, the canonical primary owner, or a retained legacy write grant.`,
            );
          }
          const target = await resolveMemoryWorkspaceTarget(row);
          console.log(
            `[memory-systems] save_memory agent=${agentId} guide_for=${row.slug} audience=${row.audience} write=true`,
          );
          return renderSingleSystemGuideForConversation(
            row,
            target,
            writeScopeLabel(location.via),
            guideSpaceOf(row, views),
            guideContext,
          );
        }

        const spaces = instanceSpaces();
        const route = routeOf(spaces);
        const rowOf = new Map(spaces.map((row) => [row.slug, row]));
        // A connected memory has no Workspace target: its provider's tools write it.
        const resolveTargets = () =>
          resolveMemoryWorkspaceTargets(route.locations.flatMap((location) => rowOf.get(location.space) ?? []));

        // ---- Where to save (no write) --------------------------------------
        if (!lessonRaw) {
          if (route.locations.length === 0) {
            return err(
              "no_writable_systems",
              `No Memory Spaces are writable by "${agentId ?? "(unknown)"}". Use a manage project/global connection, the agent's primary Memory Space, or a writable legacy direct grant.`,
            );
          }
          const resolved = await resolveTargets();
          // Never fall back silently into a Space this project only gets from
          // a project above it: when that is the only writable one, the agent
          // sees the route, which says where the Space comes from, and names
          // the target itself (private-repo/1p/plans/projects/sections/07-project-parents.md).
          const [only] = route.locations;
          if (
            route.locations.length === 1 &&
            rowOf.has(only.space) &&
            resolved[0]?.target &&
            !only.via.some((reason) => reason.kind === "inherited")
          ) {
            console.log(`[memory-systems] save_memory agent=${agentId} guide_for=${only.space} (sole writable)`);
            return renderSingleSystemGuideForConversation(
              resolved[0].row,
              resolved[0].target,
              writeScopeLabel(only.via),
              guideSpaceOf(resolved[0].row, views),
              guideContext,
            );
          }
          console.log(`[memory-systems] save_memory agent=${agentId} list_writable=${route.locations.length}`);
          return renderSaveRoute(route, resolved);
        }

        // ---- Bare lesson: refused ------------------------------------------
        //
        // The v1 engram-core fallback that used to write into the workspace's
        // <root>/engram/memory.md is gone. Every workspace that needs memory
        // now has a registered memory system (via the v0.2.2 upgrade); skills
        // have NOTES.md. There is no third destination, so a bare lesson
        // without `target_slug` or `skill` is always a routing mistake.
        if (lessonRaw.length > 1200) {
          return err("invalid_lesson", "lesson too long -- keep it to one or two sentences (max 1200 chars)");
        }
        console.log(`[memory-systems] save_memory agent=${agentId} bare_lesson_refused`);
        const refusalLines = [
          "# Bare-lesson save not supported",
          "",
          '`save_memory({ lesson: "..." })` with no `target_slug` and no `skill` has no valid destination. The legacy v1 engram-core fallback (`<workspace>/engram/memory.md`) has been removed — every memory write now lands in either a registered memory system (Fold-indexed, surfaced in `context_search`) or a skill\'s NOTES.md (rides with the skill).',
          "",
          "Pick one and re-call:",
          "",
          '- `save_memory({ target_slug: "<slug>" })` — fetches the system\'s READ.md + WRITE.md so you can file the lesson there.',
          '- `save_memory({ skill: "<name>", lesson: "..." })` — only if this is a lesson about how to use a specific skill.',
          "",
          "---",
          "",
        ];
        if (route.locations.length > 0) {
          refusalLines.push(renderSaveRoute(route, await resolveTargets()));
        } else {
          refusalLines.push(
            "No writable memory systems are registered for you. Ask the operator to register one (the v0.2.2 upgrade does this per workspace), or use the skill-notes route if this lesson is really about a skill.",
          );
        }
        return refusalLines.join("\n");
      } catch (error) {
        if (error instanceof MemoryWorkspaceTargetError) {
          return err(error.code, error.message);
        }
        return err("save_failed", (error as Error).message);
      }
    },
  };
}

/**
 * A location as the list names it: its title beside its slug and ref (Frank,
 * 2026-11-20: a ref alone tells no space from another), the slug being what
 * `target_slug` takes, and the ref too.
 */
function locationName(location: SaveLocation): string {
  const names = `\`${location.space}\`${location.ref ? ` ${location.ref}` : ""}`;
  const title = titleBeside(location.title, location.space, location.ref);
  return title ? `${title}: ${names}` : names;
}

/**
 * How to save to one memory kept by a provider: headed by its title and ref,
 * then its provider's description, quoted as the provider's (it is an outside
 * server's text, and the instructions follow it), then its save system.
 */
function renderMemoryGuide(memory: RouteMemory): string {
  const described = descriptionBesideSteps(
    memory.description,
    isProviderDescription({ kind: "connected", descriptionFrom: memory.descriptionFrom }),
  );
  return [
    `# ${spaceLabel(memory.ref ?? memory.space, memory.title)}`,
    ...(described ? ["", described] : []),
    "",
    `System: ${memory.system.name}. ${memory.system.how}`,
    ...(isRepositorySaveSystem(memory.system) ? ["", REPOSITORY_MEMORY_NOTE] : []),
  ].join("\n");
}

/**
 * The route, written out (Frank, 15 November 2026: "a short list of the memory
 * systems being used (so there's no duplication) and then each memory location
 * and its description (when to use etc) and a ref to that memory space type").
 * How to save is said once for each system; a location only refers to its
 * system. A location whose guarded target cannot be resolved keeps its place
 * and says why it cannot take a save now.
 */
function renderSaveRoute(route: SaveRoute, resolved: readonly MemoryWorkspaceResolution[]): string {
  const errorOf = new Map(resolved.flatMap(({ row, error }) => (error ? [[row.slug, error.message] as const] : [])));
  const resolvedOf = new Map(resolved.map((entry) => [entry.row.slug, entry] as const));
  const lines = ["# Where to save", "", "## Memory systems in use", ""];
  for (const system of route.systems) {
    lines.push(`- **${system.id}**: ${system.name}${system.outside ? ", outside this instance" : ""}. ${system.how}`);
  }
  if (route.systems.some(isRepositorySaveSystem)) {
    lines.push("", "## Repository memory", "", REPOSITORY_MEMORY_NOTE);
  }
  lines.push("", "## Memory locations, most specific first", "");
  route.locations.forEach((location, index) => {
    const tags = [`system: ${location.system}`, ...(location.audience === "public" ? ["public ⚠️"] : [])];
    lines.push(`${index + 1}. ${locationName(location)} (${tags.join(", ")})`);
    // A provider's description is one line, quoted as its own; the instance's own spaces' summaries keep their lines.
    const described =
      location.descriptionBy === "provider"
        ? [descriptionBesideSteps(location.description, true)]
        : location.description.split(/\r?\n/);
    for (const line of described) {
      if (line.trim()) {
        lines.push(`   ${line.trim()}`);
      }
    }
    lines.push(`   ${location.when}.`);
    const error = errorOf.get(location.space);
    if (error) {
      lines.push(`   Not available now: ${error}`);
      return;
    }
    const entry = resolvedOf.get(location.space);
    if (entry?.target) {
      lines.push(`   Save: ${saveLine(entry.row, entry.target)}`);
    }
  });
  lines.push("");
  lines.push(
    "Pick the location that fits what you are saving, and save there as its line says. The order is advice: a project's facts go to its own memory before yours.",
  );
  if (route.locations.some((location) => location.audience === "public")) {
    lines.push("", PUBLIC_NOTE);
  }
  return lines.join("\n");
}

/**
 * How to save to one of the instance's own spaces, in one line: the guarded
 * target its note goes to, and its own guide only where its WRITE.md has rules
 * of its own (not the standard one a new or repaired space starts with), so an
 * agent that must choose writes with no second call.
 */
function saveLine(row: MemorySystemRow, target: MemoryWorkspaceTarget): string {
  const args = {
    workspaceId: target.workspaceId,
    ...(target.basePath ? { basePath: target.basePath } : {}),
    path: target.pathTemplate,
  };
  const write = `a dated note with workspace_write_file(${JSON.stringify(args)})`;
  return hasStandardWriteContract(row, target)
    ? `${write}.`
    : `${write}, after reading its own writing rules once in this chat: save_memory({ target_slug: "${row.slug}" }).`;
}

/** Whether a space's WRITE.md is the standard one, which adds nothing to its target. */
function hasStandardWriteContract(row: MemorySystemRow, target: MemoryWorkspaceTarget): boolean {
  let written: string;
  try {
    written = readFileSync(path.join(row.system_root, "WRITE.md"), "utf8")
      .replace(/^\uFEFF/, "")
      .trim();
  } catch {
    // A missing WRITE.md has its fallback guidance in the full guide.
    return false;
  }
  const standard = [
    newMemorySpaceWriteContract(),
    repairedMemorySpaceWriteContract({ inboxPath: target.inboxPath, libraryPath: target.libraryPath }),
  ].map((text) => text.trim());
  return standard.includes(written);
}

// Skill notes: the only route that writes
// ---------------------------------------------------------------------------
//
// Notes follow the resolved skill by default and may be directed with `scope`:
//   - "project": next to a project-owned skill's SKILL.md.
//   - "shared": ~/.1p/custom-skills/<skill>/NOTES.md -- instance-shared, every
//     agent's loads surface it.
//   - "agent": <workspace>/skills/<skill>/NOTES.md -- private to the calling
//     agent's workspace.
// Lower-scope note folders are created on demand and hold only NOTES.md;
// project notes live inside the existing project skill bundle. Notes are never
// written next to deploy-managed global/role/skill-data directories. Every
// write responds with the current NOTES.md text per applicable home
// (`current_notes`) so the agent can spot stale or duplicated entries.
//
// It stays in this module, beside the tool, because the refusal census
// (`agents/tools/tool-refusal.producers.ts`) reads the coded errors of each
// agent-tool module from its own source.

type SkillNotesLimitResult = {
  written: false;
  reason: "skill_notes_limit_exceeded";
  path?: string;
  currentBytes: number;
  proposedBytes: number;
  limitBytes: number;
};

function isSkillNotesLimitResult(value: unknown): value is SkillNotesLimitResult {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Partial<SkillNotesLimitResult>;
  return (
    candidate.written === false &&
    candidate.reason === "skill_notes_limit_exceeded" &&
    typeof candidate.currentBytes === "number" &&
    typeof candidate.proposedBytes === "number" &&
    typeof candidate.limitBytes === "number"
  );
}

function skillNotesResultPath(value: unknown): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const candidate = value as { path?: unknown };
  return typeof candidate.path === "string" ? candidate.path : undefined;
}

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function ordinal(n: number): string {
  const v = n % 100;
  if (v >= 11 && v <= 13) {
    return "th";
  }
  switch (n % 10) {
    case 1:
      return "st";
    case 2:
      return "nd";
    case 3:
      return "rd";
    default:
      return "th";
  }
}

/** Format a date as e.g. "May 5th 2026" -- 3-letter month, ordinal day, year. */
function formatFriendlyDate(d: Date): string {
  const day = d.getDate();
  return `${MONTHS_SHORT[d.getMonth()]} ${day}${ordinal(day)} ${d.getFullYear()}`;
}

/**
 * Bound the notes reveal so one bloated NOTES.md can't flood the model
 * context. A truncated reveal must never feed a bulk edit: a `notes`
 * replacement written from a partial view would silently delete the hidden
 * tail, so the marker says to read the file first.
 */
const REVEAL_MAX_CHARS = 16_000;
function truncateReveal(text: string): string {
  if (text.length <= REVEAL_MAX_CHARS) {
    return text;
  }
  return `${text.slice(0, REVEAL_MAX_CHARS)}\n… (truncated — ${text.length - REVEAL_MAX_CHARS} more chars. Do NOT bulk-edit from this view: read the full NOTES.md at its path first, or the hidden tail is deleted.)`;
}

type SkillNoteInput = {
  skillName: string;
  /** Trimmed `lesson`; empty when none. */
  lessonRaw: string;
  kind: string;
  /** Trimmed `scope`; empty when none. */
  scopeRaw: string;
  /** `notes`, untrimmed, for a bulk edit; undefined when absent. */
  notesEdit: string | undefined;
  /** Trimmed `target_slug`, which this route refuses alongside `skill`. */
  targetSlug: string;
  now: Date;
  projectId?: string;
  workspaceDir?: string;
  agentId?: string;
  sessionKey?: string;
};

/** `{ skill, lesson }` or `{ skill, notes }`: the skill-notes route. */
async function saveSkillNote(input: SkillNoteInput): Promise<Record<string, unknown>> {
  const {
    skillName,
    lessonRaw,
    kind,
    scopeRaw,
    notesEdit,
    targetSlug,
    now,
    projectId,
    workspaceDir,
    agentId,
    sessionKey,
  } = input;
  // Jailed agents must NOT write skill NOTES.md. The shared home is
  // instance-wide, so an append there would inject agent-controlled
  // text into skills other agents load; and per operator decision
  // (2026-07-02) the workspace scope stays closed for them too.
  // Sandboxed agents record via suggestion_record (to their owner) or
  // the access-gated memory-system route (target_slug) instead. (The
  // memory-system routes stay open -- they are gated per space by its
  // access.)
  if (agentId && isAgentJailed(agentId)) {
    return err(
      "sandbox_forbidden",
      "Sandboxed agents can't write skill notes. Use suggestion_record to tell your owner, or save_memory with target_slug for a memory system you have write access to.",
    );
  }
  if (targetSlug) {
    return err(
      "conflicting_targets",
      "Pass `target_slug` OR `skill`, not both. Memory-system writes don't use the skill route.",
    );
  }
  // The notes are written under the skill's own folder, which the name
  // is joined onto: a name is one folder name, never a path.
  if (!isSkillName(skillName)) {
    return err(
      "invalid_skill_name",
      `skill must be a skill's name, such as 'website-builder', not a path ('${skillName}').`,
    );
  }
  if (notesEdit !== undefined && lessonRaw) {
    return err(
      "conflicting_params",
      "Pass `lesson` (append one entry) OR `notes` (replace the whole NOTES.md), not both.",
    );
  }
  if (notesEdit === undefined) {
    if (!lessonRaw) {
      return err(
        "nothing_to_save",
        "Pass `lesson` (one sentence) to append to a skill's NOTES.md, or `notes` (full replacement text) to bulk-edit it.",
      );
    }
    if (lessonRaw.length > 1200) {
      return err("invalid_lesson", "lesson too long -- keep it to one or two sentences (max 1200 chars)");
    }
  } else if (notesEdit.length > 32_000 || notesEdit.includes("\0")) {
    return err(
      "invalid_notes",
      "notes replacement is above the 32000-character request ceiling or contains a NUL byte. Distil it to the 4 KiB persisted NOTES.md limit and retry.",
    );
  }
  if (scopeRaw && !["shared", "agent", "project"].includes(scopeRaw)) {
    return err("invalid_scope", `scope must be "shared", "agent" or "project" (got "${scopeRaw}").`);
  }
  let resolved: Awaited<ReturnType<typeof resolveSkillWithContext>>;
  try {
    resolved = await resolveSkillWithContext(
      skillName,
      { workspaceDir, agentId, sessionKey },
      { failClosedOnProjectError: true },
    );
  } catch {
    return err(
      "project_skill_resolution_failed",
      `Could not safely verify whether '${skillName}' belongs to this project. No note was written. Repair or reload the project skill, then try again.`,
    );
  }
  if (!resolved) {
    return err(
      "skill_not_found",
      `skill '${skillName}' not resolvable. Use skills_search to find the exact name, or drop \`skill\` and use \`target_slug\` to file this in a memory system instead.`,
    );
  }
  const scope = scopeRaw || (resolved.projectId ? "project" : "shared");
  if (resolved.projectId && scope !== "project") {
    return err(
      "project_skill_scope_required",
      `skill '${skillName}' belongs to this project, so its notes must stay in the project bundle. Omit scope or use scope: "project".`,
    );
  }
  if (scope === "agent" && !workspaceDir) {
    return err(
      "no_workspace",
      'This agent has no workspace, so `scope: "agent"` has nowhere to write. Use the default scope instead.',
    );
  }
  // Project scope for a skill whose BODY lives outside the project:
  // the note OVERLAY. A notes-only dir is created in the project on
  // demand; the shared body never forks. Requires an active project.
  const overlayProjectId = scope === "project" && !resolved.projectId ? projectId : undefined;
  if (scope === "project" && !resolved.projectId && !projectId) {
    return err(
      "project_skill_required",
      `scope: "project" needs an active project on this chat. Omit scope to use shared notes, or use scope: "agent" for a private lesson.`,
    );
  }
  const workspaceSkillDir = resolved.source === "workspace" ? resolved.dir : undefined;
  const destDir =
    scope === "project"
      ? resolved.dir // unused for overlays: their writes go through the store API
      : scope === "agent"
        ? userSkillNotesDir(skillName, workspaceDir as string, workspaceSkillDir)
        : sharedSkillNotesDir(skillName);
  const scopeLabel = overlayProjectId
    ? "this project's notes for the shared skill"
    : scope === "project"
      ? "the project skill"
      : scope === "agent"
        ? "your workspace folder"
        : "the shared skills folder";
  // Re-read AFTER the write so the reveal is the file the write left
  // behind, not the pre-write snapshot the dedup used.
  const revealNotes = async (): Promise<Record<string, string>> => {
    const sources: SkillNoteSources = await readSkillNoteSources(
      skillName,
      scope === "project" && !overlayProjectId ? { projectSkillDir: destDir } : { workspaceDir, workspaceSkillDir },
    );
    const reveal: Record<string, string> = {};
    if (overlayProjectId) {
      const overlay = await readProjectSkillNotesAt({
        projectId: overlayProjectId,
        library: "skills",
        name: skillName,
      });
      if (overlay.content !== null) {
        reveal.project = truncateReveal(overlay.content);
      }
    }
    if (sources.project !== null) {
      reveal.project = truncateReveal(sources.project);
    }
    if (sources.user !== null) {
      reveal.agent = truncateReveal(sources.user);
    }
    if (sources.shared !== null) {
      reveal.shared = truncateReveal(sources.shared);
    }
    return reveal;
  };
  const bulkEditHint = `To clean up, call save_memory({ skill: "${skillName}", notes: "<full distilled text>" }) — it rewrites the ${scope} NOTES.md with exactly that text. Keep the persisted result at or below 4,096 UTF-8 bytes; an empty string clears the file.`;
  const limitError = async (result: SkillNotesLimitResult, target: "skill_notes" | "skill_notes_edit") => ({
    status: "error",
    error: "skill_notes_limit_exceeded",
    saved: false,
    target,
    skill: skillName,
    scope,
    ...(result.path ? { path: result.path } : {}),
    current_bytes: result.currentBytes,
    proposed_bytes: result.proposedBytes,
    limit_bytes: result.limitBytes,
    current_notes: await revealNotes(),
    message: `Not saved: the proposed ${scope} NOTES.md would use ${result.proposedBytes.toLocaleString()} persisted UTF-8 bytes; the limit is ${result.limitBytes.toLocaleString()} bytes (current file: ${result.currentBytes.toLocaleString()} bytes). Existing notes are unchanged. Reaching this cap usually means the notes are carrying knowledge that should be searchable instead: demote every entry that is not needed on every load into a Memory Space via save_memory({}), and keep here only what a reader of the skill needs in front of them each time. Then replace this same file with save_memory({ skill: "${skillName}", notes: "<full distilled text>" }). Do not spill them into another scope or skill. If current_notes is marked truncated, obtain the complete NOTES.md before replacing it.`,
  });

  if (notesEdit !== undefined) {
    const editResult = overlayProjectId
      ? await replaceProjectSkillOverlayNotes({
          projectId: overlayProjectId,
          library: "skills",
          name: skillName,
          content: notesEdit,
        })
      : scope === "project"
        ? await replaceProjectSkillNotes({
            projectId: resolved.projectId!,
            library: resolved.projectLibrary!,
            name: skillName,
            content: notesEdit,
          })
        : await replaceSkillNotes(destDir, notesEdit);
    if (sessionKey) {
      clearFailures(sessionKey);
    }
    if (isSkillNotesLimitResult(editResult)) {
      console.log(
        `[memory-systems] save_memory agent=${agentId} skill=${skillName} scope=${scope} skipped=${editResult.reason} current_bytes=${editResult.currentBytes} proposed_bytes=${editResult.proposedBytes}`,
      );
      return await limitError(editResult, "skill_notes_edit");
    }
    const editPath = skillNotesResultPath(editResult);
    console.log(
      `[memory-systems] save_memory agent=${agentId} skill=${skillName} scope=${scope} notes_replaced cleared=${editResult.cleared}`,
    );
    return {
      saved: true,
      target: "skill_notes_edit",
      skill: skillName,
      scope,
      ...(editPath ? { path: editPath } : {}),
      cleared: editResult.cleared,
      current_notes: await revealNotes(),
      message: editResult.cleared
        ? `Cleared ${skillName}'s NOTES.md in ${scopeLabel}.`
        : `Replaced ${skillName}'s NOTES.md in ${scopeLabel} with the supplied text.`,
    };
  }

  const skillEntry = `- ${formatFriendlyDate(now)} [${kind}] ${lessonRaw}`;
  const result = overlayProjectId
    ? await appendProjectSkillOverlayNote({
        projectId: overlayProjectId,
        library: "skills",
        name: skillName,
        entry: skillEntry,
      })
    : scope === "project"
      ? await appendProjectSkillNote({
          projectId: resolved.projectId!,
          library: resolved.projectLibrary!,
          name: skillName,
          entry: skillEntry,
        })
      : await (async () => {
          const other = await readSkillNoteSources(skillName, {
            workspaceDir,
            workspaceSkillDir,
          });
          return await appendSkillNote(destDir, skillEntry, [scope === "agent" ? other.shared : other.user]);
        })();
  if (sessionKey) {
    clearFailures(sessionKey);
  }
  const resultPath = skillNotesResultPath(result);
  if (!result.written) {
    console.log(
      `[memory-systems] save_memory agent=${agentId} skill=${skillName} scope=${scope} skipped=${result.reason}`,
    );
    if (isSkillNotesLimitResult(result)) {
      return await limitError(result, "skill_notes");
    }
    return {
      saved: false,
      target: "skill_notes",
      skill: skillName,
      scope,
      ...(resultPath ? { path: resultPath } : {}),
      entry: skillEntry,
      current_notes: await revealNotes(),
      message: `Skipped: a near-identical lesson is already in ${skillName}'s applicable notes (see current_notes). If you meant to record a distinct lesson, phrase it differently (dedup compares lesson tokens, not exact strings). ${bulkEditHint}`,
    };
  }
  console.log(
    `[memory-systems] save_memory agent=${agentId} skill=${skillName} scope=${scope} bytes=${skillEntry.length}`,
  );
  return {
    saved: true,
    target: "skill_notes",
    skill: skillName,
    scope,
    ...(resultPath ? { path: resultPath } : {}),
    entry: skillEntry,
    current_notes: await revealNotes(),
    message: `Saved to ${skillName}/NOTES.md in ${scopeLabel}. Every future skills_load of '${skillName}' now carries this lesson in the prompt, for every agent that loads it. Review current_notes on that basis: drop entries that are stale, wrong or duplicated, and demote any that relate to the skill but are not needed on every load -- those belong in a Memory Space via save_memory({}), where search finds them when they matter. ${bulkEditHint}`,
  };
}

/**
 * Carrying out a hydrated search's plan
 * (private-repo/1p/plans/hydrated-context-search/sections/01-the-call.md,
 * "What the result holds"). Either side of the selector: before it, fetch what
 * might inline so the selector knows its size; after it, attach the tools,
 * inline the bodies, gather what was inlined for the record, and cap the
 * pointer rows at the caller's `limit`. Then the tool result itself, which
 * carries the attach marker the live run reads. The effects are the deps'.
 */

import type { HydratedSearchDeps, LoadedSkillBody, ReadSpan } from "../context-search-hydrated.js";
import { MAX_SHOWN } from "../context-search-rankers.js";
import { resultCap } from "../context-search-shared.js";
import {
  namedThenBest,
  noteKey,
  sessionHolds,
  type AlreadyHave,
  type AttachableGroup,
  type HydrateDecision,
  type HydratePlan,
  type JudgedCandidate,
} from "./plan.js";
import { problemText } from "./problems.js";
import type { HydratedAdditions } from "./record.js";
import type { AttachedToolLine, InlinedNote, InlinedSkill, RefusedToolLine } from "./render.js";
import { openingOf } from "./span.js";

/**
 * Skill bodies by name and note spans by note key, as fetched before the plan,
 * and what failed to fetch: one line each, for the account line.
 */
export type FetchedBodies = {
  skills: Map<string, LoadedSkillBody>;
  notes: Map<string, ReadSpan>;
  problems: string[];
};

export type FetchScope = {
  upper: number;
  attach: ReadonlySet<AttachableGroup>;
  already: AlreadyHave;
  refresh: ReadonlySet<string>;
};

/**
 * Fetch the skill bodies and note spans the selector may inline: the upper
 * band of the groups the caller lets in, less what the session holds, by the
 * selector's own predicate (`sessionHolds`), so an item the selector may
 * inline was always fetched, a refreshed one included. A fetched item's size
 * becomes its body's; one that does not resolve becomes 0, a pointer of
 * unknown size, never a planned inline with no body to show. One item that
 * throws is that item's problem, named in `problems`; the others still come.
 */
export async function fetchInlineBodies(
  judged: readonly JudgedCandidate[],
  scope: FetchScope,
  deps: Pick<HydratedSearchDeps, "loadSkill" | "readSpan">,
): Promise<FetchedBodies> {
  const fetched: FetchedBodies = { skills: new Map(), notes: new Map(), problems: [] };
  const wanted = judged.filter(
    (item) =>
      item.probability >= scope.upper &&
      (item.group === "skills" || item.group === "memory") &&
      scope.attach.has(item.group) &&
      !sessionHolds(item, scope.already, scope.refresh),
  );
  await Promise.all(
    wanted.map(async (item) => {
      try {
        if (item.group === "skills") {
          const loaded = await deps.loadSkill(item.candidate.id);
          if (loaded) {
            fetched.skills.set(item.candidate.id, loaded);
          }
          item.sizeBytes = loaded ? Buffer.byteLength(loaded.body, "utf8") : 0;
          return;
        }
        const span = await deps.readSpan(item.candidate);
        if (span) {
          fetched.notes.set(noteKey(item), span);
        }
        item.sizeBytes = span ? Buffer.byteLength(span.text, "utf8") : 0;
      } catch (error) {
        item.sizeBytes = 0;
        const what = item.group === "skills" ? `skill ${item.candidate.id}` : `note ${item.candidate.id}`;
        fetched.problems.push(`${what} could not be read (${problemText(error)}), so it is a pointer`);
      }
    }),
  );
  return fetched;
}

/** What carrying the plan out produced, for the result and the record. */
export type ExecutedPlan = {
  attached: AttachedToolLine[];
  refused: RefusedToolLine[];
  /** Of `attached`, the names the session had loaded before this search. */
  alreadyPresent: string[];
  skills: InlinedSkill[];
  notes: InlinedNote[];
  /** The decisions whose body reached the result. */
  inlined: HydrateDecision[];
  /** What the record gains: the digest of each body inlined. */
  additions: Required<HydratedAdditions>;
  /** The pointer rows' decisions, in plan order, before the caller's `limit`. */
  pointers: HydrateDecision[];
};

/**
 * Attach the tools the plan chose, through the tools_load path, and inline
 * the bodies it chose. A planned inline whose body is missing becomes a
 * pointer row: an item the plan placed never vanishes from the result. An
 * attach that throws refuses every tool it carried, with the reason, and the
 * bodies still inline.
 */
export async function executePlan(
  plan: HydratePlan,
  fetched: FetchedBodies,
  deps: Pick<HydratedSearchDeps, "attachTools">,
  options: { attachTools: boolean } = { attachTools: true },
): Promise<ExecutedPlan> {
  const judgedTools = plan.decisions.filter((d) => d.action === "attach").map((d) => d.judged.candidate.id);
  // A skill that inlines brings the tools it declares, through the same attach
  // and its gates, unless the caller kept tools out of this result.
  const declaredTools = options.attachTools
    ? plan.decisions
        .filter((d) => d.judged.group === "skills" && (d.action === "inline" || d.action === "inline-part"))
        .flatMap((d) => fetched.skills.get(d.judged.candidate.id)?.tools ?? [])
    : [];
  const toAttach = [...new Set([...judgedTools, ...declaredTools])];
  const tools = toAttach.length > 0 ? await attachOrRefuse(toAttach, deps) : undefined;
  const done: ExecutedPlan = {
    attached: tools?.attached ?? [],
    refused: tools?.refused ?? [],
    alreadyPresent: tools?.alreadyPresent ?? [],
    skills: [],
    notes: [],
    inlined: [],
    additions: { skills: {}, notes: {} },
    pointers: [],
  };
  for (const decision of plan.decisions) {
    if (decision.action === "pointer") {
      done.pointers.push(decision);
    } else if (decision.action === "inline" || decision.action === "inline-part") {
      if (inline(decision, fetched, done)) {
        done.inlined.push(decision);
      } else {
        done.pointers.push({ ...decision, action: "pointer", reason: "size-unknown", bytes: 0 });
      }
    }
  }
  return done;
}

async function attachOrRefuse(
  names: readonly string[],
  deps: Pick<HydratedSearchDeps, "attachTools">,
): Promise<Awaited<ReturnType<HydratedSearchDeps["attachTools"]>>> {
  try {
    return await deps.attachTools(names);
  } catch (error) {
    const reason = `the attach failed (${problemText(error)})`;
    return { attached: [], refused: names.map((name) => ({ name, reason })) };
  }
}

function inline(decision: HydrateDecision, fetched: FetchedBodies, done: ExecutedPlan): boolean {
  const { candidate, probability, group } = decision.judged;
  if (group === "skills") {
    const loaded = fetched.skills.get(candidate.id);
    if (!loaded) {
      return false;
    }
    done.skills.push({ name: candidate.id, probability, body: loaded.body });
    done.additions.skills[candidate.id] = loaded.digest;
    return true;
  }
  const key = noteKey(decision.judged);
  const span = group === "memory" ? fetched.notes.get(key) : undefined;
  if (!span) {
    return false;
  }
  // A part is the span's opening, cut at a line boundary to the bytes the
  // selector gave it; its header points at the rest.
  const partial = decision.action === "inline-part";
  done.notes.push({
    reference: span.reference,
    probability,
    text: partial ? openingOf(span.text, decision.bytes) : span.text,
    ...(partial ? { partial } : {}),
    ...(span.space ? { space: span.space } : {}),
  });
  done.additions.notes[key] = span.digest;
  return true;
}

/**
 * The pointer rows the caller's `limit` lets through, a named source's first
 * and then best first (`namedThenBest`), and how many it left off. `limit` reads as a ranked search reads it: ten rows at most,
 * none for a limit under 1.
 */
export function capPointers(
  pointers: readonly HydrateDecision[],
  limit: unknown,
): { shown: HydrateDecision[]; notShown: number } {
  const cap = Math.min(MAX_SHOWN, resultCap(limit) ?? MAX_SHOWN);
  const best = pointers.toSorted((a, b) => namedThenBest(a.judged, b.judged));
  return { shown: best.slice(0, cap), notShown: Math.max(0, best.length - cap) };
}

/**
 * The tool result a hydrated search answers with. The model reads `content`
 * alone. `addedToolNames` (the tools this search loaded into the session) and
 * `details.alreadyPresent` (those it had) are the marker a `tools_load` result
 * carries: the live attach reads them to make the tools callable in this run
 * (`agents/pi-embedded-runner/live-tool-attach.ts`), and pi lifts
 * `addedToolNames` onto the tool result message so a model with deferred
 * tools is shown their schemas.
 */
export type HydratedSearchResult = {
  content: Array<{ type: "text"; text: string }>;
  details: { status: "ok"; alreadyPresent?: string[] };
  addedToolNames?: string[];
};

export function hydratedSearchResult(
  text: string,
  tools?: Pick<ExecutedPlan, "attached" | "alreadyPresent">,
): HydratedSearchResult {
  const names = (tools?.attached ?? []).map((tool) => tool.name);
  const present = new Set(tools?.alreadyPresent ?? []);
  const added = names.filter((name) => !present.has(name));
  const alreadyPresent = names.filter((name) => present.has(name));
  return {
    content: [{ type: "text", text }],
    details: { status: "ok", ...(alreadyPresent.length > 0 ? { alreadyPresent } : {}) },
    ...(added.length > 0 ? { addedToolNames: added } : {}),
  };
}

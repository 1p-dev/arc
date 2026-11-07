/**
 * The hydrated context_search: the default ranked call
 * (private-repo/1p/plans/hydrated-context-search/). The fan-out and the
 * candidate budget are the ranked search's (`gatherRankedCandidates`); then
 * the candidates are judged per source group, the selector plans what the
 * agent gets, the plan is carried out (skills loaded, note spans read, tools
 * attached), the session's record is extended, and the result is rendered in
 * its order. Everything that touches a store, a file or a model is a dep.
 */

import type { HelperChoice } from "../agents/routing/helper-model.js";
import { UNTRUSTED_CHAT_NOTICE } from "../sessions/public-chat.js";
import type { Candidate } from "./context-search-candidates.js";
import { HEADER_EXPLANATION, ignoredParameterKey } from "./context-search-explained.js";
import type { FanOutRan } from "./context-search-fanout.js";
import {
  gatherRankedCandidates,
  ignoredParametersNote,
  memorySpaceTag,
  searchedNoteOf,
  withLead,
  type RankedSearchContext,
  type RankedSearchDeps,
} from "./context-search-ranked.js";
import {
  buildRankedSearchLog,
  CHAT_RANKER_FLOOR,
  RANKER_THRESHOLDS,
  type RankedSearchLog,
} from "./context-search-rankers.js";
import type { ContextSearchParams } from "./context-search-shared.js";
import { groupCandidates, judgeGroups, mergeJudgements, type JudgeGroup } from "./hydrate/groups.js";
import type { HydrateOptions } from "./hydrate/options.js";
import {
  HYDRATE_SOFT_SHARES,
  resolveHydrateSelector,
  type AlreadyHave,
  type HydrateDecision,
  type JudgedCandidate,
} from "./hydrate/plan.js";
import "./hydrate/select.js";
import type { HydratedAdditions } from "./hydrate/record.js";
import {
  renderHydratedResult,
  type AttachedToolLine,
  type InlinedNote,
  type InlinedSkill,
  type PointerRow,
  type RefusedToolLine,
} from "./hydrate/render.js";
import { openingOf } from "./hydrate/span.js";

/** A skill's body as the result inlines it, with the digest the record keeps. */
export type LoadedSkillBody = { body: string; digest: string };
/** A note's span as the result inlines it. */
export type ReadSpan = { text: string; digest: string; reference: string; space?: string };

export type HydratedSearchDeps = RankedSearchDeps & {
  /** One group's judge call; the judge lane gives each group its own ask. */
  judgeGroup: JudgeGroup;
  /** What the session's record says the window already holds. */
  alreadyHave: () => Promise<AlreadyHave>;
  /** Extend the record with what this result inlined. */
  recordHydrated: (additions: HydratedAdditions) => Promise<void>;
  /** The full skill with its notes, as skills_load returns it; null when it does not resolve. */
  loadSkill: (name: string) => Promise<LoadedSkillBody | null>;
  /** The matched span of a note, read where it lives; null when it cannot be read. */
  readSpan: (candidate: Candidate) => Promise<ReadSpan | null>;
  /** Attach tools through the tools_load path; says what attached and what was refused. */
  attachTools: (names: readonly string[]) => Promise<{ attached: AttachedToolLine[]; refused: RefusedToolLine[] }>;
  /** Tools the calling agent may load at all, or null when that cannot be told. */
  attachableTools: () => Promise<ReadonlySet<string> | null>;
  /** The configured selector's name, if the operator set one. */
  selectorName?: () => string | undefined;
};

export async function handleHydratedSearch(
  ctx: RankedSearchContext,
  params: ContextSearchParams,
  brief: string,
  options: HydrateOptions,
  deps: HydratedSearchDeps,
  ignored: readonly string[] = [],
): Promise<string> {
  const explain = () => {
    const told = deps.explanations([HEADER_EXPLANATION, ...ignored.map(ignoredParameterKey)]);
    return ignoredParametersNote(ignored.filter((name) => told.has(ignoredParameterKey(name))));
  };
  const gathered = await gatherRankedCandidates(ctx, params, deps);
  if (gathered.kind === "refused") {
    return withLead(gathered.text, [explain()]);
  }
  const { fan, sent, overBudget, unjudgeable, notSearched } = gathered;
  const lead = [explain(), fan.sourceNote];
  const footer = [notSearched].filter((note): note is string => !!note);

  if (sent.length === 0) {
    deps.log(buildLog({ outcome: "empty", overBudget, unjudgeable }));
    return withLead(
      renderHydratedResult({
        model: "nothing",
        account: emptyAccount(0, options.budget.aimBytes),
        alreadyHad: [],
        attached: [],
        refused: [],
        skills: [],
        notes: [],
        pointers: [],
        footer,
      }),
      lead,
    );
  }

  const choice = deps.chooseRanker();
  if (!choice) {
    const reason = deps.noRankerReason?.() ?? "no judgement or chat model is available to rank";
    deps.log(buildLog({ outcome: "failed", reason, sentUnranked: sent, overBudget, unjudgeable }));
    return withLead(`context_search: judging failed (${reason}). Nothing returned.`, lead);
  }

  // Judge per group, in parallel, as each group is ready.
  const judgements = await judgeGroups(groupCandidates(sent), brief, (group, groupBrief, keyed) =>
    deps.judgeGroup(group, groupBrief, keyed),
  );
  const omittedBelow = choice.kind === "chat" ? CHAT_RANKER_FLOOR : undefined;
  const merged = mergeJudgements(judgements, (candidate) => candidate.sizeBytes ?? 0, omittedBelow);
  if (merged.model === null) {
    const reason =
      merged.failed.map((f) => `${f.group}: ${f.reason}`).join("; ") || "the judge named none of the candidates";
    deps.log(buildLog({ outcome: "failed", reason, sentUnranked: sent, overBudget, unjudgeable }));
    return withLead(`context_search: judging failed (${reason}). Nothing returned.`, lead);
  }

  // Fetch what might inline, so the selector knows its size: the upper band
  // of skills and notes, which is at most the skill cap plus the memory share.
  const thresholds = RANKER_THRESHOLDS[choice.kind];
  const already = await deps.alreadyHave();
  const bodies = new Map<string, LoadedSkillBody>();
  const spans = new Map<string, ReadSpan>();
  await Promise.all(
    merged.judged
      .filter((judged) => judged.probability >= thresholds.upper && options.attach.has(judged.group as never))
      .map(async (judged) => {
        if (
          judged.group === "skills" &&
          !(already.skills.has(judged.candidate.id) && !options.refresh.has(judged.candidate.id))
        ) {
          const loaded = await deps.loadSkill(judged.candidate.id);
          if (loaded) {
            bodies.set(judged.candidate.id, loaded);
            judged.sizeBytes = Buffer.byteLength(loaded.body, "utf8");
          } else {
            // Not resolvable here: a pointer of unknown size, never a planned
            // inline that then has no body to show.
            judged.sizeBytes = 0;
          }
        } else if (judged.group === "memory") {
          const key = noteKey(judged);
          if (already.notes.has(key) && !options.refresh.has(key)) {
            return;
          }
          const span = await deps.readSpan(judged.candidate);
          if (span) {
            spans.set(key, span);
            judged.sizeBytes = Buffer.byteLength(span.text, "utf8");
          } else {
            judged.sizeBytes = 0;
          }
        }
      }),
  );

  const selector = resolveHydrateSelector(deps.selectorName?.());
  const plan = selector({
    judged: merged.judged,
    budget: options.budget,
    already,
    attach: options.attach,
    refresh: options.refresh,
    attachable: await deps.attachableTools(),
    thresholds,
    shares: HYDRATE_SOFT_SHARES,
  });

  // Carry the plan out.
  const toAttach = plan.decisions.filter((d) => d.action === "attach").map((d) => d.judged.candidate.id);
  const { attached, refused } = toAttach.length > 0 ? await deps.attachTools(toAttach) : { attached: [], refused: [] };
  const skills: InlinedSkill[] = [];
  const notes: InlinedNote[] = [];
  const additions: HydratedAdditions = { skills: {}, notes: {} };
  for (const decision of plan.decisions) {
    if (decision.action !== "inline" && decision.action !== "inline-part") {
      continue;
    }
    const { candidate, probability } = decision.judged;
    if (decision.judged.group === "skills") {
      const loaded = bodies.get(candidate.id);
      if (loaded) {
        skills.push({ name: candidate.id, probability, body: loaded.body });
        additions.skills![candidate.id] = loaded.digest;
      }
    } else if (decision.judged.group === "memory") {
      const key = noteKey(decision.judged);
      const span = spans.get(key);
      if (span) {
        // A part is the span's opening, cut at a line boundary to the bytes
        // the selector gave it; its header points at the rest.
        const partial = decision.action === "inline-part";
        notes.push({
          reference: span.reference,
          probability,
          text: partial ? openingOf(span.text, decision.bytes) : span.text,
          ...(partial ? { partial } : {}),
          ...(span.space ? { space: span.space } : {}),
        });
        additions.notes![key] = span.digest;
      }
    }
  }
  if (Object.keys(additions.skills!).length > 0 || Object.keys(additions.notes!).length > 0) {
    await deps.recordHydrated(additions);
  }

  const pointers: PointerRow[] = plan.decisions
    .filter((d) => d.action === "pointer")
    .map((d) => pointerRow(d, attached, fan, ctx.agentId));
  const alreadyHad = plan.decisions.filter((d) => d.action === "have").map((d) => d.judged.candidate.id);
  // What reached the agent, for the Searched line and the fenced-text notice.
  const shown = plan.decisions
    .filter(
      (d) => d.action === "attach" || d.action === "inline" || d.action === "inline-part" || d.action === "pointer",
    )
    .map(({ judged }) => ({ key: judged.candidate.id, candidate: judged.candidate, probability: judged.probability }));
  if (shown.some(({ candidate }) => candidate.untrusted)) {
    footer.unshift(UNTRUSTED_CHAT_NOTICE);
  }
  const searched = searchedNoteOf(fan, shown);
  if (searched) {
    footer.unshift(searched);
  }

  deps.log(
    buildLog({
      outcome: "ranked",
      ranker: { ...rankerOf(choice), model: merged.model },
      latencyMs: merged.latencyMs,
      inputTokens: merged.inputTokens, // secret-scan-ok: a token count
      outputTokens: merged.outputTokens, // secret-scan-ok: a token count
      overBudget,
      unjudgeable,
      hydrate: {
        usedBytes: plan.account.usedBytes,
        aimBytes: plan.account.aimBytes,
        decisions: plan.decisions.map((d) => ({
          id: d.judged.candidate.id,
          kind: d.judged.candidate.kind,
          probability: d.judged.probability,
          action: d.action,
          reason: d.reason,
          bytes: d.bytes,
        })),
        failedGroups: merged.failed,
      },
    }),
  );

  return withLead(
    renderHydratedResult({
      model: merged.model,
      account: plan.account,
      alreadyHad,
      attached,
      refused,
      skills,
      notes,
      pointers,
      footer,
      thresholds,
      unjudged: merged.failed,
    }),
    lead,
  );
}

/** The choice as the log names it: without the chain's further entries. */
function rankerOf(choice: HelperChoice): Omit<HelperChoice, "next"> {
  const { next: _next, ...named } = choice;
  return named;
}

function noteKey(judged: JudgedCandidate): string {
  return judged.candidate.fileKey ?? judged.candidate.id;
}

/** Today's ranked row, with the size loading it would cost and the Memory
 *  Space tag another Space's note carries (a trust boundary the agent reads). */
function pointerRow(
  decision: HydrateDecision,
  attached: readonly AttachedToolLine[],
  fan: FanOutRan,
  agentId: string,
): PointerRow {
  const { candidate, probability, sizeBytes } = decision.judged;
  const attachedNames = new Set(attached.map((tool) => tool.name));
  const kind =
    candidate.kind === "tool" && !attachedNames.has(candidate.id)
      ? "tool, needs tools_load"
      : candidate.foldOnly
        ? `${candidate.kind}, via read`
        : candidate.kind;
  return {
    probability,
    kind: `${kind}${candidate.exact ? `, exact ${candidate.exact}` : ""}`,
    id: candidate.id,
    label: `${candidate.label}${memorySpaceTag(candidate, fan, agentId)}`,
    ...(sizeBytes > 0 ? { sizeBytes } : {}),
  };
}

function emptyAccount(candidateCount: number, aimBytes: number) {
  return { candidateCount, topProbability: null, strongLeftForSize: 0, alreadyHad: 0, usedBytes: 0, aimBytes };
}

/** What the hydrated search adds to the ranked search's log line: the plan,
 *  never a candidate's text. */
export type HydrateLogExtra = {
  usedBytes: number;
  aimBytes: number;
  decisions: Array<{ id: string; kind: string; probability: number; action: string; reason: string; bytes: number }>;
  failedGroups: Array<{ group: string; reason: string }>;
};

export type HydratedSearchLog = RankedSearchLog & { search: "hydrated"; hydrate?: HydrateLogExtra };

function buildLog(
  params: Parameters<typeof buildRankedSearchLog>[0] & { hydrate?: HydrateLogExtra },
): HydratedSearchLog {
  const { hydrate, ...ranked } = params;
  return { search: "hydrated", ...buildRankedSearchLog(ranked), ...(hydrate ? { hydrate } : {}) };
}

/**
 * The hydrated context_search: the default ranked call
 * (private-repo/1p/plans/hydrated-context-search/). The fan-out and the
 * candidate budget are the ranked search's (`gatherRankedCandidates`); then
 * the candidates are judged per source group, the selector plans what the
 * agent gets, the plan is carried out (skills loaded, note spans read, tools
 * attached: `hydrate/execute.ts`), the session's record is extended, and the
 * result is rendered in its order. Everything that touches a store, a file or
 * a model is a dep.
 *
 * The answer is a tool result whose text is the rendered result and which
 * carries the names of the tools it attached, the marker `tools_load`'s result
 * carries, so the live run makes them callable in this turn
 * (`hydratedSearchResult`).
 */

import type { HelperChoice } from "../agents/routing/helper-model.js";
import { isPlayerOneAiModel } from "../canon/player-one-plans.js";
import { UNTRUSTED_CHAT_NOTICE } from "../sessions/public-chat.js";
import type { Candidate } from "./context-search-candidates.js";
import { HEADER_EXPLANATION, ignoredParameterKey } from "./context-search-explained.js";
import type { FanOutRan } from "./context-search-fanout.js";
import {
  gatherRankedCandidates,
  ignoredParametersNote,
  memorySpaceTag,
  searchedNoteOf,
  searchStatusLinesOf,
  withLead,
  type RankedSearchContext,
  type RankedSearchDeps,
} from "./context-search-ranked.js";
import {
  buildRankedSearchLog,
  CHAT_RANKER_FLOOR,
  plainRankingFailureReason,
  RANKER_THRESHOLDS,
  RAW_RETRY_AFTER_FAILURE_LINE,
  type RankedSearchLog,
} from "./context-search-rankers.js";
import type { ContextSearchParams, UnifiedResult } from "./context-search-shared.js";
import {
  catalogueCandidates,
  dropLoadableSkillFiles,
  isSearchableCandidate,
  mergeCatalogue,
} from "./hydrate/catalogue.js";
import {
  capPointers,
  executePlan,
  fetchInlineBodies,
  hydratedSearchResult,
  type HydratedSearchResult,
} from "./hydrate/execute.js";
import { groupCandidates, judgeGroups, mergeJudgements, type JudgeGroup } from "./hydrate/groups.js";
import type { HydrateOptions } from "./hydrate/options.js";
import {
  EMPTY_ALREADY_HAVE,
  HYDRATE_SOFT_SHARES,
  resolveHydrateSelector,
  type AlreadyHave,
  type HydrateDecision,
} from "./hydrate/plan.js";
import { orProblem } from "./hydrate/problems.js";
import type { HydratedAdditions } from "./hydrate/record.js";
import {
  renderHydratedResult,
  type AttachedToolLine,
  type PointerRow,
  type RefusedToolLine,
} from "./hydrate/render.js";
import "./hydrate/select.js";
import { refsByFoldSlug } from "./sources/space-refs.js";
import { shownCandidateId } from "./space-ref-ids.js";

export type { HydratedSearchResult } from "./hydrate/execute.js";

/** A skill's body as the result inlines it, with the digest the record keeps. */
/** A skill as the result inlines it, its digest for the record, and the tools it declares (attached with it). */
export type LoadedSkillBody = { body: string; digest: string; tools?: readonly string[] };
/** A note's span as the result inlines it. */
export type ReadSpan = { text: string; digest: string; reference: string; space?: string };

/** What the tool attach did: attached (with the names the session already had among them) and refused. */
export type ToolAttachOutcome = {
  attached: AttachedToolLine[];
  refused: RefusedToolLine[];
  /** Of `attached`, the names the session had loaded before; absent reads as none. */
  alreadyPresent?: string[];
};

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
  attachTools: (names: readonly string[]) => Promise<ToolAttachOutcome>;
  /** Tools the calling agent may load at all, or null when that cannot be told. */
  attachableTools: () => Promise<ReadonlySet<string> | null>;
  /** The configured selector's name, if the operator set one. */
  selectorName?: () => string | undefined;
  /** Every skill and tool the agent may use, as search rows, for the judge to
   *  read whole rather than what the keyword strands happened to hit. */
  catalogue?: () => Promise<readonly UnifiedResult[]>;
  /** Whether the agent can load a skill by this name; a `SKILL.md` hit of one is dropped as a note. */
  skillLoadable?: (name: string) => Promise<boolean>;
  /**
   * The guides of the tools the judge attached, sent once per window and
   * within the room this result has left (agents/skills/pairings/). Absent,
   * a search sends none.
   */
  guides?: (
    tools: readonly string[],
    budgetBytes: number,
  ) => Promise<{
    sent: ReadonlyArray<{ tool: string; name: string; body: string }>;
    pointerLines: readonly string[];
  } | null>;
};

/** Problems as a lead sentence, for a result that has no account line. */
function problemsNote(problems: readonly string[]): string[] {
  return problems.length > 0 ? [`Also: ${problems.join("; ")}.`] : [];
}

/** True when retrying the same request with `raw: true` runs an unranked search
 *  rather than a management action or the bare sources listing. */
function supportsRawRetry(params: ContextSearchParams): boolean {
  if (params.action) {
    return false;
  }
  return (
    (typeof params.query === "string" && params.query.trim().length > 0) ||
    (typeof params.keywords === "string" && params.keywords.trim().length > 0)
  );
}

/** Decision 13 (D-594d31b8a648): return nothing when judging fails, and offer
 *  `raw: true` as an explicit option only when the same request supports it. */
function renderJudgingFailure(reason: string, offerRaw: boolean): string {
  const head = `context_search: judging failed (${plainRankingFailureReason(reason)}). Nothing returned.`;
  return offerRaw ? `${head}\n${RAW_RETRY_AFTER_FAILURE_LINE}` : head;
}

/** Skill strand cap when judging on the Player One plan's own model without the whole catalogue. */
export const TRIAL_SKILLS_CAP = 30;

function skipsWholeCatalogue(choice: HelperChoice | null): boolean {
  return choice !== null && choice.kind === "chat" && isPlayerOneAiModel(choice.provider, choice.model);
}

export async function handleHydratedSearch(
  ctx: RankedSearchContext,
  params: ContextSearchParams,
  brief: string,
  options: HydrateOptions,
  deps: HydratedSearchDeps,
  ignored: readonly string[] = [],
): Promise<HydratedSearchResult> {
  const explain = () => {
    const told = deps.explanations([HEADER_EXPLANATION, ...ignored.map(ignoredParameterKey)]);
    return ignoredParametersNote(ignored.filter((name) => told.has(ignoredParameterKey(name))));
  };
  const wantsCatalogue = options.attach.has("skills") || options.attach.has("tools");
  const readCatalogue = deps.catalogue;
  const rankerChoice = wantsCatalogue && readCatalogue ? deps.chooseRanker() : undefined;
  const skipCatalogue = skipsWholeCatalogue(rankerChoice ?? null);
  const gathered = await gatherRankedCandidates(ctx, params, deps, skipCatalogue ? TRIAL_SKILLS_CAP : undefined);
  if (gathered.kind === "refused") {
    return hydratedSearchResult(withLead(gathered.text, [explain()]));
  }
  const { fan, overBudget, unjudgeable, notSearched } = gathered;
  // A stage that throws is that stage's problem, not the call's: it is named
  // in the account line and the search goes on without it (problems.ts).
  const problems: string[] = [];
  // The judge reads the whole skill and tool catalogue, not the keyword hits,
  // when the caller lets those groups attach; pointers-only keeps the strands'.
  const catalogue =
    wantsCatalogue && readCatalogue && !skipCatalogue
      ? await orProblem(
          problems,
          "the skill and tool catalogue could not be read, so only the keyword hits were judged",
          [],
          async () => catalogueCandidates(await readCatalogue()),
        )
      : [];
  const sent = mergeCatalogue(
    (await dropLoadableSkillFiles(gathered.sent, deps.skillLoadable)).filter(isSearchableCandidate),
    catalogue,
  );
  const lead = [explain(), fan.sourceNote];
  const footer = [notSearched].filter((note): note is string => !!note);

  if (sent.length === 0) {
    deps.log(buildLog({ outcome: "empty", overBudget, unjudgeable }));
    const emptySearched = searchedNoteOf(fan, [], []);
    const emptyStatusLines = searchStatusLinesOf(fan, [], []);
    return hydratedSearchResult(
      withLead(
        renderHydratedResult({
          model: "nothing",
          account: emptyAccount(options.budget.aimBytes),
          alreadyHad: [],
          attached: [],
          refused: [],
          skills: [],
          notes: [],
          pointers: [],
          ...(emptyStatusLines.length > 0 ? { statusLines: emptyStatusLines } : {}),
          footer: [emptySearched, ...footer].filter((note): note is string => !!note),
          problems,
        }),
        lead,
      ),
    );
  }

  const choice = rankerChoice !== undefined ? rankerChoice : deps.chooseRanker();
  if (!choice) {
    const reason = deps.noRankerReason?.() ?? "no judgement or chat model is available to rank";
    deps.log(buildLog({ outcome: "failed", reason, sentUnranked: sent, overBudget, unjudgeable }));
    return hydratedSearchResult(
      withLead(renderJudgingFailure(reason, supportsRawRetry(params)), [...lead, ...problemsNote(problems)]),
    );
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
    return hydratedSearchResult(
      withLead(renderJudgingFailure(reason, supportsRawRetry(params)), [...lead, ...problemsNote(problems)]),
    );
  }

  // Fetch what might inline, so the selector knows its size, then plan and
  // carry the plan out.
  const activeKind = merged.kind ?? choice.kind;
  const thresholds = RANKER_THRESHOLDS[activeKind];
  const already = await orProblem(
    problems,
    "what this session already has could not be read, so an item may repeat",
    EMPTY_ALREADY_HAVE,
    () => deps.alreadyHave(),
  );
  const fetched = await fetchInlineBodies(
    merged.judged,
    { upper: thresholds.upper, attach: options.attach, already, refresh: options.refresh },
    deps,
  );
  const plan = resolveHydrateSelector(deps.selectorName?.())({
    judged: merged.judged,
    budget: options.budget,
    already,
    attach: options.attach,
    refresh: options.refresh,
    attachable: await orProblem(problems, "the loadable tools could not be listed", null, () => deps.attachableTools()),
    thresholds,
    shares: HYDRATE_SOFT_SHARES,
  });
  const done = await executePlan(plan, fetched, deps, { attachTools: options.attach.has("tools") });
  problems.push(...fetched.problems);
  if (Object.keys(done.additions.skills).length > 0 || Object.keys(done.additions.notes).length > 0) {
    await orProblem(
      problems,
      "this result could not be recorded, so a later search may return it again",
      undefined,
      () => deps.recordHydrated(done.additions),
    );
  }

  // A tool the judge attached brings its guide; a tool a skill brought does
  // not (one hop, agents/skills/pairings/expand.ts). Recorded by the sender,
  // after this result's own record, so a skill inlined above is not sent twice.
  const attachedNames = new Set(done.attached.map((tool) => tool.name));
  const judgedTools = plan.decisions.filter((d) => d.action === "attach" && attachedNames.has(d.judged.candidate.id));
  if (deps.guides && judgedTools.length > 0) {
    const room = Math.max(0, plan.account.aimBytes - plan.account.usedBytes);
    const guides = await orProblem(problems, "the attached tools' guides could not be sent", null, () =>
      deps.guides!(
        judgedTools.map((d) => d.judged.candidate.id),
        room,
      ),
    );
    const probabilityOf = new Map(judgedTools.map((d) => [d.judged.candidate.id, d.judged.probability]));
    for (const guide of guides?.sent ?? []) {
      done.skills.push({
        name: guide.name,
        probability: probabilityOf.get(guide.tool) ?? 0,
        body: guide.body,
        guideFor: guide.tool,
      });
    }
    if (guides && guides.pointerLines.length > 0) {
      // One footer line each: the footer is read as sentences, not a list.
      footer.push(...guides.pointerLines.map((line) => `Guide not sent for ${line.replace(/^- /, "")}`));
    }
  }

  // The pointer rows, best first, as many as the caller's `limit` allows.
  const { shown: shownPointers, notShown } = capPointers(done.pointers, params.limit);
  const pointers = shownPointers.map((d) => pointerRow(d, done.attached, fan, ctx.agentId));
  const alreadyHad = plan.decisions.filter((d) => d.action === "have").map((d) => d.judged.candidate.id);
  // What reached the agent, for the Searched line and the fenced-text notice.
  const shown = [...plan.decisions.filter((d) => d.action === "attach"), ...done.inlined, ...shownPointers].map(
    ({ judged }) => ({ key: judged.candidate.id, candidate: judged.candidate, probability: judged.probability }),
  );
  if (shown.some(({ candidate }) => candidate.untrusted)) {
    footer.unshift(UNTRUSTED_CHAT_NOTICE);
  }
  const searched = searchedNoteOf(fan, shown, [...gathered.sent, ...overBudget]);
  if (searched) {
    footer.unshift(searched);
  }

  const shownCandidates = new Set(shown.map(({ candidate }) => candidate));
  const judgedCandidates = new Set(merged.judged.map(({ candidate }) => candidate));
  deps.log(
    buildLog({
      outcome: "ranked",
      ranker: { ...rankerOf(choice), kind: activeKind, model: merged.model },
      latencyMs: merged.latencyMs,
      inputTokens: merged.inputTokens, // secret-scan-ok: a token count
      outputTokens: merged.outputTokens, // secret-scan-ok: a token count
      unanswered: sent
        .filter((candidate) => !judgedCandidates.has(candidate))
        .map((candidate) => ({ key: "", candidate })),
      overBudget,
      unjudgeable,
      hydrate: {
        usedBytes: plan.account.usedBytes,
        aimBytes: plan.account.aimBytes,
        decisions: plan.decisions.map((d) => ({
          id: d.judged.candidate.id,
          kind: d.judged.candidate.kind,
          source: d.judged.candidate.source,
          probability: d.judged.probability,
          action: d.action,
          reason: d.reason,
          bytes: d.bytes,
          shown: shownCandidates.has(d.judged.candidate),
        })),
        failedGroups: merged.failed,
        pointersNotShown: notShown,
        ...(problems.length > 0 ? { problems } : {}),
      },
    }),
  );

  const statusLines = searchStatusLinesOf(fan, shown, [...gathered.sent, ...overBudget]);
  const text = renderHydratedResult({
    model: merged.model,
    account: { ...plan.account, ...(notShown > 0 ? { pointersNotShown: notShown } : {}) },
    alreadyHad,
    attached: done.attached,
    refused: done.refused,
    skills: done.skills,
    notes: done.notes,
    pointers,
    ...(statusLines.length > 0 ? { statusLines } : {}),
    footer,
    thresholds,
    unjudged: merged.failed,
    problems,
  });
  return hydratedSearchResult(withLead(text, lead), done);
}

/** The choice as the log names it: without the chain's further entries. */
function rankerOf(choice: HelperChoice): Omit<HelperChoice, "next"> {
  const { next: _next, ...named } = choice;
  return named;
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
    id: shownCandidateId(candidate, refsByFoldSlug(fan.foldSources, fan.sourceRefs), false),
    label: `${candidate.untrusted && candidate.bareLabel ? candidate.bareLabel : candidate.label}${memorySpaceTag(candidate, fan, agentId)}`,
    ...(candidate.untrusted && candidate.bareLabel ? { untrusted: true as const } : {}),
    ...(sizeBytes > 0 ? { sizeBytes } : {}),
  };
}

function emptyAccount(aimBytes: number) {
  return { candidateCount: 0, topProbability: null, strongLeftForSize: 0, alreadyHad: 0, usedBytes: 0, aimBytes };
}

/** What the hydrated search adds to the ranked search's record: the plan,
 *  never a candidate's text. The log gets counts of it (context-search-log.ts). */
export type HydrateLogExtra = {
  usedBytes: number;
  aimBytes: number;
  decisions: Array<{
    id: string;
    kind: string;
    source: string;
    probability: number;
    action: string;
    reason: string;
    bytes: number;
    /** Whether it reached the agent, as an attached tool, whole or as a pointer. */
    shown: boolean;
  }>;
  failedGroups: Array<{ group: string; reason: string; parts?: number; failedParts?: number }>;
  problems?: string[];
  /** Pointer rows past the caller's `limit`. */
  pointersNotShown: number;
};

export type HydratedSearchLog = RankedSearchLog & { search: "hydrated"; hydrate?: HydrateLogExtra };

function buildLog(
  params: Parameters<typeof buildRankedSearchLog>[0] & { hydrate?: HydrateLogExtra },
): HydratedSearchLog {
  const { hydrate, ...ranked } = params;
  return { search: "hydrated", ...buildRankedSearchLog(ranked), ...(hydrate ? { hydrate } : {}) };
}

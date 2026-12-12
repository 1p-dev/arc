/**
 * The prompt-visible surface of `context_search` (chunk 20 pins, 2026-08-30).
 *
 * This is the largest block of prompt bytes the migration moves: 460 bytes of
 * description and 4,892 of parameter schema, sent to a model on every turn the
 * tool is visible, and none of it was pinned anywhere. Nine suites drive the
 * tool's BEHAVIOUR -- source policy, aggregation, session grouping, locators --
 * and not one asserts what the model is actually told the tool is.
 *
 * The chunk's frozen-contract list names tool names and descriptions first, so
 * these numbers are the contract. A failure here that is a deliberate wording
 * change is fixed by updating the number in its own commit, flagged, never
 * inside a move.
 *
 * Deliberately fixture-free: the factory takes an agent id and a session key
 * and builds the descriptor without touching a store, which is what makes this
 * safe to run before the tool moves and identical after.
 */
import { describe, expect, it } from "vitest";
import { REGISTRY_PROBE_AGENT_ID } from "../../runtime/src/agents/tools/registry/probe-context.js";
import { createContextSearchTool, MAX_SEARCH_SOURCES } from "../../runtime/src/search/context-search.js";

const tool = createContextSearchTool("main", undefined, "agent:main:aa:surface");
const fullTool = createContextSearchTool(REGISTRY_PROBE_AGENT_ID, undefined, "agent:probe:aa:surface");

describe("the context_search tool surface", () => {
  it("pins the identity and the total prompt-visible byte counts", () => {
    expect(tool.name).toBe("context_search");
    expect(tool.label).toBe("Context Search");
    // 460 until 2026-09-24, when ranking became the default
    // (private-repo/1p/plans/context-search-ranking/): the description now says what a
    // brief does and what raw: true returns. 282 from 2026-09-25 (operator:
    // the tool definition is paid on every turn, make it tighter): it names
    // the sources and what the ranker does, and leaves the rest to the result.
    // 501 later the same day (operator, after a turn that searched six times
    // for one question): load a skill or tool you can name rather than search
    // for it, and open a row that answers rather than search again. 659 from
    // 2026-09-29 (a ranked and a raw search run side by side on mai): raw is
    // a second step, never a hedge beside a ranked search. 1274 from
    // 2026-11-07 (hydrated context search): the description now teaches the
    // call, since the force-loaded prose that taught it leaves the prefix:
    // when to search and when not, that the result is the context itself,
    // how to write the brief, load a named skill rather than search, and
    // the three switches. 1258 from 2026-11-08 (Frank): rewritten to say
    // what the call does and how to ask, the opening rules kept word for word.
    // 833 full / 627 for NANO_BASELINE profiles from 2026-12-01 (D-1201 F3 + B4):
    // factual trim drops repeated parameter instructions from the description;
    // profiles with force-loaded `nano-loop` drop the repeated boundary/exemption
    // opening while profiles without it (`coding`, probe) keep all 833 bytes.
    expect(Buffer.byteLength(tool.description, "utf8")).toBe(627);
    expect(Buffer.byteLength(fullTool.description, "utf8")).toBe(833);
    expect(fullTool.description).toContain("Your first call at every boundary:");
    expect(tool.description).not.toContain("Your first call at every boundary:");
    // 4892 until 2026-09-16, when the skills cap (at most five, ordered by
    // relevance) went into the wording: 33 bytes more, on purpose. 5019 from
    // the same day: forge_templates is opt-in (default 0, floor 0.60), and the
    // parameter says so. 3968 from 2026-09-24: `brief` and `raw` joined, the
    // raw-only parameters say so in a few words, and the per-provider
    // descriptions folded into one on `providers`. 4026 later the same day:
    // `providers` names each ranked source's own cap. 3138 from 2026-09-25:
    // every parameter says each thing once and only what changes a call; the
    // raw-only parameters lean on `raw` saying so, and query2 carries the
    // capability-angle rule nano-loop used to repeat. 3335 later the same day:
    // the brief asks for facts, the kind needed most first, what to leave out
    // and no contact details (18 bytes), and the read action takes `source`,
    // `path` and `lines` for a Fold-only row (179 bytes). 3338 from the #868
    // live check: the read action says it is for `via read` rows (3 bytes).
    // 3486 from 2026-09-29: ranked mode takes `limit` as a cap on its rows, so
    // `limit` says what it caps in each mode, and each raw-only parameter says
    // "(raw only; ranked ignores it)" itself rather than `raw` listing them.
    // 3484 from the rename to Player One: the `sources` example names
    // `fold:player-one`, two bytes shorter than the old repository slug.
    // 3653 from 2026-10-20 (audit item A3, operator approved): `publicChats`,
    // the opt-in that brings public sandboxed agents' chats back, fenced.
    // 4215 from 2026-11-07 (hydrated context search, Frank's decision): the
    // result is the context itself, and `attach`, `budget` and `refresh` say
    // which groups may come in, how much, and what to return again.
    // 4288 from 2026-11-08: the parameter texts say what each is for in plain words.
    // 4361 from 2026-11-30 (T-7167e40c142b): read-only `named_sources` action
    // added to `action` enum (+16 B) and description (+57 B) so callers without
    // `context_connections` can list their reachable named-only refs on demand.
    // 4244 from 2026-12-01 (D-1201 F3): tightened raw-only parameter suffixes (-117 B).
    // 4399 from 2026-12-11 (T-1211): added `repos` parameter (+154 B) and bumped `sources` max 8 -> 10 (+1 B).
    // 4456 from 2026-12-12 (T-1212): added explicit `search` action (+9 B in enum, +48 B in description noting leaving action out still searches).
    expect(Buffer.byteLength(JSON.stringify(tool.parameters), "utf8")).toBe(4456);
  });

  it("pins the parameter names and their order", () => {
    // Order is prompt-visible: it is the order the schema serialises in, and
    // therefore the order the model reads the tool's options.
    // From 2026-09-24 the ranked parameters come first, `brief` leading, then
    // `raw` and the parameters only raw mode takes, then source management.
    // `limit` keeps its place beside them since ranked mode took it too
    // (2026-09-29): moving it would reorder the schema for no reader's gain.
    expect(Object.keys(tool.parameters.properties)).toEqual([
      "brief",
      "query",
      "query2",
      "keywords",
      "after",
      "before",
      "sources",
      "repos",
      "providers",
      "raw",
      // 2026-10-20 (audit item A3): the opt-in for public sandboxed agents'
      // chats, beside `raw`, the other switch on what comes back.
      "publicChats",
      "limit",
      // 2026-11-07, hydrated context search: which groups the result may
      // attach or inline, the size it aims for, and what to return again.
      "attach",
      "budget",
      "refresh",
      "timeout",
      "types",
      "verbose",
      "detail",
      "relaxed",
      "action",
      "sourceIds",
      "source",
      "path",
      "lines",
    ]);
    // The schema carries no `required` key at all: a bare call is a valid
    // discovery search, and adding a required parameter would break every
    // existing caller. Asserted with hasOwn rather than a property read,
    // because the absence is the fact and the type has no such property.
    expect(Object.hasOwn(tool.parameters, "required")).toBe(false);
  });

  it("pins each parameter's own description bytes", () => {
    // Per-parameter rather than the total alone: the total can stay put while
    // two descriptions trade bytes, and each of these is guidance a model acts
    // on. `brief` is the longest at 320 bytes because it is the one the ranker
    // reads: what to find, what kind of thing, what is known, exact names.
    const bytes = Object.fromEntries(
      Object.entries(tool.parameters.properties as Record<string, { description?: string }>).map(([name, schema]) => [
        name,
        schema.description ? Buffer.byteLength(schema.description, "utf8") : 0,
      ]),
    );
    expect(bytes).toEqual({
      brief: 349,
      query: 150,
      query2: 173,
      keywords: 155,
      after: 121,
      before: 43,
      sources: 105,
      repos: 86,
      providers: 90,
      raw: 127,
      publicChats: 119,
      limit: 103,
      attach: 142,
      budget: 101,
      refresh: 91,
      timeout: 36,
      types: 135,
      verbose: 73,
      detail: 66,
      relaxed: 66,
      action: 309,
      sourceIds: 91,
      source: 18,
      path: 15,
      lines: 16,
    });
  });

  it("pins the eight providers a caller may dial, by name and by type", () => {
    const providers = tool.parameters.properties.providers as {
      type: string;
      properties: Record<string, { type: string }>;
    };
    expect(providers.type).toBe("object");
    // A provider missing here cannot be turned down or off by a caller; a
    // provider added here is a promise the fan-out has to keep.
    expect(Object.keys(providers.properties)).toEqual([
      "fold",
      "fts5",
      "skills",
      "flows",
      "triggers",
      "tools",
      "forge_templates",
      "agents",
    ]);
    for (const [name, schema] of Object.entries(providers.properties)) {
      expect(schema.type, `providers.${name}`).toBe("number");
    }
  });

  it("pins the eight actions", () => {
    // `search` is the default (omitting `action` runs the same search). The
    // remaining seven are not searches: `sources` reads standalone Fold
    // sources, `named_sources` lists reachable named-only refs read-only, `sync`
    // refreshes, and the three defaults verbs write, each already covered for
    // behaviour by the source-policy and compact-directory suites; `read` opens
    // a Fold-only file (context-search-read.test.ts).
    expect((tool.parameters.properties.action as { enum: string[] }).enum).toEqual([
      // 2026-12-12 (T-1212): explicit default so strict-mode callers can still select search.
      "search",
      "sources",
      // 2026-11-30 (T-7167e40c142b): scoped read-only discovery of reachable named-only refs.
      "named_sources",
      "sync",
      "set_defaults",
      "add_defaults",
      "remove_defaults",
      // 2026-09-25: read opens a file that exists only inside Fold.
      "read",
    ]);
  });

  it("keeps the search surface free of anything that would widen scope", () => {
    // The direction that fails silently. A sandboxed caller reaches search
    // through `files_search`, whose scope is structural; `context_search` must
    // not grow a parameter that names another agent, another workspace or
    // another project, because that would move the boundary from the caller's
    // identity into the caller's arguments.
    const names = Object.keys(tool.parameters.properties);
    for (const forbidden of [
      "agentId",
      "agent_id",
      "workspaceId",
      "workspace_id",
      "projectId",
      "project_id",
      "sessionKey",
    ]) {
      expect(names, `${forbidden} must not be a caller-supplied parameter`).not.toContain(forbidden);
    }
  });

  it("describes the same source ceiling the policy enforces", () => {
    // One number, two places it is visible: the cap the resolver applies and
    // the sentence the model is shown. They drifting apart is how an agent
    // learns to ask for nine sources and be trimmed to eight every time.
    expect(MAX_SEARCH_SOURCES).toBe(10);
    const sources = tool.parameters.properties.sources as { description: string };
    expect(sources.description).toContain(String(MAX_SEARCH_SOURCES));
  });
});

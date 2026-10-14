---
name: shakedown-memory
parent: shakedown
description: Deep-dive shakedown probes for memory systems, Engram, Fold indexing and search scope. Load when the shakedown's Memory or Fold-and-search lane came back red or unclear, or when recent change landed in memory or indexing.
metadata:
  player-one:
    emoji: "🧠"
    always: false
disable-model-invocation: true
---

# Shakedown: memory, Engram and search

Memory faults hide better than any other kind, because a system that has stopped indexing still answers -- it just answers from what it already had. Every probe here plants something new and then tries to get it back from a **different** session, because that is the only reading that separates a live memory system from a warm cache.

Use the probe brief and verdict contract from `shakedown`. Blast radius: create your own memory system with the run tag and delete it. Never rescan, rebuild or relocate an operator's system.

## The recall loop

This group is the lane. If M.3 fails, nothing else in this file matters.

| # | Probe | Observe |
|---|---|---|
| M.1 | `memory_system_create` tagged with the run tag | listed by `memory_system_list` with its owner agent |
| M.2 | `save_memory` a fact no model could know (a nonsense token plus a claim) | the write is acknowledged with a location |
| M.3 | Recall that fact from a **fresh session** with no prior context | the fact comes back, sourced from the memory system |
| M.4 | Ask the same fresh session for a fact you never wrote | it says it does not know, rather than inventing one |
| M.5 | `memory_system_settings_get` / `_set` round-trip | the changed setting is returned on re-read |
| M.6 | Write a file directly into the space, then `memory_system_rescan` | the new file is indexed and recallable |
| M.7 | `memory_system_delete` | gone from the list, and its Fold entries with it |

M.4 exists because a memory system that has silently fallen back to the model's own guessing passes M.3 by luck. Both readings together are the proof.

## Fold binding

| # | Probe | Observe |
|---|---|---|
| F.1 | `fold_status` for the test system | indexed, with a document count that matches what you wrote |
| F.2 | `memory_system_attach_fold`, then `memory_system_rebuild_fold` | the count is rebuilt rather than zeroed |
| F.3 | `fold_indexing` during a rebuild | progress is reported, and it finishes rather than stalling |
| F.4 | `fold_sources` | every attached source listed with its state |
| F.5 | `fold_relocate` the test system to a new layout | **the index survives the conversion**, or the re-index cost is stated up front rather than claimed to be free |
| F.6 | A legacy-shape space put through the modernise procedure | conversion happens in the order that preserves the index |
| F.7 | `fold_status {scope:"all"}` from a chat in the testing project, and `channels.status {}` through the operator proxy: an `operator.admin` RPC with no agent tool, which a driver on an admin connection calls itself | the `fold_status` reply is under 12,000 characters however many sources the instance has; `channels.status` answers with a block per configured channel and no `TypeError` |

F.5 and F.6 are the same invariant seen from two directions, and it is the one that has actually broken: the conversion order decides whether the Fold index survives. A relocate that quietly drops the index and says nothing is a fail even though search still "works" against the old data.

## Engram

| # | Probe | Observe |
|---|---|---|
| E.1 | `engram_status` | active-run markers accurate, and clear when the run ends rather than retrying forever |
| E.2 | `memory_system_sleep_trigger` on the test system | the sleep run starts, does its pass and settles |
| E.3 | An **empty** companion inbox | treated as no ambiguity, not as an unresolvable state that blocks the run |
| E.4 | Drop a note into the inbox, trigger sleep | the note is triaged into the space and the inbox is cleared |

## Search and scope

Search failures come in two shapes, and they need different probes: search that finds nothing, and search that finds too much.

Run the `context_search` probes S.1 to S.8 with `raw: true`. They test retrieval and source scope, and the ranker would hide both: a dropped row reads exactly like a miss. S.10 is the one probe of ranking itself.

| # | Probe | Observe |
|---|---|---|
| S.1 | Plant a distinctive phrase in the scratch project, then `context_search` for it | the planted item is returned |
| S.2 | The same search run by an agent **outside** that project | the item is not returned |
| S.3 | Plant the same phrase in two projects, search from one | results rank inside the authorised set first |
| S.4 | `search_query` across each membership dimension (agent, project, session, file) | each dimension returns its own hits |
| S.5 | `search_index_status`, `search_reindex`, then status again | the generation advances and the count is plausible against what exists |
| S.6 | `context_search` for an agent by capability | `[fts5:agent]` hits appear, so agents are findable as entities |
| S.7 | `context_search` with no `sources`, run as **two agents in the same project** who each own a Memory Space | each agent's own Space comes FIRST, and neither agent's set contains the other's Space |
| S.8 | The same pair, one of them pinning the other's Space in `sources` | still allowed: automatic fan-out narrows by ownership, an explicit pin does not |
| S.9 | Write a `SKILL.md` with a distinctive name INSIDE `<agent workspace>/skills/` and a second one at depth 1 outside it, then `skills_search` for the name and `skills_load` both within the same minute (before the five-minute sweep) | search lists both with source `workspace`; both loads return the body; only the outside one carries the "sits outside `skills/`" note, and the path in that note has the same spelling as the source line; a load of a name that exists nowhere lists the paths it read, in order, and offers only other names. Remove both folders after |
| S.10 | A ranked `context_search`: a `brief` that names the planted item's subject and asks for notes, with a `query` that reaches it; then the same call with the `brief` removed | the header names the ranker and the planted item is listed with a probability; the call without `brief` is refused and shows both call shapes |

S.2 is the security half of this lane. A leak there is more serious than a miss in S.1, so report it that way.

S.9 is the skills half of "does the tool find what the index says" (#711, 2026-09-13): a body outside `skills/` loads on request but is not catalogued, and the note that says so must not appear on the catalogued one. On a host that keeps two names for the config home the note was wrong on every catalogued skill until the compare went through real paths.

S.7 and S.8 are the other half of that boundary, and the one that actually broke (2026-09-03). Membership is the project's inventory, not a search grant: a Space that records owners in `access.json` reaches its owners, an agent holding a named grant, a global connection or a public audience, and nobody else. A legacy engram is a `space_kind: shared` row whose ownership lives only in `access.json` owners, so an ownership reading taken from `owner_agent_id` alone sees nothing and passes.

Three things make S.7 readable:

- **Pick the pair in one project.** Two agents in different projects are excluded from each other by membership, so the reading says nothing about ownership; the tell is a refused pin naming both projects. Neither may be sandboxed -- `context_search` is not reachable from a jail (`sandbox_boundary`), whose transport is `sandbox_memory_search`.
- **Read the set from `No matches:`.** Give a `raw: true` search a future `after` filter and pin every non-Fold provider to 0: every source then runs, returns nothing, and the tool names the whole searched set on one line in fan-out order. A nonsense query does not do this -- Fold has no default relevance floor and returns scored rows for gibberish.
- **Take the control.** An absent Space proves ownership scoping only once its owner's own search finds it; unbound, unindexed and off-project Spaces are absent from everybody and read exactly like a pass.

Developer-side the same four readings are one script, `probe-memory-scope-two-agents.mjs` under the repository's `scripts/probes/`, with its verdicts and the pairing rules in that directory's README.

## Reading a red result

- **Recall works in-session but fails in a fresh one** means the write never reached the store; check M.2's acknowledgement and F.1's document count before touching the index.
- **Search finds old content but not new** is an indexing fault, not a search fault. `fold_status` plus `search_index_status` separate them.
- **A relocate that "worked" but left search empty** is F.5. Say the index was lost, not that the relocate failed, because the relocate did happen.
- For a live fault rather than a test finding, `heal-engram` owns Engram diagnosis and `fold-api` owns Fold.

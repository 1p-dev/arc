---
name: shakedown-memory
parent: shakedown
description: Deep-dive shakedown probes for memory systems, Engram, Fold indexing and search scope. Load when the shakedown's Memory or Fold-and-search lane came back red or unclear, or when recent change landed in memory or indexing.
metadata:
  openclaw:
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

| # | Probe | Observe |
|---|---|---|
| S.1 | Plant a distinctive phrase in the scratch project, then `context_search` for it | the planted item is returned |
| S.2 | The same search run by an agent **outside** that project | the item is not returned |
| S.3 | Plant the same phrase in two projects, search from one | results rank inside the authorised set first |
| S.4 | `search_query` across each membership dimension (agent, project, session, file) | each dimension returns its own hits |
| S.5 | `search_index_status`, `search_reindex`, then status again | the generation advances and the count is plausible against what exists |
| S.6 | `context_search` for an agent by capability | `[fts5:agent]` hits appear, so agents are findable as entities |

S.2 is the security half of this lane. A leak there is more serious than a miss in S.1, so report it that way.

## Reading a red result

- **Recall works in-session but fails in a fresh one** means the write never reached the store; check M.2's acknowledgement and F.1's document count before touching the index.
- **Search finds old content but not new** is an indexing fault, not a search fault. `fold_status` plus `search_index_status` separate them.
- **A relocate that "worked" but left search empty** is F.5. Say the index was lost, not that the relocate failed, because the relocate did happen.
- For a live fault rather than a test finding, `heal-engram` owns Engram diagnosis and `fold-api` owns Fold.

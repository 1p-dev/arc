> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A section 01 chunk C: one question with three answers, and the deny-list it replaced

Round `.local/orchestration/2026-09-20-a2a-sharing/`, lane `{01}`, branch `lane/a2a-sharing`, commits `da81f8dc4` through `472b8588a`. Nothing deployed; no tenant or dev-host state touched.

## The shape of the defect, which is worth more than the fix

Nine resolvers each asked `isAgentSandboxed(agentId)` and read `false` for an agent whose turns run on another instance, so each handed it the full local surface: workspace, memory, vault, tools, skills, media, search. The review closed them one at a time by adding an `isImportedAgentId` check beside each. That works and it is a DENY-LIST: the tenth resolver, written next month by someone who has never heard of A2A, will ask the same half-question and get the same wrong answer.

The fix is not another check. It is that the question has three answers -- `local`, `sandboxed`, `none` -- so a call site cannot ask half of it. A caller that ignores `none` is visible at the call site rather than invisible in its absence.

**The general rule this is an instance of.** When a boolean predicate is consulted at the boundary of a resource, ask what the two answers are hiding. `isAgentSandboxed` was hiding "and everything that is not jailed is ours", which stopped being true the day an agent could belong to somebody else. The predicate did not change; the world did, and a boolean has nowhere to put the news.

## What the migration actually decided, site by site

Twenty-nine source references, twenty-seven of them calls, plus eight imported-agent checks. Each one became one of two things and choosing which is the whole job:

- A site that HANDS OVER a resource asks for the principal and answers all three cases.
- A site whose decision is genuinely jail-shaped -- which prompt to build, which skill stack to force-load, whether a sandbox-only tool applies -- asks `isAgentJailed`, the same resolver's sandbox arm.

`isAgentSandboxed` was deleted rather than left delegating, because a boolean left in place is how a caller goes on not seeing the third case. Two sites gained a denial they did not have: the direct-membership project scope and the routing search both excluded jailed agents and would have offered a remote one as a work target.

Deliberately NOT migrated: the `isImportedAgentId` sites that are about DISPATCH -- publish, the session authority, the default-agent resolver, the binding compiler, cron. They mean `a2a` specifically, and a future execution kind with no local principal must not quietly become "imported" to them.

## Two caches became one projection

The sandbox flag and the a2a set were two caches over the same `agents.list`, each with its own invalidation. They are one projection now, answering three questions: the principal, the kind, and the jail arm. One config read, and one place the answer can be wrong.

## Where the canon ends and the accessor begins

The canon owns the fact, the vocabulary and the derivation from ONE ENTRY. The by-id accessor lives in `agents/policy/` because answering by id needs the composed agent list, which means `config/mutate.js`, and importing that from the canon -- which every low-level module already imports -- is the evaluation-order cycle that produced `__name is not a function` at gateway boot the same morning. A canon module that is pure over its input has no such problem; one that reads the world does.

## The guard, and why it is source-level

`canon/agent-local-resource-principal.one-owner.test.ts`, in the shape of the sandbox classifier's own pin: twelve resource directories, four forbidden idioms, and a recorded inventory of the seventeen files that route through the resolver so that both directions fail -- a new resolver that does not join, and an existing one that quietly stops. A behavioural test can only ever cover the readers somebody remembered to write a case for; "nobody re-derives this" is only statable over source.

It found two things while being written, which is the control working: a dependency in `context-connections` still named after the deleted function, and its own inventory counting the resolver as routing through itself.

## Three things the round learned the hard way

**Keep the tree compiling through a wide migration.** Removing the old export before the last call site moved left `pnpm tsgo` red tree-wide for about twenty minutes, and every sibling lane in this worktree boots its gateways from SOURCE, so their runs died on the missing export. Migrate in increments that type-check, remove the old name last.

**Never clean temp homes by glob.** A sibling lane removed `/tmp/player-one-a2a-*` while cleaning up its own killed boot and took two live instances of mine with it; the run failed in a way that looked exactly like a code defect (`never provisioned "general"; roster was []`). Resolve ownership from your own instance descriptor. A re-run was green and nothing needed debugging.

**A booted gateway is `player-one-gateway` in the process table**, not `index.ts gateway`, so a pgrep for the command line finds nothing after boot. `pgrep -af player-one-gateway` plus `ss -lntp`, and tell an orphan from a sibling's live instance by ppid, `/proc/<pid>/cwd` and `/proc/<pid>/environ` before killing anything.

## The open security question, designed and not built

The owner's key is still recorded unverified from its pairing reply, and the spoken code does not close it: the code binds the request to the two humans and binds neither key, so a MITM inside TLS can hold two pairings and relay a commitment it never needs to understand. Signing the reply does not help -- a self-certified reply proves possession of whatever key the attacker chose.

The design in the lane file makes the code a SHORT AUTHENTICATED STRING over a transcript that includes both long-term keys, in the ZRTP / Matrix `m.sas.v1` shape: commit to an ephemeral, exchange, reveal, derive. The human ritual does not change at all -- one code, read out, typed in -- and what changes is that a mismatch now means somebody is in the middle rather than a typo.

The library finding is worth recording on its own: **there is no maintained JavaScript SPAKE2 or CPace today.** `spake2@1.0.2` is four years stale and sits on `elliptic`; `tssrp6a` is SRP-6a with a verifier model that does not fit a one-time code; `@cloudflare/opaque-ts` is maintained but is an augmented PAKE built around a registration phase and a stored envelope. `node:crypto` carries X25519 and HKDF, which is what the SAS shape needs and is why the proposal needs no new dependency.

## Current retrieval

- an internal note
- an internal note

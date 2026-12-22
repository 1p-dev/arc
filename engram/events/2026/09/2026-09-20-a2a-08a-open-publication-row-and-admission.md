> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A open publications, chunk A: the row, the reserved grantee, and admission without identity

Lane `{08a}`, 2026-09-20, branch `lane/a2a-08a` cut from main `119f122fd`. Section an internal plan, design an internal plan.

This is the second A2A admission class: a sandboxed agent reachable by anybody at a plain, standards-conformant A2A endpoint, with no pairing, no signature and no Player One-specific requirement on the caller. Chunk A is the row, the token, the eligibility answer, the admission function and the operator surface; the open HTTP route and the visitor binding are chunk B, the caps and the page are chunk C.

## An anonymous caller is a grant with no peer

One `a2a_grants` row per open publication, `direction: "export"`, `state: "active"`, `grantee_peer_id` set to the reserved literal `@open`, and nothing ever written to `a2a_peers`. The existing partial unique index `idx_a2a_grants_live` on `(direction, grantee_peer_id, publication_id) WHERE state <> 'revoked'` then gives exactly one live open grant per publication for free.

The literal rather than a synthetic peer row, because a synthetic peer needs a `key_id`, that column is `NOT NULL UNIQUE`, and `getA2aPeerByKeyId` is on the signature-verification path: any value put there is a value the verifier might one day match. Leaving `a2a_peers` untouched is the stronger property and it is checkable, because peer ids are UUIDs `upsertA2aPeer` mints and `@open` cannot be one.

Its owner is `runtime/src/a2a/open/types.ts` (`A2A_OPEN_GRANTEE_PEER_ID`, `isA2aOpenGranteePeerId`, `a2aGranteeLabel`), not `canon/a2a-grant-state.ts`: the round's ownership table forbids section 08 editing the grant vocabulary, and the reserved grantee is additive to it rather than part of it.

## The reader sweep, and the one the design's own sweep missed

The design's independent review tabulated every non-test reader of `grantee_peer_id` and found two needing a line of work: the revocation notice (`pairing/revoke.ts`, which fell back to the literal "a peer") and the RPC row the Connections page reads (`gateway/server-methods/a2a.ts`, which returns the value verbatim).

Re-verified against `119f122fd`, there is a THIRD, and it is not only cosmetic. `unpublishLocalAgent` in `pairing/publish.ts` sweeps every live export grant for the publication and revokes it, with its own copy of the same "a peer" fallback. An open publication's grant is one of those grants, so before this change unpublishing an agent left its open row still saying `open` with a revoked grant underneath it: the page would have told an operator a public link was live minutes after they withdrew the agent it served. Closed at both ends, because either alone is a half-fix: `admitOpenA2aRequest` refuses on `isA2aGrantUsable(grant.state)`, and `unpublishLocalAgent` now deletes the open row and returns `closedOpenPublication`.

The lesson generalises: a sweep of a COLUMN finds the readers that name it, and misses the second copy of the same judgement in a different function. Both notice call sites had the identical fallback expression and only one was in the table.

## Eligibility is asked three times and stored never

`resolveAgentLocalResourcePrincipal(agentId) === "sandboxed"`, exactly, never `!== "local"`. The resolver answers `local` for an id it has no registration for, deliberately, so a not-local test would admit an agent whose registration momentarily failed to parse; the equality test fails closed on exactly that case.

Asked when the link is opened, on every request, and (chunk B) once more immediately before the turn is delivered. Not stored on the row, for the reason a cached authorisation is wrong: the fact a column would record stops being true with nothing to tell the row. The per-request cost is one map lookup, because the projection behind the resolver is cached on `configSourceCacheKey()`.

An agent that has stopped answering `sandboxed` SUSPENDS its own publication with `suspension_reason = 'not_sandboxed'` before it refuses, so the operator finds out from the page rather than from the bill. The wire answer is the same one an unknown token gets.

## One refusal token for every denial

`a2aOpenAdmissionWireRefusal(reason)` discards its argument and returns `unknown_open_publication` for all six denial reasons. A function rather than a rule, so the indistinguishability is testable by enumerating the union: A2A section 13.1 requires a server to not reveal the existence of resources the caller is not authorised for, and to not distinguish "does not exist" from "not authorised". The reason stays on this side, in the row's counters and in chunk B's log line.

Refusals increment `counter_refusals` only when a ROW was found. An unknown token has no row, which is also what stops a stranger buying a database write per request.

## The token

Minted by `generatePairingToken()` (256 bits, base64url), stored as its SHA-256 only, compared with `safeEqualSecret` after the point lookup, bounded and shape-checked BEFORE it is hashed so a stranger cannot ask for work by the megabyte. It is deliberately not `{card}`'s human share token: a cosmetic share-card rotation would otherwise kill every live public conversation, and the two secrets want opposite handling.

The consequence an operator meets: the address exists in exactly two RPC results, the confirm and the rotate, and is not recoverable from the row. Losing the link means rotating, which ends every conversation the old address carried.

## Who may do what, as one rule

Anything that ADMITS the public or RAISES what it may spend is a person's; anything that NARROWS or ENDS access is management an agent may do on its operator's behalf.

- Human-only: `a2a.open.confirm`, `a2a.open.update`, `a2a.open.resume`, `a2a.open.rotate`. They join `A2A_HUMAN_ONLY_RPC_METHODS` and get the existing gateway gate with no new code.
- Management: `a2a.open.prepare`, `a2a.open.list`, `a2a.open.suspend`, `a2a.open.close`.
- The management tool gains exactly ONE action, `open`, which prepares. It has no action that confirms, which is a property of the argument union rather than a check inside a handler, exactly as it has none that reads a pairing code.

`resume` is human-only beyond the design's letter, and deliberately: an operator's suspend is a safety act and an agent that could undo it would defeat the switch. `suspend` is management for the mirror-image reason, that stopping a public link must never wait for a person.

## The caps are columns, and one ceiling is derived

Thirteen columns with no SQL default; the defaults have one owner in `a2a/open/types.ts` and the insert always supplies them, so there is no copy to go stale. The operator-facing ones: 100 turns a day rolling from first use, 12 model round trips in a turn, 20 turns per conversation, 30 days of retention, an open lane width of 4.

`turnsPerConversation` is refused at or above `TEAM_CHAT_MAX_CAUSAL_HOPS`. An open conversation has no local human in it, so nothing ever resets its causal chain and its hop count climbs one per turn; a turn cap at or above the hop bound buys an operator a chat that silently stops answering for ever. The section put that relationship in a test; enforcing it at validation is strictly stronger, because a test says the default is safe and validation says no setting can be unsafe.

## Traps worth keeping

- `runtime/src/player-one-db/schema.test.ts` hard-coded the schema version as the literal `44` in eight places, which is what the exported `PLAYER_ONE_DB_SCHEMA_VERSION` docstring warns against. Three lanes appended a schema version in this round and each would have turned all eight red and read it as a regression in whatever else their commit touched. Now read from the constant.
- A SQL string inside a `db.exec(\`...\`)` template literal cannot contain a backtick. A comment reading `-- The \`@open\` grant` produced two parse errors 40 lines apart with no mention of the backtick.
- `A2A_OPEN_REQUIRED_PRINCIPAL` is typed `AgentLocalResourcePrincipal`, so comparing against it narrows nothing and the `eligible: true` arm will not type-check. The comparison spells the literal and a test pins the constant to it.
- `createA2aTestEnvironment` mutates `PLAYER_ONE_STATE_DIR`, `PLAYER_ONE_CONFIG_PATH` and the database path process-wide, so a second harness started inside a test using one breaks the outer teardown. One per file.
- `env.writeAgentsConfig` invalidates the imported-agent cache and NOT the local-resource-principal projection. A test that writes a registration and reads the principal should call `invalidateAgentLocalResourcePrincipalCache()`, rather than depend on the config file's mtime and size having moved.

## A red on main that was not this lane's, and was already fixed

`runtime/src/canon/agent-local-resource-principal.one-owner.test.ts` fails at `119f122fd`, on `runtime/src/agents/tools/agents-list-tool.ts:84` (`hasAgentExecutionKind(record.entry.runtime, "a2a")` against the guard's forbidden execution-kind pattern). Neither that file nor the guard was in this lane's diff, none of this lane's files carries a forbidden pattern, and `a2a/open/` is outside the guard's scanned directory list. `2a56c5463` on main records the file as an exempt projection with its reason, so the guard is green again after merging main.

The useful part is the method rather than the finding: a source-scanning guard fails on a file, and the first question is whether the file or the guard is in your diff. Both were unmodified here, so the guard could only be reporting something that was already true, and the two minutes spent proving that were cheaper than the hour spent assuming it was mine.

## What the mutation run changed about the tests

Ten mutations, each applied to a file with `count == 1` asserted both ways, a baseline and a restore printed, and `trap restore EXIT`. Eight bit. The two that did NOT were both real gaps rather than harness failures, and both are now closed:

- Breaking the store's token lookup so it returned ANY open row left every admission case green, because `a2aOpenTokenHashMatches` caught it. That is the defence in depth working and it is also why a behavioural test cannot pin either half. `token.test.ts` now pins the bound, the shape and the compare separately, and breaking either half fails one case.
- Breaking the open case in `pairing/revoke.ts` left every case green, because the close path builds its own notice in `open/manage.ts`. The two OTHER ways an open grant ends -- an operator revoking it from the grants list, and unpublishing the agent -- had no coverage at all. Both now have one, with a peer-grant control beside them so a rule that always said "the public link" could not pass either.

## What the independent review changed, and the three instruments that lied

Thirteen findings, closed before landing because A1 needed schema and nobody wanted a second version later. The durable ones:

**The primary cap bucket had nowhere durable to count.** The conversation is the bucket the design calls the ordinary case, and nothing counted it that survived a restart. An in-memory count lets a visitor take 20 turns, survive a gateway restart, take 20 more and cross `TEAM_CHAT_MAX_CAUSAL_HOPS` -- the silent death the derived per-conversation ceiling exists to prevent. A ceiling pinned against a counter that forgets is not a ceiling. New table `a2a_open_conversations`, keyed on the context key the correlation module already mints.

**A refusal on a KNOWN token bought a database write, ahead of every cap.** A suspended link is by definition one that was published, so everybody who ever had it holds a token that finds the row. Every request was an `UPDATE` through the instance's single write slot: a denial-of-service surface on a public endpoint, and a timing distinguisher that says "your token is real" without a fine clock -- the thing the one-token refusal rule exists to hide, arriving by the back door. The counter is an in-memory coalesced tally now, flushed on an interval.

**The operator's refusal detail rode on the same object as the wire answer.** A comment said "never returned" and nothing enforced it. It is a FUNCTION now: `JSON.stringify` drops function-valued properties, so a careless spread emits nothing.

**An agent could re-term a proposal between the page read and the click.** `prepare` is management authority and replaces a pending proposal's terms, so the agent chose what the human rubber-stamped over the longest window in the flow. `confirm` takes the `updatedAtMs` the page read, required.

**Racing confirms returned success with a token that was never stored.** `markA2aOpenPublicationOpen` read the row back after its `UPDATE` and returned it whenever the state said `open`, so the loser read the winner's row. The general rule, which bit twice in this lane: after a conditional `UPDATE`, check what came BACK against what you WROTE, never that the row still reads plausibly.

**Deleting and re-creating an agent under the same id re-pointed a live public link.** The open row binds to an agent by NAME, and an agent entry has no uuid and no created-at. Agent teardown closes the link terminally.

### Three instruments that lied, each caught by a different cheap check

1. **A mutation harness that re-backs-up an already-mutated file turns "restore" into "keep mutation 1".** Every step after the first ran against a contaminated tree. Caught ONLY by the printed restore line disagreeing with the baseline, which is why a run without one is not a result. Back up once per file; restore every file ever touched.
2. **A green mutation is an alarm about the test.** The durable-turn-count pin stayed green twice: `env.restart()` closes and reopens the database and leaves MODULE MEMORY alone, so the test passed against an in-memory count; and the first two mutations changed the read path while leaving the `INSERT` in place. A mutation that does not remove the property cannot falsify a test of it. The test reads `turns_used` with SQL now.
3. **Far more failed test FILES than failed tests is a module that will not parse.** A merge resolution dropped a closing brace in `player-one-db/schema.ts`: 289 of 512 files failed to LOAD while 64 tests failed. Read that ratio before any assertion. And check brace balance on EVERY file a merge touched, not just the one that complained.

### And one the type checker caught that no test could

`{card}` changed a pairing notice to carry the PUBLICATION rather than a rendered label, deliberately, so a peer's private agent id cannot reach a shared surface. The open publication's closed-link card still passed `agentLabel`. At runtime the extra field was ignored and the name fell to the neutral share default, so an operator closing their own link would have read about "a shared agent". The test asserted the card fired and which grantee it named, and passed throughout. vitest does not type-check; `tsgo` is not a formality in the ladder.

### A guard that was red on main and nobody noticed

`player-one-db/sqlite-write-census.test.ts` requires every module writing SQLite to declare its store and whether it routes through the write slot. Seven `a2a/store/*.ts` modules never did, since section 01 landed -- the census predates them. If seven slipped past a guard whose whole purpose is that a new writer cannot appear silently, it is worth asking what else has.

## Current retrieval

- an internal note

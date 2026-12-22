> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# An imported agent is never shown, or treated, as a local one

Lane `{roster}` of the 2026-09-20 A2A sharing round, branch `lane/a2a-roster`, cut from main `25d0b0925`, merged `origin/main` `2a56c5463`. Four changes plus one negative result that matters more than three of them.

## The negative result: the missing badge is NOT the roster projection

`{uifix}` reported that an imported agent sometimes appears without its "Shared with you" badge and proposed two mechanisms. The first is **ruled out**, by enumeration and then by measurement.

The claim was that `listAgentsForGateway` answers `executionKind: "embedded"` "when `listAgentIds` knows the id but `cfg.agents.list` has no entry for it yet". It cannot happen. `listAgentIds` derives its ids from `listCanonicalAgentEntries(cfg)`, which is `cfg.agents.list` filtered to valid normalised ids, and the row builder's `configuredById` map is built from the same list with the same normalisation, so the map is a superset of the ids. The only id that reaches the row builder with no entry is the platform's bootstrap `main`, which an installation that has registered nothing still answers with, and that agent genuinely runs here.

Measured rather than reasoned: restoring the old expression under a control run left all four execution-kind cases passing, exactly as predicted in writing before the run. The prediction registered beforehand is what makes that a result rather than an absence.

The second mechanism, `AgentsMonitor.applyEvent` inventing a row from a health ping, is real but was never shown to have happened; it is now harmless (below) rather than fixed.

**So the badge defect still has no reproduction.** The thing to capture if it recurs is the `agents.list` payload at the moment the page draws, not the config.

## Per-agent agent.json files preserve the execution kind, checked end to end

This was the most plausible live cause and it is not happening. `agentFilesMode` returns `"only"` outside vitest, so in production the on-disk root document carries no `agents.list` at all and every entry lives in `<state>/agents/<id>/agent.json`. If that round trip dropped `runtime: { type: "a2a" }`, an imported agent would come back looking local on the next composed read, which is a restart away, and **nothing would fail**: the agent stays registered, addressable and dispatchable, it simply loses its badge and gains the host's controls.

It survives. `composeAgentsListFromFiles` `structuredClone`s whole entries and `AgentEntrySchema` (`config/zod-schema.agent-runtime.ts`) carries `runtime: AgentRuntimeSchema` including the `a2a` literal, so zod's key stripping never sees it. Pinned end to end through the real writer in `runtime/src/a2a/pairing/imported-roster-kind.test.ts`: a completed import still reports `a2a` after `applyAgentConfig`, `writeConfigFile`, the file and composition.

Worth remembering as a shape: **a zod object schema strips unknown keys silently, so any field added to a config entry that is not in its schema disappears on the next composed read**, and for a discriminator that decides a permission the failure is invisible.

## The predicate rule: "not remote" is not "local"

A roster row can reach the UI with no execution kind at all, and three surfaces read `!isRemoteAgent(agent)` as permission to offer local controls. `ui/src/lib/agent-detail-policy.ts` now owns both directions:

- `isRemoteAgent` -- the kind is known AND remote.
- `agentRunsLocally` -- the kind is known AND local.
- Undescribed is a third answer and both say no.

Local-only affordances ask the positive one. The detail page withholds the four host-owned tabs from an undescribed agent with its own sentence, not the shared-agent one, which asserts something about another installation that is not known. `PublishSection` filtered on `agent.executionKind !== "a2a"` -- a second owner of the vocabulary that answered "ours" for a row with no kind, offering to publish an agent this instance cannot say it runs.

**Consequence to know:** a UI running against a gateway too old to send `executionKind` now reads every agent as undescribed and hides Skills, Workspace, Task and Advanced on all of them. That is the fail-closed direction the canon already takes with a kind it cannot reason about, and Player One ships the UI and runtime in one image, but it is a real behaviour change under version skew.

## A health event is not a roster source

`AgentsMonitor.applyEvent` rebuilds the roster from a health ping, which carries session counts and heartbeats and nothing the roster owns. For an id the last full fetch never described it spreads an `undefined` existing entry, so the row arrives with no kind, no identity, no tags and no sandbox flag. That behaviour is pinned on purpose and stays: an agent the runtime is plainly running should not vanish from the page.

What changed is that the invented row is no longer the last word. The monitor remembers each undescribed id, asks the roster once, and forgets the id when a fetch describes it. Once per id, because health repeats every few seconds and an id the roster genuinely never lists would otherwise poll for ever; and never before a fetch has answered, because there is no "the last fetch did not know" until there has been one.

**Still open, and the same defect from the other side:** a health ping that omits an agent drops its row entirely until the next fetch, because the new roster is built only from `health.agents`.

## Roster changes are announced

Nothing in the A2A import path called `emitAgentsUpdated`, so the only thing that moved an open page was the config-file watcher noticing `registerImportedAgent`'s write. Three additive call sites now use the one publisher every other agent mutation uses: import (after both writes), removal (after the prune), and revocation of a grant that backs a rostered import. Revocation asks `getA2aImportedAgentByGrant` rather than reading the grant direction, so ending a grant somebody else holds for an agent we host announces nothing: their roster changed, not ours.

Tested through the real publisher and the real bus (`subscribeDomainEvents`), not a spy on the module: **a test that mocks the publisher proves the call was made, not that anything could ever receive it.**

## The contract now says what the wire carries

`AgentSummarySchema` had `additionalProperties: false` and no `executionKind`, so the exported `AgentsListResult` type was false about rows the gateway had been sending since imported agents existed. Harmless only because the gateway's ajv validates the response frame and not the payload, with `removeAdditional` false.

The field is built from `AGENT_EXECUTION_KINDS` through `Type.Unsafe<AgentExecutionKind>`, which is the trick worth keeping: a mapped `Type.Union(list.map(Type.Literal))` gives a correct runtime schema but infers `string` as its static type, and `Type.Unsafe` restores the union without restating it. Parity pin beside the canon module, with the UI one.

## The live pairing journey asserts wording the section 02 flip deleted

`ui/e2e/a2a-pairing.spec.ts` step 8 waits for `getByText(/cannot be messaged from this installation yet/)`. That string exists nowhere in `ui/src`, `runtime/src` or `plugin/src`: it was what an imported agent said while `A2A_REMOTE_DISPATCH_AVAILABLE` was false. The constant is now `true` (`a2a/contract.ts:246`), so a dispatchable import shows no unavailable sentence at all and the step cannot pass on any build since the flip.

Worth keeping for the shape as much as the fact: **a flip that changes what a surface says leaves every end-to-end assertion on the old wording silently red**, and an e2e suite that is opt-in (this one costs two full-boot runtimes) can stay red for days without anyone noticing, while the round still calls it the feature's proof.

The same failure carried the positive evidence: the accessibility snapshot at the timeout shows the imported agent listed under "Agents shared with you" with the badge text and no unavailable sentence. **Read the failure snapshot before concluding what a red e2e means** -- it often contains the answer to a different question you were about to spend an hour on.

## A mutation harness that deletes a line cannot revert itself

The first control run replaced a line with the empty string. The revert then searched for `""`, refused, and the loop exited leaving the tree mutated, because the round-trip loop had not set the variable the `EXIT` trap reads. Two rules:

- **A deletion in a mutation pair replaces the line with a unique marker**, never with nothing, so the reverse direction has something to match and `count == 1` is assertable both ways.
- **Every loop that applies a mutation sets the trap's variable before it does**, including a cheap round-trip check, because "this one cannot fail" is exactly the one that leaves the shared tree wrong.

Grep the markers at the end and assert zero, and compare the tree's diff to a pre-mutation md5 rather than eyeballing `--stat`.

## Current retrieval

- an internal note
- an internal note

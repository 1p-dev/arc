# Run-path audit follow-ups: what was wrong, what was not, and what the annotator costs

Lane `fix-run-path-audit-followups`, 2026-09-06. Source: the consumer audit of
the embedded run path (`audit-run-path-consumers`), which handed over six items
and one text change. Five were real. One was a misreading, and the fix it asked
for would have made the instrument worse.

## The payload log was already right, and the reason generalises

The audit read `PLAYER_ONE_ANTHROPIC_PAYLOAD_LOG`'s install site in `run/attempt.ts`
as a defect: it sits outside the team-chat annotator, so it "logs the array
before the markers are added". It does not, and the reason is a distinction
worth keeping, because two diagnostics sitting a few lines apart in the same
chain read their subject from different places.

- The **model-copy capture** and the **telephony capture** read
  `context.messages`. They must be installed innermost or they see a
  pre-annotation array. Their comments say so and they are correct.
- The **payload logger** reads `options.onPayload`, the callback pi-ai invokes
  with the built provider request. `buildParams` runs at the transport, from the
  context the transport receives, which is the annotated one whatever the
  logger's own position in the chain.

Position does decide something, and it is the opposite of what the audit
expected. `onPayload` handlers chain inwards-first: a wrapper installed nearer
the transport (extra-params, the Anthropic compatibility wrapper, the proxy
cache-control wrappers) sets its handler last as the options descend, so it runs
first and hands the transformed payload outwards. The logger sits outside all of
them, which is exactly what makes its log the bytes that go on the wire. Moving
it inside the annotator would have put it inside those too, and it would have
logged a request that was never sent.

Pinned both directions through the real `streamAnthropic` transport against a
fake client (`anthropic-payload-log.real-pi.test.ts`), with the annotator
removed from the chain as the control that the assertion can fail.

**The general rule:** before moving a diagnostic to change what it sees, read
what it reads. A wrapper's position tells you nothing until you know whether it
inspects the context or the built payload.

## What the unconditional team-chat annotator costs

The annotator marks every incoming teammate turn a payload carries, on every
run. Measured through the real annotator on real message shapes, the addition is
fixed per replayed teammate turn: **62 characters** for an eight-letter sender
id, **73** for a nineteen-letter one. Linear in the number of teammate turns and
in nothing else.

Per provider request, converted with the runtime's own estimator, sender id
`sysadmin`:

| replayed turns | anthropic-4.7+ | anthropic-pre-4.7 | openai-o200k |
| --- | --- | --- | --- |
| 1 | 22 | 15 | 16 |
| 10 | 214 | 148 | 155 |
| 50 | **1,069** | 739 | 775 |

Worst case measured: **1,259 tokens** at fifty replayed turns, the densest
tokenizer, a nineteen-letter sender id.

So the audit's "roughly 1000 tokens at N = 50" threshold **is** reachable, and
the bounded form was owed a proposal. Here it is, with its own cost, and the
recommendation is not to build it.

**The proposal.** Full marker on the K most recent teammate turns, a short form
(`[Team chat: "sysadmin"]`, 25 characters with its blank line) on older ones. At
N = 50, K = 10, anthropic-4.7+: 1,620 characters, **559 tokens**. A saving of
510 tokens per request.

**Why it costs more than it saves.** The marker is currently built from the
record alone, with no timestamp, counter or run id, so the same history
annotates to the same bytes on every request. That is what keeps the whole
addition inside the cached prefix after the first request, at cache-read rates.
A bounded form makes the annotation a function of a message's POSITION in the
history rather than of its record. Every new teammate delivery demotes one older
turn from the full marker to the short one, which rewrites bytes in the middle of
the history and invalidates the provider cache from that point on. In a session
with fifty teammate turns the demoted turn sits roughly 80% of the way through,
so a 100k-token thread re-caches about 20k tokens on every teammate delivery, at
cache-write rates, to save 510 tokens at cache-read rates. That is the shape of
the 2026-08-27 incident (per-turn content in the system prompt costing the whole
message cache) in a new place.

Not implemented. Numbers reported; the operator rules.

## Compaction was reading teammate turns as the operator

`compact.ts` builds its own stream chain and never installed the annotator. So
every replayed teammate turn reached the summariser as plain user speech.

This matters more in compaction than on an ordinary run, and the reason is worth
keeping: **a compaction is the one reading whose output outlives the messages it
read.** After it, whatever the summariser believed about who said what is what
the session believes for the rest of its life, and there is no later request that
can put the attribution back. An unattributed teammate turn on an ordinary run is
one bad turn; in a compaction it is permanent.

Fixed under the same rule as `run/attempt.ts`: gated on nothing, attribution from
each message's own record, a payload with no incoming record returned unchanged.
Pinned by driving the real `compactEmbeddedPiSessionDirect` and then exercising
the chain it leaves on the session, rather than by reading the source. RED before
the change.

## The initial Project stamp was still blocking the event loop

The 193 lane took the reassignment RPC off the connection's blocking
`busy_timeout` and left `assignInitialSessionProject` on it, because the
shakedown log named the reassignment and because converting the stamp ripples
through an injected-dependency contract. `restoreChatSession` was on it too.

Measured here against a 1500 ms cross-process holder on `1p.db`:

| | spent | worst loop block | probe ticks |
| --- | --- | --- | --- |
| the synchronous primitive | 1503 ms | **1478 ms** | 3 |
| `assignInitialSessionProject` | 1521 ms | **1 ms** | 59 |

1478 ms of dead loop for 18 ms of extra wall time, and the stamp lands either
way. The ripple turned out to be four call sites and one dependency type.

**The rule this yields:** "the evidence has not named this path yet" is not a
reason to leave a caller on a blocking wait. The pragma's wait belongs to the
CONNECTION, not to the caller that happened to appear in a log. Every caller that
can `await` should; the pragma stays as the floor for the ones that cannot. Every
new-chat stamp, every forge welcome meeting, every Drive setup chat and every
restored chat walked this one.

Tolerance is unchanged: same 5000 ms budget, same `SQLITE_BUSY` on a holder that
outlives it. No retry was added, unlike the reassignment path, because a retry
doubles the worst-case latency a caller waits and that was a decision the
reassignment path took on its own evidence.

A hazard checked and cleared while here: a `db.exec("BEGIN IMMEDIATE")` placed
INSIDE a try whose catch rolls back unconditionally converts a busy failure into
`cannot rollback - no transaction is active` (errcode 1), which the write slot
reads as a non-busy error and refuses to retry. Reproduced in isolation. Every
`BEGIN` on a write-slot path in this tree puts the `BEGIN` outside the try, and
the six sites that do not either roll back quietly or guard with an
`inTransaction` flag. Nothing to fix; recorded because the next person to add a
transaction to a write-slot path needs to know.

## Two smaller ones

**A caller-less wrapper is not readiness.** `runOrchestrationWrite` was added
beside `runPlayerOneDbWrite` when the write slot landed and never called. Removed. The
guidance the comments carried stays, pointed at `runSqliteWrite` itself, with the
reason no orchestration write uses it yet written down.

**A swallowed error on a fire-and-forget write.** The `/reset <model>` snapshot
write is rightly not awaited, but its `catch` was empty, so a refused write left
the chosen model in force for that turn and gone by the next read with nothing
anywhere saying so. Reported at warn with the session key and the model. The
contract is untouched, and the pin includes a write that never settles, because
the easy mistake is to fix the silence by awaiting.

## The elevation refusal named too few paths, and would have named one too many

The `unresolved` refusal lists the entry points that carry no elevation decision,
so an operator can recognise their own. Two were missing: the **voice-call**
extension's response generator and the **session-memory hook's slug generator**,
both of which run the embedded agent tool-capable with no `bashElevated`.

`extensions/llm-task` is on the same census list and is deliberately left out: it
passes `disableTools: true`, so its run has no tools and can never reach exec. A
refusal that names a path the operator cannot have taken is a wrong lead, not a
longer list, which is the same failure the message was written to end.

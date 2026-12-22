> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Scheduled tasks that fail or time out now tell their owners (2026-09-20)

Operator request, one line: "also scheduled tasks that fail or timeout should notify their owners". The story behind it is in the same day's automation-lessons request: a daily Gmail triage task hit its `timeoutSeconds` ceiling and then failed silently for two days, with the operator seeing "checking…" and nothing else, and a separate task whose only delivery path died on an `oc_message` validation error with nobody told.

## What was already there, and why it was silent

Every run path funnels through `applyJobResult` (`runtime/src/cron/service/timer.ts`), and two failure routes already existed. Both are opt-in, and that is the whole defect:

- `failureAlert` -> `emitFailureAlert` -> the `sendCronFailureAlert` dep, wired in `runtime/src/gateway/server-cron.ts`. `resolveFailureAlert` returns null unless the job carries a `failureAlert` object or `cron.failureAlert.enabled` is true globally. Defaults: `after: 2`, `cooldownMs` one hour.
- `delivery.failureDestination` -> `resolveFailureDestination`, on the `finished` event in `server-cron.ts`. Null unless configured.

So the shipped default for a task nobody configured was: the run records `status: "error"`, `state.consecutiveErrors` climbs, the run log grows, and not one word reaches a person.

Outcomes as the runtime records them today:

- completed -> `ok`.
- failed -> `error`.
- timed out at the `payload.timeoutSeconds` ceiling (or the 60-minute agent-turn safety net) -> `error` carrying `timeoutErrorMessage()`.
- cancelled by an operator -> `skipped` deliberately (`service/active-runs.ts`), so a cancel never trips a failure path.
- skipped -> `skipped`.
- the delivery step itself failing -> `error` with `errorKind: "delivery-target"` from `isolated-agent/delivery-dispatch.ts`. That classifier existed and was dropped before it reached the job state; nothing read it.

## What was built

- `runtime/src/cron/owner-notice.ts`: a pure `decideCronOwnerNotice` plus the entry text. It reads the recorded outcome (status + `CronRunErrorKind`), never the model's words -- the `TASK FAILED:` marker is English and Player One runs in every language.
- `CronRunErrorKind` (`"delivery-target" | "timeout"`) is now threaded from the timeout race and the delivery dispatcher, through every catch that turns a throw into a recorded outcome, into `applyJobResult`. `isCronRunTimeoutError` in `service/timeout-policy.ts` is the one classifier all those catches share.
- The notice is delivered as a typed `scheduled-task-alert` system entry turn into the owner's chat, through the same session-input queue cron already uses for its callbacks, resolved by `resolveCronSessionKey`: the chat the task is bound to, else the agent's main session. Tool-free by design -- the owner decides what to do about a broken schedule.

**Noise rule, per INCIDENT rather than per consecutive-failure streak.** An incident opens at the first failure and closes only after three successful runs in a row; inside it the failures are counted however they are spaced, and the owner hears about the 1st, 2nd, 4th, 8th; a skipped run (which is how an operator cancel is recorded) changes nothing at all; one line says it recovered when the incident closes. State on the job: `ownerIncidentFailures`, `ownerIncidentNotifiedAt`, `ownerIncidentSuccesses`.

The first design counted consecutive failures, and the review (`{cfr}`, 2026-09-20) showed it broke at both ends:

- **Flapping reported forever.** A single `ok` cleared the marker, so the threshold fell back to 1 every cycle. A task that times out on heavy days and succeeds on light days -- exactly the Gmail triage shape -- produced two model turns per cycle in the owner's chat, for ever.
- **Cancel-then-fail silenced the owner permanently.** A `skipped` run reset `consecutiveErrors` while leaving the notice threshold where it was, so the threshold became unreachable. That is the operator's own loop: see a task stuck, cancel it, let it run again.

Counting the incident's failures rather than a streak fixes both with one rule, and three closing successes is what stops a flapping task claiming to be fixed every lucky run.

**The delivery-path case**: the notice never touches the job's delivery target, so a task whose only route out is dead still reaches somebody. That is the point of using the session-input route rather than the announce route. Two run shapes report as `delivery-failed`: `errorKind: "delivery-target"` (no valid destination at all) and an `ok` run whose delivery was tried and did not land.

**`deliveryAttempted` is NOT the flag that tells a miss from a suppression, and reading it as one was a fleet-wide false alarm.** Its meaning is "the timer must not fire a second announce" (`runtime/src/cron/sentry-policy.ts`), which is why the deliberate stale drop sets it too. A run that starts more than three hours after its scheduled time drops its delivery on purpose and returns `status: "ok"`, `delivered: false`, `deliveryAttempted: true` -- and that is every startup catch-up after a node roll or an overnight outage, so the first boot after an outage would have told every owner on the tenant that their working jobs "could not deliver its result". Narrowing `deliveryAttempted` was the wrong fix: it would re-open the double-announce bug those sites exist to prevent.

The notice has its own signal instead: `CronRunDeliveryOutcome` (`not-requested`, `delivered`, `suppressed-stale`, `suppressed-other`, `best-effort-missed`, `missed`), set by the delivery step at the point each decision is made and threaded through `resolveRunOutcome` to `applyJobResult`. Only `missed` on an `ok` run is a notice. `best-effort-missed` is silent because `delivery.bestEffort: true` is the documented "send it if you can, raise nothing if you cannot"; a best-effort job whose RUN fails still reports like any other. A send that throws without best-effort records a plain error, so it reports as "did not finish" rather than as a delivery failure.

The lesson for the tests, which the reviewer named: the first pins handed the pure function a hand-built shape, so they pinned the rule correctly while never exercising the producers, and the producers were giving it a different shape. `owner-notice.producers.test.ts` drives the real `dispatchCronDelivery` and the real abort classification into a real `applyJobResult`, one case per outcome.

**Nothing the run produced reaches the notice.** The review's sharpest finding: the recorded error string can be the model's own `TASK FAILED:` line or a tool's error payload, so content a scheduled task fetched -- an email body, an HTTP error echoing a response, a header -- was landing in the owner's MAIN chat as durable trusted system text that every later tool-capable turn reads, and could carry a secret. Clipping it was a length limit, not a trust boundary. The notice now carries runtime-classified facts only: job name, job id, outcome, the run's start, the incident's failure count, the ceiling in seconds when the timeout policy is what fired, and `lastErrorReason` (the fixed `FailoverReason` enum). Pinned by asserting the notice's exact key set.

**Only a real ceiling claims a ceiling.** `isCronRunTimeoutError` used to treat any `AbortError` as a timeout, so a gateway drain was reported as "stopped at its 600s ceiling" after twelve seconds. It now matches the timeout race's own message, `abortedRunOutcome` has three cases rather than two, and `executeJobCoreWithTimeout` -- the only code that knows which ceiling it armed -- stamps `timeoutMs` on the outcome instead of the notice re-deriving one.

The text had to change too, which was not obvious. Keeping `"cron: job execution timed out"` as a bare abort's error string looked harmless because the ceiling claim was already withheld -- but `applyJobResult` feeds that string to `resolveFailoverReasonFromError`, `"timed out"` is in the timeout pattern list, and the notice carries `lastErrorReason`. So a drain still reached the owner as "Classified reason: timeout" through the other channel. A string stops being only a log line the moment something classifies it.

**A notice that went nowhere does not spend its slot.** `ownerIncidentNotifiedAt` advances only once the session-input queue has accepted the delivery. The correlated case is the point: a dead provider fails every schedule at once and the notice turn with them, and burning the slot then doubles the wait before the owner hears anything. The dep call is also wrapped so a synchronous throw cannot reach the run's bookkeeping.

**One-shot retries stay quiet.** The notice is decided after the retry decision, so a one-shot that hits a rate limit reports once when its retries are exhausted rather than at attempts 1, 2 and 4.

**The owner sees it without a model turn.** `scheduled-task-alert` renders as a passive card in `ui/src/components/assistant-ui/thread/cards.tsx`, built from the entry's data rather than its text (the text is written for the model and ends by asking the agent to relay it). Without the card the whole feature depended on a model turn landing, in the situation where models are least likely to be working.

Opt-out is `failureAlert: false`, which already meant "this schedule does not report its failures". No second switch.

## The `buttons` half of the same story

`runtime/extensions/telegram/src/channel-actions.ts` contributed `buttons: createMessageToolButtonsSchema()` with no `Type.Optional`, and `buildMessageToolSchemaFromActions` spreads contributions into a TypeBox `Type.Object`, where a non-optional property is REQUIRED. The message tool has ONE schema across every action, so that rejected every `oc_message` send carrying no buttons with `must have required property 'buttons'`, before anything left the runtime. Feishu and MS Teams contributed `card` the same way. Mattermost, Slack, Discord and Matrix wrapped theirs.

Fixed at the boundary: `mergeToolSchemaProperties` (`runtime/src/channels/plugins/message-action-discovery.ts`) now optionalises every contributed property, so the invariant also holds for a plugin this repository does not ship. The four wrong sites were wrapped as well, so the declarations read alike.

## Known gaps

- `resolveDeclaredCronTaskFailure` still turns a `TASK FAILED:` first line into `status: "error"`. That is an English gate in the outcome itself, upstream of this work; the notice consumes the verdict rather than re-deriving it, but the gate is still there.
- A send that throws (without best-effort) is recorded as a plain error, not as `errorKind: "delivery-target"`, so it is reported as "did not finish". Still reported, just not classified.
- An incident is cleared when a disabled schedule is re-enabled and when its attempt budget is reset, both of which mean "try again". It is not cleared by an ordinary update.
- Delivery uses the default `steerMode: "allow"`, so when the owner's chat is mid-run the notice joins that run and the tool-free classification never applies to it. That is the documented `system-entry-turns` caveat, not a property of this notice.
- Not verified live. A dev-instance check needs a task with a small `timeoutSeconds` and a prompt that outlives it, then the owner's chat on failures 1, 2 and 4, silence on 3, a cancel mid-incident that does not silence the next failure, and one recovery line after three clean runs. Add one more: a catch-up run more than three hours late must raise nothing at all, which is the case that would otherwise fire across a whole tenant on the first boot after an outage.

## Current retrieval

- [scheduling and webhooks](../../../concepts/projects/scheduling-and-webhooks.md)
- [automations runtime](../../../concepts/projects/automations-runtime.md)
- an internal note

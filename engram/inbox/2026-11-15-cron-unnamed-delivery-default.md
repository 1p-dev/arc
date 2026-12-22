---
date: 2026-11-15
kind: decision
tags: [cron, scheduled-task, delivery, isolated, cron.add, cron.update, delivery-preflight, resultsGoTo, webchat, run-history, "#482", "#532"]
topic: An isolated scheduled task that names no destination is created, never refused; it delivers to its own chat when that can receive a delivery, and otherwise keeps its answers in its run history
---

# A scheduled task that names no destination is created (2026-11-15)

The 4.0.30 work found the scheduler refusing an isolated job with no delivery: an operator asked an agent in the web chat for a recurring job, the agent made an isolated `agentTurn` job without saying where results go, and `cron.add` answered "this task has nowhere to deliver: This scheduled task named no delivery channel, and the conversation it belongs to cannot receive one..." The agent was told jobs need a delivery. Frank's standing aim (power and usefulness for the operator, no extra refusals) ruled the refusal out.

## Where the refusal was

- `runtime/src/gateway/server-methods/cron.ts`, `cron.add` (the preflight call after the timestamp check) and `cron.update` (the `patchTouchesDestination` block). The one choke point for the cron tool, the timer tool, the CLI and the dashboard.
- The decision itself lived in `runtime/src/cron/delivery-preflight.ts` (`checkCronDeliveryResolvable`), which asks `resolveDeliveryTarget` with `implicitTargetScope: "bound-session"` for a task that named no target. Normalisation (`cron/normalize.ts`) gives an isolated `agentTurn` with no delivery `{mode: "announce"}`, so every isolated web-chat task reached that question, and the web chat is not a deliverable channel.

## The rule now

- **A task that named no channel and no `to`** (an unnamed announce, `channel: "last"`, or no delivery at all) is never refused. When its own conversation resolves (a Telegram or WhatsApp direct chat; the cron tool also pins `channel` and `to` from such a session key), it delivers there, as before. When it does not (web chat, no chat), the preflight returns the task's delivery with only `mode` changed to `"none"` (every other field kept, so an edit's own `channel: "last"` or `bestEffort` is not lost and a stale stored channel is not merged back; the independent review caught the first version, which returned `{mode: "none"}` alone) and `cron.add` / `cron.update` store that: the run's answer is kept in the run log (`summary`, `sessionId`, `sessionKey`; `cron action "runs"`, and the Scheduled Tasks page). This matches how a task bound to a chat already delivers: no channel delivery, the answer stays where the operator reads it.
- **A named destination** is kept exactly and still refused when it cannot resolve. That refusal is useful: the agent named something wrong while the operator is present.
- **`cron.update`** applies the same rule to an edit that restates the destination: an unnamed announce the chat cannot receive becomes the merged delivery with `mode: "none"` rather than a refusal.
- **#532 still holds**: an unnamed task is still asked of its bound conversation only, never the agent's last conversation elsewhere.
- **Not done (possible follow-up):** sending an isolated run's answer into the web chat that made it. The only way into a web chat is the session-input queue (`sessionInputRuntime.deliver`, used by timer callbacks and owner notices); a delivery mode for it would need a new `CronDeliveryMode`, the protocol schema, the dispatch path and a UI card. Failures still reach that chat: `notifyCronJobOwner` posts a `scheduled-task-alert` to `job.sessionKey`.

## The tool says where the answers go

`cron` tool `add` and `update` answers carry `resultsGoTo`, one sentence from `runtime/src/cron/results-destination.ts` (`describeCronResultsDestination`): channel and recipient, the task's own conversation, the bound chat, the webhook URL, or the run history with the jobId. Answers that are not a job (test mocks, `{ok: true}`) pass through unchanged. The gateway's `cron.add` response is still the job alone.

The pure `resolveCronDeliveryPlan` moved to `runtime/src/cron/delivery-plan.ts` so the tool can read it without loading `cron/delivery.ts` (outbound delivery stack and, through `delivery-target.ts`, the WhatsApp extension). `cron/delivery.ts` re-exports it because `isolated-agent/run.ts`, `service/timer.ts` and the run test harness's `vi.mock("../delivery.js")` read it there.

## Unaffected, checked

- The cron store protection (`cron/protect-store.ts`, `cron/store-move-guard.ts`, the agent-protected path list): no file path or store code touched; jobs still change only through the cron RPCs.
- Arc teammate starts (`agents/tools/teammate-outside-routing.ts`): they create no cron jobs; the only `cron.add`/`cron.update` callers are the cron tool, the timer tool, the CLI and the dashboard's `useCronJobs`.
- The dashboard form asks for a channel on announce itself (`CronJobForm.tsx`) and defaults to `none`.

## Skill

`cron-scheduling`: the section "Where a task that names no channel delivers" replaces "`announce` needs an explicit channel on multi-channel runtimes"; the isolated + none row and the web-UI reminder paragraph say the answers stay in the run history.

## Tests

- `runtime/src/gateway/server-methods/cron.delivery-preflight.test.ts`: now runs the real preflight with only `resolveDeliveryTarget` stubbed: an isolated web-chat task with no delivery is created with `{mode: "none"}`; an unnamed task whose chat resolves keeps `{mode: "announce"}` and is asked bound-session; an explicit delivery is stored exactly; a named unresolvable one is refused; the update path likewise.
- `runtime/src/cron/delivery-preflight.test.ts`, `runtime/src/cron/results-destination.test.ts`, and two cases in `runtime/src/agents/tools/cron-tool.test.ts` for `resultsGoTo`.

## Curation follow-up

Quick correction made: an internal note gained a dated note that creation is no longer refused for an unnamed target. Obvious related files: `engram/concepts/projects/scheduling-and-webhooks.md` (timing lanes: "Web chat is not a reminder destination"), the cron-scheduling platform skill. This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.

> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A browser message sent while no run is streaming waits out the whole next turn

Found 2026-09-22 on dev-instance.example.invalid (tenant `tenant-id`, gateway 0.3.255), chat `agent:main:aa:{record-id-4}`.

## What the operator saw

A message typed mid-turn showed as queued and stayed there until the turn ended, instead of joining the running turn between tool calls as it usually does. The operator read it as a regression in the new version.

## What actually happened

- 14:01:02 the operator sent `/compact`. The pre-compaction memory reminder ran at 14:03:03 and compaction finished at 14:03:51.
- 14:03:03 a first message arrived. It waited on `session:<key>` behind the compaction (`lane wait exceeded ... waitedMs=47854 queueAhead=1`) and its run started at 14:03:53.
- 14:03:42 a second message arrived (the time in its `openclaw.inbound_context`). No run was streaming at that instant, so it was queued as a follow-up turn.
- The run started at 14:03:53 went on for seven and a half minutes with many tool calls, so there were plenty of seams. The second message was never offered to it. It entered the transcript at 14:11:22 as its own turn, not as an `openclaw.mid_turn_message`.

## Cause

`runtime/src/auto-reply/reply/agent-runner.ts` steers only when `shouldSteer && isStreaming` at the moment the message arrives. Otherwise `resolveActiveRunQueueAction` returns `enqueue-followup`, and a follow-up waits for the next run to end. Any window with no streaming run, such as compaction, the memory reminder, or the gap while a previous message waits on the lane, turns a steer into a full-turn wait.

The fix for the same shape already exists for teammate replies: `af7fb8b56` (2026-09-06) added `nextRun` arming in `runtime/src/agents/steering.ts`. When the session's turn lane holds work, the steer is armed and enters the coming run at its first steerable moment. Only `runtime/src/agents/session-input/gateway.ts` opts in. `chat.send`'s `midTurnSteer` does not.

## Not a regression

Nothing in the weeks before 2026-09-22 changed this path. A scan of two weeks of transcripts on the tenant found hundreds of successful browser steers, and only this one browser message since 2026-09-15 waited over a minute. The 2026-09-21 steer-mode change (`7375ba1af`) touches only hosted A2A chats and was not deployed. The memory reminder dates from 2026-08-01.

## Debugging notes

- The browser outbox (`localStorage` key `agency-agent:chat-queue:<sessionKey>`) was empty while the message showed as queued. Once `chat.send` has handed the message over, the queued state is the gateway's `queued` steer-state broadcast, not a browser record, so the console shows nothing.
- `chat.send` did not appear in the `[ws] res` log lines. Every response logged took 50 ms or more, so fast calls appear not to be logged (inferred, not checked in code). The gateway log therefore cannot show whether a send arrived. Compare the `inbound_context` time with the entry timestamp in the transcript instead.

## Current retrieval

- [session input delivery](../../../concepts/projects/session-input-delivery.md)

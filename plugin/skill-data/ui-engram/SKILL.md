---
name: ui-engram
description: "Page layer for the Engram coordinator (/manage/engram): global Memory Space sleep status, durable queue, run history, scheduling, health checks, safety cooldown and operator-only circuit recovery. Names the memory_system_sleep_trigger tool for queueing one run and points to the memory-system and heal skills for deeper material."
parent: ui-manage
metadata:
  openclaw:
    emoji: "U0001F319"
disable-model-invocation: true
---

# Engram coordinator (web UI)

`/manage/engram` is the global control room for Memory Space sleep. It is not scoped by the selected project because one coordinator schedules every registered Memory Space.

## What the tabs show

- **Overview** shows the current global safety state, active and queued runs, failure streak, next scan and each Memory Space's schedule. **Queue now** requests a manual run; it still obeys the coordinator's start floor, capacity, cooldown and safety circuit.
- **History** is the durable record of verified outcomes. Pending work before and after a run shows whether it made progress. An error is the exact reason recorded by the coordinator.
- **Settings** controls concurrency, scan and start intervals, health checks, resource and provider-capacity pauses, and each Memory Space's file/time thresholds. Model choice lives on the Engram agent page through normal Model Routing.

The page updates live when the coordinator scans, queues, starts, checks or settles a run.

## Safety model

An active run must answer periodic gateway health checks through its structured checkpoint tool and must finish through its verified completion tool. An absent reply, an unverified ending or no reduction in pending work is a suspicious failure.

The first suspicious failure stops all active Engram runs and starts a global 24-hour cooldown. The next attempt runs alone as probation. Seven consecutive failed runs safety-lock Engram until an operator explicitly re-enables it. Clearing a cooldown early and re-enabling a safety-locked coordinator are operator-only actions on the Settings tab. Never claim to perform either action.

A fault on one Memory Space records what went wrong but does not switch sleep off. It remains eligible after the global safety pause unless the operator disables that space.

## How you can help

- The `memory_system_sleep_trigger` tool queues one named Memory Space. Tell the operator when the coordinator is paused and that queueing does not bypass its safeguards.
- The `memory-system` skill holds Memory Space creation, contracts, access and Fold attachment.
- The `heal` skill is the diagnosis entry point when repeated failures point to an ordinary Memory Space, Fold or workspace problem. Diagnosis cannot clear the global cooldown or re-enable Engram.
- History, queue cancellation, global settings and safety recovery are page actions. Read the operator's question and explain the relevant state without reciting the whole page.

## Related places

- Memory Spaces and their contents -- `/manage/memories`
- Engram agent and routed model -- `/agents/engram`
- Machine load and pressure -- `/manage/system`
- Model routing rules -- `/settings/models/routing`

The `page.navigate` panel command can take the operator to these pages when they ask; the `web-ui-pages` skill is the authority for routes not listed here.

---
name: ui-engram
description: "The Engram page (/admin/engram): Memory Space sleep status, the durable queue, run history, scheduling, health checks, the safety cooldown and operator-only circuit recovery. Load when the operator asks whether memory consolidation ran, why it is paused, or wants a sleep run queued."
tags: [engram, coordinator, sleep, consolidation, memory-space, global, queue, run-history, schedule, health, cooldown, circuit, recovery, memory-system-sleep-trigger, paused, paused-memory-spaces, resume-now, clear-cooldown, re-enable-engram, queue-now, resume-anyway, health-watchdog, failure-streak]
parent: ui-admin
metadata:
  player-one:
    emoji: "\U0001F319"
disable-model-invocation: true
---

# Engram coordinator (web UI)

`/admin/engram` is the global control room for Memory Space sleep. It is not scoped by the selected project because one coordinator schedules every registered Memory Space.

## What the tabs show

Every tab has the same frame: the Overview, History and Settings strip, a header titled **Engram** with the tab's own line and a **Refresh** that reads the tab again, then sections, each headed by its name with its count beside it where it is a list ("8 Memory Spaces", "46 runs", "1 of 8 Memory Spaces" while a search narrows Settings' schedules) and one line saying what it is. A first load shows a skeleton, a failed read says so with **Try again**, and a runtime without Engram says "Engram is not available here".

- **Overview** opens with a notice when Engram is safety-locked, switched off, in its safety cooldown or paused. **Status** says Engram's state in one word (Running, Paused, Switched off or Safety-locked), how often it checks every Memory Space, what is sleeping now against the limit, what is waiting, the failures in a row against the seven that lock it, and its next check; under them the fixed health checks and an **Engram agent** button. **Current work** lists each run sleeping or waiting, with why it was queued, the files it has to sort and when it starts or is next checked, and **Cancel** on a waiting one. **Memory Spaces** lists each space with its state, when it sleeps ("Sleeps at 15 files or every 2 days"), when it last slept and started, and a pause or a fault in its own words. Overview reports that state and does not change it: clearing a cooldown early, resuming a paused Memory Space and re-enabling a safety-locked Engram are on **Settings**. **Queue now** requests a manual run; it still obeys the start floor, capacity, cooldown and safety circuit. When the low-capacity reserve pauses new starts, **Resume anyway** in that notice switches that safeguard off for every Memory Space until the operator turns it back on in Settings.
- **History** is **Sleep runs**, the durable record of verified outcomes, newest first, with a **Memory Space** filter under its heading. Choosing one space adds its **Daily activity** (runs, inbox files cleared of those admitted, average and longest time, results, by UTC day) above its **Runs**. Open a run with its arrow to inspect its exact admitted, cleared and remaining work, cleanup result and structured fault classification; **Open chat** opens the run's own chat. An error is the exact reason recorded by the coordinator.
- **Settings** has three sections. **Scheduling**, saved together by **Save changes**: under Starting runs the **Engram enabled** and **Pause new starts** switches, the maximum concurrent runs, the scan interval and the minimum time between starts; under Holding back under load the resource-pressure and low-model-capacity pauses with the capacity reserve; under Health checks and model the health watchdog as a fixed boundary (ask after 10 minutes, fault the run after 5 more without a checkpoint), not a setting, and **Open agent**, since the model is chosen on the Engram agent page through normal Model Routing. **Safety circuit** shows the failures in a row out of seven with the last failure's time and reason, the 24-hour safety cooldown with **Clear cooldown**, **Re-enable Engram** for a safety lock, and every paused Memory Space under **Paused Memory Spaces**, with its failure and how many times in a row it failed, and **Resume now**, which lifts that one early. A resumed Space pauses itself again if the cause is still there, and still waits while Engram's safety cooldown is on. **Memory Space schedules** has a search and, for each space, its sleep switch and its **Files** and **Minutes** thresholds, each saved on its own by **Save schedule**.

The page updates live when the coordinator scans, queues, starts, checks or settles a run.

## Safety model

An active run must answer periodic runtime health checks through its structured checkpoint tool and must finish through its verified completion tool. An absent reply, an unverified ending or no reduction in pending work is a suspicious failure.

Only a confirmed permanent fault confined to one Memory Space switches sleep off for that space. Overview shows that the space was switched off, and an expanded History row shows the recorded classification so the operator can repair and re-enable that target without stopping healthy siblings.

A system-wide or unclassified failure takes the cautious global path: it stops active Engram runs and starts a global 24-hour cooldown, and the next attempt runs alone as probation. A failure confined to one Memory Space that is not certainly permanent, including a run that ends without the verified-completion call, pauses only that Memory Space, for a day that doubles with each failure in a row up to a week, and the other spaces keep sleeping. Overview marks it **Paused until** its deadline with the failure's category and code and how many times in a row it failed, and **Queue now** stays off for it. When four Memory Spaces fail with the same category and code, or six fail in any way, within two days, Engram treats the fault as shared and takes the global path. Seven consecutive failed runs safety-lock Engram until an operator explicitly re-enables it. Clearing a cooldown early (which also lifts every paused Memory Space), resuming one paused Memory Space and re-enabling a safety-locked coordinator are operator-only actions on the Settings tab. Never claim to perform any of them.

## How you can help

- The `memory_system_sleep_trigger` tool queues one named Memory Space. Tell the operator when the coordinator is paused and that queueing does not bypass its safeguards: it refuses a paused Memory Space until the operator resumes it on Settings or its pause runs out.
- The `memory-system` skill holds Memory Space creation, contracts, access and Fold attachment.
- The `heal` skill is the diagnosis entry point when repeated failures point to an ordinary Memory Space, Fold or workspace problem. Diagnosis cannot clear the global cooldown or re-enable Engram.
- A Space switched off for a layout fault is holding its memories on two competing routes at once, and `heal` carries the merge that clears it. That is a repair; converting an older Space to the current layout because the operator wants them consistent is `modernise-memory-space`, and it is not a fault fix.
- History, queue cancellation, global settings and safety recovery are page actions. Read the operator's question and explain the relevant state without reciting the whole page.

## Related places

- Memory Spaces and their contents -- `/manage/memories`
- Engram agent and routed model -- `/agents/engram`
- Machine load and pressure -- `/admin/resources`
- Model routing rules -- `/admin/routing?section=rules`

The `page.navigate` panel command can take the operator to these pages when they ask; the `web-ui-pages` skill is the authority for routes not listed here.

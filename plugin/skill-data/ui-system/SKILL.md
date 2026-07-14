---
name: ui-system
description: "Page layer for the Resources page (/manage/system) -- the machine's live resource monitor: memory used vs the machine's limit, CPU, a pressure state (ok/elevated/high/critical), history graphs with pressure/restart markers, and the top processes by memory. Names the oc_resource_status tool for live readings and explains what each pressure state means for the operator."
parent: ui-manage
metadata:
  openclaw:
    emoji: "\U0001F4C8"
disable-model-invocation: true
---

# Resources (web UI) -- resource monitor page

`/manage/system` shows the health of the operator's machine (their Easy instance). It is monitoring only: nothing on the page changes anything.

What is on screen:

- **Header strip** -- memory used against the machine's limit, CPU, the current pressure state as a pill, and gateway commands shown as `active/queued` (`1/4` means one active and four queued).
- **History graphs** with a range picker (1h to 30d): memory against the limit with the pressure thresholds shaded, and CPU with throttling. Vertical markers show pressure changes and restarts. Short ranges are fine-grained; long ranges are averaged (about 10 seconds, 1 minute and 10 minutes of detail for 2 hours, 2 days and 30 days respectively).
- **Top processes** -- the programs using the most memory right now.

The same monitor drives a small gauge chip in the top bar on every page (colour follows the pressure state, and it opens a mini panel with sparklines) and a site-wide banner when pressure is high or critical.

## Pressure states, in the operator's terms

- **ok** -- normal; nothing to do.
- **elevated** -- memory is filling (about three quarters used). Fine, but worth knowing what is running.
- **high** -- getting tight; heavy new background work is best deferred.
- **critical** -- close to the limit; if it keeps climbing the machine may restart itself and interrupt running work. The state can also jump early when memory is climbing fast, before the numbers look bad.

Readings update every few seconds by themselves. If the page says the reading is stale, the monitor has not reported recently -- treat the numbers as unknown rather than reassuring.

## How you act from here

- **A live reading anywhere**: the `oc_resource_status` tool returns the same snapshot the header strip shows -- memory, CPU, pressure, top processes -- plus a one-line recommendation. Use it when the operator asks "is my machine overloaded?" from any page, or before starting heavy background work.
- **Reducing load**: the usual levers are pausing or closing jobs (the Jobs page) and stopping runaway background processes -- act through your normal job and process tools, explain what you are stopping and why, and never touch the operator's interactive chats.
- There is no tool for the history graphs or the event timeline; when the question is about the past ("what happened last night?"), send the operator here and read the page together.

## Coverage caps (be honest)

- History and event markers are page-only; your tool sees the present, not the past.
- Nothing on this page is configurable; thresholds and sampling are platform defaults. Do not offer to tune them.

## Related places

- Jobs (pause or close heavy background work) -- `/jobs`
- Usage (token and cost spend, a different kind of "usage") -- `/usage`
- Automations overview -- `/automations`
- Active agents (live conversations and the operator Stop control) -- `/manage/active-agents/by-project`

The `page.navigate` panel command can take the operator to any of these; the `web-ui-pages` skill is the authority for routes not listed here.

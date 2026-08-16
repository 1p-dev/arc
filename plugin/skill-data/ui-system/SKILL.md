---
name: ui-system
description: "Page layer for the read-only Resources page (/admin/resources) -- the machine's live resource monitor: memory, CPU, pressure and history, a storage breakdown per mount showing what is filling each disk, managed browser profiles, tabs, live agent browser use and processes with their private-memory total and recent automatic releases, and the top individual processes by memory. Names the resource_status and browser tools, explains the pressure states, and covers the low-disk safeguard and out-of-memory safe mode."
parent: ui-admin
metadata:
  openclaw:
    emoji: "\U0001F4C8"
disable-model-invocation: true
---

# Resources (web UI) -- resource monitor page

`/admin/resources` shows the health of the operator's machine (their Easy instance). It is monitoring, not control: nothing on the page stops a process, closes a browser or changes a setting. The single action is **Clean up storage** in the Storage section, and even that deletes nothing by itself -- it asks the operator's agent to do the work.

What is on screen:

- **Header strip** -- memory used against the machine's limit, CPU, the current pressure state as a pill, and separate counts for active and queued gateway commands.
- **History graphs** with a range picker (1h to 30d): memory against the limit with the pressure thresholds shaded, and CPU with throttling. Vertical markers show memory-pressure changes, disk-pressure changes ("disk high" / "disk critical") and restarts. Short ranges are fine-grained; long ranges are averaged (about 10 seconds, 1 minute and 10 minutes of detail for 2 hours, 2 days and 30 days respectively).
- **Storage** -- one bar per watched mount, split into coloured segments for what is filling it, with a legend giving each segment's exact size and a hover detail on every segment. The categories are Easy's own folders, discovered from the instance itself rather than a fixed list, so a new one appears as soon as it exists: Workspace, Sessions, Installed tools, Sandbox homes, Databases, Media, Jobs, Browser data, Skills, Logs, Agent memory, Scheduled tasks, Monitoring, and Other for the small remainder. **Installed tools** is the persistent tools directory -- SDKs, global packages and binaries on PATH that the operator or an agent installed -- so it is working software, not scratch to reclaim. **Everything else** leads each bar: used space no category accounts for. On a bare-metal instance that really is the machine's own files; on a hosted instance the operating system lives on a separate disk entirely, so this is whatever the categories could not claim. It is named for what it is because what it contains changes per deployment. Free space is the empty part of the bar and turns red only when that mount is itself in a bad state. The worst mount carries the section's pressure pill. Sizes come from a bounded scan, so a very large folder can read low and is marked with a trailing `+`. That marker matters when reading Everything else, because it is a subtraction rather than a measurement: it is whatever the categories did not claim, so a category marked `+` means part of it actually belongs to that category, and that segment's hover detail says so. The segments always add up to the mount's real used figure because Everything else absorbs the difference. A category listed as **not measurable** is one Easy is not permitted to read (sandbox home directories are private to each runtime principal); it is named so the operator knows it exists, and its size sits inside Everything else because nothing can measure it.
- **Browser** -- running Easy-managed Chrome profiles and their open-tab counts, live agent browser use, their ownership-proved process count, combined private memory and recent automatic releases. Runtime and tab evidence comes from the browser control plane; local process and private-memory coverage has its own stricter ownership proof. For a direct browser, **Agent attached** means the agent opened a live gateway automation transport, while **Active now** means a browser operation is executing at that moment. Opening the view-only browser preview does not count as agent use. A native browser can therefore be running with tabs while agent use is empty or its process count is unknown. Private memory is the honest browser total: Chromium processes share mappings, so adding their ordinary RSS figures would over-count them. The page says how many owned processes were measured when the reading is partial; if process inspection is unavailable, it shows the total as unknown rather than zero.
- **Top processes** -- the eight largest individual processes by memory right now, and above them Easy's own runtime split (live JS, JS heap held, external data, uptime) with its resident total. This is a ranked diagnostic list, not a total to add together; the Browser section carries the safe aggregate for Chromium. Easy's own resident figure includes code and runtime reservation, so a high number is not by itself evidence of a leak.

The same monitor drives a small gauge chip in the top bar on every page (colour follows the pressure state, and it opens a mini panel with sparklines) and a site-wide banner when pressure is high or critical. Memory, CPU, disk, managed browsers and top processes in that mini panel link straight to their matching sections here; Commands and Agents running use `/manage/active-agents/by-project?scope=all`, Jobs uses `/jobs/view/active?scope=all`, and Scheduled tasks uses `/cron?scope=all` because those counts are global. A separate full-width red band can also appear above the top bar on every page while the instance is in out-of-memory safe mode; unlike the pressure banner it stays up even when the live reading is stale, because safe mode is decided at startup rather than sampled.

## Pressure states, in the operator's terms

- **ok** -- normal; nothing to do.
- **elevated** -- memory is filling (about three quarters used). Fine, but worth knowing what is running.
- **high** -- getting tight; heavy new background work is best deferred.
- **critical** -- close to the limit; if it keeps climbing the machine may restart itself and interrupt running work. The state can also jump early when memory is climbing fast, before the numbers look bad.

Readings update every few seconds by themselves. If the page says the reading is stale, the monitor has not reported recently -- treat the numbers as unknown rather than reassuring.

## The low-disk safeguard

When any watched mount falls to about 1% free, the platform stops agent-owned work to protect the space that is left: non-main agent turns, jobs, and agent background work all stop, and each affected chat gets a static "Work stopped: disk space critically low" notice. Chats with the main agent stay available so the operator can drive recovery, and the `heal-diskspace` skill (loaded onto that agent while the safeguard is active) runs the diagnose-first, confirmation-gated cleanup. The safeguard clears by itself once every mount shows at least 5% free on two consecutive readings.

## Out-of-memory safe mode

Decided at startup: when the previous run probably died of memory (a recent high/critical reading with no clean shutdown on record -- and never on a machine without a real memory limit), the platform boots into safe mode. It holds background work only: new background and subagent starts, job claims and resumes, recurring scheduled runs, and background recovery all wait, while interactive chats keep working. A single bad restart clears itself after a bounded window (about ten minutes by default); three probable out-of-memory restarts within an hour lock it, and the lock is written to disk so it survives further restarts and upgrades. A locked instance releases itself once it has run for an hour with a fresh, calm memory reading and no recent pressure spike, and stays locked whenever that evidence is missing or unreadable. An admin ends it immediately with the **Clear safe mode** button in the red band above the top bar -- clearing also erases the lock, so the next start is clean -- and an operator without admin rights sees the refusal in the band itself. The button lives in that global band, not on this page.

- **A live reading anywhere**: the `resource_status` tool returns the same machine snapshot -- memory, CPU, pressure, top processes, disk and low-disk safeguard -- plus managed browser runtime and tab summaries, ownership-proved process notes and totals, live agent browser-use counts, recent automatic browser releases and a one-line recommendation. It can be asked for a fresh disk reading when the numbers matter. Use it when the operator asks "is my machine overloaded?" from any page, or before starting heavy background work.
- **Reducing browser load**: the page has no stop control. Use the `browser` tool's `sessions` action to inspect warm managed sessions. Only stop an inactive session whose result says `owned: true` and `activeCalls: 0`; the profile's cookies and login state remain durable after its runtime and tabs close. Never kill a Chrome PID from this page or infer ownership from its process name.
- **Reducing other load**: the usual levers are pausing or closing jobs (the Jobs page) and stopping an ownership-proved runaway background process. Explain what you are stopping and why, and never touch the operator's interactive chats.
- **Freeing disk space**: two different paths. **Clean up storage** on this page is the routine one at any disk level -- it sends you a typed request to load `storage-cleanup`, which reclaims only what its published allowlist names (package-manager caches, browser caches, expired backups, condemned logs) and asks item by item for anything else. Tell the operator to read your plan before you delete. When the low-disk safeguard has already stopped work, that is an emergency instead and `heal-diskspace` is the path. Neither one removes sessions, workspaces, memory, databases or sandbox homes without explicit per-item approval.
- There is no tool for the history graphs or the event timeline; when the question is about the past ("what happened last night?"), send the operator here and read the page together.

## Coverage caps (be honest)

- History graphs and their event markers are page-only. The resource tool carries the current reading and a bounded recent-browser-release list, not the page's full timeline.
- The storage breakdown is refreshed on a timer rather than on demand, roughly every half hour while disks are healthy and more often under pressure, so it can lag a large download or cleanup by a few minutes. Ask the resource tool for a fresh disk reading when the exact current figure matters.
- Everything else is not a folder and cannot be cleaned up, because it is a subtraction rather than a place. Treat a large Everything else share as a question, not an answer: check whether a category is marked `+` (its real size is bigger than shown) before concluding anything about where the space went, and use a targeted size check on a real path rather than guessing.
- Nothing on this page is configurable; thresholds and sampling are platform defaults. Do not offer to tune them.
- Safe mode is not in the resource tool's reading. If the instance is in safe mode you will already have been told so in your own instructions; report from that, and leave clearing to the admin's button in the red band.

## Related places

- Jobs (pause or close heavy background work) -- `/jobs`
- Usage (token and cost spend, a different kind of "usage") -- `/admin/usage`
- Automations overview -- `/automations`
- Active agents (live conversations and the operator Stop control) -- `/manage/active-agents/by-project`

The `page.navigate` panel command can take the operator to any of these; the `web-ui-pages` skill is the authority for routes not listed here.

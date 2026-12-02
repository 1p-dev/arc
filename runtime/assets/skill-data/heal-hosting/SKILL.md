---
name: heal-hosting
description: "How a permanently-hosted site is kept alive on this platform: the hosting registry (site-mounts.json), the in-process supervisor that autostarts and respawns it, the local port it binds, and its gateway-managed public URL binding. Load when a hosted site is down, unreachable, changing URL after a restart, or repeatedly crashing."
color: indigo
emoji: "🌐"
vibe: "A permanent site is four surfaces: a registry entry, a live process, a listening port and a public URL binding. When one disagrees, the operator sees a dead link. Make them agree."
metadata:
  player-one:
    emoji: "🌐"
    always: false
tier: core
tags: [heal, hosting, hosting, autostart, supervisor, runtime, recovery, knowledge]
disable-model-invocation: true
---

# Hosted sites -- what one actually is

A permanently-hosted site on this platform is one `hosting` registry entry of
`kind: "app"` whose state lives across **four surfaces**. The operator sees it as
broken when any two disagree. (Static `kind: "static"` mounts are simpler: no
process, served live from the workspace at `/__files__/<id>/`, already stable
across restart. This skill is about the process-backed ones.)

Read `heal-scan-evidence` first for the general surface inventory (logs, on-disk
state, localhost HTTP). This skill is the hosting-specific layer on top.

## The four surfaces

1. **Registry entry** -- `<stateDir>/site-mounts.json`, the durable intent. An
   app entry carries `app` (`argv`, `port`, `env`, `autostart`, `respawn`,
   `urlBinding`) and `appState` (`status`, `restartsInWindow`, `lastExitCode`,
   `lastError`). `status` is one of `starting | running | crashed | failed |
   stopped`. **Read it with `hosting list`** (never open the file): the list
   reflects live status, pid, and `publicUrl`.
2. **The process** -- the supervisor (in the plugin, in the runtime process)
   holds the live child + a log ring buffer in memory. It **autostarts** every
   permanent app on runtime boot (the container only relaunches the runtime, so
   this in-process reconcile IS the autostart) and **respawns on crash** with
   backoff. It **caps** at 5 rapid crashes (each lasting < 60s) within 10 minutes:
   on the cap it sets `status: "failed"`, stops trying, and posts a notice to the
   owner. A `failed` customer app is **not** autostarted on the next boot; a loopback router mount marked `failed` is reset and relaunched automatically on a fresh boot (never overriding `stopped`), and gateway stops do not count toward the crash cap.
3. **The local port** -- the app binds `app.port` on the runtime host. The URL
   only works if the process is actually listening there.
4. **The runtime URL binding** -- the public URL is `https://<app.urlBinding.domain>/`, on an install that provides public URL bindings. Where it provides none, `hosting` says so when the app is registered, and the app is reachable on its port only. A person can manage the app's addresses in the dashboard: rename one, add their own domain, turn one off or remove it. On boot the reconcile finds the binding by its id, records the name it has now, and if its port differs from `app.port` moves the site there, keeping its id, a person's own domains and its history; nothing is deleted and made again. What a person did stands: a binding they turned off stays off, and one they removed is not made again, so the app is left with no public address. If the move fails, the binding stays where it was and the entry is marked as not routing, so it never claims a URL that routes nothing.

## Diagnose -- which surface is wrong (read-only first)

1. **Registry**: `hosting list`. Does the entry exist? `kind`? `status`?
   - `stopped` -> the operator stopped it on purpose. Don't relaunch without asking.
   - `failed` -> it hit the respawn cap. Find out *why* before relaunching (step 2).
   - `running` but the link is dead -> the process died without a clean exit, or
     it isn't listening on `app.port`. Go to step 2/3.
2. **Process / logs**: `hosting logs { id }` -- the recent output usually names
   the cause (port already in use, missing dependency, crash stack, bad argv).
3. **Port**: is anything listening on `app.port` on the runtime host? (Use the
   localhost-HTTP / process checks from `heal-scan-evidence`.) Process up but not
   bound = the app's own port/config is wrong, not the platform.
4. **Runtime binding**: `hosting list` says so directly. It reads each site from the platform at that moment: the address it has now, `publicUrlStatus` (`live`, `applying`, `failed`, `off`, `waiting-for-dns`) and the app's `otherPublicUrls`. An entry routing nothing reports `publicUrlRouting: false` with a plain sentence naming the cause: a person turned it off in the dashboard, or it still points at another port than the app's. A removed one shows no `publicUrl` and says it was removed. When the platform does not answer, the entry is the record of the last gateway start and says so in `publicUrlAsOf`. The reconcile that moves a binding runs when the gateway starts; `hosting restart` restarts the app only. If the entry shows a `publicUrl` and no problem, this surface agrees and the fault is elsewhere.

## Recover -- restore agreement (with `hosting`, not by hand)

- **Down but should be up** -> `hosting restart { id }`. This waits for the old process to exit (escalating to `SIGKILL` if it stalls, failing closed rather than double-spawning), clears a `failed` state, resets the crash window, relaunches, and (on boot/reconcile) re-points the URL. Use this once the cause is fixed.
- **Capped-out (`failed`)** -> read `hosting logs`, fix the root cause, then
  `hosting restart`. Don't loop restart on an unfixed crash; the cap exists to
  stop exactly that.
- **Public URL changed after a restart** -> a person renamed it in the dashboard, and the entry now carries the new name. Tell the operator the new address; it is theirs to change back there.
- **Turned off or removed in the dashboard** -> leave it: turning it on or giving the app an address again is the person's, in the dashboard. Say what `hosting list` shows.
- **Dead / orphaned entry** -> `hosting unmount { id }` (kills the process and stops the site, which removes every address on the app's port, a person's own domain included, then removes the entry). Tell the operator the addresses in `publicAddressesRemoved`; a custom domain stays theirs, free to use elsewhere.
- **Pre-existing sites not surviving restart** -> `hosting list` returns
  `migration.needed`. Guide the operator through making the ones they want
  permanent (`hosting promote` for a static site, `hosting host-app` for a
  server), then `hosting ack-migration`. Detail: the `website-builder` skill.

## Invariants (healthy state)

- `status: "running"` means the supervisor has a live pid AND the process is
  listening on `app.port`.
- The public binding (`app.urlBinding.bindingId`) is active and points at `app.port`, unless a person turned it off or removed it.
- `failed` = the cap was hit; customer apps stay down until an explicit restart clears it, while a loopback router resets and comes back on a fresh boot.
- `stopped` = operator intent; treat relaunch as needing the operator's say-so.

## Guardrails

- **Never hand-edit `site-mounts.json`.** It races the runtime's atomic writes
  and can corrupt unrelated entries. Drive everything through `hosting`.
- **Never touch `1p.json`** for a hosting fault (a bad config change takes
  the whole platform down -- see the `heal-troubleshooting` skill's config rule).
- **One fault at a time.** Read logs before restarting blindly; preserve evidence
  (don't unmount a site you might need to inspect). Record what you found and did
  afterwards so the next session benefits.

## Common problems -> solution path

| Symptom | Likely surface | Solution path |
| --- | --- | --- |
| "My site went down after a restart" | app was `failed` (capped) so it didn't autostart, or autostart errored | `hosting list` -> if `failed`, `hosting logs` then fix + `hosting restart`; else `hosting restart` and check logs |
| "The public link 404s / nothing loads" | process not running or not listening on `app.port` | `hosting logs` for the exit cause; `hosting restart`; verify something now listens on the port |
| "The link loads a default page instead of my app" | surface 4: registered, addressable, routing nothing | `hosting list` -> `publicUrlRouting: false` names the cause; turned off in the dashboard is the person's to turn on; otherwise fix the cause and restart the gateway |
| "The URL changed after a restart" | a person renamed it in the dashboard | `hosting list` shows the new address; changing it back is theirs, in the dashboard |
| "It keeps crashing / won't stay up" | crash loop hit the respawn cap -> `failed` | `hosting logs` to find the cause; fix it; `hosting restart` to re-enable |
| "I stopped it, why is it still listed?" | `stopped` entries stay in the list so they can be restarted | expected; `hosting restart` to bring it back, or `hosting unmount` to remove it |
| "Sites I made before don't come back" | pre-feature entries (migration) | follow the `hosting list` migration guidance, then `hosting ack-migration` |

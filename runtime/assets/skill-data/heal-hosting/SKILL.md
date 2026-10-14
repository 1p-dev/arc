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
   owner. A `failed` app is **not** autostarted on the next boot.
3. **The local port** -- the app binds `app.port` on the runtime host. The URL
   only works if the process is actually listening there.
4. **The runtime URL binding** -- the public URL is `https://<app.urlBinding.domain>/`.
   The domain is persisted; on boot the reconcile re-points the Player One Admin binding
   to the current port so the link survives the restart. This needs
   `PLAYER_ONE_ADMIN_API_URL` + `PLAYER_ONE_ADMIN_INSTANCE_TOKEN` in the environment.
   Re-pointing is a delete plus a create, because a binding's port cannot be
   changed in place. If the re-bind is rejected the reconcile falls back to a
   fresh allocated URL (the domain changes) and logs it; a **custom** operator
   domain never falls back. When neither the re-bind nor the fallback succeeds
   the previous binding is put back, and if even that fails the domain is kept
   and the entry is marked as not routing -- the domain is the operator's link,
   so it is never discarded, and the entry never claims a URL that routes
   nothing.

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
4. **Runtime binding**: `hosting list` says so directly. An entry whose URL is
   registered but routing nothing reports `publicUrlRouting: false` with a plain
   sentence naming what Player One Admin said, so this surface can no longer look
   healthy while the operator gets the platform's default page. When it says
   that, `hosting restart` re-runs the reconcile that re-points it. If the
   entry shows a `publicUrl` and no routing problem, this surface agrees and the
   fault is elsewhere. (Also worth confirming the Player One Admin client is
   configured at all -- `PLAYER_ONE_ADMIN_API_URL` + `PLAYER_ONE_ADMIN_INSTANCE_TOKEN`.)

## Recover -- restore agreement (with `hosting`, not by hand)

- **Down but should be up** -> `hosting restart { id }`. This clears a `failed`
  state, resets the crash window, relaunches, and (on boot/reconcile) re-points
  the URL. Use this once the cause is fixed.
- **Capped-out (`failed`)** -> read `hosting logs`, fix the root cause, then
  `hosting restart`. Don't loop restart on an unfixed crash; the cap exists to
  stop exactly that.
- **Public URL changed after a restart** -> the allocated-subdomain re-bind fell
  back to a fresh domain. If a never-changing URL matters, the operator should
  add a **custom domain** (it binds as `kind: "custom"` and never falls back).
- **Dead / orphaned entry** -> `hosting unmount { id }` (kills the process and
  drops the public binding, then removes the entry).
- **Pre-existing sites not surviving restart** -> `hosting list` returns
  `migration.needed`. Guide the operator through making the ones they want
  permanent (`hosting promote` for a static site, `hosting host-app` for a
  server), then `hosting ack-migration`. Detail: the `website-builder` skill.

## Invariants (healthy state)

- `status: "running"` means the supervisor has a live pid AND the process is
  listening on `app.port`.
- The public binding for `app.urlBinding.domain` is active and points at `app.port`.
- `failed` = the cap was hit; it stays down until an explicit restart clears it.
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
| "The link loads Player One's waking-up page instead of my app" | surface 4: registered, addressable, routing nothing | `hosting list` -> `publicUrlRouting: false` names the cause; `hosting restart` re-runs the bind |
| "The URL changed after a restart" | allocated-subdomain re-bind fell back to a new domain | confirm via logs; for a stable link, have the operator add a custom domain |
| "It keeps crashing / won't stay up" | crash loop hit the respawn cap -> `failed` | `hosting logs` to find the cause; fix it; `hosting restart` to re-enable |
| "I stopped it, why is it still listed?" | `stopped` entries stay in the list so they can be restarted | expected; `hosting restart` to bring it back, or `hosting unmount` to remove it |
| "Sites I made before don't come back" | pre-feature entries (migration) | follow the `hosting list` migration guidance, then `hosting ack-migration` |

---
name: heal-hosting
description: "How a permanently-hosted site is kept alive on this platform: the host_site registry (site-mounts.json), the in-process supervisor that autostarts and respawns it, the local port it binds, and the sidecar URL binding. Load when the operator reports a site they hosted is down or unreachable, its public link 404s or changed after a restart, or it keeps crashing / won't stay up. Work out which of the four surfaces disagrees, then recover with the host_site tool (restart / re-register / prune)."
color: indigo
emoji: "🌐"
vibe: A permanent site is four surfaces -- a registry entry, a live process, a listening port, a sidecar URL binding. When one disagrees, the operator sees a dead link. Make them agree.
metadata:
  openclaw:
    emoji: "🌐"
    always: false
tier: core
tags: [heal, hosting, host_site, autostart, supervisor, sidecar, recovery, knowledge]
disable-model-invocation: true
---

# Hosted sites -- what one actually is

A permanently-hosted site on this platform is one `host_site` registry entry of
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
   stopped`. **Read it with `host_site list`** (never open the file): the list
   reflects live status, pid, and `publicUrl`.
2. **The process** -- the supervisor (in the plugin, in the gateway process)
   holds the live child + a log ring buffer in memory. It **autostarts** every
   permanent app on gateway boot (the container only relaunches the gateway, so
   this in-process reconcile IS the autostart) and **respawns on crash** with
   backoff. It **caps** at 5 rapid crashes (each lasting < 60s) within 10 minutes:
   on the cap it sets `status: "failed"`, stops trying, and posts a notice to the
   owner. A `failed` app is **not** autostarted on the next boot.
3. **The local port** -- the app binds `app.port` on the gateway host. The URL
   only works if the process is actually listening there.
4. **The sidecar URL binding** -- the public URL is `https://<app.urlBinding.domain>/`.
   The domain is persisted; on boot the reconcile re-points the sidecar binding
   to the current port so the link survives the restart. This needs
   `SIDECAR_URL` + `SIDECAR_INTERNAL_SECRET` in the env. Re-binding a
   previously-*allocated* subdomain is an unverified admin-API path: if it is
   rejected the reconcile falls back to a fresh URL (the domain changes) and logs
   it. A **custom** operator domain never falls back.

## Diagnose -- which surface is wrong (read-only first)

1. **Registry**: `host_site list`. Does the entry exist? `kind`? `status`?
   - `stopped` -> the operator stopped it on purpose. Don't relaunch without asking.
   - `failed` -> it hit the respawn cap. Find out *why* before relaunching (step 2).
   - `running` but the link is dead -> the process died without a clean exit, or
     it isn't listening on `app.port`. Go to step 2/3.
2. **Process / logs**: `host_site logs { id }` -- the recent output usually names
   the cause (port already in use, missing dependency, crash stack, bad argv).
3. **Port**: is anything listening on `app.port` on the gateway host? (Use the
   localhost-HTTP / process checks from `heal-scan-evidence`.) Process up but not
   bound = the app's own port/config is wrong, not the platform.
4. **Sidecar binding**: is `SIDECAR_URL` set? Is there an active binding for
   `app.urlBinding.domain` pointing at `app.port`? A `host_site restart` re-runs
   the reconcile that re-points it.

## Recover -- restore agreement (with `host_site`, not by hand)

- **Down but should be up** -> `host_site restart { id }`. This clears a `failed`
  state, resets the crash window, relaunches, and (on boot/reconcile) re-points
  the URL. Use this once the cause is fixed.
- **Capped-out (`failed`)** -> read `host_site logs`, fix the root cause, then
  `host_site restart`. Don't loop restart on an unfixed crash; the cap exists to
  stop exactly that.
- **Public URL changed after a restart** -> the allocated-subdomain re-bind fell
  back to a fresh domain. If a never-changing URL matters, the operator should
  add a **custom domain** (it binds as `kind: "custom"` and never falls back).
- **Dead / orphaned entry** -> `host_site unmount { id }` (kills the process and
  drops the sidecar binding, then removes the entry).
- **Pre-existing sites not surviving restart** -> `host_site list` returns
  `migration.needed`. Guide the operator through making the ones they want
  permanent (`host_site promote` for a static site, `host_site host-app` for a
  server), then `host_site ack-migration`. Detail: the `website-builder` skill.

## Invariants (healthy state)

- `status: "running"` means the supervisor has a live pid AND the process is
  listening on `app.port`.
- The sidecar binding for `app.urlBinding.domain` is active and points at `app.port`.
- `failed` = the cap was hit; it stays down until an explicit restart clears it.
- `stopped` = operator intent; treat relaunch as needing the operator's say-so.

## Guardrails

- **Never hand-edit `site-mounts.json`.** It races the gateway's atomic writes
  and can corrupt unrelated entries. Drive everything through `host_site`.
- **Never touch `openclaw.json`** for a hosting fault (a bad config change takes
  the whole platform down -- see the `heal-troubleshooting` skill's config rule).
- **One fault at a time.** Read logs before restarting blindly; preserve evidence
  (don't unmount a site you might need to inspect). Record what you found and did
  afterwards so the next session benefits.

## Common problems -> solution path

| Symptom | Likely surface | Solution path |
| --- | --- | --- |
| "My site went down after a restart" | app was `failed` (capped) so it didn't autostart, or autostart errored | `host_site list` -> if `failed`, `host_site logs` then fix + `host_site restart`; else `host_site restart` and check logs |
| "The public link 404s / nothing loads" | process not running or not listening on `app.port` | `host_site logs` for the exit cause; `host_site restart`; verify something now listens on the port |
| "The URL changed after a restart" | allocated-subdomain re-bind fell back to a new domain | confirm via logs; for a stable link, have the operator add a custom domain |
| "It keeps crashing / won't stay up" | crash loop hit the respawn cap -> `failed` | `host_site logs` to find the cause; fix it; `host_site restart` to re-enable |
| "I stopped it, why is it still listed?" | `stopped` entries stay in the list so they can be restarted | expected; `host_site restart` to bring it back, or `host_site unmount` to remove it |
| "Sites I made before don't come back" | pre-feature entries (migration) | follow the `host_site list` migration guidance, then `host_site ack-migration` |

---
name: background-services
tags: [daemon, service, background, boot, autostart, supervised, tailscale, vpn, worker, long-running, systemd, hosting]
description: "Install and run a long-lived background service or daemon that survives restarts and autostarts on boot: sync agents, userspace VPNs such as Tailscale, watchers, workers. Triggers: run this in the background, start it at boot, keep it running, install a daemon. Covers what persists on this machine, why there is no systemd, and registering a supervised service with the hosting tool."
keywords: ["background service", "daemon", "autostart", "start at boot", "boot persistence", "systemd", "tailscale", "vpn", "keep running", "survive restart", "supervisor", "service"]
metadata:
  {"player-one": {"emoji": "🔁", "summary": "Install and run a long-lived background service or daemon (a sync agent, Tailscale or another userspace VPN, a watcher, a worker) that keeps running and autostarts on boot: install the binary persistently, keep its state under the State directory, register it with the hosting tool's host-app action with no port, run it in the foreground, read its logs. Explains why there is no systemd, sudo or apt and what survives a restart. Not for a website with a port (website-builder), a scheduled job (cron-scheduling) or a hosted service that is down (heal-hosting)."}}
disable-model-invocation: true
tier: deferred
---

# Background services -- install once, run always

How to make a long-lived process (a daemon) survive restarts and start automatically on boot. This is the supported path; there is no systemd here, and you never need (or get) infrastructure access.

## The machine model (read this first)

This instance is the operator's own computer. Your system prompt's **System paths** and **What survives a restart** sections are the authority on where things live and what persists -- use those resolved directories, never guessed absolute paths.

- **There is no systemd, no init.d, no cron @reboot.** The runtime process is the thing that starts on boot, and it supervises everything else.
- **You run without root.** No privileged capabilities: no `/dev/net/tun`, no `NET_ADMIN`, no kernel modules.
- **Never attempt infrastructure changes.** Kubernetes manifests, Helm charts, and tenant rolls are platform-operator territory. If a service genuinely cannot run within this model, say so and stop -- do not build workarounds.

### What survives a restart (and why)

The machine's durable storage is a persistent volume (a PVC on Kubernetes, a Docker volume elsewhere) mounted at a few locations; the rest of the filesystem is the image's ephemeral overlay, rebuilt from scratch on every restart and image roll. Your system prompt's "What survives a restart" section names the resolved locations; in shape:

- **Survives**: the State directory (runtime config, agents, engram/memory, jobs -- and your per-service state dirs from Step 2), your agent Workspace, the tools directory, and platform-managed skill/credential locations.
- **Wiped every restart**: the home directory -- including `~/.config` and `~/.local`, where most daemons put config and state by default -- plus `/tmp`, app code, the legacy `/data/tools`, and anything installed by `apt`.

The home-directory line is the daemon trap: a service that "worked for weeks" then lost its identity was writing to `~/.config` and finally hit a restart. That is why Step 2 exists -- always point a daemon's state somewhere under the State directory explicitly.

## Step 1: install the binary persistently

Install into the persistent tools directory (see the `toolbox` skill; your package managers and PATH are already wired to it, and it is exported as `$PLAYER_ONE_TOOLS` in container shells). For a downloaded binary, place it in the tools directory's `bin/` and prefer a static (musl) build so an image roll's glibc bump cannot break it. `apt install` is never an option -- it does not survive a restart. Run `hash -r` before first use in the same shell.

## Step 2: point its state at persistent storage

A daemon's identity and config must live in a persistent location too, or it comes back amnesiac after a restart. Create a directory per service under the State directory (e.g. `<state-dir>/services/<name>`, substituting the State directory from your system prompt) and pass it via the daemon's `--statedir`/`--config` flag or env var.

## Step 3: register it for autostart

Use the `hosting` tool's `host-app` action **without a port**. That registers a permanent background service: launched now, autostarted on every boot, respawned on crash (capped with backoff).

```
hosting({
  action: "host-app",
  workspaceId: "<your main workspace>",
  argv: ["<tool>", "--flag", "..."],
  name: "<name>"
})
```

- No port, no URL: a background service has no HTTP surface. (`public: true` is refused without a port.)
- `hosting list` shows status, `hosting logs {id}` tails output, `hosting stop/restart {id}` controls it, `hosting unmount {id}` removes it.
- After 5 rapid crashes in 10 minutes it is marked `failed` and stays down until restarted -- check `hosting logs` before restarting.
- Do NOT run daemons via `exec` and hope: anything started that way dies on restart and is never brought back.

## Running in userspace: what works, what doesn't, which flags

Everything here runs as one unprivileged user. Most daemons support this fine, but they often need a flag or two to opt out of root-era assumptions:

- **Run in the foreground.** The supervisor tracks the process it spawned; a tool that daemonizes/forks itself escapes supervision (the supervisor sees an instant exit and respawns into a pile-up). Use the "stay in foreground" flag: `--foreground`, `--no-daemon`, `-f`, `--no-detach` -- whatever the tool calls it. This is the single most common mistake.
- **Log to stdout/stderr, not syslog.** There is no syslog daemon. `hosting logs` captures stdout/stderr; point the daemon's logging there (often the default in foreground mode).
- **Networking**: no TUN/TAP devices, no raw sockets, no `NET_ADMIN`. VPN/mesh tools need their userspace mode (Tailscale: `--tun=userspace-networking` plus `--socks5-server`/`--outbound-http-proxy-listen`; WireGuard has userspace implementations like boringtun but nothing here can create the interface -- prefer Tailscale's userspace mode). ICMP ping fails -- health-check with TCP/HTTP instead.
- **Ports**: binding below 1024 is not possible. Bind a high port; if it needs to be reachable publicly, that's the ported `host-app` path with `public: true` -- never try to grab 80/443 yourself.
- **No FUSE, no mounts**: `rclone mount`, sshfs and friends cannot work. Use sync/copy modes (`rclone sync`, `rclone serve`) instead of a mounted filesystem.
- **Installers that assume root or systemd will fail**: skip `curl | sh` installers that call `sudo`, `systemctl enable`, or write to `/usr/local`. Fetch the static binary release instead and put it in the tools bin. A "systemctl enable" step in a tool's docs translates to the `hosting` registration in Step 3.
- **Identity**: you cannot chown/setuid to other users; run everything as yourself. Tools that insist on dropping privileges usually have a flag to skip it or simply work when started unprivileged.

## Worked example: Tailscale

Kernel-mode Tailscale needs a TUN device this machine does not have. **Userspace networking mode** works unprivileged. With `<state-dir>` taken from your system prompt:

```bash
# 1. Install the static binaries into the persistent tools bin
curl -fsSL https://pkgs.tailscale.com/stable/tailscale_latest_amd64.tgz | \
  tar xz --strip-components=1 -C "$PLAYER_ONE_TOOLS/bin" --wildcards '*/tailscale' '*/tailscaled'

# 2. Persistent state dir for the service
mkdir -p <state-dir>/services/tailscale
```

```
# 3. Register the daemon (no port -- it's a background service)
hosting({
  action: "host-app",
  workspaceId: "<main workspace>",
  argv: ["tailscaled",
         "--tun=userspace-networking",
         "--statedir=<state-dir>/services/tailscale",
         "--socket=<state-dir>/services/tailscale/tailscaled.sock",
         "--socks5-server=localhost:1055"],
  name: "tailscaled"
})
```

Then authenticate once (`tailscale --socket=... up`); the identity persists in the state dir, so the service reconnects on its own after every restart. Traffic into the tailnet goes through the SOCKS5 proxy on `localhost:1055` (e.g. `ALL_PROXY=socks5://localhost:1055`). Tell the operator the limitation honestly: apps must opt in via the proxy; there is no transparent VPN for the whole machine.

## What this is NOT for

- **A web app or site** -> that's a server with a port: `website-builder` and the `hosting` tool's normal `host-app` (with port, optionally `public: true`).
- **A one-off or scheduled job** -> `cron-scheduling`, not a daemon.
- **A hosted service that is down** -> `heal-hosting`.

---
name: cloudflare-quick-tunnel
description: "Temporary public tunnel to a private port with Cloudflare quick tunnels (cloudflared, trycloudflare), from this instance or a paired computer: connect a local model (Ollama, LM Studio), SSH or any TCP port behind NAT, receive webhooks, share a dev server. Lasting sites: `hosting-router`."
tier: deferred
tags: [cloudflare, cloudflared, trycloudflare, tunnel, quick-tunnel, ssh, scp, tcp, rdp, database, ollama, lm-studio, local-model, local-llm, localhost, expose, port, port-forward, nat, firewall, webhook, callback, demo, ngrok, my-computer, home-server]
metadata:
  {"player-one": {"emoji": "🚇", "summary": "Expose a private port through a temporary public URL with a Cloudflare quick tunnel (cloudflared, trycloudflare), from this instance or the operator's paired computer: reach a local model such as Ollama or LM Studio, SSH, a database or any TCP port behind NAT, receive webhooks during development, share a dev server or localhost demo (an ngrok alternative). The URL changes on every start; a lasting site belongs to hosting-router, a lasting private link is Tailscale (background-services)."}}
disable-model-invocation: true
---

# Cloudflare quick tunnel

`cloudflared tunnel --url <origin>` prints a random `https://<four-words>.trycloudflare.com` address that forwards to a port on the machine running it. The connection is outbound only, so it works behind NAT and firewalls with no account, no open port and no DNS. The tunnel lives exactly as long as the process. Cloudflare offers it for testing, with no uptime promise.

## When it is the right tool

Reach for it when something on a machine with no public address is needed now, for a while: a model running on the person's own computer, SSH or a database on a box behind a home router, a webhook receiver during development, a dev server someone else should see.

- A site or app on this instance that should stay up belongs to `hosting-router`: a stable URL that survives restarts.
- A lasting private link between machines is Tailscale, through `background-services`.
- The same address tomorrow needs a named tunnel in the person's own Cloudflare account (free, needs a domain there). That is theirs to set up; offer it as soon as they start relying on a quick tunnel.

## Two ends, two places

**HTTP needs `cloudflared` on the serving end only.** The other end uses the URL like any website.

**Everything else (SSH, a database, RDP) needs it on both ends.** The serving end runs `cloudflared tunnel --url tcp://localhost:22` (`ssh://` and `rdp://` work too). The connecting end runs `cloudflared access tcp --hostname <host> --url localhost:<free port>` and then talks to that local port, or for SSH in one go: `ssh -o ProxyCommand="cloudflared access ssh --hostname %h" user@<host>`.

Either end can be any of these:

- **This instance**, through `exec`. Take the release binary from the `cloudflare/cloudflared` GitHub releases into the tools directory's `bin` (`toolbox`); it is statically linked, so an image roll does not break it. A tunnel that should outlive the task is a portless `hosting host-app` (`background-services`), and its URL is in `hosting logs`. A short one is `exec` with `background: true`, and its URL is in `process log`.
- **A paired computer**, through `exec` with `host: "node"`, which needs `shell` in its standing line (`sidekick-router`). `winget install Cloudflare.cloudflared` on Windows, `brew install cloudflared` on a Mac. Start it detached from the chat's shell with its output sent to a log file (`Start-Process` with `-RedirectStandardError`, `nohup ... &`) and keep the PID: that shell closes after 30 idle minutes, and `process kill` closes the whole shell, either of which would take the tunnel with it. Read the URL from the log file.
- **A machine with neither** (their Linux server, a NAS, a colleague's laptop): give the person the one command to run there and ask for the URL it prints.

## What bites

- **The URL is printed before its DNS record exists.** A request in the first few seconds gets "could not resolve host", and the resolver caches that answer for minutes, so the tunnel looks dead from that one machine while it works everywhere else. Wait ten seconds before the first request. Once bitten, prove the tunnel with `curl --resolve <host>:443:<ip>` (the address from any public DNS-over-HTTPS lookup) rather than restarting it, because a restart only brings a new name and the same race.
- **The URL is in the log, on stderr, inside a banner box.** Match `https://[a-z0-9-]+\.trycloudflare\.com`.
- **Every start brings a new URL.** A restart, a reboot or a laptop that slept means whatever was configured with the old one (a provider's base URL, a webhook registration, an SSH host) has to be updated. Say this before the person builds on it. The old URL answers 530.
- **Responses are buffered.** A streamed body, server-sent events and ndjson alike, arrives whole when the response ends. A model's reply appears all at once, and a live log tail or progress stream shows nothing until it finishes.
- **A silent origin is cut off.** A response that has not started after roughly 100 seconds comes back as 524. A response that starts at once and then trickles for minutes survives, so leave streaming on for slow work: the text still arrives in one piece, but it arrives.
- **The origin sees the tunnel's hostname in `Host`.** Ollama answers 403 to that, and dev servers with a host allow-list (Vite's `allowedHosts`) refuse too. `--http-host-header localhost:<port>` makes the origin see its own name.
- **200 requests in flight at once**, then 429.

## A local model for Player One

The model server runs on their computer (Ollama on 11434; LM Studio on 1234 once its local server is switched on), the tunnel runs beside it with `--http-host-header`, and `<url>/v1/models` fetched from this instance proves the path. Then connect it as a custom endpoint through `models-providers`, base URL `<url>/v1`, including that skill's data-terms confirmation: the endpoint is theirs, and the traffic crosses Cloudflare on the way.

Tell them three things plainly. Ollama has no login, so anyone holding the URL can use their model: it is unguessable, and it is still a secret to keep out of chats and screenshots. The model is reachable only while that computer is awake and the tunnel is running. The address changes whenever the tunnel restarts, and the connection has to be pointed at the new one.

## SSH and other TCP

The serving port is open to anyone who learns the hostname. Before the tunnel starts, that `sshd` takes keys only, with password login off (the `ssh-into-windows` rules apply to any host), and the tunnel stops when the work is done.

A paired computer already gives you a shell through `exec`, so SSH earns its place for machines Sidekick does not run on (a Linux server, a NAS) and for the person's own tools reaching something remote (scp, rsync, an editor's remote mode).

## Handing back

The person hears that the address is public, temporary and changes on restart, and what stops it. Stop every tunnel you started once its job is done, and say that you did.

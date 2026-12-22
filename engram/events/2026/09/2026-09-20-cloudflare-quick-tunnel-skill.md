> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# 2026-09-20 -- cloudflare-quick-tunnel skill: what was measured

The operator asked for a platform skill for Cloudflare quick tunnels (try.cloudflare.com) covering both the client and the remote end, with a description that names SSH, local models and the other uses. It shipped as the searchable deferred skill `cloudflare-quick-tunnel` in `runtime/assets/skills/`, reached from `hosting-router` (a new table row), `sidekick-router` (Related) and `models-providers` (under the base URL table, because the "Ollama (local)" row means localhost on the instance and a model on the person's own computer is unreachable without a tunnel). Surface test: `platform-tests/unit/cloudflare-quick-tunnel-skill-surface.test.ts`.

Every behaviour claim in the skill was measured on the dev box with `cloudflared` 2026.9.1 (linux-amd64 release binary, which `file` reports as statically linked) against throwaway Python servers on localhost. The skill states the present and carries no dates, so the evidence lives here.

## Measurements

- **Time to a URL:** 5 to 7 seconds from start to the banner.
- **DNS race:** a `curl` issued the moment the URL appeared failed with "Could not resolve host", and the local resolver then kept answering NXDOMAIN for that name for minutes while `cloudflare-dns.com` resolved it (TTL 300) and `curl --resolve <host>:443:<ip>` returned 200. The first tunnel of the session, first requested some seconds later from a separate command, never showed it. Waiting for `getent hosts` to succeed before connecting `cloudflared access tcp` avoided it.
- **Buffering:** an origin emitting one chunk per second for five seconds, as `text/event-stream` and again as `application/x-ndjson`, was delivered through the tunnel in one piece at 5.2 seconds both times. The same endpoints fetched directly arrived at 0, 1, 2, 3 and 4 seconds. Cloudflare's documentation says only that quick tunnels do not support SSE.
- **Slow responses:** an origin that sent nothing for 125 seconds came back as 524. An origin that sent headers at once and a chunk every 10 seconds for 130 seconds came back 200 with the whole body. Hence the skill's advice to leave streaming on for a slow local model.
- **Host header:** the origin sees `<name>.trycloudflare.com`; with `--http-host-header localhost:18733` it saw `localhost:18733`. That Ollama answers 403 to a foreign Host comes from Ollama's FAQ and was not reproduced here, since no Ollama is installed on this box.
- **TCP:** `cloudflared tunnel --url tcp://localhost:18734` on the serving side and `cloudflared access tcp --hostname <host> --url localhost:18735` on the connecting side carried a banner and an echo both ways. Real `ssh` with the `ProxyCommand` form was not run, because there is no sshd to point it at here; it rides the same path.
- **Dead tunnel:** its URL answers 530.

## Not reproduced

Cloudflare's documentation says a quick tunnel is refused when `~/.cloudflared/config.yaml` exists. With a `config.yaml` naming a tunnel id and a credentials file, 2026.9.1 still issued a quick tunnel URL. The claim was left out of the skill. A config carrying `ingress` rules was not tried.

## Not verified at all

- Whether a Kubernetes tenant's egress allows cloudflared's connection (QUIC on UDP 7844, falling back to HTTP/2 on TCP 7844). Nothing was run on a tenant or on dev-host.
- Whether a Sidekick background `exec` survives the companion's 30 minute idle shell timeout. The skill avoids the question by starting the tunnel detached from the chat's shell with its output in a log file.
- The 200 requests in flight and 429 limit is taken from Cloudflare's documentation.

## Harness gotcha hit twice

`pkill -f "srv.py"` and later `kill $(pgrep -f "[c]loudflared tunnel --no-autoupdate")` both killed the shell issuing them (exit 144), exactly as AGENTS.md warns. The bracket trick does not help when the same literal text appears elsewhere in the one command line, as it did in the line that restarted the tunnel. What worked: `pgrep cloudflared` (process name, no `-f`), killing by recorded PID, and launching the background processes from a small script so the launching command line does not contain the pattern.

## Current retrieval

- [cloudflare quick tunnels](../../../concepts/tools/cloudflare-quick-tunnels.md)

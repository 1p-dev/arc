---
name: machines-sidekick
description: "Install, run or test a coding harness (Claude Code, Codex, Kimi Code, OpenCode, Pi) on the operator's own computer, PC, Mac, laptop or Linux server paired through Sidekick, or do heavy work there: choose the computer with enough memory from machines list, add it as a machine, check for the harness and install it with the operator's ok by its official installer for that system, take a seat and have its key made (machines seat_key with the harness), point the harness at this installation's public endpoint with the key as vault:{id} in exec env and only the models the endpoint serves, run it with exec on that computer in the background with a timeout, check one turn, and end it. Never the harness's own login or a raw provider key. Load from machines before you start anything on a paired computer."
parent: machines
tier: deferred
tags: [machines, sidekick, paired computer, my computer, my pc, my mac, laptop, desktop, windows, macos, linux, wsl, harness, install harness, run harness, test harness, claude-code, codex, kimi, kimi-code, opencode, pi, seat key, heavy work, remote machine]
metadata:
  player-one:
    emoji: "💻"
    tools: [machines, lock, exec, process]
    always: false
disable-model-invocation: true
---

# A harness on a paired computer

A computer the operator paired through Sidekick (their PC, Mac or Linux server) is a machine like a server, reached with `exec` and `host: "node"` instead of ssh. A harness there signs in to nothing: it calls its models through this installation's public endpoint with the key made for your seat, so Arc's accounts serve it, from that harness's own list on Admin > Harnesses and with its failover. *Why: the operator connected their accounts once, here; a login on each computer, or a provider key copied onto it, bypasses that list, its order and its billing consent, and outlives the work.*

`sidekick-use` is the manual for working on a paired computer (the shell, output paging, Linux servers); this skill is the harness on top of it.

A harness agent whose machine is a paired computer (the operator sets it on the agent's page) runs there by itself when you message it: Arc starts it in its own folder there, with its sandbox or, with `computer` reach, without, and its Player One tools travel inside the connection. Start one with `teammate` as any harness agent; this skill is for a harness you install and run there yourself.

## 1. Choose the computer

`machines list` shows each paired computer in the list (`kind: "sidekick"`) with `computer`: whether it is `connected`, its `access` and `runsCommands`, its `memoryGb` and `cpu`, and its platform. Paired computers not in the list yet are under `pairedComputersNotListed`; add the one you mean with `machines({ action: "add", kind: "sidekick", name: "<a short slug>", node: "<the name on its Sidekick line>" })`.

- Choose one that is connected, `runsCommands: true`, and has room for the work (`machines`, Heavy work). With `runsCommands: false`, ask the person to set that connection to Change things with Run commands ticked, or Full access; only they can.
- No computer paired, or none with room: `sidekick-setup` walks them through installing Sidekick on one.
- **On Windows with WSL, the route into WSL is Sidekick's Linux service installed inside WSL**, which pairs as a computer of its own; not the Windows Sidekick running `wsl.exe`. *Why: through `wsl.exe` the command crosses PowerShell, Windows quoting and Windows environment rules, and stopping it may not reach the Linux process.*
- **The Linux service runs as its own account, `sidekick`** (its line says `as sidekick`), with its own home, and the person's repositories and git credentials are not that account's. Install the harness and work in that account's home, or, with the person's ok, run as them with `sudo -n -u <their account>` (`sidekick-use` says why it is always `sudo -n`). On Windows and on a Mac the app runs as the person, so their own home and repositories are where the work is.

## 2. Check for the harness, and install it with the operator's ok

Look for it in that computer's own shell (`Get-Command kimi` in PowerShell, `command -v kimi` elsewhere) and write what you found with `machines update` (`setup`, `signedIn: false`, since it signs in to nothing). Installing changes the person's computer, so ask before you install, in a line naming the harness and where it goes. Then use the harness's official installer for that system: its setup skill's "On a paired computer" section has it, with where the harness reads its settings on each system and the variables it takes.

Look too for a provider or login the harness already has there (its config, a sign-in, a key in its settings) and tell the person. Arc's settings take its place for the run (its setup skill says how), so check the one-turn answer came from Arc's endpoint. *Why: a harness that falls back to an old provider bills an account nobody chose for this, and can fail on it (on one computer an old Kimi provider answered "suspended due to insufficient balance").*

An installer that adds itself to PATH does so for new shells only: in the same shell, call the harness by its full path or put its folder on `$env:Path` (PowerShell) or `PATH` for that command.

## 3. Take a seat, and have its key made

1. `lock` claim, `kind: "shared"`, resource `machine:<name>`, with `task`, `reason` and the shortest `ttl_minutes` that covers the run.
2. `machines({ action: "seat_key", name, harness: "<claude | codex | kimi | opencode | pi>" })`. The answer has `seatKey.vaultRef`, `publicEndpoints` (each surface's URL) and `connect.exec`: `host`, `node`, `background: true`, `timeout` (the seconds left on your seat) and `env` with the key as `P1_SEAT_KEY`. The harness is required: the key is served from that harness's own list, and the model you choose must come from a provider with an account in it (`ui-harnesses`). Asking again gives the same key; a seat's key serves the one harness it was made for, so for another harness give the seat back when the first is done and take it again (`other_harness`).

Refusals: `switch_off` means the operator has to turn on **Let agents make seat keys** on **Admin > API keys**; ask them as `machines-ssh` says under "When the switch is off", and do not look for another key. `harness_required` means name the harness; `computer_offline` means ask the person to open Sidekick on it; `computer_not_paired` means the record names a computer this installation does not have (remove it); `no_public_address` means this installation does not know its own public URL, which is for the operator.

## 4. Point the harness at this installation

- **The models are the endpoint's,** never the harness's built-in default or an id from memory: list them on the computer with the key, which also proves the computer reaches the endpoint. In PowerShell, with `env: { P1_SEAT_KEY: "vault:{id}" }` on the exec: `(Invoke-RestMethod -Uri "<publicEndpoints.openai>/models" -Headers @{ Authorization = "Bearer $env:P1_SEAT_KEY" }).data.id`; elsewhere `curl -fsS -H "Authorization: Bearer $P1_SEAT_KEY" "<publicEndpoints.openai>/models"`. Choose the harness's own model where Admin > Harnesses sets one (its Model section, the routing rule for `harness:<name>`), else the catalogue's coding pick for it, and give the harness only ids that list has.
- **The settings** are the harness's own, in its setup skill's "On a paired computer" section: an environment variable, a flag or a file in a folder of its own, so the person's own settings for that harness are left as they are.
- **The key travels only as `vault:{id}`,** in the exec's `env` (or the command), where the computer puts the value in just before the command starts and hides it in the output. Never write it into a settings file, a note or a log, and never wrap a command in `player-one-vault`: there is no such launcher on a paired computer.
- **Its reports, on the same key:** add the answer's `mcp.codex` or `mcp.claudeCode` to its command as it is; it then reports to you with `manager_respond` and journals and locks as your session. Both keep the key out of the shell tool. For Claude Code only that server loads (no repo `.mcp.json` servers), and **its hooks, `apiKeyHelper` and scripts a hook runs DO see the key:** only the operator's own repositories.
- **Files on Windows:** write them with `[System.IO.File]::WriteAllText("<path>", $text)`, which writes UTF-8 with no byte-order mark; `Set-Content -Encoding utf8` in Windows PowerShell 5.1 adds one, and a JSON settings file then fails to parse.

## 5. Run it, and check one turn first

**Close the harness's stdin on every one-shot run:** `'' | pi -p "..."` in PowerShell, `pi -p "..." </dev/null` in sh. *Why: an exec on a paired computer has no terminal, and a one-shot harness left waiting on stdin does its work but never answers or exits until the timeout ends the shell.*

Run the harness with `exec` and the answer's `connect.exec` (its `env` as given, with the variables the setup skill names added; for Claude Code it has the token, base URL and the env scrub, which needs bubblewrap: no bwrap, no Claude Code on a seat key; unproven on Windows and macOS), a `workdir` folder for the task, and the harness's one-shot command (`claude -p`, `codex exec`, `kimi -p`, `opencode run`, `pi -p`). `process poll` and `process log` read its output, and its exit comes back as an "Exec completed" event: nothing to poll for.

Before real work, one turn, stdin closed the same way: a prompt such as "Reply with the single word pong". It proves the install, settings, key and model at once; for Claude Code stream-json must show player-one `connected`, or stop and report. A 401 is the key (the seat ended, or the switch went off); a 404 naming the model is an id the endpoint does not serve; an answer that no account can serve means the harness's list on Admin > Harnesses has no account for that model's provider (OpenCode's and Pi's lists start empty), which the operator adds (`ui-harnesses`); a connection error is the public URL from that computer.

## 6. End it

When the harness is done, when it fails, or when you are told to stop: `process kill` the run if it is still going, then give the seat back (`lock` release), which stops the key at once. The `timeout` is the backstop: the computer ends the run when the seat would have ended. A dropped Sidekick connection does not stop the harness, though the key ending stops what it can do. Write what you found back with `machines update`.

**Close what its journal left open.** Its entries are on your task id with `:seat:<tag>` added, one tag per key, so they never close your task and only it or you closes theirs. When a run ends without its end entry, or the seat was taken again mid-task, write `stopped` or `failed` yourself on each of those ids still open, which a read of your branch shows. *Why: an open one shows as still going in every read of what waits, for good.*

## Do not

- **Use the harness's own login or a raw provider key** (an OpenAI, Anthropic, Moonshot or OpenRouter key from the Vault) unless the operator asks for exactly that, in so many words.
- **Name a model the endpoint does not list,** such as an old id or the harness's default: it is refused, or served as something else.
- **Install on someone's computer without their ok,** or run heavy work on this instance instead (`machines`, Heavy work).

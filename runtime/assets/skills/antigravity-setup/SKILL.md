---
name: antigravity-setup
description: "Set up Google's Antigravity CLI (agy) as a coding harness: by hand, on one paired computer, on the person's own Google sign-in made there with agy acp --login (never through Arc's endpoint, never on this installation, never in the Vault). Install agy pinned from Google's manifest, sign it in by a link sent to the person in chat, point its harness agent at that computer, check with harness_setup. Applies only when the user asks to set up, install or sign in Antigravity. Starting a harness agent on a working harness is acp-router."
metadata:
  player-one:
    emoji: "🪐"
tier: deferred
tags: [coding, antigravity, agy, google, setup, install, acp, harness, sidekick, sign-in]
disable-model-invocation: true
---

# Antigravity setup

Antigravity CLI is the one harness that runs on the person's own sign-in: their Google account, signed in on **one paired computer** (Linux or macOS; Windows is not yet supported), and kept there by agy itself. Its sessions run only on that computer, over Sidekick, and never go through Arc's endpoint; on this installation it is refused. Arc never copies the sign-in, never puts it in the Vault and never signs in by itself: every step below is done by hand, on that computer, through `sidekick-use`.

## 1. Install agy, pinned

Arc pins agy 1.5.18. On the computer, as the account Sidekick runs as:

1. Read Google's manifest for its platform (`linux_amd64`, `linux_arm64`, `darwin_arm64` or `darwin_amd64`): `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/<platform>.json`. It gives `version`, `url` and `sha512`.
2. If `version` is not 1.5.18, stop and tell the operator: Arc has not checked that version.
3. Download `url`, check its SHA-512 against `sha512` (`sha512sum` on Linux, `shasum -a 512` on macOS), unpack it and put the `agy` binary on that account's PATH (for example `~/.local/bin`).
4. `agy --version` prints 1.5.18.

## 2. Sign it in

1. Run `agy acp --login` on the computer. It prints a Google sign-in link.
2. Send the link to the person in chat. They open it, sign in with their own Google account and get a code.
3. They send the code back; type it into the waiting `agy acp --login`, which then exits.
4. If Google answers that the account is not eligible, ask the person to open the verify link it gives while their browser is signed in to the **same** Google account, then run `agy acp --login` again.

When a turn later fails because the sign-in expired or was revoked, sign it in again the same way. Never copy agy's sign-in files to another computer.

## 3. Point its agent at that computer

Create the agent with `agent_create`, giving it an id of its own such as `agy-<computer>` (for example `agy-pc`), since the harness name `antigravity` is reserved and cannot be an agent id: `agentId: "agy-<computer>"` and `harness: { name: "antigravity" }` (no model: its models come from its own sign-in). Then the operator sets its computer on the agent's page to the one where agy is signed in; until then its sessions are refused. The computer is the operator's to give. An Antigravity agent runs only when the operator has set it, on the agent's page, to change anything on that computer; until then its chats are refused with that reason, since agy has no sandbox Arc can hold to a folder.

Its models and thinking levels are the ones its sign-in serves, listed by its session, not by Arc.

## 4. Check

`harness_setup({ agent: "antigravity", agentId: "agy-<computer>" })`: `agent` is the harness by its routing name, and `agentId` is the harness agent to check. It installs nothing; it says whether that agent is set to a computer. Then start a one-line session of the agent with teammate. An error that says it runs only on its paired computer means the agent has no computer set.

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

Antigravity CLI is the one harness that runs on the person's own sign-in: their Google account, signed in on **one paired computer** (Linux, macOS or Windows), and kept there by agy itself. Its sessions run only on that computer, over Sidekick, and never go through Arc's endpoint; on this installation it is refused. Arc never copies the sign-in, never puts it in the Vault and never signs in by itself: every step below is done by hand, on that computer, through `sidekick-use`.

## What Google supports

Google's staff answer of 2 Nov 2026 (https://discuss.ai.google.dev/t/conflicting-guidance-on-using-t3-code-with-personal-google-ai-subscriptions/197131/3) says that running Google's official, unmodified antigravity-acp binary inside an ACP client, signed in through its native `oauth-personal` sign-in, for single-user interactive development, is supported and permitted under Google's terms. Arc works that way: it starts agy's own ACP mode (`agy acp`) on the person's computer and sends it the person's instructions; the sign-in stays with agy.

- Arc never reads or copies agy's sign-in, never runs agy's headless mode (`agy -p`) and signs in each account by hand.
- In ACP clients other than Google's first-party integrations, Google scopes the models to the Gemini models in the person's plan.

## 1. Install agy, pinned

Arc pins agy 1.5.18. On the computer, as the account Sidekick runs as:

1. Read Google's manifest for its platform (`linux_amd64`, `linux_arm64`, `darwin_arm64` or `darwin_amd64`): `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/<platform>.json`. It gives `version`, `url` and `sha512`.
2. If `version` is not 1.5.18, stop and tell the operator: Arc has not checked that version.
3. Download `url`, check its SHA-512 against `sha512` (`sha512sum` on Linux, `shasum -a 512` on macOS), unpack it and put the `agy` binary on that account's PATH (for example `~/.local/bin`).
4. `agy --version` prints 1.5.18.

On Windows (`windows_amd64`), run the steps in PowerShell, as the account Sidekick runs as:

1. The manifest's `url` is a bare `agy.exe`: nothing to unpack.
2. Download it to `$env:LOCALAPPDATA\agy\bin\agy.exe.part`, setting `$ProgressPreference = 'SilentlyContinue'` first.
3. Rename it to `agy.exe` only when both of these hold:
   - `(Get-FileHash -Algorithm SHA512 <file>).Hash` equals `sha512` (PowerShell prints it in upper case);
   - `Get-AuthenticodeSignature` reports `Valid` with the signer `Google LLC`.

   On any mismatch, delete the `.part` file and stop, so the person runs only the build Arc checked, made by Google.
4. Leave it off PATH: Arc finds `%LOCALAPPDATA%\agy\bin\agy.exe` and launches it by its full path. Never put a `.cmd` or `.ps1` shim in front of it, because Arc refuses anything started through cmd.exe.
5. `& "$env:LOCALAPPDATA\agy\bin\agy.exe" --version` prints the manifest's version.

Arc finds agy on the computer at `~/.local/bin/agy` (where Google's installer puts it) or on the login shell's PATH, and on Windows at `%LOCALAPPDATA%\agy\bin\agy.exe`, and launches it by its full path, so it need not be on Sidekick's own PATH.

## 2. Sign it in

1. Run `agy acp --login` (on Windows, `agy.exe` by the full path above) on the computer. It prints a Google sign-in link.
   - On a computer with a desktop, agy opens Google's sign-in page in the default browser by itself, which may be signed in to a different Google account. Tell the person which account to choose.
   - After sign-in, Google's page shows the code with a copy-to-clipboard button. The person copies it and pastes it back into the chat.
2. Send the link to the person in chat if the page did not open by itself. They open it, sign in with their own Google account and get a code.
3. They send the code back; type it into the waiting `agy acp --login`, which then exits.
4. If Google answers that the account is not eligible for Antigravity and asks them to verify their account, ask the person to open a fresh verify link on their computer, in a private window signed in only as the account agy signs in with, then run `agy acp --login` again. If the verification moves to a phone, it opens there in the YouTube or Google app, or the browser, and Google verifies whichever account YouTube is signed in to there. Ask them to switch YouTube to the account agy signs in with first; otherwise the other account is verified instead, with no warning. Once it has worked, agy may still answer "Verification Required" for a few minutes: wait, then try again.

When a turn later fails because the sign-in expired or was revoked, sign it in again the same way. Never copy agy's sign-in files to another computer.

### When a paid plan does not show

- To see which plan agy is on, send the agent a one-line prompt (step 4) and, where its version has it, run `agy models` on the computer: a paid plan lists Gemini 4 Neon and Carbon and the Claude models. Go by agy's answer, since the plan Accounts and `harness_setup` show can lag behind it.
- If a newly created account shows the wrong plan (the free "Antigravity Starter Quota", or "Individual quota reached" after a few small jobs, on an account with a paid plan), check two things: that the person verified their age (below), and that they verified their account on the right YouTube account. Google verifies the account through YouTube, and if YouTube is signed in to another Google account, that account is the one verified, and Antigravity may then take its plan from it. Redo step 2, point 4 on the right account. Signing agy out and back in does not fix it, and the desktop app's "Antigravity: Reset Onboarding" command is not in every build.
- If agy says "This account is ineligible for higher rate limits through a Google AI plan at this time" and the paid models are greyed out although the plan is active, the account is not age-verified. Ask the person to verify at https://myaccount.google.com/age-verification in a private window signed in only as that account (in a normal window the page checks the browser's default account and wrongly says "all set"), then sign agy out and back in. This looks like a fault on Google's side, seen on 26 Nov 2026, and may be fixed later: remove this line once Google fixes it. After verifying, the plan took 5 to 10 minutes to show in Antigravity, so wait and check again before trying anything else.
- If a paid plan is still not recognized: check one.google.com on that account, then the age verification, then the Google Payments country; sign agy out and back in; wait a few hours; then ask Google One support to resync the plan.
- Tell a person who subscribes to a Google AI plan to do the age verification straight after subscribing.

## 3. Point its agent at that computer

Create the agent with `agent_create`, giving it an id of its own such as `agy-<computer>` (for example `agy-pc`), since the harness name `antigravity` is reserved and cannot be an agent id: `agentId: "agy-<computer>"` and `harness: { name: "antigravity" }` (no model: its models come from its own sign-in). Then the operator sets its computer on the agent's page to the one where agy is signed in; until then its sessions are refused. The computer is the operator's to give. An Antigravity agent runs only when the operator has set it, on the agent's page, to change anything on that computer; until then its chats are refused with that reason, since agy has no sandbox Arc can hold to a folder.

Its models and thinking levels are the ones its sign-in serves, listed by its session, not by Arc. Google scopes ACP clients such as Arc to the Gemini models in the person's plan.

### Where sign-ins live

- **Windows holds one sign-in** for the account Sidekick runs as, shared with the Antigravity app and IDE there (Google's one sign-in across them), so signing in or switching account in the app can change the coder's account too. Sign-in homes are refused there, so a second account goes on Linux (that PC's WSL, say) or macOS.
- **Linux and macOS take a sign-in home per coder.** Sign each extra account in by hand in its own folder with `HOME=~/<home> agy login --no-browser` (a lower-case folder name), then set the coder's `signInHome` to `<home>`. A home keeps its own account where agy stores its token in files (WSL and servers with no keyring); where it uses the system keyring (macOS Keychain, a Linux desktop), check each with `HOME=~/<home> agy login --status` before relying on it. Setup or a Refresh on Harnesses › Machines records its account, and it shows as `<computer> (~/<home>)`. Its 'Let my agents use it' starts the same as that computer's own sign-in.
- **Two accounts are two coders,** each on its own sign-in, used side by side. When one runs out, its next job goes to the other. A session already running stays on its own account.

## 4. Check

`harness_setup({ agent: "antigravity", agentId: "agy-<computer>" })`: `agent` is the harness by its routing name, and `agentId` is the harness agent to check. It installs nothing; it says whether that agent is set to a computer. Then start a one-line session of the agent with teammate. An error that says it runs only on its paired computer means the agent has no computer set.

Its last check, the `account` row with the answer's `signIn`, reports the account Arc keeps for this sign-in, `google-antigravity:<node id>`, as Accounts shows it: the computer, the status, the plan once known, and the email once told. There is no account until the first chat runs on that computer; the check then says it signs in when its first chat runs.

The account's statuses, and what each means for the person:

- `signed-in`: its chats run on that computer.
- `needs-verifying`: Google asked the person to verify the account (step 2, point 4). Its next chat that runs well marks it signed in.
- `expired`: agy is signed out on that computer, and its chats are refused until it is signed in again. Sign it in again (step 2), then run `harness_setup` with `status: "signed-in"`.

`harness_setup` also takes `email`, the Google account's address as the person tells it: Arc keeps it as told and never checks it, and Accounts marks it so. It takes `status` for what you saw during setup, such as `needs-verifying` when Google answers as in step 2, point 4.

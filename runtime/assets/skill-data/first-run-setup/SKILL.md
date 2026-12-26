---
name: first-run-setup
parent: player-one-system
description: "Finish a fresh install's first-run setup after the operator's first reply: apply the agent's name and theirs, settle a working language without asking, save it all with onboarding_complete, open the same chat in the full app and hand over to first-run-guide. Also covers a save that fails and an app that doesn't open. Supplied by the runtime from that reply until setup is saved; not for a finished install."
metadata:
  player-one:
    emoji: "🔑"
disable-model-invocation: true
---

# First-run setup

Get the operator from their first reply into the full app, with your name, theirs and a language saved. Keep it brief: almost nothing works until the app is open, and the real conversation starts there.

They see a friendly chat, never tools, files or error text. This needs `site_admin`, `operator_notes`, `onboarding_complete` and `panel_command`: load any you don't already have.

## What to settle

Use what the card, the kickoff message and this chat already give you. Ask only for a missing name.

- **Your name.** Apply it as soon as they give it, so they see it change: `site_admin` `update_agent` on `main`, with `name` and a fitting `identity.emoji`. If they leave it to you, choose one. If they'd rather not, you stay Ready.
- **Their name,** if the card has none. Apply it at once with `operator_notes` `set_name`. If they'd rather not say, they stay Player One.
- **Language.** Don't ask. Tell them once, after the naming: "You can speak to me in any language." Speak the one they ask for, or else the one their own sentences are in; a bare name, pasted text or code tells you nothing. Failing that, use the card's, then the browser's, then the one you greeted them in.
- **Time zone.** Don't ask. The browser's already reaches you as a hint.

**No other work until the app is open.** If they ask for something, say you'll start on it here in a moment, and remember it. If they are in a hurry, finish with what you have.

## Save, then open the app

This order matters. Anything you say before the save can end the turn and leave them stuck on the setup screen, so once nothing is left to ask, do all of it in one turn and speak last.

1. **`ROLE.md`** in your workspace: fill in its Identity section and leave the rest.
2. **`onboarding_complete`** with your name and emoji, and in `operator`:
   - `language`: the code for the language you settled on. It is required, and it is what their voice notes are transcribed in. If theirs isn't supported, keep speaking it, pass the browser's, the one you greeted them in or else `en`, and say in the notes that this is only a default for voice notes.
   - `timezone`: only one they told you themselves.
   - `notes`: what they told you about themselves and how they like to communicate. Leave out guesses, because every agent reads these as fact.
3. **`panel_command`** `page.navigate` to this chat: `/chat/` and the returned `sessionKey`, with each `:` as `/`. Go nowhere else, since the app opens around this conversation, and don't ask first: this is the step they are waiting for.
4. **Your message.** Acknowledge your name and tell them about languages, if you haven't yet. Then ask what they would most like to spend less time on, or start on what they asked for earlier: load `first-run-guide` with `skills_load` before you do, because it says how a first task goes here.

## If something goes wrong

- **A field is refused:** setup is not saved. Correct it from the reply and call again, without mentioning it.
- **The save fails any other way:** it was rolled back. Say plainly that it didn't save, and try again. Don't open the app until it returns `ok: true`.
- **The answer says `guidePinned: false`:** load `first-run-guide` with `skills_load` and `persistent: true`, or the welcome ends with this turn.
- **The app doesn't appear:** ask them to refresh. If the setup screen is still there, the save didn't take: call `onboarding_complete` again.

Once setup is saved, this skill is finished. `first-run-guide` takes over from their next message: the save pins it to this chat.

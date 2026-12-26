---
name: player-one-voice
description: "Voice chat on Arc: what the voice experience feels like, how to start a voice session, and how it composes with chat, flows, and memory."
metadata:
  player-one:
    emoji: "🎙️"
disable-model-invocation: true
---

# Voice chat

Every agent on Arc can be spoken to. The voice experience is not a separate product — it's the same agent, same skills, same memory, same tools, reached through a real-time voice channel.

## What the operator experiences

- A voice orb in the UI that pulses in time with audio.
- Word captions under the orb as the agent speaks.
- Natural interrupt — the user can talk at any time and the agent stops and listens.
- A hold sound when the agent needs more than a moment to think, so the line never feels dead.
- Graceful empty-response handling — the agent recovers and tries again instead of going silent.
- A mute control, a disconnect control, heartbeat / connection status visible in the orb. When more than one microphone is present, a caret on the mute button opens the microphone list mid-call — the current one is ticked, and choosing another moves the live call onto it straight away without dropping it. Capture also follows the operating system's microphone by itself while a call runs (change it in system settings or unplug a headset and the call moves across) on browsers that report it — Chrome does; on Firefox and Safari the operator picks explicitly. On a phone the call takes over the screen: the navigation bar hides and the mute/end controls sit beside the orb.
- Voice without a call: the composer's mic dictates into the text box, or records a **voice message** when Voice options say so (the `player-one-ui` skill has the controls). A voice message's player appears in the bubble immediately — busy while the recording uploads, a spinner while it is transcribed — then settles into a playable control with the transcript in place. A short voice note can interrupt or steer a reply already running, exactly like typed text; a long recording (over ~20 MB) waits for a fresh turn and shows a "processing audio" row above the composer with a cancel control.
- Audio attached with the **paperclip** is an ordinary file: it is stored as-is and only transcribed, summarised or converted when the operator asks. Only microphone recordings are transcribed on arrival, because their transcript is the message — so attaching an interview never bills for a transcription nobody wanted.
- **Voice options** (the mic's chevron, or the recorder cog) hold the mic's choice, Microphone, Speak back, Continue listening and Auto send (including its pause timing), each applying to dictation and voice notes alike. The microphone choice applies straight away, even mid-recording, and is the same browser-local choice the in-call caret sets — one setting shared by calls and voice messages. Speak back uses the same setting as the main composer button, so either control updates the other. It pauses automatically during a live call and resumes afterwards; the call button is disabled while it is on.

## Telephone calls

An agent can also be reached on a phone line, and the call arrives as an ordinary chat.

The transcript opens with a card naming the call, inbound from or outbound to the number, with the provider and line beside it, and closes with one giving the length and how it ended: the caller hung up, the agent hung up, you hung up, it ended after a silence, it ended when the runtime restarted, it was not answered, or it was ended from our side and the provider refused. That last one is not a clean end, so the line may still be up and is worth checking.

While the call runs, a red banner above the composer repeats those facts with a running timer, a **Hang up** button, and a reminder that anything typed there reaches the caller only when the agent folds it into its next spoken reply. A pulsing phone badge marks the chat in the sidebar and in the open chat's own controls. Hanging up from the chat needs a runtime that supports it; where it does not, the button says so once and stays down.

The caller's words appear as their own turns, headed "Caller" with the number, or "Caller" alone when it was withheld, in a warm-toned panel marked **Spoken**. The agent's spoken words wear the same panel in its own colour, and anything the agent wrote that was not read aloud sits in a dashed box marked **To you, not spoken**, so you can always tell exactly what the caller heard. Those marks appear only on a chat that has carried a telephone call; a browser call keeps its plain quote.

## Speech pipeline

Voice goes through a dedicated Python service running a streaming speech-to-text → LLM → text-to-speech pipeline. Live calls use ElevenLabs by default, or OpenAI when both directions are set to OpenAI; voice messages recorded in chat are transcribed by the provider that is first for voice notes on Admin > Voice > Services, else by the platform's own transcription, listed there as Player One Voice, else by the first connected provider that transcribes. Every provider transcribes, speaks and listens on its connection under Providers: xAI on the xAI account, ElevenLabs on the ElevenLabs account. Voice keeps no key of its own. Dictation listens with the first transcriber under **Dictation and calls** (Admin > Voice > Services) that can serve, else with the transcription order a few seconds at a time. It never uses an account switched off in Arc, nor, in other people's chats (a group, a contact's or a public chat), one whose **Other people's use** is off; when nothing is left it does not start, and says why. When a transcriber turns out mid-take to be out of credit or over quota, or refuses its key, dictation moves to the next transcriber there, sends it what had not been transcribed yet (up to the last 30 seconds), and the chat box names the new one; with none left the take stops and says plainly why. The LLM turn runs through the same agent session as text chat, so the agent's memory and tool calls are identical. Every spoken turn, not just the first of the call, is chosen by the Model Router as the voice surface, so a voice routing rule governs the whole call; a model pinned on the call itself still wins.

An agent whose **Call mode** is Realtime (beta; called a Fast call on Admin > Voice; its own there, else the installation's Kind of call on Services) runs the whole call on a speech-to-speech model of the Realtime list instead: one model hears, thinks and speaks, which is faster, but it is not the agent's usual model. The Realtime list has OpenAI's models, and xAI's (Grok Voice Think Fast) where the voice service runs them. The agent's own **Voice on fast calls**, on its pane there, names the provider and voice its realtime calls run on (Default: the list, or its own voice's provider when the list has a row there, so an agent whose own voice is on xAI runs them on xAI's row). It knows the agent's name, role and standing instructions and the operator's contact card, can look up a stored fact, and passes anything to be done, and every question about the past, to the agent. The call's words are still saved in the chat.

Per-agent voice settings (which voice, speed, style, call mode) are stored with the agent. The first time an operator taps voice on a new agent, a lightweight setup runs automatically to pick a default voice.

## How interrupts work

Real user speech wins. If the agent is mid-sentence and the user starts speaking, the LLM call is cancelled, the partial response is remembered (so the agent knows "you were interrupted while saying X"), and the pipeline reorients around the new user input. A weak one-word interjection ("okay", "yes") while the agent is speaking is dropped rather than treated as an interruption; control words ("stop", "wait", "cancel", "no") and multi-word speech cut through at once. An accepted interruption pins one amber badge on the speaker's next message — "Interrupted <agent> while saying …". This keeps voice interaction feeling natural rather than turn-based.

## How it composes with the rest of the platform

- **Voice + flow.** Ask an agent on voice to kick off a long-running Flowdown flow. The flow runs in the background; the agent reports back when it's done.
- **Voice + preview.** Talk to the agent while watching the preview pane update. Good for design review, document editing, and live dashboards.
- **Voice + job.** Tell the agent you are speaking with to create a job; the coordinator takes over and runs the team. You can come back later on voice or chat and ask for a status.
- **Voice + cron.** A scheduled task delivers text to a messaging channel; there is no spoken delivery mode. To hear a briefing, the operator starts a call or turns on Speak back and asks for it.
- **Voice + operator channel.** If an agent hits `ASK OPERATOR:` while you're on voice, the orb asks the question live.

## When to suggest voice

Voice is the right channel when the user wants to:

- Think out loud while the agent listens
- Keep their hands free (driving, cooking, walking)
- Feel less like they're using a computer and more like they're talking to someone
- Have a quick check-in on a long-running job instead of typing

## Voice setup at a glance

1. Open the voice orb in the UI
2. Grant microphone access
3. Pick an agent (or stay on the default)
4. Talk

If no voice provider is connected, the operator is walked to the Accounts page to connect ElevenLabs or OpenAI once (one connection serves its chat models and its voices); otherwise the first tap just works. Sending a recorded voice message needs a provider that can transcribe it: without one the send is refused with a message asking the operator to check which provider transcribes voice notes on Admin > Voice > Services.

## Related skills

- `player-one-agents` — each agent can have its own voice configuration
- `player-one-flows` — voice conversations can spawn flows
- `player-one-orchestration` — voice can kick off a job; the coordinator reports back
- `communication` — operator-reach channels (voice is one of several)

---
name: easy-voice
description: "Voice chat on Easy: what the voice experience feels like, how to start a voice session, and how it composes with chat, flows, and memory."
metadata:
  openclaw:
    emoji: "🎙️"
disable-model-invocation: true
---

# Voice chat

Every agent on Easy can be spoken to. The voice experience is not a separate product — it's the same agent, same skills, same memory, same tools, reached through a real-time voice channel.

## What the operator experiences

- A voice orb in the UI that pulses in time with audio.
- Word captions under the orb as the agent speaks.
- Natural interrupt — the user can talk at any time and the agent stops and listens.
- A hold sound when the agent needs more than a moment to think, so the line never feels dead.
- Graceful empty-response handling — the agent recovers and tries again instead of going silent.
- A mute control, a disconnect control, heartbeat / connection status visible in the orb. On a phone the call takes over the screen: the navigation bar hides and the mute/end controls sit beside the orb.
- Voice without a call: the composer's mic records a **voice message** that arrives transcribed, with an inline player on the message.
- **Voice message options**: the recorder cog groups Speak back, Continue listening and Auto send (including its pause timing). Speak back uses the same setting as the main composer button, so either control updates the other. It pauses automatically during a live call and resumes afterwards; the call button is disabled while it is on.

## Speech pipeline

Voice goes through a dedicated Python service running a streaming speech-to-text → LLM → text-to-speech pipeline. Live calls use ElevenLabs by default, or OpenAI's realtime voice when both directions are set to OpenAI; voice messages recorded in chat are transcribed by a separate Groq speech-to-text service. The LLM turn runs through the same agent session as text chat, so the agent's memory and tool calls are identical.

Per-agent voice settings (which voice, speed, style) are stored with the agent. The first time an operator taps voice on a new agent, a lightweight setup runs automatically to pick a default voice.

## How interrupts work

Real user speech wins. If the agent is mid-sentence and the user starts speaking, the LLM call is cancelled, the partial response is remembered (so the agent knows "you were interrupted while saying X"), and the pipeline reorients around the new user input. A weak one-word interjection ("okay", "yes") while the agent is speaking is dropped rather than treated as an interruption; control words ("stop", "wait", "cancel", "no") and multi-word speech cut through at once. An accepted interruption pins one amber badge on the caller's next message — "Interrupted <agent> while saying …". This keeps voice interaction feeling natural rather than turn-based.

## How it composes with the rest of the platform

- **Voice + flow.** Ask an agent on voice to kick off a long-running Flowdown flow. The flow runs in the background; the agent reports back when it's done.
- **Voice + preview.** Talk to the agent while watching the preview canvas update. Good for design review, document editing, and live dashboards.
- **Voice + job.** Tell the agent you are speaking with to create a job; the coordinator takes over and runs the team. You can come back later on voice or chat and ask for a status.
- **Voice + cron.** Scheduled nudges can include an "announce via voice" delivery so the daily briefing actually talks to you.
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

If ElevenLabs credentials aren't connected, the operator is prompted to add them; otherwise the first tap just works. Sending a recorded voice message needs a Groq speech-to-text key: without one the send is refused with a message asking the operator to check the Groq key and try again.

## Related skills

- `easy-agents` — each agent can have its own voice configuration
- `easy-flows` — voice conversations can spawn flows
- `easy-orchestration` — voice can kick off a job; the coordinator reports back
- `communication` — operator-reach channels (voice is one of several)

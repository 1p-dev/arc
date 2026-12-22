---
date: 2026-11-16
kind: decision
tags: [chat-settings, all-chats, voice, calls, voice-messages, provider-choice, grok, xai, fast-voice, call-now, voice-options, speak-back, playback-speed, voice-resolver, ui-voice, player-one-ui]
topic: Chat settings › All chats › Voice is Calls with <agent> (provider choice, Fast voice, what a call uses now) and Voice messages (the voice options beside the chat input), each saying where it applies
---

# Chat settings › Voice: Calls and Voice messages (2026-11-16)

Frank: "how do i select grok for using voice, i cant find anywhere to do it - can we have settings for voice in the chat settings modal?", then "we need the voice message settings (the whole thing) in the voice settings for chat modal too". On dev-host xAI was first on Live calls with a working key, but Dev-host's calls did not use it: Fast voice was on, and an agent's own voice outranks the lists; nothing let him pick the call voice's provider.

## What changed

- **A provider choice.** `useAgentVoice` gained `providers` (the voice providers connected for voice, in the runtime's order) and `chooseProvider`; `agent-voice/VoiceProviderChoice.tsx` draws a Provider segmented control above the voices when more than one is connected. Choosing one lists its voices; saving one moves the agent's voice there (`ttsProvider`, and `sttProvider` when the agent's calls listen on a provider of their own), and says so first.
- **The runtime drops stale picks.** `voice.config.set` removes the speech and narration models and the voice's name stored for the provider a voice leaves, and the listening model when listening moves (`own-voice.ts` `staleOnProviderChange`), as `voice_setup set_voice` already did, so ElevenLabs' `eleven_v4` never reaches an xAI call.
- **What a call uses now.** Under the Fast voice switch, `CallNow` (in `agent-voice/AgentVoiceAnswers.tsx`) says it from the voice resolver's answer (`voice.config.get` with `route`, read once by the editor through `useVoiceAnswers`): Fast voice and that it decides every call while on, or the provider, voice and level each direction takes.
- **Voice messages.** `chat/VoiceOptionsBody.tsx` is the body of the Voice options dialog beside the chat input, which `VoiceRecordingOptions` now draws, and `chat-settings/all-chats/VoiceMessagesSettings.tsx` draws the same body in Chat settings, wired to the browser's voice settings and the chat's Speak back (`useSpeakBackMode`), with the playback speed (`PlaybackSpeedRow`, shared with Messages) and one line on where replies speak.
- **The page** (`AllChatsVoicePage.tsx`): **Calls with <agent>** (the agent page's own voice section, retitled from "Voice for <agent>"), **Voice messages**, then the Global settings line and **Every agent's calls** › Language. Each part says where it applies: the agent's voice is the agent's for every chat; Speak back is this chat's; the rest, the language included, are this browser's.

Skills: `player-one-ui` (All chats › Voice), `ui-voice`, `ui-header`.

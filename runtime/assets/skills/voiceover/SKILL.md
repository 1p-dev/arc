---
name: voiceover
description: "Render narration or a voiceover where delivery matters through audio_say's narration route (ElevenLabs eleven_v4): script direction, audio tags, stability, accented voices and repeatable takes. Use for narration, voiceovers, emphasis or emotion in speech."
tier: deferred
tags: [voiceover, voice-over, narration, narrate, tts, speech, audio_say, elevenlabs, eleven_v4, audio-tags, stability, accent, emphasis, emotion, take]
metadata:
  player-one:
    summary: "Rendering narration or a voiceover where delivery matters, through `audio_say` with the narration model (ElevenLabs eleven_v4): script direction, audio tags, stability, accented voices, repeatable takes. Ordinary spoken replies are `audio-respond`; setting up a voice is `voice-setup`."
    emoji: "🎙️"
---

# Voiceover

`audio_say` renders with the agent's fast reply model (ElevenLabs Flash) by default, which suits replies where latency matters. When delivery matters (narration, voiceover, emphasis, emotion), pass `model: "narration"`: the agent's narration model, `eleven_v4` on ElevenLabs unless voice setup names another. v4 is slower and costs twice Flash per character.

Before writing a script, read the provider's current prompting guide for the exact model: context7 `/websites/elevenlabs_io`, or <https://elevenlabs.io/docs/overview/capabilities/text-to-speech/best-practices.md> ("Prompting Eleven v4"). Syntax differs per model and changes, so the guide is the reference. What stays true:

- v4 takes direction from the text: an audio tag right before the words it shapes (`[whispers] I never knew.`), capitals for stress (`for YOUR neighbourhood`), an ellipsis for a weighted pause. It ignores SSML `<break>`. A tag the guide does not show is a guess that can leave audible gaps.
- Flash, Turbo and Multilingual v2 take no audio tags; pause with `<break time="0.35s" />`. Capitals did nothing audible on Flash.
- `stability` is v4's main setting: lower is more expressive and varied, higher keeps the delivery steadier. v4 takes stability and similarity only; `style` and `speed` are not sent to it.
- A rejected take is rendered again with a changed script or one changed setting, never pitch-shifted, stretched or boosted afterwards.
- For a cloned or accented voice, check `voice_setup get_voice` `verifiedLanguages` before a v4 narration and render one short line first. A voice cloned before v4 sounds best once retrained on it. Across languages v4 speaks with a native accent, not the voice's own; if the voice must keep its accent, try `eleven_multilingual_v2` or change one setting at a time.
- The result names the `model` and the `voiceSettings` sent; anything unlisted was the voice's own (`get_voice` shows it), and `voiceSettingsNotSent` names any the model does not take. Reuse an approved take's model and settings for the rest of the script.
- One call takes up to 4000 characters and bills per character. Agree a long script first, then render a section per call, so a rejected take costs only its section. Pass `filename` when another tool will use the file.
- A render that fails with "ElevenLabs TTS timed out after N s" goes again as a shorter section, with the same `model` and `voiceSettings`.

`audio-respond` covers the inline player and a missing credential. Record a new provider lesson with `save_memory({ skill: "voiceover", lesson })`.

---
date: 2026-11-16
kind: decision
tags: [ui, chat-settings, voice, calls-tab, SpokenRepliesFold, CurrentVoice, fast-voice]
topic: Chat settings › Voice › Calls keeps the voice under one closed row; the header line says the true thing once
---

# The Calls tab, shorter (2026-11-16)

From the tabs' live check on dev-host (`.local/arc-build/test-dev-host-90.md`), four notes, built as one piece:

1. **The Calls tab was the long one**, and for an agent with no voice of its own the voice picker was open under "Calls". In Chat settings (`AgentVoiceEditor` `nested`) the voice's source, provider and voices now sit under one row, closed until opened (`SpokenRepliesFold` `folded`), which says the voice in a line ("Isla · ElevenLabs", or "Follows the voice lists"). The agent's own page keeps them open while Fast voice is off.
2. **The header said two things** for an agent with no voice of its own: "No voice chosen, so it speaks with the provider's default" over "follows the voice lists". `CurrentVoice` now says "No voice of its own: it follows the voice lists." for one, "Speaks with <provider>'s default voice." for a voice with a provider and no voice id, and the voice's name otherwise; and the header line is left out wherever the row already says the voice (Chat settings, and the agent's page while Fast voice is on), so it is said once.
3. **With Fast voice on** the row is "Spoken replies (outside calls)", and opened, its first line says "Fast voice is on, so calls do not use this voice. It speaks this agent's replies outside calls." The picker still sets the voice of spoken replies (they speak with the agent's own voice since 869fd25dea), so it is folded, not removed.
4. **Voice messages' lead-in** says what the rows do not, so it stays, as one line: "Kept in this browser, for every chat, except Speak back, which is this chat's."

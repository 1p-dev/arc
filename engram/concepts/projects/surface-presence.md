---
created: 2026-06-12
updated: 2026-09-30
---
# Surface Presence

Surface presence lets an agent know which delivery surfaces are active for a session.

## Rules

- Use a `globalThis`-anchored registry because plugin modules evaluate in multiple contexts.
- Generic surface formatting combines transition entries with an active-surfaces line refreshed each turn. Sidekick computer/access facts are the exception: since September 24 they are change-only typed transcript entries, not a repeated trailing notice. See an internal note for disclosure, voice and live-writer rules.
- Baseline surfaces are computed from the session key, not stored. Voice is the exception: `:voice:` keys do not prove an active call after hangup, so voice presence comes only from live call state.
- Entry-worthy versus registry-only is per-surface policy. Voice and Site Assist write transcript entries; ordinary web viewers are registry-only.
- UI viewers refresh every 60 seconds; refresh silently re-registers after gateway restart or TTL sweep.
- Surface entries may be hidden in the surface that generated them when they are pure local noise, but they should remain durable for the full chat and model context when policy says to forward them.
- Voice skill loading is the deliberate cache-prefix exception: active calls pin `channel-voice` into `SessionEntry.loadedSkills` for the call, then unpin it at call end.
- Presence is not reload-restore state. It is ephemeral and socket-backed; durable
  "offer to reopen this thing after reload" behavior belongs in session metadata such as `currentPreview`.
- Forge is another surface descriptor on this registry, with a coarse
  active-surface line. Fine-grained selection awareness is carried by site-context markers instead of a Forge-only server-side prompt rider.

## Sidekick routing is distinct from current presence

The extension follows a chat per tab, so looking at another tab detaches that chat's browser presence. A run already routed to the person's browser retains its node for five minutes after its last browser call, refreshed per call, rather than silently falling into the managed browser. Results identify that browser and explain when the chat is no longer in the panel. This implemented continuity rule still needs the operator's continue-versus-stop ruling; it grants no initial presence to unrelated scheduled/helper work. See an internal note.

## Test Gotcha

Assistant stream frames in `openclaw-test` can be cumulative or delta-only, and the last frame is not guaranteed to hold the full text. Tests should take the longest cumulative snapshot or join deltas.

## Related

- an internal note
- [[voice-pipeline]]
- [[site-assist]]

## History

- 2026-06-12: Created for `surface.presence`, active-surface prompt context, Site Assist presence, and channel/voice surface formatting.
- 2026-06-16: Added selective UI hiding and the voice loaded-skill exception.
- 2026-07-01: Added Forge visualiser unification guidance, then updated it when
  Forge moved to surface presence plus site-context markers; presence remains ephemeral, not reload-restore.

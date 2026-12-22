> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Speak back split replies, web turns run as the channel, Slack preview duplicates (2026-10-02)

Lane `{speak}` for `{a80}`, on `lane/speak`. Operator report on dev-host v0.3.281: Speak back "duplicating everything, and the player isn't playing"; in `agent:main:main` (pinned to the operator's Telegram) the audio went nowhere; every Slack reply arrived twice, as "Dev-host" and as "Player One".

## Speak back in the web chat

- Not from today's lanes. #888 (`d5dba84d2`, first in v0.3.274, 2026-09-29) persists the trailing context as an `agent-turn-context` user row, and the run writes a second copy after `audio_say` has spoken (#748). `chat.history` returns it between the `audio_say` result and the reply text. `mergeConsecutiveAssistant` (`ui/src/lib/message-converter.ts`) joins only adjacent assistant rows, so one reply became two rows: the player's row added the spoken words (`convertContentBlocks` adds `spokenText` when its row holds no matching text) and the text row drew them again. The text row was the newest assistant row with no clip, so `getLatestAutoplaySourcesByGroup` emptied the `agent-audio` target and the clip never played. The operator had not used Speak back on dev-host between 2026-09-28 and 2026-10-02, which is why it surfaced now.
- Fix: the converter drops `agent-turn-context` rows before its passes (`MODEL_ONLY_SYSTEM_ENTRY_TYPES`). Test: `ui/src/test/agent-turn-context-hidden.test.tsx`.
- Live proof on dev-host with a zz- chat for `agent-test-1`: before, two assistant rows and the clip loaded (206 `audio/mpeg`, readyState 4) but never played; with the lane UI deployed, one row, one player, `play` then `ended`. Probe: `.local/scripts/speak-back-live-probe-dev-host.mjs` (local only). The dev-host UI was restored to `ecad80aff` afterwards.

## Web turns in a chat pinned to a channel

- `gateway/server-methods/agent.ts` took the turn's channel from the session's delivery route unless `isWebchatConnect`, which matches only the legacy `webchat-ui` client or mode `webchat`. The Player One page is `player-one-control-ui` with mode `ui`, so every web turn in `agent:main:main` ran as `messageChannel=telegram` (journal `embedded run start ... messageChannel=telegram` straight after `res ✓ agent`, on every build back to at least 2026-09-30). It loaded `channel-telegram`, wrote no progress notes, and answered an audio request with `oc_tts`, whose voice-note media the web chat cannot draw and which `deliver: false` sends nowhere.
- Fix: the origin is the web chat for any `isChatUiClient`, the check the input provenance already makes. The delivery route stays the channel's. Tests in `agent.test.ts`.

## Activity in `agent:main:main`

- Telegram-started turns: `agent-runner-execution.ts` registers `isControlUiVisible: false` for any non-web turn, and `infra/agent-events.ts` then strips the session key from their agent events, so the web chat gets no progress, tool or text frames for them, only the rows afterwards. Not a migration artefact. Not changed here.
- Web-started turns were the channel-turn defect above: no `[*]` notes because `channel-telegram`, not `channel-webchat`, was loaded.

## Slack duplicates

- With `streaming: partial` the first partial posts a preview (`draft-stream.ts`) and the final is edited into it (`dispatch.ts`). The first post has no id until Slack answers; a short reply that ended first posted itself and the preview landed after it. Runs that log `[slack] delivered reply` took the post path. The preview carried no identity while the reply did, hence "Player One" and "Dev-host". Slack was first used on dev-host at 23:41Z on 2026-10-01, so there is no pre-v0.3.281 baseline there; the race is in code unchanged since the fork.
- Fix: wait for an in-flight preview before choosing, remove a preview that is not edited into the reply, post the preview with the agent's identity (`deliverSlackReplyOverPreview`). Test: `dispatch.preview-final.test.ts`.
- Not verified: the Slack channel history itself (the message tool `read` through `/tools/invoke` failed), so the two posts per run are inferred from the journal and the code.

## Not done

- Speak back on a channel turn (a Telegram message in a chat with Speak back on) still gets the `audio_say` block from `buildConversationModeContext`, which does not look at the turn's channel; a voice note on Telegram would need the speak-back mode to drive the channel TTS (`maybeApplyTtsToPayload`, `ttsAuto`) instead.

## Current retrieval

- an internal note
- [main chat links (web origin of a pinned chat)](../../../concepts/projects/main-chat-links.md)
- an internal note
- an internal note

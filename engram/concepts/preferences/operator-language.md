---
created: 2026-05-11
updated: 2026-09-30
---
# Operator Language

Operator-facing skills and prompts must use the operator's words, not internal platform words. If the operator says "my Gmail", that is the name. Do not translate it into channel, account, integration, adapter, provider, or similar internal terms.

## Rules

- The operator owns names. Use their language for inboxes, bots, flows, and destinations.
- Do not show system-risk warnings about config files, gateway restarts, or shell access. Handle risk carefully in the agent-facing path and surface only actionable problems.
- Do not narrate play-by-play internal changes such as patching config keys.
- Do not label `user_prompt` fields with raw ids like `address`, `displayName`, or `accountLabel`. Use readable labels such as "Email address" and "Your name".
- Split operator-facing skills into operator-facing text and agent-facing notes. Mark agent-facing sections clearly so the model does not parrot internals.

## Avoid In Operator Text

Avoid internal words such as channel, adapter, plugin, extension, module, integration, provider as a noun, webhook, IMAP, SMTP, IDLE, `secretRef`, vault, credentials ref, app password file, compile, build, smoke, artifact, run id, UUID, and raw config key names.

Provider brand names such as Gmail are fine.

## Spoken language for voice-note transcription

The operator card's `contacts.language` is a transcription hint, separate from the plain-language vocabulary rules above. `infra/speech-language.ts` validates a lower-case two-letter ISO 639-1 code accepted by Whisper; names, regional tags, old codes, whitespace and alternate casing are refused with suggestions. Only the operator card accepts it. `contacts.update` sets or clears it; `operator_notes set_language` sets it and `read` returns it. The UI shows a read-only language label.

Agents infer a lasting preference from the language actually used with the operator, not a single switched-language message. `About the operator` states the current hint or nudges the agent to set it. The shipped tool/UI still has no clear action; `contacts.update` with null or an empty string is the clearing path, relevant to bilingual operators.

`operatorLanguageForTurn` withholds the card and hint wherever operator facts are withheld. Otherwise it uses the card, then a transient browser primary-language hint; browser discovery never rewrites the card. Recorder-origin webchat audio receives it across the shared fallback chain, ordinary uploads and channel audio with unknown speaker do not. xAI uses its supported language hint only for formatting, not recognition; other supported transcription adapters can steer recognition. A machine transcript can mishear names, negation or the end of a thought, so questionable wording is not reliable operator intent. See an internal note.

## Follow-ups

Sweep operator-driven skills such as provider setup, communication, Telegram connect, WhatsApp connect, Slack connect, and tool descriptions that can seed internal jargon.

## History

- 2026-05-11: Rule captured after email-connect prompts exposed raw config keys and scary internal config warnings.

---
name: providers-readd
description: "Re-adding providers yourself now that each provider is connected once and serves every kind of model it offers: finding which features (chat, embeddings, decision models, web search, transcription, image generation, voice calls and spoken replies) lost their provider or had a retired setting of their own removed, finding the operator's old key in their Vault and linking it by reference, one data-terms yes for the whole list, connecting each provider once, asking the operator only for a sign-in, a key the Vault does not have or a real problem, and proving each feature works afterwards. Load when the re-add notice's chat opens, when an update note asks for it, or when the operator says chat, a model, memory search, embeddings, decisions, web search, voice notes, transcription, image generation, voice calls or spoken replies stopped working after an update, a key in the environment or the config stopped working, or asks to re-add, reconnect, import or put a key back."
parent: heal
tier: deferred
tags: [providers, provider, re-add, import, environment, env, env-key, inline-key, chat, custom-endpoint, readd, add-again, reconnect, key, api-key, vault, lost, missing, stopped-working, after-update, update, embeddings, embedding, memory-search, decisions, decision-models, judgement, web-search, search, brave, exa, tavily, firecrawl, transcription, voice-notes, deepgram, groq, image-generation, images, fal, voice, voice-call, speech, tts, talk, elevenlabs, telephony, retired, setting, settings, ollama, endpoint, base-url, headers, custom-provider, connection]
metadata:
  player-one:
    emoji: "🔌"
    tools: [models, providers, gateway, oc_vault]
disable-model-invocation: true
---

# Re-adding providers

Each provider is connected once, on the Accounts page, and that one connection serves every kind of model the provider offers: chat, embeddings, decision models, web search, image generation, transcription, video description and voice: live calls, spoken replies and Talk. A feature keeps only its choice of provider and model, never a key, an endpoint or a provider list of its own, and never calls a provider on a key from the environment (`OPENAI_API_KEY` in a compose file). Nothing was copied out of the old settings, so a feature whose provider was only ever set up in its own place has none until that provider is connected.

Your goal: every feature that lost its provider works again, and you do the re-adding yourself. The update removed the old settings from the config only: the keys the operator stored are still in their Vault, and you link them by reference without reading them. Ask the operator only for what you cannot do (Re-adding). Most operators need nothing: a provider connected for chat already serves its other kinds.

## What the chat opens with

The notice's chat starts with the boot check's findings, one line each, by value:

- `<purpose>: saved choice <provider>, reason <reason>`: the instance's chosen model for that job is on a provider whose connection cannot serve it. For `speech` it may also be a provider the old voice key store held a key for, which voice no longer reads.
- `<purpose>: retired setting <path>`: the config held a setting of the feature's own, removed on load. You have its name only.

The purposes: `embedding` is the model that turns text into vectors for searching by meaning (Admin > Routing & Models > Other Uses > Memory search, `ui-embedding-models`); `judgement` the decision model `decide` asks (Admin > Routing & Models > Other Uses > Decisions, `ui-decision-models`); `web-search` the provider `web_search` runs on (Admin > Routing & Models > Other Uses > Web Search, `ui-models`), its saved choice being the first search provider the operator placed in the Web Search list, named by the provider it runs on: `google` for Gemini, `moonshot` for Kimi; `transcription` the provider for voice notes and audio files, `audio-description` Google's Gemini doing it (Admin > Voice > Services, Voice notes). Retired settings may also be named under `image-description`, `video-description`, `image-generation` (`image_generate`, Admin > Routing & Models > Other Uses > Images) and `chat` (the agents' own models). Voice (Admin > Voice > Services, `ui-voice`): `speech` is spoken replies, live calls' voice and Talk, `narration` what `audio_say` narrates with, `realtime-transcription` a live call's listening, `realtime-voice` Fast voice.

An update note may send you here with no list. Then find it yourself, as below.

## Finding what each feature uses now

- `models list` with `kind=embedding`, `judgement`, `web-search`, `transcription`, `image-generation` or `speech`: each provider for that job, usable or why not, the default and what this instance uses now, as the admin pages show it.
- `providers list`: which providers are connected, with which accounts.

What a reason means:

- `not-connected`: no account for the provider. Connect it.
- `needs-api-key`: connected only by a sign-in, and this job needs an API key on the same provider. Add an API-key account beside it (label `api-key`); the sign-in stays for chat.
- `switched-off`: the operator switched it off on the Accounts page. Their choice: say so and leave it.
- `unavailable`: connected, but no account can serve now (cooling down or failing). Check the account (`heal-models-providers`) rather than connecting again.
- `kept-out` (in a tool's answer, such as `web_search`'s `provider_kept_out` or memory search's `embeddingUnavailable`): connected, but its accounts are used for this kind only when picked: the account's Used for switch for it is off on the Accounts page, often because a subscription already covers the kind, or because the last step of adding the account was never confirmed. A call that names the provider or model still works. Switching the use on is `providers use_for`, with the operator's Allow on its card when it can bill (`models-providers`, What an account is used for); never connect it again.

What still works meanwhile, so you can say so:

- `transcription`: a voice note skips a row that cannot serve and goes to the next row of the Transcription list that can.
- `image-generation: saved choice <provider>`: the first row the operator placed in the Images list (read there from the old `agents.defaults.imageGenerationModel`) is on a provider that cannot serve images; `image_generate` passes the row over and runs on the next row that can. Never change the list without the operator's say.
- `image-description: saved choice <provider>, reason not-connected`: the first row of the Images list on Vision & PDFs (read there from the old `agents.defaults.imageModel`) runs on a chat model, so a sign-in serves it too; meanwhile the next row of that list that can serve describes images. The chat model's own provider no longer joins behind the list, and there is no last resort on the Gemini command line.
- `video-description: saved choice <provider>`: the same for the Video list on Vision & PDFs, read from the old `tools.media.video.models`.

## The retired settings

Each retired key setting's key is usually still in the Vault: link it (Re-adding).

- `memorySearch.remote.apiKey`, `.baseUrl` and `.headers`: the old per-agent memory index's own key and endpoint. The index itself was removed on 15 November 2026, so nothing needs them back: embeddings use the provider's connection. Re-add the provider only if the operator wants it for something else.
- Web search's: `tools.web.search.<provider>.apiKey`, `tools.web.search.apiKey` (Brave's old slot), `plugins.entries.<plugin>.config.webSearch.apiKey`, `tools.web.fetch.firecrawl.apiKey`. Brave, Exa, Tavily and Firecrawl connect like any provider, Gemini on Google's connection, Kimi on Moonshot's, Perplexity on its own; OpenRouter has a search provider of its own. `BRAVE_API_KEY` is not read. A `...baseUrl` beside them: ask what a different endpoint was for. With no search provider connected, `web_search` still answers on DuckDuckGo and says so.
- Media's: `tools.media.<audio|video|image>.baseUrl` and `.headers`, and on an entry of `tools.media.models` or `tools.media.<kind>.models` (`models[0]`): an endpoint for transcription or description. Transcription and video description call the provider on its connection: Deepgram and Groq have cards, OpenAI, Mistral and xAI use their chat connection, Gemini Google's. Ask what a different endpoint was for: Deepgram's regional address (`api.eu.deepgram.com`, `api.au.deepgram.com` or `api.in.deepgram.com`) is that region on Deepgram's card (the `providers` tool's `region`, such as `EU`), a local Whisper server is better served by a local transcriber, a proxy is a custom provider connection. `models.providers.<id>.imageBaseUrl`: a custom connection now generates images at its own endpoint, so a service with its image API elsewhere is a custom connection with that base URL. No environment key (`FAL_KEY`, `DEEPGRAM_API_KEY`) is read; such an instance has its provider to connect.
- Voice's: the voice key store (`voice_setup`'s ElevenLabs and OpenAI keys) shows as `speech: saved choice <provider>, reason not-connected`. `messages.tts.<elevenlabs|openai>.apiKey` and `.baseUrl`, the same on `channels.discord.voice.tts`, each Discord account's and `plugins.entries.voice-call.config.tts`, and Talk's `talk.apiKey`, `talk.providers.<id>.apiKey` and `.baseUrl`: all speak on the provider's connection now. A local OpenAI-compatible speech server (Kokoro, LocalAI) behind `messages.tts.openai.baseUrl` or `OPENAI_TTS_BASE_URL` has no way back yet: say so, and that spoken replies use a connected provider or the free Microsoft voice meanwhile. `plugins.entries.voice-call.config.streaming.openaiApiKey` (`realtime-transcription`) runs on the OpenAI connection. No voice path reads `ELEVENLABS_API_KEY`, `XI_API_KEY` or `OPENAI_API_KEY`.

- The one-pick settings (`agents.defaults.judgementModel`, `tools.web.search.provider`, `agents.defaults.imageGenerationModel`, `agents.defaults.imageModel`, `agents.defaults.pdfModel`, `messages.tts.provider`): not lost. The update read each into its kind's list as the first row used automatically (Admin > Routing & Models > Other Uses > Decisions, Admin > Routing & Models > Other Uses > Web Search, Admin > Routing & Models > Other Uses > Images and Vision & PDFs, Admin > Voice > Services). The decision model and PDF model settings were then removed from the config; the others stay in it for now. The notice never names a carried pick. Only when its row's provider cannot serve does it appear, as a `saved choice`, and that provider is the one to connect. A search whose first provider fails moves on to the next one in the list, saying so.
- Chat's and the last parts' own: `env.<NAME>` (`env.OPENAI_API_KEY`) is a key in the instance's environment for a provider with no connection, which chat called until this update. It is still there and nothing calls a provider on it now. It may also be the variable an account only pointed at (the CLI's `--secret-input-mode ref`), an account that was removed on load because it was the same key by another road, or Amazon Bedrock's API key (`env.AWS_BEARER_TOKEN_BEDROCK`), which Bedrock no longer reads from the environment. The Vault usually holds an import of it (`process-env`): link that; else the Accounts page lists it as a **Legacy env key** whose **Migrate** connects it in one click (Bedrock's in the host's region, when the card offers it). A variable the Accounts page does not list needs its key entered on the provider's card. The finding settles once the provider is connected; removing the variable is optional. `models.providers.<id>.apiKey`, a key written in the config, was removed on load, and so was a key in a header of the entry or of one of its models (`models.providers.<id>.headers.api-key`, `.Authorization`, `models.providers.<id>.models[0].headers.x-api-key`; the CLI wrote an Azure endpoint's key as `api-key`): a built-in provider connects with its Vault key; a custom endpoint (a proxy, LiteLLM, a self-hosted server, Azure) needs its key entered for it, which Azure then gets in its `api-key` header on every call, and its models and other settings stay; a local server with no key needs nothing. `plugins.entries.llm-task.config.defaultProvider`, `.defaultModel` and `.defaultAuthProfileId`: the LLM task tool now runs on the model a call names, else the agent's default; nothing to connect unless that provider is not connected. `plugins.entries.memory-lancedb.config.embedding.apiKey` and `.baseUrl` (`embedding`): the LanceDB memory embeds on the OpenAI connection, which needs an API key. `skills.entries.sag` (`speech`) and `skills.entries.openai-whisper-api` (`transcription`): two skills that are gone; `audio_say` speaks on ElevenLabs' or OpenAI's connection, voice notes are transcribed on a connected provider, and `openai-whisper` transcribes offline.

A path under `agents.list[<id>]` is that agent's own override; the same fixes apply.

## Re-adding

One connection for each provider, however many features it serves. Do it yourself, in this order.

1. **Find each key in the Vault.** `oc_vault search` with one provider name per search (`query: "elevenlabs"`, then `"brave"`, then `"xai"`), or a name pattern (`pattern: "*eleven*"`); `kind: "api-key"`, then `"secret-text"` if nothing. Never browse everything. You see metadata only and never read a value.
2. **Pick the item.** Skip one whose provenance names another provider: it is refused. Items with the same `materialFingerprint` hold the same key. When two different keys exist, link the one the retired setting held when its name matches the item's alias or source (`talk.apiKey`), else one the operator stored on purpose (`provider-ui-capture`, `voice-credential`, `user-prompt`, `operator`) over an import (`process-env`, `config-env`, `openclaw-config`, `auth-profile`), else the newest. Say which you linked and why, and that the other is there if this one fails.
3. **One data-terms message, before the first connect.** Name every provider you are about to connect, in one short message, each with the point the `models-providers` skill makes: it handles their data under its own terms, not Arc's; what you send it leaves Arc; API and subscription terms differ. Ask for a clear yes. One yes covers the whole list; a yes to some covers those only. A "go ahead" given before you said this is not that yes. Without a clear yes connect nothing, and say what is left.
4. **Connect.** `providers connect provider=<id> credentialRef=<the item's ref>` (with `projectId` when the item has one; `label: "api-key"` beside a sign-in), one call per provider, without asking again. `status: ok` means linked. Linking reads no value, and `providers disconnect` undoes it. A new account you connect starts with every use that can bill held off (an API key's uses are Pay per use), and the answer lists what is used automatically now and what is held. When the operator wants the held uses on, offer `providers use_for` in the chat, whose card they answer (`models-providers` holds the rule, the card and the data terms); until then a feature runs on the key only when a call names it.
5. **Prove it** (below), then report.

Ask the operator only for what you cannot do:

- a subscription sign-in (Claude, ChatGPT, SuperGrok): theirs, in the browser, on Accounts; it serves chat, the other kinds need an API key;
- a key the Vault does not have: a `secret` field in a `form` card (the `models-providers` recipe), or Accounts. A key typed in chat stays in the transcript: never ask for one there;
- a real problem: a refusal you cannot fix (`oauth_required`, a project mismatch), or a key the provider rejects. Say what and why plainly; try the other item first if there is one.

An existing Vault key goes only to its provider's own endpoints, or to a new connection on the host its provider already sends it to (1p-provider's key as Player One Provider). Player One Trial takes no key: its accounts come only from a plan. A custom endpoint takes only a key entered for it (ask for one with a `secret` field and connect it within half an hour) or a key you put in the Vault yourself. A key that exists only in the environment shows on Accounts as ready to import with one click. Voyage AI embeds only, Deepgram transcribes only, ElevenLabs speaks and transcribes only; each has its own card, as Groq does.

## Proving it works

`usable: true` in `models list` proves the connection, not that the key works. After connecting, make one real, cheap call for each feature that was lost and is used automatically now (`tools_load` a tool you lack). A use the connect held off is proven once the operator has confirmed it; meanwhile, where the tool lets you name the provider or model, that call proves the key:

- web search: one `web_search`; it names the provider it ran on (DuckDuckGo means it fell back);
- ElevenLabs: `voice action=account provider=elevenlabs` reads the account on the connection, free; spoken replies or narration: one short `audio_say`;
- image generation: one small `image_generate` on that provider's model (a few cents; say so);
- decisions: one trivial `decide`;
- embeddings: the Test button on Admin > Routing & Models > Other Uses > Memory search sends the model one tiny request on the provider's connection (`embedding.probe`); the operator presses it;
- transcription: no call of yours can test it. `models list kind=transcription` says usable, and their next voice note proves it.

Or prove the key directly: `providers` `action: "test"` with the account's `profileId` runs the same test as Test on the account's row on Accounts, that provider's own check (Deepgram's projects, ElevenLabs' voices, a 1-result Brave search, a one-line chat for a chat provider), and answers which test ran and what it found. It reaches a key no other call of yours can, transcription's included.

Decision models, web search, image generation, transcription and voice read the connection on every call, so they work at once.

Report in one message: what works (proven), what is connected but not yet proven and how it will be, which key you linked where you chose between two, and what is left and why. A feature with no provider because none was ever set (automatic embeddings with nothing connected, no retired setting found) is optional: say so once.

## Talking about it

Tell the operator in their language and plain words, by the pages they know (Memory search, Decisions, Web Search, Images, Vision & PDFs, Voice, Accounts & Pools). Config paths, item ids and reason values are for you, unless they go technical.

Never print a key, never put one in chat, and never read the value a retired setting held or any Vault item's. Linking an item by its reference reads nothing.

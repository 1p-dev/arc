---
name: providers-readd
description: "Walking the operator through adding a provider again now that each provider is connected once and serves every kind of model it offers: finding which features (chat, embeddings, decision models, web search, transcription, image generation, voice calls and spoken replies) lost their provider or had a retired setting of their own removed, connecting each provider once on the Providers page, and checking what works afterwards. Load when the re-add notice's chat opens, when an update note asks for it, or when the operator says chat, a model, memory search, embeddings, decisions, web search, voice notes, transcription, image generation, voice calls or spoken replies stopped working after an update, a key in the environment or the config stopped working, or asks to re-add, reconnect, import or put a key back."
parent: heal
tier: deferred
tags: [providers, provider, re-add, import, environment, env, env-key, inline-key, chat, custom-endpoint, readd, add-again, reconnect, key, api-key, lost, missing, stopped-working, after-update, update, embeddings, embedding, memory-search, decisions, decision-models, judgement, web-search, search, brave, exa, tavily, firecrawl, transcription, voice-notes, deepgram, groq, image-generation, images, fal, voice, voice-call, speech, tts, talk, elevenlabs, telephony, retired, setting, settings, ollama, endpoint, base-url, headers, custom-provider, connection]
metadata:
  player-one:
    emoji: "🔌"
    tools: [models, providers, gateway]
disable-model-invocation: true
---

# Re-adding providers

Each provider is connected once, on the Providers page, and that one connection serves every kind of model the provider offers: chat, embeddings, decision models, web search, image generation, transcription, video description and voice: live calls, spoken replies and Talk. A feature on the connection keeps only its choice of provider and model, never a key, an endpoint or a provider list of its own, and never calls a provider on a key from the environment (`OPENAI_API_KEY` in a compose file). Nothing was copied out of the old settings, so a feature whose provider was only ever set up in its own place has none until that provider is connected.

Your goal: every feature that lost its provider works again, or the operator knows exactly what is left and why. Most operators need nothing: a provider they connected for chat already serves its other kinds.

## What the chat opens with

The notice's chat starts with the boot check's findings, one line each, by value:

- `<purpose>: saved choice <provider>, reason <reason>`: the instance's chosen model for that job is on a provider whose connection cannot serve it. For `speech` it may also be a provider the old voice key store held a key for, which voice no longer reads.
- `<purpose>: retired setting <path>`: the config held a setting of the feature's own, and it was removed on load. You have its name only; its value is gone from the config.

The purposes: `embedding` is memory search's embedding model (Admin > Embedding Models, the `ui-embedding-models` skill); `judgement` is the decision model the `decide` tool asks (Admin > Decision Models, the `ui-decision-models` skill); `web-search` is the provider `web_search` runs on (Admin > Agent Models > Web Search, the `ui-models` skill), and for it the saved choice is the search provider itself (`tools.web.search.provider`), named by the provider it runs on: `google` for Gemini, `moonshot` for Kimi; `transcription` is the provider that transcribes voice notes and audio files, and `audio-description` Google's, which does it with a Gemini model (Admin > Voice Models, the Files list). Retired settings may also be named under `image-description` (describing images), `video-description` (describing videos), `image-generation` (`image_generate`, Admin > Image Models) and `chat` (the agents' own models). The voice purposes (Admin > Voice Models, the `ui-voice` skill): `speech` is spoken replies, live calls' voice and Talk, `narration` the model `audio_say` narrates with, `realtime-transcription` a live call's listening, and `realtime-voice` Fast voice.

An update note may send you here with no list. Then find it yourself, as below.

## Finding what each feature uses now

- The `models` tool's `list` with `kind=embedding`, `kind=judgement`, `kind=web-search`, `kind=transcription` or `kind=speech` gives each provider for that job, whether it is usable or why not, the default and what this instance uses now: the same answer the admin pages show.
- Memory search's own answer, in this process, is the `embeddingUnavailable` value in a `memory_search` result: `no-provider` when "automatic" found no connected provider that embeds, `does-not-embed` when the setting names a provider with no embedding models, or one of the reasons below for the provider it names.
- The `providers` tool's `list` shows which providers are connected, with which accounts.

What a reason means, and what fixes it:

- `not-connected`: no account for the provider here. Connect it.
- `needs-api-key`: connected only by a sign-in, and this job needs an API key on the same provider. Add an API-key account to that provider; the sign-in stays for chat.
- `switched-off`: the operator switched the provider off on the Providers page. That is their choice: say so, and leave it to them.
- `unavailable`: connected, but no account can serve right now (cooling down or failing). Check the account on the Providers page (`heal-models-providers`) rather than connecting it again.

What still works meanwhile, so you can say so:

- `transcription`: a voice note skips a saved choice that cannot serve and goes to Player One Provider, then to the connected providers that transcribe, moving on while a provider's account turns it away (not connected, key refused, model not on its plan or in its region, out of credit). A bad recording, a timeout or a provider outage stops it there, and the note is refused.
- `image-generation: saved choice <provider>`: the default image model (`agents.defaults.imageGenerationModel`'s primary, Admin > Image Models, Generation; its fallbacks are not checked) is on a provider that cannot serve images. `image_generate` with no model tries it, names why it failed, and runs on another connected provider. The default stays as the operator set it: connect its provider (an API key for `needs-api-key`), or ask whether they want another default on Image Models, and never change it without their say.
- `image-description: saved choice <provider>, reason not-connected`: the model that describes images (`agents.defaults.imageModel`, Admin > Image Models, Vision) is on a provider with no account at all. It runs on a chat model, so a sign-in serves it too. Meanwhile the chat model's own provider describes images.

## The retired settings

- `memorySearch.remote.apiKey`: memory search's own key. The provider's connection gives it now. A key the operator stored for it is still in their Vault, so they can paste the same key into the provider's card.
- `memorySearch.remote.baseUrl`: an endpoint memory search called. Ask what it was for, since you never see the value. An Ollama host belongs in `models.providers.ollama.baseUrl`, which Ollama embeddings read: set it with the `gateway` tool's `config.patch`, as the `config-models` skill says. An OpenAI-compatible endpoint of their own (a proxy, a gateway, a self-hosted server) is a custom provider connection on the Providers page, then chosen as memory search's provider with its model. The provider's own public endpoint needs nothing beyond connecting the provider.
- `memorySearch.remote.headers`: headers sent to that endpoint. They go on the custom provider connection, or on `models.providers.ollama.headers` for Ollama.

A local Ollama needs no key, so for an Ollama host the `apiKey` usually held nothing that matters.

Web search's (purpose `web-search`):

- `tools.web.search.<provider>.apiKey`, `tools.web.search.apiKey` (Brave's old slot), `plugins.entries.<plugin>.config.webSearch.apiKey` and `tools.web.fetch.firecrawl.apiKey`: a search provider's own key. Each search provider now runs on its provider's connection: Brave, Exa, Tavily and Firecrawl connect on the Providers page like any provider, Gemini on Google's connection, Kimi on Moonshot's, Perplexity on Perplexity's, and OpenRouter has a search provider of its own on its connection. A key in an environment variable (`BRAVE_API_KEY`) is not read either. The same key, still in the operator's Vault if they stored it there, goes into the provider's card.
- `...baseUrl` beside those: an endpoint the search called. The provider's public endpoint needs nothing beyond connecting it; ask what a different one was for, since you never see the value.
- With no search provider connected, `web_search` still answers on DuckDuckGo, which needs no key, and says so in its result. Connecting one is better, not required.

Media understanding's and image generation's (purposes `transcription`, `image-description`, `video-description` and `image-generation`):

- `tools.media.<audio|video|image>.baseUrl` and `.headers`, and the same on an entry of `tools.media.models` or `tools.media.<audio|video|image>.models` (named by its place, `models[0]`): an endpoint and headers a transcription or description call went to. Transcription and video description now call the provider on its connection: Deepgram and Groq connect on the Providers page like any provider, OpenAI, Mistral and xAI on their chat connection, Google's Gemini on Google's. Image description runs on a chat model and never read them. Ask what a different endpoint was for, since you never see the value: a local Whisper server is better served by a local transcriber, and a proxy is a custom provider connection. A key in the environment (`DEEPGRAM_API_KEY`) is not read either.
- `models.providers.<id>.imageBaseUrl`: a custom connection's second endpoint for images. A custom connection now generates images at its own endpoint, so a service whose image API sits at a different base URL is a custom connection made with that base URL.
- Image generation (fal, OpenAI, Google, xAI, OpenRouter) and transcription no longer read a key from the environment (`FAL_KEY`, `OPENAI_API_KEY`), and so are not named as retired settings: an instance that generated images or transcribed on such a key alone has its provider to connect. `image_generate` and a voice note then say which provider is not connected. ElevenLabs transcribes on its connection too.

Voice's (purposes `speech` and `realtime-transcription`):

- The voice key store: the ElevenLabs and OpenAI keys `voice_setup` saved, apart from the Providers page. Live calls, `audio_say`, spoken replies and voice notes now run on the provider's connection, so a provider that had only a voice key is not connected for voice. It shows as `speech: saved choice <provider>, reason not-connected`. ElevenLabs and OpenAI each have a card on the Providers page; the operator's key is still in their Vault if they stored it there, so they can paste the same key into the card. A provider connected only by a sign-in (`needs-api-key`) needs an API-key account added to it.
- `messages.tts.<elevenlabs|openai>.apiKey` and `.baseUrl`, the same on `channels.discord.voice.tts` and each Discord account's, and on `plugins.entries.voice-call.config.tts`: the spoken-reply, Discord voice and telephony speech settings' own key and endpoint. `talk.apiKey` and `talk.providers.<id>.apiKey` and `.baseUrl`: Talk's. They all speak on the provider's connection now; ask what a different endpoint was for, since you never see the value. A local OpenAI-compatible speech server (Kokoro, LocalAI) reached through `messages.tts.openai.baseUrl` or `OPENAI_TTS_BASE_URL` has no way back in yet: say so plainly, and that spoken replies use a connected provider or the free Microsoft voice meanwhile.
- `plugins.entries.voice-call.config.streaming.openaiApiKey` (purpose `realtime-transcription`): the telephony plugin's live transcription key. It runs on the OpenAI connection now.
- No voice path reads a key from the environment any more (`ELEVENLABS_API_KEY`, `XI_API_KEY`, `OPENAI_API_KEY`), and Talk no longer reads the shell's profile files.

Chat's and the last parts' own (purposes `chat`, `embedding`, `speech` and `transcription`):

- `env.<NAME>` (`env.OPENAI_API_KEY`, `env.ANTHROPIC_API_KEY`): a provider's key the instance holds in its environment, for a provider with no connection. Chat called that provider on it until this update; a key in the environment is never used to call a provider now. It is not a setting that was removed: the key is still there, and the Providers page lists it as ready to import, tagged **Legacy env key**, where **Migrate** connects the provider with it in one click (the operator ticks the data terms box first). A provider the page offers no Migrate for is connected on its card with the same key. This finding settles once the provider is connected, whatever the environment still holds; removing the variable afterwards is the operator's tidy-up, never needed.
- `models.providers.<id>.apiKey`: a provider's key written in the config itself. It was removed on load. A custom endpoint (a proxy, LiteLLM, a self-hosted server) is a custom provider connection on the Providers page, with its base URL and the key; its models and other settings in the config stay as they were. A built-in provider connects on its card. A local server that needs no key (Ollama, vLLM on this machine) needs nothing.
- `plugins.entries.llm-task.config.defaultProvider`, `.defaultModel` and `.defaultAuthProfileId`: the LLM task tool's own model and account. It runs on the model a call names, else the agent's default, so nothing needs connecting unless that model's provider is not connected.
- `plugins.entries.memory-lancedb.config.embedding.apiKey` and `.baseUrl` (purpose `embedding`): the LanceDB memory's own OpenAI key and endpoint. It embeds on the OpenAI connection now: connect OpenAI with an API key.
- `skills.entries.sag` (purpose `speech`) and `skills.entries.openai-whisper-api` (purpose `transcription`): the settings of two skills that are gone. Speaking text aloud is the `audio_say` tool, on ElevenLabs' or OpenAI's connection; a voice note or an audio attachment is transcribed by Player One on a connected provider, and `openai-whisper` transcribes offline.

A path under `agents.list[<id>]` is that agent's own override, and the same fixes apply to that agent's setting.

## Connecting

One connection for each provider, however many features it serves. Take the operator to [Providers](/admin/providers), or connect an API-key provider yourself with the `providers` tool from a key the operator enters through secure capture, as the `models-providers` skill says. Never ask for a key in the chat, since a key typed there stays in the transcript. A subscription sign-in (Claude, ChatGPT) is theirs to do in the browser, and it serves chat: the other kinds need an API key on the same provider. A key the instance has only in its environment shows on the Providers page as ready to import with one click, which is the operator adding it. Voyage AI embeds only, Deepgram transcribes only and ElevenLabs speaks and transcribes only, and each has its own card, as Groq does for its chat models and transcription.

## After connecting

Decision models, web search, image generation, transcription and voice read the connection on every call, so they work at once. Memory search chooses its provider once per process: a provider connected now serves it after the next restart, or after its embedding setting changes (picking a model on Embedding Models counts). Say so plainly, and ask before restarting Player One with the `gateway` tool's `restart`, since a restart interrupts every chat in progress.

Then check each feature again with the `models` tool and tell the operator what works now and what is left. A feature with no provider because none was ever set (automatic embeddings with nothing connected, and no retired setting found) is optional: say so once and leave it.

## Talking about it

Tell the operator in their language and plain words, by the pages they know (Embedding Models, Decision Models, Web Search, Voice Models, Image Models, Voice, Providers), which provider each feature needs and where to connect it. Config paths and reason values are for you, unless they go technical.

Never print a key, and never go looking for the value a retired setting held: it is the operator's, and a Vault item stays theirs.

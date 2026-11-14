# Providers

This page is the operator's side of [Connect your AI accounts](https://docs.1p.dev/guides/connect-providers/); the product concept it configures is [Models and providers](https://docs.1p.dev/parts/models/).

A new installation gates on `onboard.status` until a credential exists, so connecting one provider account is the first thing that happens. What follows covers what the runtime needs from a provider, how a key or a sign-in reaches it, how to check an account is healthy, how to order accounts and models, and what adding a provider the runtime does not know involves. How the router then picks a model for a turn is [Models, providers and routing](../subsystems/models.md), and this page does not repeat it.

Setup is agent first. The assistant connects, removes and reorders API-key and custom providers through the `providers` and `routing` tools, driving the same runtime methods the pages below call. Subscription sign-in and sign-out are the operator's alone, because they run in a browser and no tool can perform them.

## What the runtime needs from a provider

| Fact | Where it comes from |
|---|---|
| Base URL, dispatch adapter, store `type`, and whether models are curated or discovered | `runtime/src/agents/providers/known-providers.ts`, one entry per built-in provider id |
| The credential | An auth profile keyed `provider:label` holding a vault reference, never the value |
| The connection row (endpoint, api, enabled, discovery, position) | `providers.db` in the state directory (`~/.1p` on a fresh install), which the runtime process is the only writer of |
| The model rows, their grades and how the provider bills | The catalogue under `runtime/src/catalog/models/` when the entry says `curated: true`, otherwise a live `/models` scan of the base URL |

`curated: true` connects with discovery off, because a live scan registers after the curated registration and would override the curated set. `curated: false`, which today is the aggregator `openrouter`, connects with discovery on so its live list fills the picker.

None of those facts is typed by hand at connect time. The operator or the assistant supplies a provider id and a key, and the rest is filled from the registry.

## Connect an account with an API key

1. Open Admin > Providers (`/admin/providers`) and press **Add provider**. Subscription sign-ins are listed first, then the key-based providers, with **More providers (API key)** opening the longer list and the custom option.
2. Answer what the card asks, then paste the key and save. A curated provider with no hand-written card gets a generic one, listed under **More providers (API key)**, with the catalogue's terms and billing notes. A provider with separate regional services offers **Region** (Kimi Code: Overseas, the default, or China), and a key used on the wrong one is refused with the region it belongs to. Where the catalogue says accounts may be on a plan, the card asks **This account is on a plan** (on by default for Ollama Cloud); an account on a plan reads Subscription and records $0 per turn. The browser posts it to the [vault](../subsystems/vault.md) over a separate HTTP backchannel and the setup screen keeps only a `{source:"vault",provider:"player-one",id}` reference. The panel says as much: "Sent directly to the encrypted vault. Provider setup receives only a reference."
3. The runtime handles `providers.connect` with that reference, writes the auth profile with a `keyRef`, grants it `provider:<id>` use-only access, and writes the connection row. No key is written to the config file (`1p.json` on a fresh install) and none is written to `providers.db`.
4. To add a second account on the same provider, connect again with a different profile label. Profiles are keyed `provider:label`, so `openai:default` and `openai:work` hold separate credentials and both take traffic.

Confirm the card names the account and that Test returns a green result. A connect emits the catalogue-changed broadcast, so the model picker and this page update without a reload.

A key rejected before the profile is linked returns `safeToDiscardCredentialRef`, and the browser deletes the captured vault item. A later failure is ambiguous, so the item is left in place, unbound and unable to authenticate anything.

## Connect a subscription sign-in

1. Press the sign-in button on the provider's card. The runtime builds that provider's authorize URL with PKCE and holds a pending session (`runtime/src/agents/auth-profiles/oauth-start.ts`).
2. Sign in on the provider's own page. Several providers redirect to a loopback address that has no listener in this flow, so the page fails to load and its address is copied back into the box waiting for it.
3. The runtime redeems the code, stores the encrypted OAuth bundle in the vault, and keeps `oauthRef` plus non-secret account metadata in the profile: email, name, plan and plan label, organisation, provider-side ids and the credential expiry. Access tokens are never returned to the browser, and `providers_info` exposes only the safe metadata.
4. Leave the rest to the runtime. A background monitor scans profiles every 15 minutes, warns when a token expires within 30 minutes, refreshes 2 hours ahead of expiry and attempts that at most once per 10 minutes per profile (`runtime/src/agents/auth-profiles/auth-health.ts`).

To sign a signed-out account back in, press the button beside its Signed out tag. That sign-in is tied to the card it started from. If it lands on the same account, the card is reconnected in place: fresh expiry, the refusal cleared, and the dashboard alert gone on the next health read. If the provider's page was signed in to a different account that is already connected, the sign-in fails with a message naming both accounts, and nothing is renamed or removed (`runtime/src/agents/auth-profiles/oauth-connect-common.ts`).

Every sign-in leaves one `[oauth-connect]` line in the gateway log when it starts and one when it ends, and the same two events in `<state-dir>/oauth-debug.log`, which survives restarts and rolls: `oauth_connect_attempt`, then `oauth_connect_success` with the profile and where it landed (`connected`, `reconnected` or `replaced`), or `oauth_connect_FAILED` with a reason code such as `session_expired` or `other_account`. A start with no outcome is a sign-in the operator began and never finished.

A sign-in that fails says why in its window and stays there until dismissed. The reason code travels with the error as `details.reason` and goes into the trail: `start_failed`; `session_expired` (older than its 10-minute window); `session_restarted` (the gateway restarted or the instance rolled between starting and pasting, since pending sign-ins live in process memory); `session_used`; `exchange_rejected` (a wrong, reused or expired code, a rate limit or a provider outage, each worded as such); `exchange_unreachable` (a network error, or no answer within 15 seconds); `other_account`; and the rest in `runtime/src/agents/auth-profiles/oauth-connect-codes.ts`. When the browser gets no answer at all (no connection, a dropped connection, or nothing within 30 seconds), the window says so, and that the sign-in may still have finished. The window closes as a success only when the runtime confirms where the sign-in landed, and cannot be dismissed while that answer is on the way. If it was closed before the answer came, the account's card shows the last attempt that failed or never finished, with the reason and time, for a day, until dismissed or until the account is signed in (`runtime/src/agents/auth-profiles/oauth-connect-last-attempt.ts`). The refresh button says why a refresh failed before it opens the sign-in, and opens none when the refresh got no answer.

Removing the card drops the connection but leaves the browser session signed in at the provider, so a full sign-out stays an operator action there.

## Connect Amazon Bedrock

Amazon Bedrock (`amazon-bedrock`) serves the catalogue's Bedrock rows, and nothing else, over Bedrock's Converse API at Bedrock's own prices: Claude Opus 5.5, Sonnet 5.5, Haiku 5.5 and Fable 5.1, GLM 5.3 and Amazon Nova 2 Lite through the Global cross-Region inference profile (`global.` ids), and Mistral Large 3 and DeepSeek V3.2 In-Region (`runtime/src/catalog/models/amazon-bedrock.jsonc` has the evidence for each). A Bedrock model the catalogue does not carry is not listed, and a saved choice of one is refused at dispatch with the row to choose instead. A Geo (`us.`, `eu.`) or In-Region choice is never moved by the boot routing check, since a Global row would send its data elsewhere: it stays saved, refused, until the operator picks a model. Global choices of older Claude models move to their successors (the catalogue's `superseded` block). It connects one of two ways.

**A Bedrock API key.** Add the **Amazon Bedrock** card under **More providers (API key)**, choose the region the key was created in (US East (N. Virginia), the default, US East (Ohio) or US West (Oregon)), and paste a long-term key from the console's API keys page. The key goes to the vault like any other, and every request on that connection goes to the chosen region whatever the host's `AWS_REGION` says, because a key works only in the region it was created in. A short-term key lasts at most 12 hours, so storing one is pointless. The connection's endpoint can only be one of those three: `providers.connect`, `providers.set`, `providers.test` and `providers.discover` refuse any other host, any API but Converse, and an endpoint in the connection's meta, since the key travels as a bearer token to whatever endpoint the connection names. Dispatch checks again, on the credential rather than the wire API: the connection's Bedrock key is handed out only for a Converse row on a Bedrock runtime endpoint, whatever provider id or API a config block gives the row, and it never travels while `AWS_ENDPOINT_URL_BEDROCK_RUNTIME` or `AWS_ENDPOINT_URL` would send the AWS SDK elsewhere. A config write cannot set those two, nor `AWS_BEDROCK_SKIP_AUTH`, through the config's `env` block; they stay the host's to set in its own environment. The card's region also wins over a `models.providers.amazon-bedrock` block in the config file, such as the us-east-1 one CLI onboarding writes.

**The host's own AWS credentials.** No card is needed. Bedrock is listed when the environment carries any of these, looked for in order: `AWS_ACCESS_KEY_ID` with `AWS_SECRET_ACCESS_KEY`, `AWS_PROFILE`, ECS container credentials, or a web identity token with `AWS_ROLE_ARN` (`runtime/src/agents/aws-credentials.ts`). An EC2 instance role, or a default profile read only from `~/.aws`, needs `models.bedrockDiscovery.enabled: true`, so a machine that merely has `~/.aws` does not list Bedrock unasked; `enabled: false` turns host credentials off and leaves a connected key working. A Bedrock API key in `AWS_BEARER_TOKEN_BEDROCK` is not a host credential: like any provider key in the environment it is only imported, so it does not list Bedrock and no Bedrock request carries it, with `enabled: true` too (pi-ai's Bedrock adapter is patched so that neither it nor the AWS SDK reads it); Migrate on the Providers page imports it. The region the rows are listed for is `models.bedrockDiscovery.region`, then `AWS_REGION`, then `AWS_DEFAULT_REGION`, then the `region` of the profile `AWS_PROFILE` names in the shared config file (`AWS_CONFIG_FILE`, else `~/.aws/config`; only the region is read, never a credential), then us-east-1. Every request on SigV4 (a key pair, a profile, a role) goes to that same region, so what is listed, at its price, is where the request is sent. A VPC endpoint or proxy named in a config block is left to the AWS SDK and takes SigV4 only. All eight rows are listed in us-east-1, us-east-2 and us-west-2. In any other commercial region only the four Claude rows are: Nova 2 Lite's and GLM 5.3's Global prices were read for US source regions (Nova's is higher from Frankfurt and Tokyo), and Mistral Large 3 and DeepSeek V3.2 are served at their price only in those three (`params.bedrockRegions` on each row). GovCloud and China list nothing, since no Global profile is served there.

A connected key wins over the host's credentials. An operator config that sets `models.providers.amazon-bedrock.auth: "aws-sdk"` stays an explicit override and uses the host's credentials ahead of any key. The protocol proxy forwards a Bedrock API key but never the host's credentials, which have no key to forward. Test has no `/models` to read on Bedrock's runtime endpoint, so the card's check is the account probe, a real one-line request.

Nothing here has been dispatched against a real AWS account yet: the catalogue's header carries a dated "Live probe pending" block, and `node --import tsx scripts/probe-bedrock.ts --live --region us-east-1 --extra` (from `runtime/`) sends one tiny request per row and level and prints what came back, never the credential.

## Connect an endpoint the runtime does not know

Choose the custom option, give it a name and a base URL, and pick the API type (OpenAI-compatible or Ollama). Discover the models first to see what the endpoint serves, then save. The connection is stored with discovery on, so its list stays live.

## The data terms confirmation

A model provider handles the customer's data under its own terms, not Player One's, so every connect screen asks the customer to confirm that they have checked them. The box names the provider, and the wording differs a little by kind of connection: a subscription sign-in notes that consumer plans may use chats for training unless that is turned off with the provider, an API key notes that API accounts usually have their own commercial terms, and a custom endpoint speaks of whoever runs it. The wording is general on purpose. Player One does not state another company's terms as fact.

| Behaviour | Detail |
|---|---|
| Gate | Save provider, Save and connect, Sign in with ..., Complete setup and the Migrate dialog's button stay disabled until the box is ticked. A provider that signs in from the command line shows the statement as a note instead. |
| Memory | `localStorage`, key `player-one.providerDataTerms.v1`, one entry per provider AND per kind (`anthropic-api:api_key`, `codex:subscription`, `<host>:custom_endpoint`), holding the time of the tick. |
| Next time | The box arrives ticked for that provider and kind and can be unticked, which forgets it. Another provider, or the other kind with the same company, arrives unticked. |
| Scope | One browser. A new browser or cleared site data asks again, and nothing is recorded on the server. |
| Rewording | Bump the key's version suffix when the wording changes materially and everyone is asked again. |

The words live in `ui/src/lib/provider-data-terms.ts`. An assistant that connects a provider in chat asks for the same confirmation, once per provider and kind in a conversation; the `models-providers` skill carries the statement and the rule for what counts as a yes.

## Move a key off an environment variable

A provider key in an environment variable is never used to call a provider, and neither is a key written in the config (`models.providers.<id>.apiKey`, retired and removed on load): every part, chat included, runs on the provider's connection (one provider connection, phase 7; `runtime/src/agents/providers/provider-keys.guard.test.ts` reads the whole tree for a reader of its own). An auth profile whose key only references an environment variable (`keyRef` or `tokenRef` with `source: "env"`, which the CLI's `--secret-input-mode ref` used to write) is the same key by another road, so it is not a connection either: the store drops it on load, nothing counts or resolves it, and the CLI's ref mode now imports the variable's key into the vault instead. References to a file or a command are unchanged. A host that comes up with a key in its environment shows that provider on the Providers page as ready to import, and the onboarding gate stays until a provider is connected; the migration below connects it in one click. The re-add notice names such a key (`env.<NAME>`) while its provider is not connected, and the variable a dropped profile referenced, whatever its name.

`resolveEnvApiKey` (`runtime/src/agents/model-auth-env.ts`) finds the key to import, the first non-empty candidate for the provider; only the import paths call it. Candidates for bundled providers are generated from the plugin manifests into `runtime/src/plugins/bundled-provider-auth-env-vars.generated.ts`; core additions are merged in `runtime/src/secrets/provider-env-vars.ts`.

| Provider id | Env candidates, in order |
|---|---|
| `anthropic` | `ANTHROPIC_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` |
| `openai` | `OPENAI_API_KEY` |
| `google` | `GEMINI_API_KEY` |
| `xai` | `XAI_API_KEY` |
| `zai` | `ZAI_API_KEY`, `Z_AI_API_KEY` |
| `moonshot` | `MOONSHOT_API_KEY` |
| `kimi` | `KIMI_API_KEY`, `KIMICODE_API_KEY` |
| `openrouter` | `OPENROUTER_API_KEY` |
| `ollama` | `OLLAMA_API_KEY` |
| `github-copilot` | `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN` |
| `fal` | `FAL_KEY` |
| `amazon-bedrock` | `AWS_BEARER_TOKEN_BEDROCK` (the host's other AWS credentials are read separately; see Connect Amazon Bedrock) |

`FAL_KEY` is listed as the name to import fal's key from; like every key in the environment, it calls nothing until fal is connected. A platform credential is never a candidate, never listed as an account and never migrated: `GOOGLE_API_KEY` is the name the platform gives Fold's embedding key, and `GROQ_API_KEY` is Player One Provider's voice key (`runtime/src/vault/platform-credential-env.ts`). Player One Provider (`player-one-voice`) is the one provider nobody connects: the platform links that key at boot, the provider reads Included, it transcribes voice notes and nothing else, and the Providers page never offers it ([Models, providers and routing](../subsystems/models.md) has the rule).

Until it is imported, a provider with only an environment key is not connected, and a chat on its models says so.

Migrate is offered for `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `XAI_API_KEY` and `AWS_BEARER_TOKEN_BEDROCK` (`LLM_ENV_VARS` in `runtime/src/agents/auth-profiles/onboard-status.ts`). Bedrock's connects in the host's Bedrock region (as above) only when the card offers it, and otherwise refuses: connect the key on the Amazon Bedrock card instead, choosing the region it was created in. Any other provider's key moves by connecting it on its card and then removing the variable.

1. Press **Migrate** on the provider's card, tagged **Legacy env key**. A dialog asks the data terms question first, and its **Migrate** stays disabled until the box is ticked; the tick is kept under the provider's API-key card id, so one answer covers both. It then calls `providers.migrateFromEnv`.
2. The runtime reads the live value and writes it to the vault itself, then connects the provider with that vault reference through the same `providers.connect` path the add card uses, which accepts a reference and never a raw key. The connected account is cut over to the vault, so the environment value is no longer used for it. Only then does the runtime delete the `env.vars` entry from the config file. A failed vault write or connect leaves the variable working and reports why, and a vault item made for a connect that then failed is removed again. A failed cleanup cannot lose the key.
3. Leave a provider that already has a profile alone. The call never overwrites one, and cleans up only the leftover config entry.

Confirm the response reports `migrated` and `configEnvRemoved`. `bakedEnvRemains: true` means a value is baked into the container or unit environment that a config write cannot remove; it is inert, because an environment key is never used to call a provider, but it stays until the host changes.

## One connection for every kind of model

A provider is connected once, with one key, and that connection serves every kind of model the provider offers: chat, embeddings, decision models, images, transcription, speech and live voice, and web search (operator ruling, 2026-11-12: "providers are providers"). A part of the runtime that calls a provider keeps no key, endpoint, header or provider list of its own. Its settings hold a choice of provider and model, never a key.

The one way a part other than chat's own dispatch asks for a provider is the provider access seam (`runtime/src/agents/providers/provider-access.ts`). `providerAccessStatus` says which account would serve without reading a key, and `resolveProviderAccess` adds the key, the endpoint and the account chosen. Both answer from the credential store's accounts and the providers store's row and nothing else: never an environment variable, an inline config key, a synthetic local key, `models.providers.<id>.baseUrl` or `.headers`, or a store of a part's own. The account is chosen as chat dispatch chooses it (`selectAuthProfile` over the availability verdict, so an account the operator switched off or one cooling down never serves), among the provider's API-key accounts, and resolved by its profile id. A caller may ask softly for a named account (`preferredProfile`, which media understanding uses for an entry that pins one).

A part reads the answer as a value, never as a throw. The reason it cannot is one of a closed set, `PROVIDER_ACCESS_REASONS`: `not-connected` (no account in the credential store), `switched-off` (the provider's switch, or every account, is off), `unavailable` (accounts cooling down or failing, an unreadable store, or a key that would not resolve) and `needs-api-key` (connected only by a sign-in, an OAuth or token credential, which serves chat and is no key for another kind of API). A caller decides on the reason and never on a sentence; `provider-access-message.ts` holds the one sentence that names the Providers page. The endpoint is the store row's `baseUrl`, else the provider's entry in `known-providers.ts`, so a connection's key goes only to the host the connection names. The seam is exported to extensions through `player-one/plugin-sdk/provider-auth`, and `runtime/src/test-utils/provider-access-fake.ts` stands in for it in a test.

| Part | Where it asks |
|---|---|
| Memory search embeddings | `runtime/src/memory/embeddings-on-connection.ts` |
| Decision models (the judge) | `runtime/src/judge/service.ts` |
| Web search, Tavily's and Firecrawl's tools, web fetch's Firecrawl step | `runtime/src/web-search/runtime.ts` and `connection.ts` |
| Image generation | `runtime/src/image-generation/runtime.ts` |
| Transcription and video description | `runtime/src/media-understanding/provider-connection.ts` |
| Live calls, `audio_say`, spoken replies, Talk, the telephony plugin | `runtime/src/voice/connection.ts`, `runtime/src/tts/tts.ts` |

Chat's own dispatch resolves its key in `runtime/src/agents/model-auth.ts` from the same accounts, and with none only from keyless sources (a local server, Ollama, Vertex on the host's Google credentials, Bedrock on the host's AWS chain); it reads no environment key and no inline config key (the section above covers importing one). A guard test reads every source file of the runtime and its extensions for a reader of a key of its own outside the seam and chat's dispatch (`runtime/src/agents/providers/provider-keys.guard.test.ts`, which also holds voice's and the media adapters' narrower checks), and `judge/no-provider-ids.guard.test.ts` keeps provider ids out of the judge.

**What a provider offers.** `curatedProviderOffers(provider)` (`runtime/src/catalog/provider-offers.ts`) lists the kinds a provider's catalogue file offers, in the `models` tool's kind names: `chat`, `image-generation`, `embedding`, `judgement`, `web-search`, `speech`, `transcription` and `realtime-voice`, each read by the reader that kind's users read. `providers.available` rows carry them as `kinds` and `onboard.status` rows as `catalogueKinds`. The UI's copy is `ui/src/lib/provider-kinds.ts`, held to the runtime's by a parity test, and draws "Offers: Chat · Embeddings · Web search" under a provider's name on the Providers page and on the Add provider cards. A subscription sign-in serves chat alone (`kindsServedByAccount`), so its connected card lists Chat and its Add provider card lists nothing.

**Providers added for the kinds.** Each is a `KNOWN_PROVIDERS` entry with a generic connect card, `agentConnectableAuth: "api_key"` and no `envVars`: Voyage (embeddings), Brave Search, Exa, Tavily and Firecrawl (web search, with a catalogue file whose `search` block holds the rows and `"models": []`), Deepgram (transcription, with a region on its card: Global, the default, EU, Australia or India; see below) and Groq (transcription; its chat models still come from its live `/models`), ElevenLabs (voice) and Perplexity (chat, search and embeddings). `GROQ_API_KEY` stays Player One Provider's platform key and is still refused as a provider key.

## Features that lost their provider

Nothing was migrated when the settings behind this were retired, so a feature whose provider is not connected is connected again, once, on the Providers page. The runtime tells the operator with one bell notice, and the chat it opens walks them through it.

The check is a boot job, 20 seconds after the listener's notices (`PROVIDER_READD_CHECK_DELAY_MS`): `runProviderReaddCheck` in `runtime/src/gateway/provider-readd-notice.ts`, with the decision pure in `provider-readd-check.ts`. It reads `models.purposes` and the record of retired settings and finds, as values:

- A saved choice (`READD_PURPOSES`: embedding, judgement, image description, transcription, audio description, and the voice purposes speech, narration, realtime transcription and realtime voice) whose provider answers `not-connected` or `needs-api-key`. A switched-off provider is the operator's choice and an unavailable one heals itself, so neither counts.
- A default image-generation model, and a default image description model, on a provider that is not connected (the default is left as it is, and `image_generate` with no model still runs on a connected provider).
- A configured web search provider whose connection cannot serve, and a provider the retired voice key store held a key for that is still not connected (`runtime/src/voice/retired-key-store.ts` reads provider names only).
- Each retired setting the configuration, or an agent's own file, still carried (`RETIRED_SETTING_READERS`). They are captured before the first boot writer runs (`captureRetiredProviderSettings` in `provider-readd-record.ts`, right after the first read of the config), because the migration removes them from `1p.json` and any config write rewrites an agent's file without them, so after that nothing remembers them. The record holds config paths, never values.

The notice is `notifyOpenChat` with the dedupe key `providers:readd`, the button "Re-add providers", normal urgency and the main agent. Its click opens a fresh chat whose first message is sent hidden, so the agent opens the conversation in the operator's own language; it lists the findings and asks the agent to load the `providers-readd` skill (`runtime/assets/skill-data/providers-readd/SKILL.md`). The skill says how each seam reason is fixed, what each retired setting becomes (a key is the connection's now, an Ollama host goes in `models.providers.ollama.baseUrl`, a proxy or self-hosted OpenAI-compatible endpoint is a custom provider connection), that a key never goes in the chat (the Providers page, or the `providers` tool's secure capture), and what keeps working meanwhile. The release note the main agent reads for 4.0.25 points at the same skill.

The notice is idempotent through `<state>/provider-readd-notice.json` (`{ version, requestId?, announced[], retired[] }`): a finding is announced once, a pending or dismissed notice is not raised again, a retired setting is held until the notice that announced it has left the bell, and when nothing is missing the pending notice is cancelled and the record emptied. Before raising a new one the runner cancels any pending copy by the dedupe key, so a lost record cannot leave a stale prompt. The check runs at boot only, so the notice stays until the next restart after the operator re-adds, or until it is opened or dismissed. Memory search chooses its provider once for the process, so a provider connected after "no embedding provider is connected" serves it from the next restart or a change of memory search settings, while decision models take it at once.

## Retired key and endpoint settings

Each of these was the old, second home of a key or an endpoint. The config schema is strict, so a stored config that still carries one must lose it on load or the runtime would not boot. One module owns each family's list of paths, and every path that must drop them reads it.

| Owner in `runtime/src/config/` | Removed on load |
|---|---|
| `retired-memory-search-keys.ts` | `agents.defaults.memorySearch.remote.apiKey`, `.baseUrl` and `.headers`, and the same under `agents.list[]` (`remote.batch` stays, since it is behaviour) |
| `retired-web-search-keys.ts` | 33 paths: `tools.web.search.apiKey`; `tools.web.search.<brave\|firecrawl\|gemini\|grok\|kimi>.apiKey` and `.baseUrl`; Perplexity's `apiKey`, `baseUrl` and `model` there; `tools.web.fetch.firecrawl.apiKey` and `.baseUrl`; and `plugins.entries.<id>.config.webSearch.apiKey` and `.baseUrl` for each search plugin |
| `retired-media-keys.ts` | `tools.media.<image\|audio\|video>.baseUrl` and `.headers`, the same on each entry of `tools.media.models` and `tools.media.<capability>.models`, and `models.providers.<id>.imageBaseUrl` |
| `retired-voice-keys.ts` | `messages.tts.<elevenlabs\|openai>.apiKey` and `.baseUrl`, the same on Discord's voice speech, on each Discord account's and on the telephony plugin's `tts`; `talk.apiKey`, `talk.providers.<id>.apiKey` and `.baseUrl`; and the telephony plugin's `streaming.openaiApiKey` |
| `retired-provider-keys.ts` | `models.providers.<id>.apiKey`; a header of a provider entry, or of one of its models, whose name names a credential (`api-key`, `Authorization`, `x-api-key`; the CLI's custom endpoint onboarding wrote an Azure endpoint's key as `headers["api-key"]`), while other headers stay; the LanceDB memory's `embedding.apiKey` and `.baseUrl`; the LLM task tool's `defaultProvider`, `defaultModel` and `defaultAuthProfileId`; and the retired `sag` and `openai-whisper-api` skills' entries |

Load handles them in one way for all of them: legacy rules in `legacy.rules.ts` flag them, and a migration in `legacy.migrations.part-3.ts` (`remove-memory-search-own-provider-settings`, `remove-web-search-own-provider-settings`, `remove-media-own-provider-settings`, `remove-voice-own-provider-settings`, `remove-provider-own-keys`) removes them and logs each path, never a value. Where the strict schema meets an unrecognised key first, the boot sanitizer drops that key alone and never the block around it; a header named for a credential, which a headers map would otherwise accept, is refused at its own path for the same reason. An Azure OpenAI or Azure AI Foundry endpoint takes its key in `api-key`, so every call puts the connection's key in that header itself (`runtime/src/agents/endpoint-key-header.ts`), whether the endpoint was set up by the CLI or on the Providers page. An agent's own file loses memory search's before its strict check (`config/agent-files.ts`), so the agent is not skipped as invalid. A backup restore strips them from a carried block (`backup/restore-config-merge.ts`, and `backup/apply-entities.ts` for an imported agent), so an archive from an older build still merges. Their secrets registry entries, collectors and Vault migration bindings were removed; Vault items stay where they are. A boot test per family (`retired-*-keys.boot.test.ts`) runs the gateway boot's own read, migrate, write and re-read on a real file. A retired key inside an `$include`d file is not migrated, as for every legacy migration: the instance boots through the sanitizer, with `CONFIG_SANITIZED`, until the include is edited.

## Verify an account and read its state

1. Press **Test** on the card. The page lists models, picks that provider's cheapest row that can carry a chat (graded `agentic: native`, so never a specialist coding, image or voice model while the provider has a chat row), and calls `providers.probe` with the profile id.
2. Read the result. The probe is a real dispatch, prompt "Reply with OK. Do not use tools." with a 16-token output floor, and it reports `ok`, `auth`, `rate_limit`, `billing`, `timeout`, `format` or `unknown` with a latency.
3. Trust it about that one account. The probe is pinned to the exact profile, so a healthy sibling cannot green-light a broken one, and on an expired sign-in it forces one real refresh attempt first, so a dead credential reaches its verdict in one press.

A media-only provider has nothing chat-capable to probe, so no call is made and the card reads configured rather than connected. Today that is `fal`, whose single catalogue row is `chat: "unsupported"`. Verify it by generating an image.

A judgement provider is the same shape with one difference. `typesafe` (TypeSafe's Jev, graded `judgement: "native", chat: "unsupported"`) has no chat model to probe either, but its key is proven at connect time: `providers.connect` calls `validateTypeSafeProviderCredential` (`runtime/src/agents/providers/typesafe-credential-validation.ts`), one free `GET /v1/models`, before it links the credential. A key TypeSafe refuses is never linked, the error carries `safeToDiscardCredentialRef`, and the browser deletes the vault item it captured. So the card's Test reads "Key verified when it was connected" rather than "configured". An outage during that check is reported as unavailable, never as a bad key. Only the official origin is probed, so a connection pointed at a private proxy never discloses its key to TypeSafe.

TypeSafe is in private preview: the setup card says a key needs an invitation, and the catalogue row says the same. It has no provider plugin, so it declares `agentConnectableAuth: "api_key"` in `known-providers.ts`; that is what lists it in `providers.available`, which the agent `providers` tool requires before it will connect a brand by id. Once connected, the `judge` tool answers through it (`runtime/src/judge/`), and the row appears under the Judgement capability in the model picker, never among chat models.

Three tags answer "why is this account not working", and they are three different kinds of answer.

| Tag | Meaning | What clears it |
|---|---|---|
| Cooling, with a snowflake and the time remaining | A rate limit or usage cooldown, and routing is skipping the account | Time, or the clear control beside the tag |
| Signed out | The refresh token is dead: a standing exclusion with no timer | Signing that account in again, from the button beside the tag |
| Off, or Off until 14:00 | The operator parked the account | The power control on the row, or removing the account |

A signed-out account also raises an alert row on Dashboard (`/dashboard`), naming the provider and the account with the reason in words ("xAI (default) can no longer sign in: the provider refused its stored sign-in"), a crossed-out meter in the top bar and a one-off notice in the operator's main chat. No refresh, cache flush or tool revives a dead refresh token.

An Anthropic subscription on extra usage (paid credits once a window is full) is not out of usage while the credits can pay: the meter reads the `extra_usage` block the usage endpoint returns, the account is not benched at 100% and an active cooldown clears. The panels show one of three lines: amber with the amounts while credits are paying for a full window, quiet when credits are on and idle, and an error when the spend limit is reached, which the provider answers with `enforced_spend_limit_reached` and which benches the account like any other billing refusal.

One state wins the row. While an account is off the cooling tag and the red failure badge it earned before it stopped serving are both suppressed, because the operator's own intent outranks either as the answer; the badge returns when the account is switched back on, so nothing is hidden, only postponed. Test stays available, because re-checking a credential on an account you deliberately parked is a reasonable thing to do.

## Park, switch off or remove an account

- Park one account with `providers.setAccountDisabled`. The menu offers 1, 2, 8 and 24 hours plus "Until I turn it back on", which is the same call with the duration omitted; `providers.clearAccountDisabled` lifts it. The account stays connected and signed in, background refresh keeps maintaining it so it is not stale when wanted back, and that maintenance never turns it back on.
- Switch a whole provider off with `providers.setEnabled`, written to the provider row and attributed to `operator`.
- Remove a connection with the disconnect path, which deletes the provider row, the auth-profile binding and the provider-managed vault items together. If the vault is locked the cleanup is marked pending and the encrypted item is left unbound. Never hand-edit `auth-profiles.json` or the model config: that leaves the row and the vault inconsistent.

## Name an account and set the order

1. Open a card's detail panel and give the connection a short name. `providers.setAccountName` writes it as non-secret `metadata.displayName` on the credential, at most 64 characters (`runtime/src/canon/account-name.ts`), and it then identifies the account on cards, header chips and diagnostics. Sending `null` clears it, and a reconnect carries it forward, because a fresh credential would otherwise discard the only human-authored field in the store.
2. Drag a card to another provider's position to set provider order. That writes `providerOrder` into the routing table, and it decides whose flagship answers when no rule and no default chain apply.
3. Drag a provider's account cards among themselves to set failover order within that provider. That calls `providers.setAccountOrder`, the auth-profile order the failover engine reads; an empty order clears back to round-robin.

Confirm the toast names which of the two orders was saved, and that the order holds when you leave the page and return.

The accounts are drawn in two lists. **Routable**, on top, is the automatic order: Player One picks the first account that can serve, and the next when it fails. **Not routable**, below, is never picked by itself and never a failover, and still serves when chosen on purpose (a model pinned in a chat). Each row says what it serves and, in the lower list, what it is kept from. Dragging a row between the lists, or pressing its arrow that crosses them, calls `providers.setAccountPlace`, which only the operator's own connection may use to move an account up: the runtime refuses it from an agent's tool and from the runtime's own backend client, since a per-token key made routable bills whenever a subscription is at its limit. An agent moves an account down with the `providers` tool's `set_place`, and up only with the one-time grant the re-add notice's button puts in its chat (`providers.redeemPlaceGrant`). The providers have one order: the routing table's `providerOrder`, which also orders decisions endpoints; the provider row's own `position` is only the order it was added in.

Failover exhausts every usable account on a provider before the chain moves to the next model, and it never serves one account's traffic on another's credentials.

## Choose the default chain, the effort and the image model

- Admin > Agent Models (`/admin/models`) holds the default chain: the first entry answers and the rest are fallbacks. Edits save as you make them.
- Admin > Agent Models > Advanced Routing (`/admin/models/routing`) holds first-match rules, and Simulate (`/admin/models/simulate`) resolves a request without sending it, naming the rule and the model that would win.
- Admin > Agent Models > Effort (`/admin/models/effort`) sets the thinking default, globally and per model, across the installation. A level written on a chain entry (`provider/model[high]`, on the Default tab, a rule or an agent's own chain) sits above those defaults and follows its entry through fallback; an explicit setting in a chat still wins over everything. The Simulate tab proves the level per entry.
- Admin > Agent Models > Web Search (`/admin/models/web-search`) sets the model agents search the web with, one per search provider that runs a model.
- Admin > Image Models sets two models, both separate from the agent chain: Generation (`/admin/images`), the model that creates images, and Vision (`/admin/images/vision`), the model that describes images agents are sent.
- Admin > Embedding Models (`/admin/embedding-models`), Voice Models (`/admin/voice`) and Decision Models (`/admin/decision-models`) set the installation's embedding, voice and decision models.

The precedence between all of these is on [Models, providers and routing](../subsystems/models.md).

### Memory search connections

Memory search's embeddings take a provider's key and endpoint from its connection and from nothing else. `runtime/src/memory/embeddings-on-connection.ts` is the one place memory calls the seam, and each adapter takes the connection it is given (`{ apiKey, baseUrl }`) and resolves nothing itself. The providers are one ordered table, `MEMORY_EMBEDDING_ADAPTERS` in `runtime/src/memory/embedding-catalogue.ts`: OpenAI, Google (memory's id is `gemini`), Voyage, Mistral and Perplexity, held by a test to the catalogue's providers that have an `embedding` block. "Auto" takes the first whose connection can serve, and a new provider goes after the existing ones, because that order decides which embedding model an installation is on and a change of model embeds everything again. Gemini sends one key in the `x-goog-api-key` header, with no environment list and no rotation.

Ollama and `local` need no connection (an Ollama host is `models.providers.ollama.baseUrl`). A custom provider connection named as `memorySearch.provider` embeds on OpenAI's wire with `memorySearch.model`. A built-in provider with no embedding block, such as Anthropic or Player One Provider, is refused as `does-not-embed` before the seam is asked, so the platform's managed key is never sent memory text. With no usable provider the answer is a value, `EmbeddingUnavailable` (`no-provider`, `does-not-embed`, or a seam reason), carried into the manager's status, the `doctor.memory.status` probe and the `memory_search` result (`embeddingUnavailable` and a warning). Memory search then matches by text, and Admin > Embedding Models says why, with a link to Providers.

### Decision model connections

The judge (`runtime/src/judge/`) takes its connected check, its account, its key and its endpoint from the seam, so a key that is only in the environment makes no decision provider usable. A decision provider's wire is data in its catalogue file: `judgementApi` is one of `typesafe-decisions`, `openai-decisions` and `google-decisions` (`JUDGEMENT_APIS` in `runtime/src/catalog/catalogue-format.ts`), and `judge/wires.ts` holds one factory for each in `JUDGEMENT_WIRES`, so a provider on a wire the judge already speaks is added with catalogue rows alone and the judge keeps no provider list. `judgementPath` says where the endpoint is when the wire does not put it there, as a URL reference against the connection's base (a leading `/` replaces the base's path; the characters allowed are checked twice, and a result whose origin is not the base's is refused, so the key goes only to the host the connection names). A decision row's `judgementLimits` (`maxQuestionInputTokens`, `maxRequestInputTokens`) give its request budget, which the judge plans against (`budgetFromLimits`), and a row without them takes the tightest known. A catalogue that names a provider with decision rows and no wire is refused, and the first runtime that reads `judgementApi` is 4.0.25, so a new decision provider that only the wire makes callable gates its rows to that runtime.

Redirects are followed for the same origin only. `fetchDecisions` (`judge/decisions-fetch.ts`) posts with `redirect: "manual"`, re-sends the same request on a same-origin 301, 302, 303, 307 or 308 (at most five hops), and otherwise throws `bad_response` naming the other origin, so the chain moves on and the key is never sent to the new host; fetch's own handling drops `Authorization` across origins but not Google's `x-goog-api-key`. An operator's own decisions endpoint (the `providers` tool with `apiType: "decisions"`) names its wire (`judgementApi`, `openai-decisions` when absent) and its place among the fallbacks (`judgementFallbackRank`, a whole number from 1; unranked is 0). The chain is the native lead, then the fallbacks by rank, with an operator's endpoint ahead of a catalogue fallback of the same rank.

### Testing a decision or embedding model

Each model card on Admin > Decision Models and Admin > Embedding Models has a Test button under it that makes one real, tiny call through the part's own path. `judge.probe` (`runtime/src/judge/probe.ts`) asks the pinned model one yes-or-no question about a fixed sentence, and `embedding.probe` (`runtime/src/memory/embedding-probe.ts`) embeds the text "ping" with the provider and model pinned and no fallback. Both are `operator.write` because a billed request is not a read, make one attempt with a 15 second deadline, have no rate limit of their own (the button is disabled while its own test runs), and never fall to another model, since a test of one model that quietly answered from a second proves nothing.

The result is for a browser: the key the connection gave is struck out of every message, the secret patterns after it are redacted, every URL loses its query and fragment, and a message stops at 300 characters (`runtime/src/logging/safe-failure-message.ts`, shared by both). A provider the seam refuses comes back as `ok: false` with its reason and nothing is sent, and the card greys out its button with that reason. A passing card shows the model that served, the time and what it said or the vector's dimensions; a refused key reads "The key was refused" with the provider's message, and the raw failure kind is in the line's tooltip. The result row is the Providers page's Test, reused (`ModelTestLine`, and the call in `ui/src/components/settings/model-lists/model-test.ts`). `embedding.probe` accepts a model id of letters, digits, dots, dashes, colons and slashes with no `..` segment, because Gemini's client puts the model in the request path. A bad Google key answers HTTP 400, so it reads as a failed test with Google's own words and not as a refused key: the kind is read from the status, never from the English of a message.

### Web search connections

Web search runs on a provider's connection, the same one chat uses, made once on the Providers page. Each search provider names the provider it runs on (`connection` on the search provider, `runtime/src/plugins/types.ts`), and `runtime/src/web-search/connection.ts` hands it that connection's key and endpoint through the provider access seam. A key in the environment or the config file is never used to search.

| `tools.web.search.provider` | Runs on the connection of |
|---|---|
| `brave` | Brave Search (`brave`) |
| `gemini` | Google (`google`) |
| `kimi` | Kimi (`moonshot`), on the connection's own endpoint, so a China account searches on `api.moonshot.cn` |
| `perplexity` | Perplexity (`perplexity`), through the Perplexity Search API |
| `openrouter` | OpenRouter (`openrouter`), Perplexity Sonar through OpenRouter |
| `firecrawl` | Firecrawl (`firecrawl`) |
| `exa` | Exa (`exa`) |
| `tavily` | Tavily (`tavily`) |
| `duckduckgo` | Nothing: it needs no connection |

Brave, Exa, Tavily and Firecrawl are connected on the Providers page like any other provider. Tavily's own tools (`tavily_search`, `tavily_extract`), Firecrawl's (`firecrawl_search`, `firecrawl_scrape`) and web fetch's Firecrawl step run on those connections too. Grok's search (`xai`) is switched off.

With `tools.web.search.provider` unset or `"auto"`, the search takes the first provider in auto-detect order whose connection can serve, else DuckDuckGo, whose answer then says that no search provider is connected. A chosen provider that is not connected answers `provider_not_connected` with a sentence telling the operator to connect it on the Providers page; it never switches to another provider. `models.purposes` reports each search provider as usable, not-connected, switched-off, unavailable or needs-api-key. `1p configure --section web` and onboarding choose the provider and, when it is not connected, say to connect it on the Providers page. The Web Search tab lists only the search providers that run a model.

### Images and transcription connections

Image generation, audio transcription and video description run on the provider's connection too, through the same seam (`runtime/src/agents/providers/provider-access.ts`): the runtime resolves the connection before it calls an image adapter (`runtime/src/image-generation/runtime.ts`) or a transcriber (`runtime/src/media-understanding/provider-connection.ts`), and the call goes to the connection's endpoint. No key in the environment (`FAL_KEY`, `DEEPGRAM_API_KEY`), no inline config key and no configured endpoint is used: `tools.media.*.baseUrl` and `.headers` and `models.providers.*.imageBaseUrl` were retired and are removed on load. A provider whose connection cannot serve is skipped with the seam's reason, and `image_generate` and a voice note say which provider to connect. Deepgram and Groq connect on the Providers page with their own cards, and Deepgram's asks for its region (Global, EU, Australia or India, one key for all), whose endpoint transcription then uses; `GROQ_API_KEY` stays Player One Provider's platform key and is never an operator's Groq account. "Auto" walks the catalogue's providers for each job in catalogue order (`runtime/src/media-understanding/defaults.ts`). Image description runs on a chat model, so it follows chat, and ChatGPT's Codex images run on the ChatGPT sign-in.

An image adapter says what its calls are authorised with (`ImageGenerationProvider.auth`, `runtime/src/image-generation/types.ts`): `connection` by default, `sign-in` for ChatGPT's Codex images, which the seam never hands out, and `none` for the test harness. For a `connection` adapter the runtime resolves the connection (`resolveAdapterConnection`) and passes `request.connection = { apiKey, baseUrl }`, and an adapter builds its URL with `imageConnection(req, <its default>)` (`runtime/src/image-generation/connection.ts`, exported through `plugin-sdk/image-generation-core`): the connection's endpoint, else the adapter's own default. "Connected", for the plan, the `image_generate` list and the model auto picks, is the seam's status (`isImageGenerationProviderConnected`), so an environment key or an inline config key no longer counts. A built-in provider whose catalogue file has no chat or image rows (Voyage, Deepgram, Brave, Exa, Tavily, Firecrawl) is never a custom image connection, so `image_generate` with `action=list` never sends their keys to a `/models` probe.

Deepgram's card offers four regions, each its own endpoint with the same key from the same console: Global (`https://api.deepgram.com/v1`, the default), EU (`api.eu.deepgram.com`), Australia (`api.au.deepgram.com`) and India (`api.in.deepgram.com`). Deepgram's regional endpoints keep the audio in the region. The chosen region is stored as the connection's endpoint and handed to the transcriber with the key (`resolveMediaConnection`), the four hosts count as Deepgram's own (`DEEPGRAM_AUDIO_BASE_URLS` in `runtime/extensions/deepgram/audio.ts`, pinned equal to the card's list by `known-providers.test.ts`), and an agent's `providers` tool takes the region by its label (`region: "EU"`). Deepgram does not serve Whisper models regionally, and it is not a live-call provider. An operator who had reached Deepgram's EU address through the retired `tools.media.audio.baseUrl` chooses EU on the card instead.

Transcription and video description take one key per call (`resolveMediaConnection`, in `provider-connection.ts`); the environment key lists and their rotation are deleted. A provider whose connection cannot serve is a skip (`MediaUnderstandingSkipError("no-connection", <sentence>, <seam reason>)`), so the next entry runs. An entry's `profile` still pins its account, and the seam is asked to prefer it (`preferredProfile`); when it chooses another (the pinned one is switched off, cooling down or a sign-in) the entry is skipped with "The account this entry names cannot serve now" and never served by a sibling account billed in its place. A call reaches a private network only on an endpoint of the connection's own (`allowsPrivateNetwork`, exported through `plugin-sdk/media-understanding`). Auto is `catalogueMediaProviders` (the providers whose file names a transcription or audio description model, an image description model or a video description model) filtered to the adapter table by `autoMediaProviders`, and `defaults.test.ts` fails when a catalogue provider that names a model for a job has no adapter. Image description is not on the seam: it runs on a chat model through chat's dispatch. The recording chain for voice notes goes on to the next provider when one fails on its account and stops on a fault of the clip itself, as [Voice](../subsystems/voice.md) describes.

### Voice connections

Voice keeps no key of its own (one provider connection, phase 6). A live call, `audio_say`, spoken replies, Talk and the telephony plugin take ElevenLabs' or OpenAI's key and endpoint from the provider's connection through the same seam (`runtime/src/voice/connection.ts`); ElevenLabs connects on its own card, and OpenAI's connection for chat serves voice too, provided it holds an API-key account (a ChatGPT sign-in answers "needs an API key"). A voice provider whose connection has an endpoint of its own, other than its public address (a gateway or a proxy, compared without a trailing `/v1` or slash), takes no live call, because the voice service builds its socket addresses to the public host and the connection's key is for its own endpoint; spoken replies and `audio_say` still use it. `liveCallEndpointRefusal(provider, baseUrl)` in `voice/connection.ts` is the one rule, read by the call and by `voice.connections`, which answers `liveCalls: false` with a sentence the Voice pages show before a call ("No live calls on <provider>"), so the sentence a page shows is the one a refused call gives. Fast voice cannot be turned on while OpenAI's connection takes no live call. The voice key store that `voice_setup` kept, the speech settings' own keys and endpoints (`messages.tts.*`, Discord's `voice.tts`, `talk.*`, the telephony plugin's three keys) and `ELEVENLABS_API_KEY`, `XI_API_KEY` and `OPENAI_TTS_BASE_URL` are no longer read; the retired settings are removed on load (`runtime/src/config/retired-voice-keys.ts`). The voice service gets each call's keys over its tunnel and reads none from its own environment.

### Thinking replay

Claude's thinking blocks are stripped from every request on the built-in Claude routes, `anthropic`, `anthropic-vertex`, `amazon-bedrock` and `github-copilot`, and that is the default on every installation. `models.thinkingReplayByProvider` in the config file (`1p.json` on a fresh install) sends them back for the providers it names, for example `{ "anthropic": true }`; unset, or `false`, keeps the strip (v0.3.274). Claude reached through any other provider id on the Anthropic Messages API, a custom or proxy provider included, has its blocks sent back already. Either way, every adaptive-thinking request to a model that binds its thinking to the conversation asks Anthropic to drop a thinking block whose earlier conversation changed rather than fail (`PLAYER_ONE_THINKING_BINDING_MISMATCH=error` makes it fail, for tests). A `models.*` change is a hot reload and the setting is read on every turn, so it applies from the next turn, with no restart or deploy. Watch the cache hit rate and cost before leaving it on (#888).

## Watch what it costs

Admin > Usage (`/admin/usage`) shows spend over rolling Today, 7, 30 and 90 day windows with per-model and per-agent breakdowns, and its API calls tab (`/admin/usage/calls`) lists one row per call made through the LLM endpoints. Only a successful call is billed into spend, so failed attempts stay inspectable without inflating the total.

To ask an installation what it can actually dispatch, without spending an agent turn or touching a session, use the OpenAI-compatible pass-through at `/proxy/openai/v1/models`. It needs an API key carrying the `completions` scope, models are addressed `provider/model`, and it is switchable in configuration (`protocolProxyEnabled`, on when absent). It records no usage, so never measure spend with it.

## Add a provider the runtime does not know

This is development work rather than configuration. The procedure lives in the `provider-onboarding` dev-skill, with the per-model rules in `models-runbook`. In outline:

1. Rescan the provider's own model and pricing pages before writing a row. The existing rows and your training data are both presumed stale.
2. Add the provider's file under `runtime/src/catalog/models/` and list it in `index.jsonc`. It carries the provider's `links` and `account` block; `billing`, which agrees with the account block; `speedSource`, where its speeds come from; and rows with a complete `cost` in USD per million tokens, `contextWindow` as served on that surface, capability grades, `grades` with the row's `family`, an honest `effort` spec and exactly one `recommended: true` row. Raise the revision and relock, as the runbook says.
3. Register dispatch in `runtime/src/catalog/register-curated-providers.ts`, with a credential gate in `runtime/src/agents/pi-model-discovery.ts` so an id from an unconnected provider cannot resolve and then fail auth.
4. Add the connection facts to `known-providers.ts`.
5. Add an extension under `runtime/extensions/<id>/` whose `model-definitions.ts` derives from `player-one/plugin-sdk/curated-models` instead of declaring rows, and whose `1p.plugin.json` declares `providers`, `providerAuthEnvVars` and `providerAuthChoices`. List only variables that are the provider's own key in `providerAuthEnvVars`, because each one is sent as that key. A plugin that registers a web search provider names the provider whose connection it runs on, and lists no variables for it. Regenerate the generated manifests with the scripts in `runtime/scripts/`.
6. Add the setup card and the provider family entries in `ui/src/components/`, and the picker suppression hook in `runtime/extensions/player-one-models/index.ts`.
7. Keep a subscription surface and a per-token surface as separate providers, mirroring `openai` and `openai-codex`. A plan-billed surface carries a `cost` of zero on every row, unless its plan draws at published per-token rates, as Copilot's does.

Assert invariants in the catalogue suites rather than pinning ids elsewhere: `curated-models.effort`, `curated-models.tokenizer`, `curated-models.tool-use`, `curated-models.cache`, `curated-models.harness`, `register-curated-providers`, `removed-models` and `model-routing-check`, all under `runtime/src/catalog/`, plus `runtime/src/plugins/contracts/catalog.contract.test.ts`. Behavioural tests run on the fake provider, never on a real curated id, so a later prune cannot break them.

The provider is not finished when those pass, but when a live probe dispatches with a real key.

## Related

- [Models, providers and routing](../subsystems/models.md)
- [Vault](../subsystems/vault.md)
- [Configuration](../runtime/configuration.md)
- [Plugin SDK and extensions](../runtime/plugins-and-extensions.md)
- [Health and troubleshooting](health.md)
- [Environment variables](../reference/environment.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
- [Anatomy of a tenant installation](../architecture/tenant-instance.md)
- [Connect your AI accounts](https://docs.1p.dev/guides/connect-providers/), the customer guide this explains
- [Models and providers](https://docs.1p.dev/parts/models/), the customer page for the concept

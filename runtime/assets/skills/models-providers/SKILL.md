---
name: models-providers
description: "How Arc chooses a model, an account or a route, and how to see and steer it: the order that decides chat, a scheduled job, a helper job, each other kind (decisions, web search, images, vision, PDFs, transcription, speech, live calls, embeddings) and a voice, what overrides what, and why it used a model (whoami, routing simulate, the chat's model chip). Covers Auto pick and routes, the catalogue with power, cost and speed grades, switching this session's model or effort, which model, plan and account you are on, what an account is used for and how each use bills, Needs your OK and the operator's card for a use that bills (providers use_for), connecting an OpenAI-compatible or Ollama provider by API key (OpenRouter, Groq, xAI), instance defaults and cheap and fast picks, reordering the Speech or Live calls lists, blocking or ignoring a model, when a rate or weekly limit resets, testing an account, a provider's data terms, and calling this instance's models from an external app. Applies to which-models, why-did-it-use-X, switch-to-Opus, add-a-provider and is-it-pay-per-use questions. Spend analysis is model-usage; a broken provider is heal-models-providers."
tier: core
tags: [models, providers, routing, routes, auto-pick, auto, precedence, thinking, effort, level, proxy, anthropic, openai-proxy, allow, set-default, place, why, chip, map, catalogue, switch, model, account, plan, search, transcription, judgement, decisions, embeddings, voice, cooldown, limits, consent, needs-ok, unignore, gpt, grok]
metadata:
  player-one:
    tools: [models, providers, routing, whoami]
    emoji: "\U0001F9ED"
    always: false
disable-model-invocation: true
---

# Models and providers

How this instance chooses what it runs on, and the calls that read and steer it. Load only the tool the task needs with `tools_load`: `whoami` for what this run is on, `models` for the catalogue, the kinds' lists and a switch, `providers` for accounts, `routing` for routes and `simulate`, `providers_info` for each provider's sign-in, and `voice` for everything about voice (the `voice-router` skill). Each tool's description holds its parameters; this skill holds how the parts decide together.

## How a choice is made

Each use asks in its own order, first to last; the first that answers decides.

| Use | What decides, first to last | What to know |
| --- | --- | --- |
| A chat (the web app, a messaging channel, a worker, a teammate) | A model the caller names for one run; the chat's pin (the operator's picker, an agent's `models(action=switch)`, a starter's model, Auto's choice); an activation; the chat's own route (`routing(action=set_chat)`); the first rule that matches, top to bottom; a pick by need (`cheap`, `fast`) for a job that asks; the role for the run's declared kind of work (`coding`, `reasoning`) when no rule names it; the Default order; the first provider's first model | A route that targets live voice beats the pin for voice turns only. On a messaging channel, a model set for the channel comes after the pin and before the rules. An agent's own models (its Models tab) are one rule in that list, so a rule above it that matches the run (a coding rule, a surface or channel rule) serves first. Fallbacks follow the route's own order |
| A scheduled job that runs on its own | Its own pin: the job's model, the Gmail hook's for that hook's runs, or a pin on the job's own session. With none, for a job aimed at a chat, the chat's pin, the operator's own pick for that chat. Otherwise the route asked as the job: a rule for scheduled jobs (`scope=cron`), then its agent's own models, then the Default order | Its fallbacks come from the same route, its first model leading them when a pin chose. A chat's own route does not decide a job. `subagents.model` no longer does either. A job never asks Auto: an Auto pick gives it its listed models. Its decision line says which decided: `by=job-pin`, `by=chat-pin` or `by=route`. A rule for job workers (`task=job`) is for the workers of a multi-agent job, not a scheduled one |
| A worker, a sub-agent, a teammate | A model the starter names; else, started with `auto: true`, the first rule of the operator's that matches it, and Auto only where none does; else the route for its agent and its declared kind of work | An agent's Auto start never overrides the operator's rule (product ruling, 2026-11-16): a rule that is itself an Auto pick chooses among its own models |
| A helper job (a chat title, Fold's summaries, search ranking, a slug, a side question) | A rule on its scope; else its built-in default: the cheap or fast pick, or for some the first decision model, which they pin | A helper that pins a decision model stops at it when it fails, where a decision call would try the next row. Compaction runs on the chat's own model. `routing(action=get)` lists the built-in ones as `defaultRules` |
| Each other kind | A model or provider the call names; else the kind's list, in order; else what the kind is bound to | Only rows used automatically are tried by themselves. The kinds, their pages and their names: [Every kind](#every-kind) |
| A voice | One voice resolver answers every voice path, after the gates (a provider turned off for the use, a call with no voice service): the request (a provider the call or a directive names), then the agent's own voice (and its Call mode, for a call), then the list. Spoken replies, `audio_say` and narration: the Speech list. A chained call: listening from the agent's own "listens with", else Listening on calls; speaking from the agent's own voice, else Speech on the first row that can serve a call; fixed when the call starts, and a reconnect stays on its call's choices. A realtime call: the provider the agent's Realtime with names, else its own voice's provider when the Realtime list has a row there, else the Realtime list. Transcription: voice notes, recordings and attachments in chats take the Transcription list; Discord voice and the mention check on group voice notes run a transcriber the config names or one installed on the host first | `models(action=voice, agent)` answers it per agent, every function in `answers` with each step's `decidedBy`, whether it is `fixed` or fails over and the rows it passed by; the gateway logs the same answer (`evt=voice-call-route`, in its file log, `/tmp/player-one/player-one-<date>.log`, not the journal). The agent's own voice and its call mode read no list (below). Spoken replies speak with the agent's own voice and model on its provider, as its calls do, else the Speech row's model pick, else the speech settings |
| The account under a model | The provider's accounts used automatically for the kind, in their order, cooling ones last | A chat that named an account stays on it. A pin moved to a subscription drops it (below) |

**The one rule.** Every row, a model on its account for one kind, is used automatically or only when picked, and the first line that applies decides it: off (its provider or account switched off, the model ignored, or turned off for that kind) serves nothing at all; a model the operator allowed is used automatically; its account kept out of the kind is only when picked; a model the operator blocked is only when picked; otherwise it follows its account. A model allowed on an account that bills and was never allowed for the kind waits instead: it reads **Needs your OK** and is only when picked (below). Routing, Auto and fallbacks never choose a row used only when picked; a choice on purpose still runs on it: a pin, the first model of a rule the operator wrote, a call that names it. A model's switch is the instance's for that kind, so switching it on an agent's Models tab holds for every agent. With nothing used automatically for chat, a chat reads **Select a model** and a job or a channel turn fails with a card naming the fix.

**Nothing that can bill runs without the operator's yes, for that use** (product ruling, 2026-11-16). The yes for a use is the account's place for the kind: the last step of adding it, the `use_for` card, or its Used for switch. A model's own "Use automatically" switch is not that yes when its account bills: such a model is never chosen by itself, for any kind (chat's router, fallbacks and Auto, decisions, web search, images, vision, PDFs, transcription, spoken replies, live calls, embeddings), and its row says Needs your OK (`needs-ok`, `notRoutable.needsOk` with `needsOkAccount`, the account the yes is for). Allowing a model now places its account too, so this is mostly stored state from before 4.0.34, such as a model allowed for images on a key never allowed for them. When the operator wants it used, call `use_for` for that account and kind and let them answer the card, or point them to Allow on the row, which asks once and switches the account on for the kind. Never call it a fault. A plan, an included account, a free provider and a local endpoint are not held. The operator's own picks still run: the model picker, a chat's chosen model, their pins, an agent's stored voice and its call mode. **An agent naming a row whose account bills is not their yes** (the coordinator's ruling, 2026-11-16): a `decide`, `image_generate`, `image`, `pdf` or `audio_say` call that names a model or provider whose account can bill and is not allowed for that kind, held (allowed, Needs your OK) or never allowed, a speech provider named in your reply's TTS directive, and your own pin of a held chat model are refused with the reason and the way on, which is `use_for` for that account and kind (or its row on the kind's page), never `ask_pin`. Say so to the operator rather than trying another way round. A vector index already built on an account held for Embeddings (chat meaning search) pauses searching by meaning with the same Needs your OK reason: keyword search keeps working and nothing is re-embedded, and allowing the account for Embeddings brings it back. The LanceDB memory plugin embeds with OpenAI only; it runs only on an OpenAI key allowed for Embeddings, and otherwise says Needs your OK and embeds nothing. `web_fetch`'s Firecrawl step (on by default) is Arc's own choice, not a pick: it runs only on a Firecrawl key allowed for Web search, and is skipped otherwise, the plain fetch standing. The gateway logs each held row once per boot (`evt=needs_ok_skipped`, reason "account not allowed for <kind>") with a summary (`evt=needs_ok_boot_check`).

What a place does not record today: an account with no stored place for a kind reads as used automatically, which is right for a plan and is also what a key written outside the Accounts page's add gets; and a new key saved under an existing account's label keeps the places that account had, by any path, an agent's `connect` included. When the operator asks why a key is used, read its Used for rows rather than assuming they chose it.

**The subscription step.** When a route names a model on an API key and a connected subscription serves the same model, the subscription's row goes ahead of the key's, when the rule lets the subscription serve chat by itself (never for a pick by need; `simulate` shows it in `rows`). A chat pinned to the key's row moves to the subscription the same way when the operator's provider order puts it first, and an account named on the pin is dropped; the chat's model chip then says **On your plan**. A pin moves only towards an account that cannot bill (every account of that provider in a plan, included or free), never onto a key or a plan that can cost extra. It never costs more, and it is not the row that was picked: say so when the operator asks why their key is not the one running.

**Cooling.** A rate or weekly limit met in chat, or in describing images, describing video or reading PDFs, cools that account for every kind until it resets, so a key at its limit in chat is passed over for decisions and search too. A limit met by a decision, a search, speech, a call, an embedding or making an image cools nothing, so the same first row is tried again on the next call. `providers(action=cooldowns)` lists each cooling account with its reason and the time it comes back; give that time in the operator's time zone.

**What a list does not decide.** An agent's own voice outranks Speech, for replies and calls, until `voice(action: "clear_voice")` clears it, and its own "listens with" outranks Listening on calls. A realtime call (its own call mode, or the installation's) runs on Realtime whatever Speech and Listening on calls say. Live calls' order decides no call now; its switches still do. A transcriber installed on the host, or one the config names, takes Discord voice and the mention check on group voice notes before the Transcription list (voice notes, recordings and attachments in chats follow the list), and phone lines transcribe with OpenAI. A built memory index keeps the model it was built on. A chat model that sees images reads them itself, and command-line describers in the config (`tools.media.*`) run before the Vision lists. `web_fetch`'s Firecrawl step and the `tavily_*` and `firecrawl_*` tools use their own keys whatever Web search says. A call of yours that names any other model or provider used only when picked for that kind (its account kept out but unable to bill, the model blocked; one image, one decision, one image or PDF description, one spoken line) goes through the same gate as a pin (product ruling, 2026-11-16): refused while the switch below is off; with it on, it goes ahead when the operator's recorded words name it, else it is refused with the way to ask, `models(action=ask_pin, model, kind, reason)`, whose yes covers one call within 30 minutes. Each refusal also says the operator can add the model to the kind's list, so it is used without asking next time: offer that when they say yes. The `tavily_*` and `firecrawl_*` tools are not behind this gate yet: they use their own keys. When the operator moved a row and nothing changed, one of these is usually why: say which.

## Auto

**Auto pick** has a decision model read a chat's first message and choose its model and effort, once per chat. It needs a decision model used automatically for Decisions (`models(action=list, kind="judgement")` has a `routable` row) and a chat model used automatically: with no decision model Auto is not offered, and with no chat model used automatically it does not start. It only ever picks a model Arc may use by itself. It comes two ways: the operator chooses **Auto** in a new chat's model picker, a pick for that chat alone, or a route is set to Auto pick (`routing` with `auto: true` on `set_default`, `set_agent` or `set_rule`, `models` to narrow it). Agents start a worker or a teammate on Auto with `auto: true`.

Auto takes the operator's routes first, in this order:

1. A run that declares its kind of work (a worker spawned for coding) and matches the operator's route for it is served by that route, and no decision model is asked.
2. Otherwise the one decision call also asks which of the operator's routes for kinds of work the request is, or none. Auto can match coding, research (`reasoning`), translation and images (`vision`).
3. A route it names that has a model to serve takes the chat.
4. Only when no route applies does Auto choose by itself, and pins its choice as Auto's.

Choosing Auto in a chat's picker overrides the route the picker showed, such as an agent's own chain, for that chat alone. An agent's own Auto start is not that pick: a worker, a sub-agent or a teammate you start with `auto: true` is served by any rule of the operator's that matches it (its agent's own models included), and Auto chooses only where no rule matched. A rule that is itself an Auto pick is resolved in one step, among its own models, and is never asked the kind of work. A route that serves the run pins nothing.

**Where Auto runs.** A chat on a messaging channel asks Auto as a web chat does, on its first message, when its route is an Auto pick (a command such as `/status` asks nothing). A scheduled job never asks: with the Default order set to Auto pick it takes the listed models, or the routing below it when it lists none. When the decision call fails or takes more than five seconds, the chat keeps routing's model, is not asked again, and nothing in the chat says so (the gateway log's `evt=auto-route-decision` line has `via=none` and the reason).

**Helping an operator set up routing.** Suggest routes for the work they do most: a Coding rule, a Research rule, and for other work, such as writing, a route on the agent that does it. Suggest Auto pick for general chat, on the Default order, only when a decision model is used automatically. When none is, say Auto pick needs one, and offer to set it up: a connected decision provider (TypeSafe) whose Decisions use is off gets `providers(action=use_for, provider, kinds: ["judgement"])`, which raises its card when the use can bill; with none connected, offer to connect one ([Connecting a provider](#connecting-a-provider-for-the-operator)). `config-routing` has the rules and recipes for writing routes.

## Why did it use X?

Answer from what the runtime says, in this order, and stop when one answers:

1. **The chat's model chip** says what chose the model the chat shows: Your pick, Agent's pick, Auto (route: coding), Rule: and the rule's name, Agent's models, Default order, This chat's route, On your plan, or After a fallback (the chat's model failed for good and the run moved the chat to the model that answered; the tooltip names the one that failed); its tooltip says it as a sentence, "Arc chose X (route: coding)".
2. **`whoami`**: the model and account this run is on, how that account bills, whether routing skips the model, and `auto`, what Arc chose for this chat and by which route ("Arc chose openai/gpt-5.2 for this chat (route: coding)").
3. **`routing(action=simulate)` with the run's real context.** A web chat: `agentId`, `scope: "aa"` and `channel: "webchat"`. A channel chat: `agentId` and `channel` (`telegram`). A voice call: `agentId` and `surface: "voice"`. A job worker: `agentId`, `taskKind: "job"`, `jobId` and its `scope`. A scheduled job: `agentId` and `scope: "cron"`. Read `source`, `matchedRuleId`, the rows in order and `passedOver`, with the level that kept each row out. Simulate without the agent or the scope answers a different question: a rule on the surface or the work can serve the real run instead.
4. **Another kind:** `models(action=list, kind=<kind>)` gives the kind's list in order (`routable`), what is only when picked (`notRoutable`), each with how it bills and the level that decided its place, and `turnedOff`. A voice: `models(action=voice, agent)`.
5. **The account:** `providers(action=used_for, profileId)` says whether the account is used automatically for each kind, and why not (`held`: the last step of adding it is open; `why: needs_ok`: it can bill and has no recorded yes from the operator; `why: plan_covers`: a plan covers the kind; `placed_off`: placed only when picked). A use that is on carries `allowed`: who said yes (`operator`, or `upgrade` for a use already on when the record began), the day (`on`) and from where (`via`).
6. Then check [what a list does not decide](#how-a-choice-is-made), the subscription step and cooling.

## Every kind

| Kind | Page | Its name in the tools | On a failure |
| --- | --- | --- | --- |
| Chat | Agent Models (`/admin/models`) | `chat`, the `models` list's default; routes are `routing`'s | the route's next row |
| Decisions | Decision Models | `judgement` | the next row on an account, sign-in or passing failure; a model the call names does not fall back |
| Web search | Agent Models, Web Search tab | `web-search` (a provider) | the next provider, with a notice |
| Making images | Image Models, Generation | `image-generation` | the next row; a model the call names is the only one tried |
| Describing images | Image Models, Vision, Images | `image-description` | the next row |
| Describing video | Image Models, Vision, Video | `video-description` | the next row |
| Reading PDFs | Image Models, Vision, PDFs | `pdf-reading` | the same walk as describing images |
| Transcription | Voice Models, Transcription | `transcription` (`audio-description` lists the same models) | the next provider, on account failures only |
| Spoken replies | Voice Models, Speech | `spoken-replies` for the list and `reorder`; `speech` and `narration` for each provider's voice model in `models` `list` and `set` | the next row, with a notice; an agent's own voice goes unspoken and says so |
| Live calls | Voice Models, Calls | `live-voice` lists it and its switches (`block`, `allow`) still hold for every step of a call; its order decides no call, so `reorder` refuses it | none: a call reads the lists below |
| Listening on calls (a call's own list) | Voice Models, Transcription, Listening on calls | `call-listening` for the list, `reorder`, `allow` and `block`; `realtime-transcription` for each provider's pick, which leads its rows | fixed when the call starts; for a chained call whose agent has no "listens with" of its own; an account's Live calls use is its permission |
| Realtime (a call's own list) | Voice Models, Calls, Realtime | `realtime` for the list, `reorder`, `allow` and `block`; `realtime-voice` for each provider's pick, which leads its rows | fixed when the call starts; only for a call whose mode is realtime (the agent's `callMode`, else `agents.defaults.callMode`); an account's Live calls use is its permission |
| Embeddings | Embedding Models | `embedding` | a new index takes the next row; a built index stays on its model and fails with the reason |

`providers(action=use_for)` and `set_place` take the ids in the tools column (`judgement`, `spoken-replies`, `live-voice`, `embedding` and the rest); `models(action=set)` takes its settings (`speech`, `realtime-voice`, `cheap`, `fast` and the rest), listed in the tool. A model's place for each kind shows on that kind's page, and an account's on its Used for panel on Accounts.

A voice list's row (`speech`'s Speech list, `transcription`, `live-voice`) ends with `used for`: `spoken-replies`, `voice-notes`, `calls-listening`, `calls-speaking`, `realtime-calls`, what the row's provider or model serves, as the page's "Used for" line says it. So the free Microsoft voice is `spoken-replies` alone: calls and `audio_say` cannot use it. A model nothing can use from a list is not a row of it: ElevenLabs' Scribe v2 Realtime streams only, so it is no `transcription` row, and a call listens with it as ElevenLabs' `realtime-transcription` pick.

## What the operator asks for

| They ask | Call |
| --- | --- |
| "Use X for this work" (chat) | a route: `routing` `set_rule`, `set_agent` or `set_default`, then `simulate` with the real context. `config-routing` has the rules, and the billing order asks on a card |
| "Use X for decisions, images, search..." | `models(action=set, setting, model)` puts it first in the kind's list; a model used only when picked needs `models(action=allow)` |
| "Use this account for that" | `providers(action=use_for, profileId or provider, kinds, reason)` |
| "Stop using X" | `models(action=block, model, kind)` for one kind, `providers(action=set_place, place=not_routable, kind)` for an account, `models(action=ignore)` for every kind; each changes the whole instance and is the main agent's |
| "Switch this chat to X" | `models(action=switch, model)`, your own session only |
| "What does this cost me?" | the `bill:` flags of `models(action=list)`, `whoami`'s `billing`, the `billing` and `canBill` of `providers(action=used_for)` |
| "What is my key used for?" | `providers(action=used_for)`, never your own reading of the account |
| "When does our limit reset?" | `providers(action=cooldowns)` |
| "Does this account work?" | `providers(action=test, profileId)` (or `provider` for the account that would serve now): the same test as Test on the Accounts page, which can cost a fraction of a cent |
| "Which model for this work?" | `models(action=recommend, work)`, which switches nothing; `models(action=pick, need)` for what a cheap or fast job gets |
| "Which voice does it use, and why?" | `models(action=voice, agent)` |

## The catalogue

`models(action=list)` lists connected providers' models (any filter searches the whole catalogue), and `kind` lists another kind's models and list. Every row says how it bills, exactly as the pages do: `bill:plan` (In your plan), `bill:included` (Included), `bill:free` (Free), `bill:per-use` (Pay per use) or `bill:plan+extra` (Plan, can cost extra); only the last two add to a bill. A row used only when picked carries `not-routable:account` (its account is kept out of the kind) or `not-routable:blocked` (the operator blocked the model); `allowed` marks a model the operator allowed one by one where its account is kept out and cannot bill; `needs-ok` marks one allowed whose account bills and was never allowed for the kind; `off:` flags a row that serves nothing. A row with none of them follows its account. `format: "full"` rows carry `billing`, `place` and `decidedBy` (`off`, `allowed`, `account`, `blocked` or `nothing`) in words. Answer from those flags, never from your own reading of an account. Each curated chat model carries grades on one 0 to 10 scale: on this provider (power, cost, speed, relative cost) and of the model itself across providers (overall, reasoning, coding, agent); to choose a model for work yourself, read the model's own grade for that work beside its grades here.

A row used only when picked because the operator turned it off for a kind is more than blocked: `block` and `allow` answer that it is turned off and change nothing, and only the operator turns it back on, under Turned off on that page.

**Models outside routing.** Routing, Auto and fallbacks never choose a model used only when picked, and the operator's own picks always run. An agent chooses one only under the operator's switch "Agents can ask to use models outside routing", off by default: off, every agent is refused; on, the operator's recorded words let the change go ahead with a warning that it may bill per use: their message in this turn, the message of a scheduled job they made or saved themselves (in that job's run), and inside an arc they approved, the brief and directives your manager pinned to you. Anything else asks on a card (`models(action=ask_pin)` for a pin, `ask_pin` with `kind` for one call of another kind, `models(action=allow)` for a model used by itself for a kind), a job an agent made or changed and a file you pinned yourself included. A yes to a pin covers one pin, and a yes to a call one call of that kind, within 30 minutes. Only the operator turns the switch on; you may turn it off with `routing(action=agents_may_ask, on=false)`. `config-routing` has the whole rule.

`list`, `pick`, `voice`, `levels`, `effort_defaults`, `ask_pin` and `switch` are open to every agent. `ignore`, `unignore`, `block`, `reorder` and `set_effort_default` change the whole instance, so they are the main agent's alone; any other agent is refused by name and told to ask the operator or main. `set` changes the instance too: the main agent's applies, except a model that bills per use put first ahead of the kind's rows in the operator's plan, which asks on a card; any other agent's becomes the operator's approval card.

**Seeing this state and changing it are separate capabilities, and you must say which one you have.** You can read whether an account is on or off. You CANNOT switch one on or off: no action does it. Never promise to turn an account back on: the switch is the operator's, on the Accounts page, and reconnecting that account also turns it back on. A switched-off account with no end time is off until the operator turns it back on; with a time, it comes back by itself then. That is deliberate operator intent, not a fault: say "the work account is off" rather than reporting it as healthy or broken. Lifting a cooldown, for an account, is the `providers` tool's; `heal-models-providers` has the recipe. `providers(action=list)` includes `unavailableModels` and `discover` reports discovered models routing skips: routing signals, not a disconnection or a removal from the catalogue.

For "what can we run?": `providers_info` (or `models` list) for the provider picture, then `models` with `provider` or `search` for one provider's models.

## What an account is used for

Each account serves some kinds (Chat, Decisions, Web search, Making images, Describing images, Describing video, Reading PDFs, Transcription, Spoken replies, Live calls, Embeddings) and has a place for each: used automatically (Arc picks it by itself for that kind and fails over to it) or only when picked (it serves only a choice made on purpose, such as a pin or a call that names the model). The Accounts page shows this as the account's **Used for** panel, one row per kind with how that use bills and a switch.

- `providers(action=list)` carries each account's `usedFor` rows, and `providers(action=used_for, profileId=...)` (or `provider=...` for every account of it) gives them alone: `label` names the kind, `billing` says how it bills, `routable` whether it is used automatically, `canBill` whether it can add to a bill, and while `stepOpen` a `held` use is off until the operator confirms the last step of adding the account.
- **Using an account automatically for a kind: `providers(action=use_for, profileId or provider, kinds, reason)`.** This is how you finish an account's setup when the operator asks ("use TypeSafe for decisions"). A use that cannot bill (in a plan, included, free) is switched on at once. A use that can bill is never yours to switch on: the call raises a card in this chat that shows the account, the kinds, how it bills, a typical cost from the catalogue, what the account receives and the provider's terms and data pages, with Allow and Not now. Nothing changes until Allow, which writes exactly what the last step of adding the account writes; Not now changes nothing, and you are told the answer in the chat. Offer it straight after connecting a paying account the operator wants used, rather than sending them to the Accounts page, and never bypass it. `kinds` left out asks for what the last step proposes. `set_place place=routable` for one kind takes the same path.
- `providers(action=set_place, profileId, place=not_routable, kind)` moves an account DOWN for one kind (chat when `kind` is left out), which is yours to do; when it was the provider's last account on for that kind, the models allowed one by one from it are switched off too, and the answer names them. The grant the upgrade's notice about kept-out keys puts in the chat its button opens still moves those keys up for chat.
- A model allowed for a kind ("Use automatically" on its page, or the `model-allow` card) places its account for that kind too, so a kind's page and Accounts agree; one allowed before that, on an account that bills, says `needs-ok` instead of being used.
- **Data terms.** When you connect or switch on a paying or outside provider, tell the operator what it will receive (the card's "Your data" line says it per kind) and point them to the provider's own pages: the catalogue's `terms` and `dataUse` links (the card shows them), or its help pages. If you can fetch a page, quote only what it says, with the link. Never state a provider's terms as fact from memory; with no page known, say "check <provider>'s terms".
- A subscription, an included account and a free provider are used automatically for every kind they serve. An API key starts only when picked for a kind a plan already covers.
- **A use an account gained later waits for the yes.** When a key's provider starts serving a kind after the key's places were stored (a catalogue update, a new call voice), that use is off (its Used for row reads off) and nothing uses it by itself until the operator switches it on or answers `use_for`'s card. An account stored before Used for existed, with no places at all, keeps the old answer. The gateway counts them at boot (`evt=account_kinds_gained`).

## Connecting a provider for the operator

When the operator wants to add an OpenAI-compatible or Ollama provider, connect it with the **`providers`** tool (main/owner only). This is the ONLY path: **never** hand-write `models.providers` via `config-models` / `site_admin` to add a provider: that restarts the runtime and is exactly the path this replaces.

### First: the customer confirms the provider's own data terms

A model provider handles the customer's data under ITS terms, not Arc's. Before you connect any provider for someone (an API key, a subscription sign-in or a custom endpoint), say so and get a clear yes in the chat. Use this, with the provider's name in it:

> "[Provider] handles your data under its own terms, not Player One's. Everything we send it (messages, files, tool results) leaves your Player One and is processed by [Provider]. API accounts and subscription plans often have different data terms, and consumer plans may use your chats for training unless you turn that off in the provider's own settings. Have you checked how [Provider] uses your data, and are you happy with that?"

For a custom endpoint, say "whoever runs this endpoint" in place of the name.

For a decision model provider (TypeSafe), add: "As a decision model it is also sent the web pages your agents work on in the browser, so it can pick what to click or type into, check that an action worked and find the answer to a question, including pages you are signed in to." The Add provider screen says the same.

- **Ask once per provider AND per kind of account.** An API account and a subscription with the same company are separate confirmations. Once they have said yes for one in this conversation, do not ask again for that one.
- **Only a clear yes counts.** "Yes", "I have", "go ahead, I've checked" count. Silence, a change of subject, or "I haven't looked" do not: stop, do not connect, and offer to help them find the provider's data usage page and the data controls in their account.
- **Never state what a provider's terms ARE as fact.** They change, and they differ by plan. You may find the provider's own page, give the link and quote it. The decision is the customer's.
- The Add provider screen asks the same thing with a tick box and remembers the tick in that browser only. If the customer tells you they have already confirmed it there for this provider and kind of account, that is a yes.

**If they don't know the base URL, find it; don't make them hunt.** You carry the technical knowledge here (same rule as `provider-setup`). Almost every OpenAI-compatible service publishes a stable `/v1` base URL; pull it from what you know or a quick web search, then tell the operator the one you'll use. Common endpoints:

| Provider | Base URL |
|---|---|
| xAI (Grok) | `https://api.x.ai/v1` |
| OpenRouter | `https://openrouter.ai/api/v1` |
| Groq | a known provider: connect it with `provider: "groq"`, no base URL needed |
| Together | `https://api.together.xyz/v1` |
| Fireworks | `https://api.fireworks.ai/inference/v1` |
| DeepInfra | `https://api.deepinfra.com/v1/openai` |
| Mistral | `https://api.mistral.ai/v1` |
| Ollama (local) | `http://localhost:11434/v1` |

`localhost` in that last row is this instance. A model on the person's own computer (Ollama, LM Studio) has no address this instance can reach until a tunnel gives it one: `cloudflare-quick-tunnel`.

For anything not listed, web-search "`<provider>` OpenAI compatible base URL": that lookup is your job, not the operator's. Then ask them for just the API key, and **use it to test the connection**: the `discover` call below IS the test. Models back means the URL and key are good; nothing back means a wrong URL or key, so fix and retry rather than giving up.

The recipe:

1. Collect the key with a **secret** field in a `form` card (`ui_show`). The answer carries a native vault reference, not the raw key. Pass that reference straight to the trusted tool as `credentialRef`; never resolve it yourself.
2. `action: "discover"` with `name`, `baseUrl` (+ `credentialRef`, `apiType`), the same `name` you will connect with (discovery links the key to that name): fetches the endpoint's live model list. Writes nothing: show the operator what came back. If it returns NONE, that is an auth or URL problem (wrong key or base URL): fix it and retry. It is NOT a reason to fall back to config.
3. `action: "connect"` with `name`, `baseUrl`, `credentialRef` (+ `apiType`): saves the connection, stores the key in the encrypted vault, grants `provider:<id>` use-only access and leaves only a native vault reference in auth-profiles. A `status: ok` **is** success: the provider is connected. A new account you connect starts with every use that can bill off (held): the answer lists what is used automatically now and what is held. When the operator wants the held uses on, call `use_for` (above) and let them answer its card. A key connected under an existing account's label replaces that account's key and keeps its places, so tell the operator which uses the new key now serves.
4. Verify with the `models` catalogue or `providers(action=list)` (the store), not `providers_info`, which reads onboarding status and will not show a freshly connected custom provider, so it looks falsely "missing". The model list is discovered live and appears within a short refresh (`oc_flush_model_caches` to see it at once). The same native reference serves discovery and connect; neither action exposes or consumes it, and these trusted server-side actions open no agent broker session.

Only ever use a key the operator gave you here, or, when re-adding a provider after an update, the key they already stored in their Vault (`providers-readd`); never invent or look one up anywhere else. OAuth and subscription providers (Claude, ChatGPT and the rest) still sign in through the browser; this tool is for API-key endpoints. The one exception is GitHub Copilot's **Sign in with GitHub**, which the operator finishes on GitHub with a code, so you can start it for them: after their yes to the data terms (above), and only in their own chat, `providers(action=sign_in, provider: "github-copilot")` puts a card in this chat with GitHub's code and an Open GitHub button (with `profileId` to sign an account back in). You are given neither the code nor the link, and never write either yourself: the card is the one to follow. They open GitHub, enter the code, sign in to the GitHub account whose Copilot they want and approve Arc only if GitHub's page names Arc; that approval is theirs alone, and you never see a token, so never ask for one or for their password. Arc finishes by itself, and the card says as whom; `providers(action=sign_in_status, signInId)` reads a sign-in this chat started: waiting, done (with the GitHub login, the account and its uses held for their yes, which `use_for` asks), declined, expired or failed. Ask again after a while, not in a loop; a code lasts fifteen minutes.

Moved from the base prompt (nano-misc) on 2026-11-07.

- Adding/connecting an AI provider with a key the user gave you → collect it with a `secret` field in a `form` card and pass the answer's native vault reference to `providers action=connect`; the trusted tool validates and stores it server-side. Never resolve it, add it through ENV/config or restart the runtime for it.

A custom connection gives you that endpoint's **chat** models. **Image generation is adapter-bound**: a custom connection only does images if the service speaks the OpenAI Images API (then `image_generate` with `model: "<connection>/<model>"` works via a generic adapter); otherwise it is chat-only. Don't promise image generation for an arbitrary service; see the `image-generation` skill.

## Switching: the way we do it here

- Switch only when the operator asks, or when an instruction you are following names a model or effort for this work (a capability the task genuinely requires, such as vision the current model lacks, is that kind of instruction), and say what you changed. It is the operator's picker you are driving.
- You can only switch your own session. Other sessions belong to their owners.
- The switch pins your session exactly as an operator pinning it from the dashboard would, and it is strict: any model in this instance's catalogue can be named, and one that is not in it is refused BY NAME rather than substituted. It applies inside the running turn when it can (the result says `appliesNow`), so carry on with the task. `model: "default"` clears the pin, and the chat follows routing again. An unavailable model still falls back down the usual chain.
- **Switching is not the normal course.** Leave the routing alone unless the operator asked for a particular model or effort, or a skill, brief or `AGENTS.md` you are following names one for this work. Never switch because the task feels hard or a dearer model might do better; cost is the second reason to hold off, and a dearer model is the operator's call.
- Check `current.contextPct` (or `whoami`) before moving to a model with a smaller context window; the tool warns if the live prompt won't fit, and a forced compaction on the very next run is rarely what the operator wanted.
- Before writing a thinking level on a chain entry (`provider/model[level]`) or switching this session's level, read the levels the model accepts with `models(action=levels)`: a level outside them is clamped to the nearest.

## Ignoring a model

- The main agent's, and only on the operator's request. The change is instance-wide and affects every automatic route, which is why every other agent is refused it.
- Use the full `provider/model-id` shown by `models` when possible.
- Tell the operator that manual selection still works. Ignore changes routing eligibility, not catalogue visibility or provider connection. An active ignore shows on every choosing surface as a solid red "Ignored" label; the operator's own control for it is in the model's information panel.
- If routing is skipping a model because its ACCOUNTS are off, unignoring will not help: that is a different level, and only the operator can lift it on the Accounts page.
- Use Unignore to retry a model after an automatic quarantine. Read the model or routing status back before confirming the change.

## Calling Arc models from an external app

When a user asks how to call this instance's models from their own app or script, point their SDK at the base URL for the protocol it speaks:

- **OpenAI-compatible**: `<gateway-origin>/proxy/openai/v1`: `POST .../chat/completions`, `POST .../responses`, `GET .../models`. Model IDs are qualified `provider/model`.
- **Anthropic-compatible, Claude models**: `<gateway-origin>/proxy/anthropic`: `POST .../v1/messages`, `POST .../v1/messages/count_tokens`, `GET .../v1/models`. Model IDs are the plain Anthropic ones. The request body and its `anthropic-beta` / `anthropic-version` headers reach the provider unchanged, so thinking, prompt caching, tool schema fields and betas all work. This is the one to give Claude Code: `ANTHROPIC_BASE_URL=<gateway-origin>/proxy/anthropic` with `ANTHROPIC_AUTH_TOKEN=ek_...`.
- **Anthropic-compatible, any model**: `<gateway-origin>/proxy/anthropic-any`: the Anthropic wire in front of every family, with qualified `provider/model` IDs. Features the chosen family lacks are dropped and named in an `x-player-one-proxy-unsupported` response header; server-side tools, documents and remote image URLs are refused rather than dropped. No `count_tokens`: only Anthropic models can be counted exactly, so a client counts through the messages route instead.

The Anthropic base URLs stop before `/v1` because those clients append `/v1/messages` themselves; the OpenAI one includes it because those clients append `/chat/completions`. Copy the base URL from Admin > LLM Endpoints rather than assembling it.

Claude Code pointed at the any-model endpoint also needs a `behavesAs` mapping in its own settings, because it drives only model IDs its release describes and a qualified `provider/model` is not one:

```json
{ "modelPicker": { "options": [{ "model": "google/gemini-3-flash-preview", "behavesAs": "claude-sonnet-4-6" }] } }
```

The ID is still sent verbatim; `behavesAs` names a model that release knows and decides client-side handling only. Without it Claude Code warns, assumes a 200k context window for auto-compaction (`CLAUDE_CODE_MAX_CONTEXT_TOKENS` sets the real one) and switches to a prompt profile that puts instruction in a `system`-role message, which the Anthropic wire has no room for.

Arc's own coding harnesses do this for themselves: a harness agent's session is given these addresses with a key of its own, bound to its routing profile (`config-routing`), which its address names (`<base>/p/<profile>`); Arc picks the any-model endpoint and writes Claude Code's `behavesAs` and window for it when its profile's model is from another family. An `ek_` key cannot call an address that names a profile.

Auth is a tenant API key (prefix `ek_`) with the `completions` scope, sent as `Authorization: Bearer ek_...` or `x-api-key: ek_...`, and it opens all three. Keys are created and revoked in the web UI at `/admin/api-keys` (under Security), with optional expiry; the full key is shown once at creation. You can explain all of this and link the page, but creating or revoking keys is operator-only in the UI.

An endpoint serves the models in Arc's runtime catalogue the tenant holds a usable credential for, and the strict Anthropic one serves the Claude models among those. Anthropic takes any connected Anthropic account: an API key, a Claude subscription or a setup token all serve it, so a subscription-only tenant has a full strict endpoint. The ChatGPT subscription's own models (`openai-codex/...`) take a connected ChatGPT sign-in on the OpenAI-compatible and any-model endpoints, so a client such as Codex can use the tenant's ChatGPT plan with only an `ek_` key, within the endpoint's request rules. Other providers need a plain API key, because only those two adapters shape a subscription credential for the wire themselves. An empty strict endpoint means no Anthropic account is connected at all, and the 404 says so. Send model IDs exactly as `GET .../models` gives them.

With several accounts of one provider connected, a proxy call picks one by the operator's configured order, a benched or rate-limited account behind a healthy one. Only the Claude-models endpoint walks to the next account for the same model when one refuses; the translating endpoints fail that call instead. Nothing in the reply says which account or which kind served.

Pi owns the provider transport behind the OpenAI-compatible wire format, including Anthropic Messages, OpenAI Responses and Codex Responses. Provider errors are returned through the OpenAI-compatible response.

The older `/v1/chat/completions` route uses the same completion engine with runtime authentication, and has its own listing at `GET /v1/models` behind that same token. The two listings answer different questions: the scoped `/proxy/openai/v1/models` route reports what an `ek_` key may reach, while `/v1/models` reports what the direct surface admits, so do not treat one as a substitute for the other. The scoped `/proxy/openai/v1` route is the recommended external-app surface.

## Which skill owns what

| Task | Load |
|---|---|
| Writing or changing a route: rules, chains, effort on a route, the billing order, the outside-routing switch in full | `config-routing` |
| Account and plan detail behind the current model, subscription versus API-key economics | `who-am-i` |
| Model or provider looks WRONG: retired model still listed, "Unknown model", credential not taking effect, whole provider failing (outage check) | `heal-models-providers` |
| Edit `models.*` in `1p.json` (add a provider or model on disk) | `config-models` (via `config-safety`: this config section has caused crash-loops) |
| Set up a private CLIProxyAPI router beside the gateway or connect an existing one | `cliproxy-setup` |
| Where token spend goes: the heavy sessions and jobs, whether Fold, a schedule or the model is the cause, and cutting the bill | `model-usage` |
| Anything about voice: an agent's own voice, its call mode, the voice lists, why a voice was used | `voice-router` |

Pick the one that matches and load it with `skills_load`. Each owns its own rules; this skill does not repeat them.

---
name: models-providers
description: "Models and providers at runtime: list or search the catalogue with power, cost and speed grades, see which model, plan and account you are on, what an account is used for and how each use bills, switch this session's model or thinking effort, check connected providers and when an account's rate or weekly limit resets, connect an OpenAI-compatible or Ollama provider by API key (OpenRouter, Groq, xAI), set instance defaults (image, embedding, speech, voice, web search, cheap and fast picks), see what voice an agent uses and which level decided it, reorder the Speech or Live calls lists, ignore or block a model for routing, auto pick and routes, and call this instance's models from an external app through the OpenAI or Anthropic proxy. Also the one home for placing an account for kinds (providers use_for, which raises the operator's Allow card for a use that bills): connect a provider, use-X-for-decisions, why-isn't-X-used, is-it-pay-per-use, a provider's data terms, and testing an account. Applies to which-models, switch-to-Opus, add-a-provider, what-is-my-key-used-for or when-do-our-limits-reset questions. Spend analysis is model-usage; a broken provider is heal-models-providers."
tier: core
tags: [models, providers, routing, routes, auto-pick, auto, map, catalogue, switch, model, account, plan, search, transcription, judgement, unignore, gpt, grok]
metadata:
  player-one:
    tools: [models, providers]
    emoji: "\U0001F9ED"
    always: false
disable-model-invocation: true
---

# Models & providers — the runtime surface

Everything an agent needs to see and steer what this instance runs on. Attach
only the tool the task needs with `tools_load` -- `whoami` for "what model am
I on", `models` for the catalogue or a switch, `providers_info` for accounts
-- each is a fraction of the size of the whole `models-providers` set, and a
single tool loads in the same turn.

## The three tools

- **`models`** — the catalogue and the switch.
  - `action: "list"` (default): connected providers' models, grouped by
    provider and paged (`page`/`pageSize`). Compact one-line rows carry the
    essentials — id, name, context window, capability/billing flags, cost
    tier, default effort — with a legend in the reply; `format: "full"` returns
    complete per-model metadata (capability grades, accepted thinking levels,
    taglines, input modes), best combined with `provider` or `search`. Each
    curated chat model also carries grades, 0 to 10 on ONE scale, in two
    groups. On this provider: power (capability at its default effort), cost
    (its list price, each point about double; 0 is free, and a subscription
    row costs this instance nothing per token), speed (at its quickest
    setting) and relative cost (against the provider's other models, 0 its
    cheapest; on a plan, how fast it draws the quota), shown as `P C S rc`.
    The model itself, across every provider: overall, reasoning, coding and
    agent, and its reference speed on the maker's own API, shown as
    `ov re cd ag sp` with `ind` (independent results), `mkr` (the maker's own)
    or `mix`. `minPower`, `maxCost`, `minSpeed`, `maxRelativeCost`,
    `minOverall`, `minReasoning`, `minCoding` and `minAgent` filter on them,
    and `sortBy` orders by one, best first. To choose a model for a kind of
    work yourself, read the model's own grades (coding for code, agent for
    tool-using work) beside its grades on the provider. Narrow
    with `provider` (exact id, e.g. `anthropic`, `openai-codex`, `xai`) and/or
    `search` (substring across provider and model ids/names/taglines, e.g.
    `"opus"`, `"grok"`); any filter searches the full catalogue, including
    providers without credentials. `current` shows what THIS session is on,
    with its effort level and where that level came from (`thinkingLevelSource`:
    the session's own choice, the routing chain entry, or a default).
    Every row says how it bills and whether Player One may use it by itself,
    exactly as the pages list it, so answer from those and never from your own
    reading of the account. Compact rows carry `bill:plan` (In your plan),
    `bill:included` (Included), `bill:free` (Free), `bill:per-use` (Pay per
    use) or `bill:plan+extra` (Plan, can cost extra); only the last two add
    to a bill. A row used only when picked carries `not-routable:account`
    (its account is kept out of the kind) or `not-routable:blocked` (the
    operator blocked the model), and `allowed` marks a model the operator
    allowed one by one where its account is kept out and cannot bill.
    `needs-ok` marks a model the operator allowed whose account bills and was
    never allowed for that kind: it is only when picked until the operator
    says yes for the account (see "Nothing that can bill runs without the
    operator's yes" below). A row with none of them and no `off:` flag follows
    its account and is used automatically.
    `format: "full"` rows carry the same as `billing` in words, `place`
    (`routable`, used automatically, or `not_routable`, only when picked) and
    `decidedBy` (`off`, `allowed`, `account`, `blocked` or `nothing`), with
    `decided` in words.
  - `action: "list", kind: ...`: the models for another job instead of chat,
    as the admin model pages list them: `image-generation`,
    `image-description`, `audio-description`, `transcription`,
    `realtime-transcription`, `speech`, `narration`, `realtime-voice`,
    `embedding`, `web-search` or `judgement`. Per provider: usable or why not,
    the catalogue's default, what this instance uses now, and where that is
    set. Each row has its price, and chat-model rows their grades. Voice rows
    list their voices with the gender and accent the provider states, and
    `gender` and `accent` filter on them. A kind with a list on its page also
    gives that list: `routable` (used automatically, in order) and
    `notRoutable` (only when picked), each row with how it bills and the level
    that decided its place, and `turnedOff`: the models the operator turned
    off for that use on its page. They serve nothing there, by themselves or
    named, and only the operator turns one back on, under Turned off on that
    page; a call of yours that names one is refused saying so. `kind: "live-voice"` lists the Live calls order (Admin > Voice Models), whose rows are voice providers: the models a call listens and speaks with are each provider's `realtime-transcription` and `speech` picks. A voice list's row (`speech`'s Speech list, `transcription`, `live-voice`) ends with `used for`: `spoken-replies`, `voice-notes`, `calls-listening`, `calls-speaking`, `fast-voice`, what the row's provider or model serves, as the page's "Used for" line says it. So the free Microsoft voice is `spoken-replies` alone: calls and `audio_say` cannot use it. A model nothing can use from a list is not a row of it: ElevenLabs' Scribe v2 Realtime streams only, so it is no `transcription` row, and a call listens with it as ElevenLabs' `realtime-transcription` pick.
  - `action: "voice", agent: "<agent id>"` (you when left out): what that agent's voice uses and why, as the runtime would choose it now: `transcription` (voice notes and recordings: the Transcription list's first row that can serve), `speech` (spoken replies and `audio_say`) and `call` (`listensWith`, `speaksWith` with its voice, and `fastVoice` when Fast voice runs the call), each with `decidedBy`: `agent` (its own voice, which outranks every list), `list`, `fast-voice` or `config`. Answer "why did it speak with that voice" or "why did moving Microsoft first change nothing" from it: calls never read Speech, and an agent's own voice outranks both lists until `voice_setup(action: "follow_lists")` clears it.
  - `action: "reorder", kind: "spoken-replies" | "live-voice", order: [...]`: reorders Speech or Live calls as a drag on the page does: the row keys named go first, in that order, and the other rows used automatically keep theirs after them. A row below the line stays there (moving one up can bill, so it is the operator's), and the reply says when the new first row can add to a bill, which you tell the operator.
  - `action: "pick", need: "cheap" | "fast" | "default"`: what a background job
    asking for that need gets on this instance, the router's own answer. Each
    model comes with its effort and a line saying why it is there. `cheap` is
    as low as cost goes while still doing text work and categorisation;
    `fast` is very quick with OK quality. Fold's summaries and chat titles ask
    for `cheap`.
  - `action: "recommend", work: "..."`: when the operator asks you to find a
    model for some work. With a decision model connected, its choice from the
    eligible models (each listed once whatever accounts serve it), the
    accounts and the routing, with an effort and the top options'
    probabilities. With none, a chat model answers the same question in a
    call of its own (the model the routing page's "Model recommendations"
    rule names, else the fast pick), and the answer says so. It switches
    nothing: say what you recommend and why, and switch only when asked.
  - `action: "set", setting: ..., model: "provider/model-id"`: changes one of
    the instance's model defaults, the settings the admin model pages write.
    For image-generation, image-description, video-description,
    transcription, web-search (a provider), judgement and embedding it puts
    the model first in that kind's list on its page; speech, narration,
    realtime-transcription and realtime-voice are the voice models; cheap and
    fast are `agents.defaults.modelPicks`, with an optional `effort`. The
    model is resolved through the catalogue first (a replaced id becomes its
    successor) and refused where this installation cannot use it, or where it
    is used only when picked for that kind: moving a row up is the operator's.
    As the main agent it applies at once, except a model that bills per use
    put first ahead of the kind's rows in the operator's plan, which asks the
    operator on a card even for main. Any other agent's set needs a `reason`,
    raises an approval card for the operator in its chat, and changes nothing
    until they approve; you are told the answer.
    Your own voice stays with `voice_setup`, and your own model with `switch`.
  - `action: "switch", model: "provider/model-id"` (or a bare id from the list,
    or `"default"` to clear the override): switches THIS session — the same
    validated path as the operator's model picker, so disallowed ids are
    refused, the UI updates live, and the change applies inside the running turn when it can (the result says `appliesNow`), so carry on with the task without asking to continue.
  - `action: "levels", model: "provider/model-id"` (or `models: [...]` for several):
    the thinking levels those models accept, each one's catalogue default and
    the instance's configured default, without the catalogue. The read to make
    before writing a level on a routing chain entry (`provider/model[level]`,
    the `config-routing` skill) or switching this session's level; a level
    outside the list is clamped to the nearest one, and `off` is listed only
    where reasoning can genuinely be switched off.
  - `action: "ignore", model: "provider/model-id"`: makes automatic routing skip that model instance-wide. `action: "unignore"` clears either a manual ignore or an automatic availability quarantine. Both leave the model available for explicit manual selection. Catalogue rows expose this as `route:ignored` / `route:quarantined` in compact format and `automaticRouting` in full format.
  - `action: "effort_defaults"` reads the instance-wide effort defaults; `action: "set_effort_default"` writes one, global or per model.

  - `action: "ask_pin", model: "provider/model-id", reason: "..."`: a model flagged `not-routable:blocked` (the operator switched it off for chat, under Also used automatically on Agent Models) or `not-routable:account` (its account is kept out of chat, on the Accounts page) is used only when picked. It still serves when chosen on purpose, but an agent that pins it for itself, or for what it starts (a switch, a spawn, a teammate, a job's model), needs the operator's switch "Agents can ask to use models outside routing" on. With it off you are refused and no card can ask. With it on, a `switch` the operator's recorded words name goes ahead with a billing warning (their message in this turn, a scheduled job they wrote, or inside an arc they approved your pinned brief), and so does a `teammate` start inside an arc they approved when your pinned brief names it; otherwise `ask_pin` puts a card in the chat and you are told the answer. A yes covers one pin within 30 minutes, and `switch` honours it; try the switch or the spawn again then. A single call that names a model, such as one image, needs no card.
  - `action: "block", model: "provider/model-id", kind: "..."` (chat when left out): switches one model off for a kind, so it is used only when picked from then on. Moving down never bills, so no card is needed, but it changes the whole instance and is the main agent's alone. A model the operator turned off for the kind is more than blocked: `block` and `allow` answer that it is turned off and change nothing.
  - `action: "allow", model: "provider/model-id", kind: "...", reason: "..."`: asks the operator to let Player One use one model by itself for a kind, although it may bill per use (card `model-allow`; a yes sets the model's "always" switch). It goes ahead at once, with a billing warning, when the operator's own message in this turn names it, and is refused while their switch is off. Lifting a block is the same act. The operator can also do it on the kind's page (Agent Models for chat), which asks once.

**Models outside routing.** Routing, Auto and fallbacks never choose a model used only when picked, and the operator's own picks always run. An agent chooses one only under the operator's switch "Agents can ask to use models outside routing", off by default: off, every agent is refused; on, the operator's recorded words let the change go ahead with a warning that it may bill per use: their message in this turn, the message of a scheduled job they made or saved themselves (in that job's run), and inside an arc they approved, the brief and directives your manager pinned to you. Anything else asks on a card, a job an agent made or changed and a file you pinned yourself included. Only the operator turns the switch on; you may turn it off with `routing(action=agents_may_ask, on=false)`. `config-routing` has the whole rule.


Every active agent has this tool, and `list`, `pick`, `voice`, `levels`, `effort_defaults` and `switch` are open to all of them. `ignore`, `unignore`, `block`, `reorder` and `set_effort_default` change the whole instance, so they are the main agent's alone — any other agent is refused by name and told to ask the operator or main. `set` changes the instance too: the main agent's applies, and any other agent's becomes the operator's approval card.
- **`whoami`** — current identity in full: live model + provider, context-window
  fullness, the signed-in subscription account behind it (email, plan, org), and
  how that account bills (`billing`, left out when the account is a guess among
  several).
- **`providers_info`** — every configured provider and the account behind each
  OAuth subscription (the same data the settings page shows, including whether
  the operator has switched an account off and until when).

**Does this account work?** The `providers` tool's `action: "test"` with the account's `profileId` (or `provider` alone, for the account that would serve now) runs the same test as Test on the Accounts page: a one-line chat with the provider's cheapest chat model, else the provider's own key check or cheapest call (a 1-result Brave search, Tavily's usage), else a check that its address answers. It answers which test ran and what it found, or the failure in the provider's own words; a chat or search test can cost a fraction of a cent.

**When does a limit reset?** The `providers` tool's `action: "cooldowns"` lists each account on a cooldown with its reason (a rate limit, a weekly limit) and the time it comes back; give that time in the operator's time zone.

The `providers` tool's `action: "list"` includes `unavailableModels`, and `action: "discover"` reports any discovered models already skipped by routing. `whoami` reports the automatic-routing status of the model serving the current run. These are routing signals, not provider disconnection or catalogue removal. The account rows also report a switched-off account: no end time means off until the operator turns it back on, a time means it comes back by itself then. That is deliberate operator intent, not a fault -- answer "the work account is off" truthfully rather than reporting it as healthy or as broken. For lifting a cooldown (per-account via the `providers` tool), the `heal-models-providers` skill has the recipe.

**Seeing this state and changing it are separate capabilities, and you must say which one you have.** You can read whether an account is on or off. You CANNOT switch one on or off: no action does it. Never promise to turn an account back on -- the switch is the operator's, on the Accounts page, and reconnecting that account also turns it back on. Ignoring and unignoring a model is the main agent's, on the operator's request: if you are not main, say so and hand it on rather than promising it.

The natural order when the operator asks "what can we run?": `providers_info`
(or `models` list) for the provider picture, then `models` with `provider`/
`search` to drill into one provider's models.

## What an account is used for

Each account serves some kinds (Chat, Decisions, Web search, Making images,
Describing images, Describing video, Reading PDFs, Transcription, Spoken
replies, Live calls, Embeddings) and has a place for each: used
automatically (Player One picks it by itself for that kind and fails over to
it) or only when picked (it serves only a choice made on purpose, such as a
pin or a call that names the model). The Accounts page shows this as the
account's **Used for** panel, one row per kind with how that use bills and a
switch.

- `providers(action=list)` carries each account's `usedFor` rows, and
  `providers(action=used_for, profileId=...)` (or `provider=...` for every
  account of it) gives them alone. Answer "what is my OpenAI key used for?"
  from those rows, never from your own reading: `label` names the kind,
  `billing` says how it bills, `routable` whether it is used automatically,
  `canBill` whether it can add to a bill, and while `stepOpen` a `held` use is
  off until the operator confirms the last step of adding the account.
- **Using an account automatically for a kind: `providers(action=use_for, profileId or provider, kinds, reason)`.** This is how you finish an account's setup when the operator asks ("use TypeSafe for decisions"). A use that cannot bill (in a plan, included, free) is switched on at once. A use that can bill is never yours to switch on: the call raises a card in this chat that shows the account, the kinds, how it bills, a typical cost from the catalogue, what the account receives and the provider's terms and data pages, with Allow and Not now. Nothing changes until Allow, which writes exactly what the last step of adding the account writes; Not now changes nothing, and you are told the answer in the chat. Offer it straight after connecting a paying account the operator wants used, rather than sending them to the Accounts page, and never bypass it. `kinds` left out asks for what the last step proposes. `set_place place=routable` for one kind takes the same path.
- `providers(action=set_place, profileId, place=not_routable, kind)` moves an account DOWN for one kind (chat when `kind` is left out), which is yours to do; when it was the provider's last account on for that kind, the models allowed one by one from it are switched off too, and the answer names them. The grant the upgrade's notice about kept-out keys puts in the chat its button opens still moves those keys up for chat.
- **Nothing that can bill runs without the operator's yes, for that use** (Frank, 2026-11-16). The yes for a use is the account's place for the kind: the last step of adding it, the `use_for` card, or its Used for switch. A model's own "Use automatically" switch is not that yes when its account bills: such a model is never chosen by itself, for any kind (chat's router, fallbacks and Auto, decisions, web search, images, vision, PDFs, transcription, spoken replies, live calls, embeddings), and its row says Needs your OK (`needs-ok`, `notRoutable.needsOk` with `needsOkAccount`, the account the yes is for). Allowing a model now places its account too, so this is mostly stored state from before 4.0.34, such as a model allowed for images on a key never allowed for them. When the operator wants it used, call `use_for` for that account and kind and let them answer the card, or point them to Allow on the row, which asks once and switches the account on for the kind. Never call it a fault. A plan, an included account, a free provider and a local endpoint are not held. A model named for one call and a pin the operator made still run as before; your own pin of a held model asks the operator first (`ask_pin`), as for any model used only when picked. The gateway logs each held row once per boot (`evt=needs_ok_skipped`, reason "account not allowed for <kind>") with a summary (`evt=needs_ok_boot_check`).
- **Why isn't X used?** Read its `usedFor` row for the kind: `routable` false with `held` means the last step is still open (offer use_for), `why: plan_covers` that a plan account already covers the kind, `placed_off` that it was placed only when picked. Where a kind comes in its order is on the kind's own list (`models action=list kind=<kind>`). A model allowed for a kind ("Use automatically" on its page, or the `model-allow` card) places its account for that kind too, so a kind's page and Accounts agree; one allowed before that, on an account that bills, says `needs-ok` instead of being used.
- **Data terms.** When you connect or switch on a paying or outside provider, tell the operator what it will receive (the card's "Your data" line says it per kind) and point them to the provider's own pages: the catalogue's `terms` and `dataUse` links (the card shows them), or its help pages. If you can fetch a page, quote only what it says, with the link. Never state a provider's terms as fact from memory; with no page known, say "check <provider>'s terms".
- A subscription, an included account and a free provider are used
  automatically for every kind they serve. An API key starts only when picked
  for a kind a plan already covers.

## Connecting a provider for the operator

When the operator wants to add an OpenAI-compatible or Ollama provider, connect
it with the **`providers`** tool (main/owner only). This is the ONLY path:
**never** hand-write `models.providers` via `config-models` / `site_admin` to add
a provider — that restarts the runtime and is exactly the path this replaces.

### First: the customer confirms the provider's own data terms

A model provider handles the customer's data under ITS terms, not Player One's. Before
you connect any provider for someone (an API key, a subscription sign-in or a
custom endpoint), say so and get a clear yes in the chat. Use this, with the
provider's name in it:

> "[Provider] handles your data under its own terms, not Player One's. Everything we
> send it (messages, files, tool results) leaves your Player One and is processed by
> [Provider]. API accounts and subscription plans often have different data
> terms, and consumer plans may use your chats for training unless you turn that
> off in the provider's own settings. Have you checked how [Provider] uses your
> data, and are you happy with that?"

For a custom endpoint, say "whoever runs this endpoint" in place of the name.

For a decision model provider (TypeSafe), add: "As a decision model it is also sent the web pages your agents work on in the browser, so it can pick what to click or type into, check that an action worked and find the answer to a question, including pages you are signed in to." The Add provider screen says the same.

- **Ask once per provider AND per kind of account.** An API account and a
  subscription with the same company are separate confirmations. Once they have
  said yes for one in this conversation, do not ask again for that one.
- **Only a clear yes counts.** "Yes", "I have", "go ahead, I've checked" count.
  Silence, a change of subject, or "I haven't looked" do not: stop, do not
  connect, and offer to help them find the provider's data usage page and the
  data controls in their account.
- **Never state what a provider's terms ARE as fact.** They change, and they
  differ by plan. You may find the provider's own page, give the link and quote
  it. The decision is the customer's.
- The Add provider screen asks the same thing with a tick box and remembers the
  tick in that browser only. If the customer tells you they have already
  confirmed it there for this provider and kind of account, that is a yes.

**If they don't know the base URL, find it — don't make them hunt.** You carry
the technical knowledge here (same rule as `provider-setup`). Almost every
OpenAI-compatible service publishes a stable `/v1` base URL; pull it from what you
know or a quick web search, then tell the operator the one you'll use. Common
endpoints:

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

For anything not listed, web-search "`<provider>` OpenAI compatible base URL" —
that lookup is your job, not the operator's. Then ask them for just the API key,
and **use it to test the connection**: the `discover` call below IS the test —
models back means the URL and key are good; nothing back means a wrong URL or key,
so fix and retry rather than giving up.

The recipe:

1. Collect the key with a **secret** field in a `form` card (`ui_show`). The answer carries a native vault reference, not the raw key. Pass that reference straight to the trusted tool as `credentialRef`; never resolve it yourself.
2. `action: "discover"` with `name`, `baseUrl` (+ `credentialRef`, `apiType`), the same `name` you will connect with (discovery links the key to that name): fetches the endpoint's
   live model list. Writes nothing — show the operator what came back. If it returns
   NONE, that is an auth or URL problem (wrong key / wrong base URL): fix it and retry.
   It is NOT a reason to fall back to config.
3. `action: "connect"` with `name`, `baseUrl`, `credentialRef` (+ `apiType`): saves the
   connection, stores the key in the encrypted vault, grants `provider:<id>` use-only
   access and leaves only a native vault reference in auth-profiles. A `status: ok`
   **is** success: the provider is connected. A new account you connect starts with
   every use that can bill off (held): the answer lists what is used automatically
   now and what is held. When the operator wants the held uses on, call
   `use_for` (above) and let them answer its card. Linking a key to an existing
   label keeps the places that account had.
4. Verify with the model catalogue or `providers action: "list"`. The same native reference can be used for discovery and connect; neither action exposes or consumes it. These trusted server-side actions do not open an agent broker session.

Verify with the `models` catalogue or the `providers` `action: "list"` (the store) —
**not** `providers_info`, which reads onboarding status and will not show a freshly
connected custom provider, so it looks falsely "missing". The model list is discovered
live and appears within a short refresh (`oc_flush_model_caches` to see it at once).

Only ever use a key the operator gave you here, or, when re-adding a provider after an update, the key they already stored in their Vault (`providers-readd`) — never invent or look one up anywhere else. OAuth /
subscription providers (Claude, ChatGPT, etc.) still sign in through the browser; this
tool is for API-key endpoints.

Moved from the base prompt (nano-misc) on 2026-11-07.

- Adding/connecting an AI provider with a key the user gave you → collect it with a `secret` field in a `form` card and pass the answer's native vault reference to `providers action=connect`; the trusted tool validates and stores it server-side. Never resolve it, add it through ENV/config or restart the runtime for it.

A custom connection gives you that endpoint's **chat** models. **Image generation is
adapter-bound** — a custom connection only does images if the service speaks the
OpenAI Images API (then `image_generate` with `model: "<connection>/<model>"` works via
a generic adapter); otherwise it's chat-only. Don't promise image gen for an arbitrary
service — see the `image-generation` skill.

## Auto pick and routes

**Auto pick** has a decision model read a chat's first message and choose its model and effort, once per chat, pinned as Auto's choice. It needs a decision model used automatically for Decisions (`models(action=list, kind="judgement")` has a `routable` row); without one Auto does not start and is not offered. It only ever picks a model Player One may use by itself. It comes two ways: the operator chooses **Auto** in a new chat's model picker, a pick for that chat alone, or a route is set to Auto pick (`routing` with `auto: true` on `set_default`, `set_agent` or `set_rule`, `models` to narrow it).

Auto takes the operator's routes first, in this order:

1. A run that declares its kind of work (a worker spawned for coding) and matches the operator's route for it is served by that route, and no decision model is asked.
2. Otherwise the one decision call also asks which of the operator's routes for kinds of work the request is, or none. Auto can match coding, research (`reasoning`), translation and images (`vision`).
3. A route it names that has a model to serve takes the chat.
4. Only when no route applies does Auto choose by itself.

Choosing Auto in a chat's picker overrides the route the picker showed, such as an agent's own chain, for that chat alone. A rule that is itself an Auto pick is resolved in one step, among its own models, and is never asked the kind of work. `whoami`'s `auto` line says what Auto chose and by which route: "Auto chose openai/gpt-5.2 for this chat (route: coding)".

**Helping an operator set up routing.** Suggest routes for the work they do most: a Coding rule, a Research rule, and for other work, such as writing, a route on the agent that does it. Suggest Auto pick for general chat, on the Default order, only when a decision model is used automatically. When none is, say Auto pick needs one, and offer to set it up: a connected decision provider (TypeSafe) whose Decisions use is off gets `providers(action=use_for, provider, kinds: ["judgement"])`, which raises its card when the use can bill; with none connected, offer to connect one ([Connecting a provider](#connecting-a-provider-for-the-operator)). `config-routing` has the rules and recipes.

## Switching — the way we do it here

- Switch only when the operator asks, or when an instruction you are following
  names a model or effort for this work — a capability the task genuinely
  requires, such as vision the current model lacks, is that kind of instruction
  — and say what you changed. It is the operator's picker you are driving.
- You can only switch your own session. Other sessions belong to their owners.
- The switch pins your session exactly as an operator pinning it from the dashboard would, and it is strict: any model in this instance's catalogue can be named, and one that is not in it is refused BY NAME rather than substituted. An unavailable model still falls back down the usual chain.
- **Switching is not the normal course.** Leave the routing alone unless the operator asked for a particular model or effort, or a skill, brief or `AGENTS.md` you are following names one for this work. Never switch because the task feels hard or a dearer model might do better; cost is the second reason to hold off, and a dearer model is the operator's call. `models(action=list)` shows each model's power, cost and speed and how each bills.
- Check `current.contextPct` (or `whoami`) before moving to a model with a
  smaller context window; the tool warns if the live prompt won't fit, and a
  forced compaction on the very next run is rarely what the operator wanted.
- Models differ in power, cost and speed (the grades) and in fit (window,
  vision); the capability grades say which may drive agentic work. Weigh the
  grades against the task, not a model's name.

## Ignoring a model

- The main agent's, and only on the operator's request. The change is instance-wide and affects every automatic route, which is why every other agent is refused it.
- Use the full `provider/model-id` shown by `models` when possible.
- Tell the operator that manual selection still works. Ignore changes routing eligibility, not catalogue visibility or provider connection. An active ignore shows on every choosing surface as a solid red "Ignored" label; the operator's own control for it is in the model's information panel.
- If routing is skipping a model because its ACCOUNTS are off, unignoring will not help -- that is a different level, and only the operator can lift it on the Accounts page.
- Use Unignore to retry a model after an automatic quarantine. Read the model or routing status back before confirming the change.

## Calling Player One models from an external app

When a user asks how to call this instance's models from their own app or script, point their SDK at the base URL for the protocol it speaks:

- **OpenAI-compatible**: `<gateway-origin>/proxy/openai/v1` — `POST .../chat/completions`, `POST .../responses`, `GET .../models`. Model IDs are qualified `provider/model`.
- **Anthropic-compatible, Claude models**: `<gateway-origin>/proxy/anthropic` — `POST .../v1/messages`, `POST .../v1/messages/count_tokens`, `GET .../v1/models`. Model IDs are the plain Anthropic ones. The request body and its `anthropic-beta` / `anthropic-version` headers reach the provider unchanged, so thinking, prompt caching, tool schema fields and betas all work. This is the one to give Claude Code: `ANTHROPIC_BASE_URL=<gateway-origin>/proxy/anthropic` with `ANTHROPIC_AUTH_TOKEN=ek_...`.
- **Anthropic-compatible, any model**: `<gateway-origin>/proxy/anthropic-any` — the Anthropic wire in front of every family, with qualified `provider/model` IDs. Features the chosen family lacks are dropped and named in an `x-player-one-proxy-unsupported` response header; server-side tools, documents and remote image URLs are refused rather than dropped. No `count_tokens`: only Anthropic models can be counted exactly, so a client counts through the messages route instead.

The Anthropic base URLs stop before `/v1` because those clients append `/v1/messages` themselves; the OpenAI one includes it because those clients append `/chat/completions`. Copy the base URL from Admin > LLM Endpoints rather than assembling it.

Claude Code pointed at the any-model endpoint also needs a `behavesAs` mapping in its own settings, because it drives only model IDs its release describes and a qualified `provider/model` is not one:

```json
{ "modelPicker": { "options": [{ "model": "google/gemini-3-flash-preview", "behavesAs": "claude-sonnet-4-6" }] } }
```

The ID is still sent verbatim; `behavesAs` names a model that release knows and decides client-side handling only. Without it Claude Code warns, assumes a 200k context window for auto-compaction (`CLAUDE_CODE_MAX_CONTEXT_TOKENS` sets the real one) and switches to a prompt profile that puts instruction in a `system`-role message, which the Anthropic wire has no room for.

Auth is a tenant API key (prefix `ek_`) with the `completions` scope, sent as `Authorization: Bearer ek_...` or `x-api-key: ek_...`, and it opens all three. Keys are created and revoked in the web UI at `/admin/api-keys` (under Security; they were on `/admin/endpoints` until 2026-08-18), with optional expiry; the full key is shown once at creation. You can explain all of this and link the page, but creating or revoking keys is operator-only in the UI.

An endpoint serves the models in Player One's runtime catalogue the tenant holds a usable credential for, and the strict Anthropic one serves the Claude models among those. Anthropic takes any connected Anthropic account: an API key, a Claude subscription or a setup token all serve it, so a subscription-only tenant has a full strict endpoint. The ChatGPT subscription's own models (`openai-codex/...`) take a connected ChatGPT sign-in on the OpenAI-compatible and any-model endpoints, so a client such as Codex can use the tenant's ChatGPT plan with only an `ek_` key, within the endpoint's request rules. Other providers need a plain API key, because only those two adapters shape a subscription credential for the wire themselves. An empty strict endpoint means no Anthropic account is connected at all, and the 404 says so. Send model IDs exactly as `GET .../models` gives them.

With several accounts of one provider connected, a proxy call picks one by the operator's configured order, a benched or rate-limited account behind a healthy one. Only the Claude-models endpoint walks to the next account for the same model when one refuses; the translating endpoints fail that call instead. Nothing in the reply says which account or which kind served.

Pi owns the provider transport behind the OpenAI-compatible wire format, including Anthropic Messages, OpenAI Responses and Codex Responses. Provider errors are returned through the OpenAI-compatible response.

The older `/v1/chat/completions` route uses the same completion engine with runtime authentication, and has its own listing at `GET /v1/models` behind that same token. The two listings answer different questions: the scoped `/proxy/openai/v1/models` route reports what an `ek_` key may reach, while `/v1/models` reports what the direct surface admits, so do not treat one as a substitute for the other. The scoped `/proxy/openai/v1` route is the recommended external-app surface.

## Which skill owns what

| Task | Load |
|---|---|
| Account/plan detail behind the current model, subscription vs API-key economics | `who-am-i` |
| Model or provider looks WRONG: retired model still listed, "Unknown model", credential not taking effect, whole provider failing (outage check) | `heal-models-providers` |
| Edit `models.*` in `1p.json` (add a provider/model on disk) | `config-models` (via `config-safety` — this config section has caused crash-loops) |
| Where token spend goes: find the heavy sessions/jobs, decide if Fold, a schedule, or the model is the cause, and cut the bill | `model-usage` |

Pick the one that matches and load it with `skills_load`. Each owns its own
rules — this router does not repeat them.

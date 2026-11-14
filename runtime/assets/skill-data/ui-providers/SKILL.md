---
name: ui-providers
description: "The Providers page (/admin/providers): the connected AI accounts with their sign-in, plan and usage, what each account is used for kind by kind and what can add to a bill, the last step of adding a provider, turning one off, and the account order. Load when the operator asks which AI services are connected, what an account is used for or why something billed, why an account is signed out, cooling or off, or wants to add or reorder one."
tags: [providers, provider, accounts, account, used-for, billing, pay-per-use, last-step, add-provider, sign-in, signed-out, status, oauth, api-key, api, subscription, included, account-kind, plan, on-a-plan, region, more-providers, data-terms, migrate, legacy-env-key, update-routing, links, pricing, usage, extra-usage, cooldown, cooling, off, failover, order, default-model, connect, disconnect, remove, claude, chatgpt, xai]
parent: ui-admin
metadata:
  player-one:
    emoji: "\U0001F50C"
disable-model-invocation: true
---

# Admin → Providers

Where the operator connects the AI services their agents run on. One card per connected ACCOUNT (a provider with two subscriptions shows two cards), each showing its account kind beside the name (**API**, **Subscription** or **Included**, below), how it is signed in, its default model, the signed-in account and plan, and per-card test / refresh / turn-off / remove controls. **Turning an account off** parks it for a chosen time (an hour, two, eight, twenty-four) or until the operator turns it back on. It stays connected and signed in -- nothing is signed out or deleted -- and nothing routes to it meanwhile; the other accounts carry the work. Its row then reads a solid red **Off** or **Off until 14:00** with a bold one-click power button back on. The colour is deliberate: a state the operator chose reads strongest because it holds until a human lifts it, while an amber "Cooling" is transient and heals itself. While an account is off, the Off tag takes the state slot outright -- no cooldown tag, signed-out tag, failure badge or Test button beside it, because "you turned it off" is the whole answer. A failure the account earned before it stopped serving comes back with it when the operator switches it on again, so the badge is quiet, not lost. Refresh keeps running in the background: a switched-off account is still maintained so it is not stale when wanted back, and that maintenance never turns it back on; a deliberate reconnect does, and removing the row ends the disable with it. The account detail panel lets the operator give each connection a short name -- that name then identifies the account in provider cards, header status panels and account diagnostics, while the original account identity remains available in its details -- and it leads with that account's live usage: one bar per quota window, or the prepaid balance where the provider reports one; retained figures from a failed refresh say they are retained rather than passing as current. The accounts are ONE list, in the order they are tried when more than one can serve, under each provider's own switch where it has several accounts. Each account has a **Used for** panel (below), which is where the operator decides what Player One may use it for by itself; the list's order decides nothing about that. The rows are drag-ordered, and that order matters on two levels: cross-provider, the first provider's flagship is the model everything falls back to when no rule or default chain applies (the `config-routing` skill has the precedence); within one provider, dragging its account cards sets the account FAILOVER order -- the order the fallback engine tries the accounts when one is rate-limited or on cooldown. The failover is strictly per-account: the engine rotates to the next account under ITS OWN name, it never quietly serves one account's traffic on another's credentials, and only when every account of the provider is out does the model chain move to another model. A model that one account's plan does not include is tried on the provider's other accounts before the chain moves on, and the account is not benched for it. **Update routing** in the page header opens the assistant already asked to walk the operator through a routing change.

## Used for, and what can add to a bill

Player One only uses by itself what the operator already pays for. Anything that can add to a bill needs their yes, once, on a screen that shows what it will be used for.

- **The Used for panel.** Each account lists the kinds it serves (Chat, Decisions, Web search, Making images, Describing images, Describing video, Reading PDFs, Transcription, Spoken replies, Live calls, Memory search), each with how it bills and a switch: on is **used automatically**, off is **only when you pick it**. Which kinds an account serves is the runtime's answer (`providers.usedFor`): a sign-in serves chat and what runs as chat, a key every kind its provider offers. Each kind links to its own page, where its order and its single models are set; the panel edits neither.
- **How each use bills**, in one of five phrases: **In your plan**, **Included**, **Free**, **Pay per use** (an API key) and **Plan, can cost extra**. Only the last two can add to a bill.
- **Switching on a use that can bill asks once**, in the same dialog every page uses, naming who bills. Switching anything off writes at once; when it was the provider's last account on for that kind, the models allowed one by one from it are switched off too, and the page says how many.
- **An account with nothing that can bill shows one line** ("Used for Chat, Describing images and Reading PDFs. All in your plan.") and opens on request. One with a use that can bill, or a kind switched off, is open.
- **The top line** says how many uses can add to a bill and on which account, each with **Show**, which opens that account's panel. It also names any kind an account serves that nothing is used for automatically. A link to `/admin/providers?account=<provider>:<label>` opens that account's panel.

## The last step of adding a provider

Adding a provider (from this page, from first setup, or from the model picker's Add provider, which comes here) ends with **"<account> is connected. Here is what it will be used for."**: a row for each kind, with its switch set by the default. A key is on only where nothing in the operator's plans can do the job; a subscription's, an included account's and a free provider's uses are on. Nothing that can bill is used before the operator presses **Done**, whose button counts what will bill ("Done: 2 uses will bill per use"). **Use it only when I pick it** keeps every use that can bill for when it is picked. A sign-in gets the same step with one button.

Closing the step early leaves every use that can bill off, and the account's row then says it is not finished, with **Choose what it is used for** to open the step again. An account an agent connects is left the same way: no agent's call makes a use that bills automatic, and only the operator confirms the step.

## API, Subscription or Included

Everywhere a model or an account is shown or chosen (these cards, the model pickers, the routing chains and simulator, the model card, the admin model lists, a failed reply's switch buttons), a small grey tag beside the provider or account name says what kind of account it runs on, and hovering it says what that means:

- **API**: an API key, billed per token by the provider.
- **Subscription**: a plan or sign-in, not a pay-per-token key.
- **Included**: provided with Player One, at no cost to you (Player One Provider, the platform's own transcription on Voice Models).

A provider that bills both ways reads **Subscription** once any of its accounts is signed in or on a plan, but a routing entry pinned to one account names that account's own kind, so an entry pinned to an Anthropic or OpenAI API key reads **API** beside a Claude or ChatGPT sign-in. A custom provider connected with a key reads **API**; a keyless local endpoint shows no tag. **Included** never describes a cost: the model card's Cost reads **In your plan** for a model a plan pays for.

## Acting on this tab

The tools for this surface are the `providers_info` tool (every connected provider, its credential status, and the full signed-in account / subscription / plan detail), the `whoami` tool (which provider and account the current run is on), the `models` tool, and the `routing` tool. If they answer `unavailable_for_agent`, this agent's role excludes the provider surface -- say so, do not improvise.

The `providers` tool's list also reports whether an account is switched off, and until when: no end time means off until the operator turns it back on. Report a switched-off account as OFF, never as broken -- it is deliberate operator intent, nothing to repair and nothing to route around apologetically. You can SEE that state and you CANNOT change it: no tool switches an account on or off, and no action exists that does. Say so plainly and point at this page. The same tool's clear-cooldown lifts ONE account's cooldown by its account id; a bare provider id deliberately lifts every account of that provider, and an account id passed as a provider is refused rather than silently doing nothing.

The operator already sees the cards, so lead with what they do not show: a plan tier, an expiring sign-in, a provider configured by environment only. The `providers_info` tool has that detail.

## Providers with no chat model

**TypeSafe (decision models)** gives agents the `decide` tool: fast, scored answers to narrow questions about a piece of text. It has no chat model, so it never takes chat traffic or appears in a model picker. Anyone can sign up for a key; its connect screen says the service is new and its API may still change. The key is checked before it is saved; a wrong one is refused ("TypeSafe did not accept this key ..."), while "Could not verify the TypeSafe key" means TypeSafe could not be reached, not that the key is bad. Its card's test line reads "Key verified when it was connected: ask an agent to decide something to try it". The `judge-typesafe` skill has the detail.

## The Add provider list

**Add provider** lists the subscription sign-ins first, then the key-based providers; **More providers (API key)** opens every other curated provider that connects with a key, each on the same kind of card, then **Custom provider** for any OpenAI-compatible endpoint. A card shows the provider's own **Terms:** and **Billing:** notes, links where to create a key, its pricing and its API reference, and asks only what that provider needs:

- **Region**, where the provider runs separate services and a key works only on the one it was made for ("Choose the region your key was created in."). Kimi Code offers Overseas, the default, and China; a key tried on the wrong one is refused with the region it belongs to. Amazon Bedrock offers US East (N. Virginia), the default, US East (Ohio) and US West (Oregon): a long-term Bedrock API key works only in the region it was created in, and every request on that connection goes there. A server whose environment carries AWS credentials (a key pair, `AWS_PROFILE`, container or web-identity credentials) needs no card; Bedrock appears on its own. A Bedrock API key in `AWS_BEARER_TOKEN_BEDROCK` is not one of them: nothing reads it until it is imported, with **Migrate** or on the card. An EC2 instance role, or a profile read only from `~/.aws`, needs `models.bedrockDiscovery.enabled: true` first.
- **This account is on a plan**, where the provider's accounts can be either. It starts on for Ollama Cloud. An account on a plan reads **Subscription** and its turns are recorded at $0 on Usage.

The account panel repeats the Terms and Billing notes, with **On a plan: yes** or **no** where the question applies, and ends with **Service status** and **Links**: the provider's own pages for its models, pricing, model retirements, changelog, API reference, API keys, terms and how it uses your data.

## The data terms box on Add provider

Every connect screen (API key, subscription sign-in, custom endpoint), and the dialog **Migrate** opens, carries a tick box: the customer confirms that the provider handles their data under the provider's own terms, not Player One's, and that they have checked how it uses their data. The connect button (Save provider, Save and connect, Sign in with ..., Complete setup, or Migrate) stays greyed out until it is ticked. Where the provider's catalogue has them, the box links **Read <provider>'s terms** and **How <provider> uses your data**. That is the usual reason a customer says the button "does nothing".

The tick is remembered in that browser, once per provider AND per kind of account: an API account and a subscription with the same company are asked separately, and a custom endpoint is remembered by the host it points at. Migrate shares its tick with the provider's API-key card. The box arrives ticked the next time and can be unticked. A new browser asks again. A provider that signs in from the command line shows the same statement as a note, because there is no button to hold back.

You cannot tick it for them, and you do not say what a provider's terms are. When YOU connect a provider through the `providers` tool, the `models-providers` skill has the same statement to say in chat and the rule for what counts as a yes.

## What is the operator's to do, not yours (partial coverage)

Sign-in, ordering and the account on/off switch happen in the browser, and you cannot do them for the operator:

- **Connecting and removing** -- you own the FULL lifecycle of any API-key / custom provider (connect AND remove) with the `providers` tool; the only part reserved for the operator is OAuth / subscription sign-in AND sign-out (Claude, ChatGPT, xAI subs, etc.) -- those run in the browser and no tool can do them:
  - `available` -- the connectable catalogue (every installed provider type, read live, plus a "custom" option). `connectableByAgent: false` marks the OAuth ones: hand BOTH their connect and their removal to the operator.
  - `connect` a KNOWN provider: pass `provider`=<id from `available`> + the key. Its models come from the curated catalogue. A distinct `label` (e.g. "work") adds a SECOND account -- accounts coexist and fail over in the account order (see `set_order`).
  - `set_place` -- put one account (`profileId`) in the not-routable list (`place`: `not_routable`), or in the routable list (`routable`, which needs the operator's grant, below). Player One picks only routable accounts by itself and fails over only to routable ones. An API key's place is decided once, when it is added: not routable where a subscription already serves chat, routable where nothing else does, and never re-evaluated. A subscription at its limit never spends a not-routable key; an instance with only API keys is unchanged. A not-routable account still serves when chosen on purpose (a `/model provider/model@profile` pin). `list` rows say `routable` and, when not, `notRoutableReason`. You may move an account down (`not_routable`, `default`). Making a key routable is the operator's, because it bills per token whenever a subscription is at its limit: they press the "Make them routable" notice, whose chat hands you a one-time `grant` to pass with `set_place`, or use Settings → Providers. Without a grant, tell them that; never repeat a grant.
  - `set_order` -- reorder a provider's accounts (the failover order). Pass `provider`=<id> + `order`=its account ids (`<provider>:<label>`, seen in `list`'s `accounts`) in the priority you want; first is tried first. Omit `order` to just read the current accounts + order. This writes the same auth-profiles order the fallback engine reads, so it is exactly what dragging the account cards does. Provider-level order (which brand is default) is the `routing` tool's `set_provider_order`, NOT this.
  - `connect` a CUSTOM OpenAI-compatible / Ollama endpoint: pass `name` + `baseUrl` (+ `apiType`); `discover` first to show the live models, then `connect` (saved with discovery on, so the list stays live).
  - `disconnect` -- fully remove a connected provider: pass `provider`=<id from `list`> (built-in or custom). It deletes the provider row and auth-profile binding, then removes provider-managed vault items. If the vault is locked, the response marks cleanup pending; the encrypted item remains unbound for later operator cleanup and cannot authenticate the provider. This is the only correct removal. Never hand-edit `auth-profiles.json` or `models.json`; that leaves the provider row and vault state inconsistent. For an OAuth / subscription provider, `disconnect` drops the card but the browser session stays signed in, so full sign-out remains the operator's action on the card.

  Connect and disconnect are exactly what the add / remove screen does by hand. Nobody hand-types model ids or edits stores. Only ever use a key the operator gave you here -- never invent or fetch one.
- **Re-ordering** -- two levels, both drag-driven, both yours to set via a tool:
  - **Provider order** (which brand's flagship is the implicit default): drag a card to a different provider's position, or use the `routing` tool's `set_provider_order`.
  - **Account order** (failover order within one provider that has several accounts): drag its account cards among themselves, or use the `providers` tool's `set_order`. The fallback engine tries the accounts in this order, so it decides which subscription/key carries the load and which is the backup. Work out the order from what the operator describes (e.g. "use the Max account first, the Pro one as backup"), then apply it.

## Signed-out accounts

A subscription account whose sign-in has EXPIRED for good (the refresh token died -- e.g. revoked by a sign-in elsewhere) is marked everywhere it appears: a red "Signed out" tag on its account card beside the Test button, a greyed, crossed-out glyph with a dash on its header usage chip, a signed-out banner in the chip's dropdown, an alert row on the dashboard naming the provider and the account and saying in plain words why ("xAI (default) can no longer sign in: the provider refused its stored sign-in"), linking here, and a one-off notice on the operator's main chat the moment the sign-in dies -- saying automatic retries have stopped and the account keeps working until its current session expires. The Test button stays available and its probe is pinned to that exact account, so it is an honest re-check of that credential -- a healthy sibling account can never green-light it. A manual Test always overrides cooldown timers and resets the retry ladder: when the stored sign-in is already expired it forces one real refresh attempt first, so a dead credential reaches its verdict -- and the reconnect prompt, dashboard row and notice -- in one click, while a live one simply rotates and serves; a healthy, unexpired sign-in is left alone. No refresh, cache flush, or tool can revive a dead refresh token -- the ONLY fix is the operator signing that account in again from this tab (browser OAuth, not yours to do): the bold button beside the Signed out tag opens that account's sign-in. The provider's sign-in page uses whichever of its accounts the browser is signed in to, so an operator with several accounts can sign in as the wrong one; the sign-in then says which account it was for, that account keeps its own name and fresh sign-in, and the signed-out one stays signed out until they switch accounts on the provider's page and try again. A sign-in that fails always says why in its window, and a card keeps its last failed or unfinished sign-in, with the reason and time, for a day: "Player One restarted between starting the sign-in and pasting the code" means the pending sign-in was lost to a restart, and the fix is simply to start it again. Until then the engine routes around the account; its usage meters show nothing rather than another account's numbers. Two rules govern what it does instead. Failover exhausts **every usable account** on that provider before the chain moves to another model, so a provider is never abandoned with healthy siblings untried. And a dead sign-in is a **standing** exclusion, not a timed one: it is held out of selection until the operator reconnects it, rather than lapsing back in on a timer to fail again. Do not tell an operator a dead account will retry itself. Once the account is reconnected, the card clears its old error state by itself -- a lingering probe error means the reconnect has not happened yet, not a stale page.

Connecting an extra account appends it to the provider's account order automatically, so it is immediately visible (own usage chip) and part of the failover. If an account is connected but has NO chip and never takes traffic (possible on stores written by older builds), the account order predates it: fix with the `providers` tool's `set_order`, passing the full account list.

## Extra usage on an Anthropic subscription

An Anthropic subscription with **extra usage** switched on (paid credits once a window is full) keeps serving after its five-hour or weekly bar reads full, and Player One treats it that way: the account is not benched and a cooldown it had clears. The account's panels say which of three states it is in: an amber line with the amounts while a full window is being paid for by credits, a quiet line when credits are on but nothing is drawing on them, and an error line when the spend limit is reached, the one state where the account really stops serving until the provider lifts the limit. Nothing shows when extra usage is absent or off. So a bar at 100% on an account that is still answering is not a fault; a bar at 100% with the spend-limit line is.

## Where the credentials actually live

API-key material lives in the encrypted Player One vault. An auth profile contains account metadata, failover order and a native `{source:"vault",provider:"player-one",id}` reference; `1p.json` holds only the connection (base URL, API type and enabled state). A key in the config is retired and a key in the environment is never used to call a provider. On this page a key from an environment variable shows as a card tagged **Legacy env key** with **Migrate**, which connects the provider with it, in the vault, with no restart once the data terms box is ticked; until then that provider is not connected.

Profiles are keyed `provider:label`, for example `anthropic:default`, `anthropic:work` and `zai:default`. The label adds another account without mixing credentials. How a profile binds authentication depends on the type:

- **`api_key`** -- the type created by the `providers` tool. Secure browser capture returns only a native vault reference, which the trusted tool validates and stores server-side. Connect grants `provider:<id>` use-only access and writes `keyRef`; reconnecting the same label creates a new encrypted version.
- **`token`** -- a static bearer token with no refresh, such as an Anthropic setup token. Migrated profiles use a native `tokenRef`; a plaintext `token` is legacy state to recover through `heal-vault-migration`.
- **`oauth`** -- a refreshable browser subscription sign-in. The encrypted bundle lives in the vault; the auth profile keeps safe account metadata and `oauthRef`. Refresh rotates the same vault item under lock. Access tokens are never returned to the browser; `providers_info` exposes only safe account and plan metadata.

At runtime a vault-native or securely converted profile resolves its native vault reference for the exact provider integration and does not fall back to ENV or inline values. A profile whose key only references an environment variable (`source: env`, which the CLI's `--secret-input-mode ref` used to write) is not a connection: it is removed on load, and the re-add notice names the variable to import. An existing legacy profile may retain an inline value until its consumers are inventoried, converted and tested; load `heal-vault-migration` for that workflow.

## Stale models, cooldowns, "Unknown model"

When the model list looks wrong after a sign-in or plan change, that is a cache, not a routing problem: the `heal-models-providers` skill covers it and the `oc_flush_model_caches` tool clears it (the same flush as the Site tab's "Flush Caches" button). The page re-reads provider order and refreshes account detail on its own when those change, so a fix you make shows without a reload.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Provider settings](/admin/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Models default chain -- `/admin/models`
- Advanced routing rules -- `/admin/models/routing`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `models-providers` skill -- the runtime models/providers surface: listing the catalogue, checking which account is live, switching a session's model.
- The `who-am-i` skill -- reading the account, plan, and subscription fields.
- The `heal-models-providers` skill -- catalogue / cache / outage and cooldown recovery.
- The `config-routing` skill -- how provider order produces the default chain, and the `routing` tool for changing model choice directly.

Talk to the operator about "which AI services are connected" and "which account is signed in", not credentials and profiles, unless they go technical first.

---
name: heal-models-providers
description: "Why a model or provider looks wrong and how to fix it: the curated catalogue, auth-profiles and providers-store as the truth, the caches in front of them, and the tool that flushes them without a restart. Load when a model looks wrong in the picker or a run: a retired model still listed, 'Unknown model', a new credential not taking effect, a config edit not showing, a provider that will not disappear, or 'is the provider down?' (upstream outage or local cache)."
color: amber
emoji: "♻️"
vibe: Models and providers are config + auth on disk, wrapped in caches. When a cache disagrees with disk, the operator sees a stale or phantom model. Flush the caches; don't invent models that aren't there.
metadata:
  player-one:
    emoji: "♻️"
    always: false
tier: core
tags: [heal, models, providers, catalogue, auth, cache, recovery, knowledge]
disable-model-invocation: true
---

# Models and providers — what's actually true here

A model the operator can pick or an agent can run is the product of three on-disk sources, read through several caches. A "wrong model" report is almost always a cache disagreeing with disk, OR disk itself being wrong. Decide which before acting.

## The sources of truth

1. **The curated catalogue — baked into the deployed runtime.** The curated models
   (anthropic / openai / openai-codex / google / xai / cloud-ollama / **zai** /
   **moonshot** / **kimi**) are
   defined inside the runtime build, NOT in any file on this instance. A curated id
   resolves with NO config row, and the picker (`models` tool / `models.list`) shows
   it with its grades + metadata. **You cannot add, remove, or re-grade a curated
   model on the instance** — that is a runtime code change + redeploy, not a heal
   action; escalate it. (Curated rows used to be written into `1p.json`; that
   is gone — don't go looking for them there.) A model *referenced* (a session pin, a
   Model Router chain — routing lives in the runtime's routing store, see the `routing`
   tool) but not in the curated catalogue or any connected provider resolves to
   `Unknown model: <provider>/<id>`.
2. **`auth-profiles.json`** (canonical: `agents/default/agent/auth-profiles.json`,
   symlinked from every agent) — the credentials. A provider with no usable profile is
   "not connected"; its models should not be offered. A built-in provider can be
   connected from a KEY ALONE — the Admin → Accounts & Pools card, or the `providers.connect`
   RPC — and the runtime fills its endpoint and chooses curated vs live-discovery, so
   no base URL is hand-typed.
3. **`1p.json` → `models.providers.<provider>.models[]`** — config-declared
   connection + models. For curated brands this is mostly EMPTY now (their models come
   from the runtime, source #1); a leftover `models.providers.<curated-provider>` block
   is legacy cruft that leaks retired ids into the picker — remove it. Operator-pointed
   CUSTOM providers live in the runtime providers store (connection only).

**The picker shows a CURATED SUBSET, not the raw `/v1/models`** — and it shows exactly
what dispatch will run (display == dispatch). The runtime prunes each provider's
bundled/live list down to the curated ids (xai's full Grok list, Google's live /models,
z.ai's onboard-preset flash/-v rows), so a provider's noisy raw model list — full of
dated snapshots and retired aliases — is never what you see. xai, zai, moonshot and kimi
are pruned only when that provider has a credential.

**Custom (operator-pointed) providers are a live source.** A provider in the runtime
providers store with `discovery: true` (ollama / openai_compat / vllm / sglang -- any
endpoint the operator pointed at, not a curated brand) carries NO curated or config model
list. Its models are fetched live from the endpoint (`/models`, or ollama `/api/tags`) and
held in the discovery cache, so the source of truth is the endpoint itself and
`models.providers.<id>.models[]` is empty by design -- do NOT "fix" a missing model by
hand-adding it to config. The synchronous `providers.discover` RPC (what the Settings →
Accounts add screen's Test calls) probes that list with the credential; a flush makes the
background discovery cache re-run. NOTE the deliberate split: a z.ai endpoint added as a
custom "Other" OpenAI-compatible provider shows ALL its discovered models, whereas the
BUILT-IN Z.AI provider shows only the curated GLM set.

Key consequence: **the picker and the dispatch resolver can disagree.** If a stale config row or a cache lists a model that the curation suppresses from dispatch, the operator can *pick* it and then get `Unknown model` on send. The fix is to make them agree — usually by flushing caches, sometimes by removing a stale config row.

## Curated metadata on each row (capabilities, grades, recommended)

Each curated row carries, beyond dispatch fields, the metadata that drives selection and the pickers — all of it flows over `models.list` to the UI and the `models` tool, so read it there:

- **`capabilities`** — role grades, each `native|limited|unsupported`. The KEY one is **`agentic`**: `limited` means the model cannot reliably drive autonomous tool-using loops (a coding specialist, a weak/small tier, a vision model, a no-thinking model). Such a model is warned in pickers and never chosen as an implicit routing default. Other keys grade `tool-use` / `coding` / `reasoning` / `vision` / `chat` / `passthrough`. Every curated row gets an explicit `agentic` grade (`native` is defaulted in the projection; rows override to `limited`).
- **`grades`**, in two groups, each grade 0 to 10 on ONE scale across every provider. `provider`, the model on this provider: `power` at the model's default effort, `cost` computed from its list price (each point about double; 0 is free), `speed` at its quickest setting, and `relativeCost` against the provider's other models. `global`, the model itself (its catalogue family): `overall`, `reasoning`, `coding`, `agent` and a reference `speed`, each marked `independent` or `maker-reported`. The `models` tool shows them (`P C S rc` and `ov re cd ag sp` on a compact row, a `grades` field with `format: "full"`). A row without provider grades is uncurated or ungraded, and a pick by need (`cheap`, `fast`) never takes it; a row with no global grades has no family in the catalogue yet. Neither is a fault to heal.
- **`recommended`** — exactly one per provider; the provider's default pick, what the implicit default leads with.
- **`releasedAt` / `tagline` / `description`** — display metadata (picker sort, the one-liner, the expanded detail).
- **`subscription`** (DERIVED, not a row field) — whether the model is plan-billed on this instance. Computed from provider + connected credential (openai-codex and cloud-ollama always; anthropic/xai only when connected via OAuth subscription; API-key providers never). The `models` tool reports it per row (a `subscription` field with `format: "full"`); how a row bills, in the pages' five phrases, is its `bill:` flag on a compact row and `billing` on a full one. Routing must strongly prefer rows in a plan: per-token routes need explicit operator consent.

These are fixed in the runtime build (dispatch + display read the same source), so changing a grade or adding a model is a runtime code change + redeploy — NOT something to do on the instance. On the instance you can only READ them (the `models` tool) and route around them.

## The caches in front of the truth

All of these are cleared in one shot by `oc_flush_model_caches` (below):

- **Runtime, in-memory:** auth-profile snapshots, the model catalogue, provider runtime hooks, the plugin manifest registry, model pricing, the per-provider model caches, and the custom-provider discovery cache. These reload from disk / re-discover on the next request after a flush. The custom-provider discovery cache also self-invalidates the model catalogue when it lands new models, so a custom provider re-appears within a few seconds of a gateway restart without a manual flush.
- There is no plugin-side on-disk catalogue cache any more — curated display data comes straight from the runtime catalogue. If you find stale `~/.1p/<provider>-catalog.json` files on an older host, they are harmless leftovers (nothing reads them).

## The tool

The `heal-models-providers` toolset gives `oc_flush_model_caches`.

`oc_flush_model_caches` — flush every cache above, no restart. The runtime re-reads models, providers, auth, and pricing from disk on the next request, and the curated catalogue re-fetches from the live provider API. Returns the list of caches cleared.

It is **non-destructive**: it changes no config, no credential, no catalogue. It only drops caches. So it fixes *stale* views, not *wrong* truth — if a model genuinely isn't in any source, flushing will not conjure it. Fix the source first, then flush.

Auth connect / re-auth / refresh / remove already flush these caches automatically (they raise the same flush, not a runtime restart), so you rarely need to flush by hand right after an auth action — but it is safe to.

## See what's actually live first — `whoami` / `providers_info`

Before theorising about a "wrong model", confirm what the agent is really on. Two read-only tools answer this: the `whoami` and `providers_info` tools.

- **`whoami`** — the live model + provider for THIS session (read from the session, not just config), context-window fullness, and the signed-in subscription account behind that provider (`email`, `planLabel` e.g. "Claude Max 20x", `orgName`). This is the runtime *model* identity. (The chat *sender* is a different thing — that's the `/whoami` slash command, not this tool.)
- **`providers_info`** — every configured provider on the instance and the account behind each OAuth subscription (the same `onboard.status` data the settings UI uses, with friendly brand names). Its account rows also carry whether the operator switched that account off -- check that before diagnosing "this account is broken": off is a state, not a fault.
- **`models`** — the allowed model catalogue as the dispatch resolver sees it right now (`models.list`, grouped by provider, searchable). When the operator says "model X is in the picker but fails", compare the picker's claim against this list: an id missing here IS the stale-row/suppression finding.

A mismatch between what `whoami` reports and the model the operator thinks they picked is itself the finding — chase that, don't flush blindly. Full detail lives in the `who-am-i` skill; the wider tool surface (list/search/switch) lives in the `models-providers` router skill.

## Lifting a cooldown

Cooldown lift is per-account: the `providers` tool clears the exact account you read from its cooldown listing, and a bare provider id deliberately lifts every account of that provider. An account id passed where a provider id belongs is refused rather than silently doing nothing. An account still over its limit simply re-cools. On the page, the operator's Test runs the test the account's provider defines on that one account, and says which it ran: a one-line chat with the provider's cheapest chat model, else the provider's own key check or cheapest call (a 1-result Brave search, Tavily's usage), else a check that its address answers. For a sign-in it is stronger than any timer: it skips the retry-after, forces one real refresh when the stored sign-in has expired, and resets the retry ladder. A failed Test quotes the provider's own words, so read them before guessing. You run the same test yourself with the `providers` tool, `action: "test"` and the account's `profileId` (or only `provider`, for the account that would serve now): it answers which test ran (`method`, `via`), what it found, and on a failure its `reason` and the provider's `message`. Run it before and after a fix, and quote its line to the operator. One caution: on an instance where an administrator is running failure drills, an injected fault appears on the providers page in exactly the same words as the real failure it imitates — no tool sees or clears it. A provider fault that appears and disappears with no upstream incident and no credential change is worth asking the operator about before chasing.

## First, is the provider down — or is it us?

Before flushing anything, rule out an upstream outage. If **every** model on one provider fails the same way (5xx, timeouts, or auth errors across all ids) while other providers keep working, it is almost certainly the provider, not this platform — caches and config do not cause provider-wide 5xx. Check the provider's own status page:

| Provider (config id) | Status page |
| --- | --- |
| `anthropic` (Claude) | https://status.claude.com |
| `openai`, `openai-codex` (OpenAI / ChatGPT) | https://status.openai.com |
| `xai` (Grok) | https://status.x.ai |
| `google`, `gemini` | https://aistudio.google.com/status |
| `google-vertex` | https://status.cloud.google.com |
| `amazon-bedrock` | https://health.aws.amazon.com/health/status |
| `openrouter` | https://status.openrouter.ai |
| `mistral` | https://status.mistral.ai |
| `groq` | https://groqstatus.com |
| `deepseek` | https://status.deepseek.com |
| `together` | https://status.together.ai |
| `cohere` | https://status.cohere.com |
| `cloud-ollama` (Ollama Cloud) | no official status page |

If the status page shows an incident, this is not a heal task: tell the operator (in plain language) that the provider is having an outage, the expected clear time if stated, and that there is nothing to fix on our side. The same links are surfaced in the UI — Admin → Accounts & Pools has a "Provider status" link listing connected providers' status pages, each provider's detail panel has a "Service status" link, and the "/" usage panel links the status page beside Claude/ChatGPT usage — so the operator can self-check.

A provider-wide failure is NOT a cache problem; flushing will not help. Conversely, a *single* model failing while its siblings work is a curation/config issue (an `Unknown model` or a stale row), not an outage — handle that below.

## Decide: stale cache, or wrong truth?

- **Stale cache** (flush fixes it): the on-disk sources are correct but the running view is old. A model you just removed from config still shows; a token you just refreshed still 401s; a curated change isn't visible yet.
- **Wrong truth** (flush will NOT fix it): the model is referenced but absent from every source (→ `Unknown model`), or a stale `models.providers.<provider>` row in `1p.json` lists a model the curation suppresses. Here you must correct the source — remove the stale row / repoint the pin — *then* flush.

`xai` and `google` are runtime-curated and must NOT have a `models.providers.<provider>` block in `1p.json`. If one exists, it is legacy cruft: it leaks retired ids (e.g. `grok-4`, withdrawn at xAI) into the picker while dispatch suppresses them. Remove the block, then flush.

## Common problems → solution path

| Symptom | Likely cause | Solution path |
| --- | --- | --- |
| Every model on one provider failing (5xx / timeouts / all ids erroring) while other providers work | Upstream provider outage, not us | Check that provider's status page (table above). If there's an incident, tell the operator it's an outage — do NOT flush or touch config. |
| Retired/removed model still in the picker | Cache holds the old catalogue, OR a stale `models.providers.<provider>` row still declares it | `oc_flush_model_caches`. If it persists, check `1p.json` for a stale provider block / pin declaring it and remove that, then flush again. |
| "Unknown model: `<provider>/<id>`" on send | The id is referenced (pin / fallback / default / a leaked picker row) but absent from every source, or suppressed from dispatch | Don't flush first. Find the reference (`agents.defaults.model`, per-agent model, a stale `models.providers` row) and repoint it to a real curated id; remove leaked rows. Then flush. |
| Just refreshed/connected a credential, still failing | In-memory auth snapshot is stale | `oc_flush_model_caches` (re-auth/refresh already flush, so this is the manual catch-up). Confirm the on-disk token is valid before assuming a deeper fault. |
| Config edit (e.g. removed a stale provider block) not visible | Runtime in-memory caches are stale | `oc_flush_model_caches`. Curated changes are NOT config — they need a runtime redeploy, not a flush. |
| New provider-side model (e.g. a new Grok) not appearing | The curated set doesn't include it yet (curation is deliberate — it filters the noisy `/v1/models` list) | First confirm it should be curated (it may be an intentionally-excluded snapshot). If it should appear, it needs adding to the curated catalogue — a runtime code change + redeploy, not a flush. |
| A custom (OpenAI-compatible / Ollama) provider the operator added shows no models, or the wrong ones | Its models come live from the endpoint, not config or curation — so the endpoint's `/models` (or ollama `/api/tags`) is unreachable, the key was rejected (401/403), or the discovery cache is stale | Confirm reachability + key via the add screen's Test (the `providers.discover` probe) or by curling the endpoint; once it returns models, `oc_flush_model_caches` so discovery re-runs. Do NOT hand-add models to `models.providers.<id>` — discovery owns that list (it is empty by design). |
| Amazon Bedrock refuses with "Credential should be scoped to a valid region", or every Bedrock model 403s on a connected key | The Bedrock API key was created in another region than the connection names | Not a cache issue. Reconnect the key on the Amazon Bedrock card choosing the region it was created in (or the `providers` tool's `connect` with that `region`). The host's `AWS_REGION` does not decide a connected key's region. |
| Amazon Bedrock is missing from the picker | No credential reaches it: no connected Bedrock key, nothing in the environment, and no `models.bedrockDiscovery.enabled: true` for an instance role or a `~/.aws` profile | Connect a Bedrock API key on its card, or set `models.bedrockDiscovery.enabled: true` where the server runs on a role. Then `oc_flush_model_caches`. A Geo (`us.`) or In-Region pin, or a Bedrock model the catalogue does not carry, is never listed: repoint it to a catalogue row. |
| One account never takes any traffic, and its row shows a red "Off" | The operator switched that account off -- deliberate intent, not a fault | Nothing to fix and nothing to flush. Report it as off, say when it comes back (a time, or "until you turn it back on"), and leave it alone. No tool can switch it on; only the operator can, on the Accounts page, and reconnecting that account also turns it back on. A switched-off account keeps refreshing its sign-in in the background so it is not stale when wanted back -- refresh activity on an off account is correct, not a leak. |
| A provider with two accounts uses the "wrong" one first, or one account keeps hitting its limit while the other sits idle | The accounts fail over in their account pool's order — the first is tried first, the rest are backups reached on rate-limit / cooldown | Not a cache issue, so don't flush. Reorder the accounts: Admin → Accounts & Pools drag the account rows (one flat order across providers), or the `routing` tool's `update_pool` (`poolId` + `accountOrder` = the pool's whole list, first tried first), which asks the operator on a card. `providers` `set_order` with `provider` + `order` writes nothing and hands you that call, filled in. To see which accounts exist + each pool's order, `providers` tool `list` (its `accounts` / `pools`). |
| A connected model or account is never chosen by itself (chat, an image, a PDF, a search), though it works when picked | It is used only when picked for that kind: its account's Used for switch for the kind is off (kept out, often because a plan already covers the kind), or the operator blocked the model | Not a fault, and not a cache: don't flush. Read the level: `models` list (`not-routable:account` or `not-routable:blocked` on a compact row, `decidedBy` on a full one, `kind=<kind>` for another kind's list), `providers` `used_for` for the account's row per kind, and `routing` simulate's `passedOver`. You may move things down; moving one up is `providers use_for`, with the operator's Allow on its card when it can bill (`models-providers`). |
| A key just connected (by you or another agent) is never used by itself | A new account's uses that can bill start off (held) until the operator confirms the last step of adding it | Expected. `providers` `used_for` shows `stepOpen` and the `held` rows. When the operator wants them on, offer `providers use_for`, whose card they answer (`models-providers`). |
| PDFs, image descriptions or video descriptions run on a different provider than before 4.0.29 | Each now has its own list (Routing & Models > Other Uses > Vision & PDFs: Images, Video and PDFs), chosen by that list alone. The chat model's own provider no longer joins behind it and there is no Gemini command-line last resort; PDFs took describing images' place for each key at the upgrade | Read the kind's list with `models` list `kind=image-description` (or Vision & PDFs). A row the operator wants first is moved there by the operator. |
| An xAI sign-in's usage reads "Last known figures", shows an error in its usage panel, or an xAI API key shows no usage at all | The sign-in's meter reads the endpoint xAI's own Grok command-line tool uses, which xAI does not document, so xAI can change or refuse it; an API key has no meter, because xAI reports a key's credit only through its Management API with a separate management key | Not a chat fault and not a cache: chat on the account keeps working, and a failed read keeps the last figures, marked old, and retries on its own. "Token expired" there means the sign-in needs a refresh; Test on the account forces one. If the read keeps failing while chat works, say the usage figures are unavailable from xAI for now; for an API key's credit, point the operator to console.x.ai. |
| EVERY account on every provider is limited at once, and jobs look frozen | Genuine total exhaustion, not a fault | Nothing to fix and nothing to flush. Jobs park themselves: auto-resume is held while no account can serve a turn, no resume attempts are spent, and `job_status` reports `waitingOnProviderUntil` with the reset time. They resume on their own. Tell the operator when capacity returns and leave the jobs alone — cancelling them to "clean up" is the one move that costs real work. Connect another provider only if they will not wait. |
| Every account on the models in ONE job's chain is limited, while another provider still has a free account, and that job keeps parking after a failed resume | Chain-scoped hold (#505), not a fault | Same behaviour as total exhaustion, judged on the job's own model chain once a resume has failed on capacity: `job_status` reports `waitingOnProviderUntil` and the runtime log shows `resume-held-by-chain-capacity scope=chain`. If that line carries `retryAt=none`, no account in the chain has a window and the job is going to the operator through the resume budget rather than waiting — then look at the chain's accounts (disabled or dead), not at capacity. |

**Do not diagnose a rate limit as a stuck job.** Everything downstream of an exhausted provider is designed to wait rather than fail: a job holds with its budget intact, and the OpenAI-compatible endpoint answers `429` with `Retry-After` instead of a 500, so well-behaved clients back off rather than retry into the ceiling. A job sitting still during an outage is the system working. What is NOT normal is a client still hammering during one — that points at something ignoring `Retry-After`, and its own retry loop is the bug.

## Auto-compaction availability differs by provider

When the operator says a model "ran out of context" or compacted unexpectedly, the recovery behaviour depends on which provider's path the request takes — not just the model. There are three triggers.

**The session's trigger (every path except OpenAI's server-side one).** A session compacts once a reply's measured prompt passes its trigger setting: by default 95% of the room above its base prompt (the system prompt and tools), or the percentage the session sets, or `"full"`, which leaves only the reactive path below. The provider's own count decides it, never an estimate. The `compaction` tool (its guide is `compaction-settings`) or the chat's settings change it for one session; `agents.defaults.compaction.trigger` for all.

**Server-side trigger (OpenAI Responses API, ~70% of catalog window).** We pass `context_management: [{type: "compaction", compact_threshold: floor(contextWindow * 0.7)}]` on the request. OpenAI compacts inside their infrastructure when the rendered prompt crosses that token count, emits a compaction item in the stream, and continues. Per OpenAI docs (https://developers.openai.com/api/docs/guides/compaction). The plumbing lives in `openai-stream-wrappers.ts`. **Gated narrowly**:

| Path | Server-side 70% trigger? |
| --- | --- |
| `openai` provider + `openai-responses` api + direct `api.openai.com` baseUrl | **YES** — fires at ~70% of catalog |
| `azure-openai` / `azure-openai-responses` + `openai-responses` api + direct URL | YES |
| `openai-codex` provider (chatgpt.com backend-api) | **NO** — gate excludes `openai-codex-responses` and `openai-codex` |
| `anthropic`, `openrouter`, `xai`, `google`, `mistral`, `groq`, `deepseek`, `cohere`, `together`, `cloud-ollama`, anyone else | NO |

**Reactive overflow recovery (every path).** When the provider returns a `context_window_exceeded`-style error, the embedded-Pi runner matches it via `isLikelyContextOverflowError`, runs an in-attempt compact, and retries (up to 3 attempts). Triggers effectively at ~100% of whatever the *provider* enforces: under `"full"`, or when one batch of tool results carries a turn past both its trigger and the window.

Why this matters for healing:

- **"GPT model on OpenAI quietly stayed responsive past 60-70%"** — that's the server-side 70% trigger firing, not us. No fault.
- **"My openai-codex / chatgpt-login GPT-5.5 hit a long stall around the wall and then recovered"** — that's the reactive path. GPT-5.5 on the chatgpt.com `/responses/compact` endpoint is also publicly flaky (openai/codex#19558, #23733, #24618 — stream-disconnect, 504, multi-minute hangs). If the symptom is "compaction takes ages, sometimes fails" specifically on `openai-codex` + GPT-5.5, this is an upstream-known issue. Surface it as such; do not flush caches or change config.
- **"Compaction stalled / Compacting indicator stuck for many minutes"** — bigger transcripts on the reactive path take longer (the summary call has to read the whole prompt). Not a fault unless it exceeds the runner's retry budget. Confirm by reading the JSONL transcript tail under `<state-dir>/agents/<agentId>/sessions/<sid>.jsonl` — a successful compaction lands a `type:"compaction"` entry; failure lands an `error` row.
- **"Different gpt-5.5 catalog values across the picker, the gauge, and the runtime"** — same shape as openai/codex#19409 (catalog drift between cache, debug, and runtime). Check `whoami` for the live `contextWindow` the runner is using vs the picker's displayed value. If they differ, that's curation/cache drift, not the model itself.

**A terminal "no working model is configured" card is not proof the chain is broken.** That wording used to appear whenever the real reason failed to survive aggregation, including when a provider had rejected one malformed REQUEST — and operators added accounts and refreshed credentials against a chain that was never at fault. The card now carries the actual reason when one is known, so read it before touching the chain, and when it does say the chain is empty or unusable, confirm with the `routing` tool's get before rebuilding anything.

The operator-facing UI gauge in the composer divides a turn's prompt tokens by the context window of **the model that produced that count**, not by whatever model the session is set to now. The distinction is load-bearing: a count measured on one model over another model's window is not merely wrong but unconvertible, because two providers tokenise the same text differently, so no correction factor rescues the figure. A gauge pinned at 100% on a thread that has never compacted is that mismatch, not a full window. Otherwise it is the same view for all providers, and its tooltip names the session's compaction point. On an openai-direct session the server compacts at 70% of the window first, so 65% there is "no action needed yet".

## Guardrails

- Flushing is cheap and safe — no restart, no dropped connections. Prefer it over "Restart runtime" for any model/provider staleness.
- Never hand-edit `1p.json`, `auth-profiles.json` or vault state to repair or remove a provider. Use the auth action or `providers`: `connect` creates the encrypted item, native reference and store row; `disconnect` removes the binding, store row and provider-owned vault item. Then flush.
- A flush is not a fix for a missing credential or a genuinely-absent model. If the picker is empty for a provider, that provider is not connected — that's an auth task, not a cache task.

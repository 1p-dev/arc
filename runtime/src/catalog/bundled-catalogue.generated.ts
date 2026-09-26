// GENERATED FILE. DO NOT EDIT.
//
// The model catalogue this build ships, as its published bytes: the index, each
// provider file, and the public key a downloaded catalogue must be signed with.
// It is generated from the JSONC in src/catalog/models/ and src/catalog/public-key.pem.
// Edit those, then regenerate this file from runtime/ with
//
//   node scripts/models-catalogue/lock.mjs src/catalog/models --write
//
// The sync test, the publish gate and the build fail when it is out of date.

export const BUNDLED_CATALOGUE_INDEX_BYTES = `{
  "schemaVersion": 1,
  "revision": 168,
  "news": null,
  "newsHistory": [
    {
      "revision": 167,
      "text": "## Embedding Models, and two sets of grades for every model\\n\\n- **Memory Models is now Embedding Models.** The page at Admin, Models sets the installation's model for anything that turns text into embeddings. Choosing one now saves at once: it no longer warns of a memory rebuild, which didn't happen, because memory search runs on Fold with its own settings.\\n- **A model's own grades.** Each model now has grades of its own, across every provider that serves it: overall, reasoning, coding and agent (tool-using, multi-step work), 0 to 10. They come from independent benchmark results where those exist (Epoch AI's), and from the maker's own published results until they do.\\n- **How it does on each provider.** Its power, cost and speed there carry on, and gain a relative cost: how dear the model is next to that provider's other models, and on a plan, how fast it uses the plan.\\n- **Speeds say where they come from.** Each provider's speeds are now marked as measured there, the provider's own figures, or borrowed from another host. A borrowed speed no longer gains a point for the lighter effort Easy runs a model at, so 25 models on hosts other than their maker's own read one point slower. GLM-5.3 Flash's borrowed timing on those hosts is too slow for the cheap default, so chat titles and other cheap jobs pick another model there.\\n- **Where to see them.** A model's details show both sets, with their sources. Agents read them too, to choose a model for a kind of work."
    },
    {
      "revision": 161,
      "text": "## Grok caches your agent's prompt\\n\\n- **Grok now uses xAI's Responses API by default.** A new chat, and each later turn of a chat, reuses almost all of the agent's cached prompt: 99.5% on our test, on a SuperGrok sign-in. Before, a turn read little or nothing from the cache. An install connected earlier moves over by itself. If xAI refuses your account on this API, Easy falls back to the one it used before and says so once in the log.\\n- **Prompts stay cacheable from one turn to the next.** Parts of an agent's instructions that change while a chat runs (the voice status, the low-disk notice, an open question or a fresh upload) now sit after the part the provider caches, and a chat's first turn is shaped like every later one. This helps every provider, not just Grok."
    },
    {
      "revision": 160,
      "text": "## Coding harnesses run a model they offer, and Codex offers GPT-6\\n\\n- **Codex coding sessions offer GPT-6.** Easy now runs a pinned version of its bundled Codex adapter, one that offers GPT-6 Sol and Luna, on every install. Before, each machine ran whatever older copy it had fetched first.\\n- **A coding harness runs a model it offers, and says so.** When a harness doesn't offer the model Easy picks, it uses the newest model it does offer, or its own default, and says so in one line. The line names what can change it: Easy's bundled adapter, which Easy updates, or a CLI on your machine, which you update. Before, the check failed and a session quietly ran on the harness's default. A model you pinned is never swapped for another: the harness keeps its own default and tells you."
    },
    {
      "revision": 158,
      "text": "## Background jobs stay on your chat's account, and new chats share the prompt cache\\n\\n- **Background jobs stay on your chat's account.** Titles, summaries, the summary read before a long spoken reply, search ranking and other background jobs now run on the account the chat uses, so a per-token chat's jobs bill per token and a plan chat's stay on the plan. A job no one watches, such as Fold, never runs on an account whose terms forbid background use: add a routing rule to give it a model. A search refused for that reason now says so.\\n- **Default rules for background jobs.** Admin, Agent Models, Advanced Routing lists the built-in default rules: Fold, chat titles and file summaries use the cheapest model, and search ranking the fastest. A rule of your own for the same job wins, and Override starts one.\\n- **New chats of an agent share its prompt cache on OpenAI and Codex.** Each new chat used to start with an empty cache and send the agent's whole base prompt at the full price, about 25,000 tokens on a typical agent. Every chat of one agent and model now shares one cache, so a new chat reads that base prompt from the cache: on our own test, 96% of a new chat's prompt came from the cache."
    },
    {
      "revision": 154,
      "text": "## Quicker small jobs, Kimi's new web search, and renamed model pages\\n\\n- **Small jobs on Ollama run at their pick's thinking setting.** Search ranking, titles and summaries on Ollama used to think at the model's full default, which made them slow and could leave the answer empty. They now run with thinking off or low, as their pick says, and so does the summary read before a long spoken reply.\\n- **Ollama Cloud's thinking settings.** DeepSeek V4.1 Flash and V4 Pro gain a low thinking setting, and GLM 5.3 and GLM 5.3 Flash no longer offer thinking off, which Ollama Cloud does not support for them. Quick jobs on Ollama Cloud now go to MiniMax M3 first, and low-cost ones to Gemma 4 31B.\\n- **Copilot's small jobs draw the fewest credits.** Copilot's models carry GitHub's published per-token rates, so quick and low-cost jobs on GitHub Copilot prefer the models that draw the fewest AI credits. Copilot turns are still recorded at $0.\\n- **Low-cost jobs skip the slowest models.** Titles, summaries and other low-cost jobs no longer go to a model that takes about a minute to answer, and speed grades now credit a model that thinks less at the setting Easy runs it at.\\n- **Cost grades replace the usage labels.** Models no longer carry a Low, Average or High usage label, and the model picker's usage filters are gone. A model's details show its cost grade instead, from 0 to 10: 0 costs nothing per token, and a higher grade costs more.\\n- **Kimi web search moves to Moonshot's search API** before Kimi's old search tool retires on 20 October. It costs less per search, with no chat tokens on top, and returns the most relevant passages from each page. It needs a Kimi Open Platform (Moonshot) key; a Kimi Code subscription key cannot search. Kimi no longer appears in the Web Search tab's list, as it runs no model, but you can still choose it in config or leave search on Automatic.\\n- **Model pages.** Image Models has two tabs, Generation for the model that creates images and Vision for the one that describes them. Voice is now Voice Models, and Large Judgement Models is now Judgement Models."
    },
    {
      "revision": 148,
      "text": "## Kimi Code's two services, Ollama Cloud plans, and shutdown dates\\n\\n- **Kimi Code connects to Kimi's overseas service by default.** The connect card lets you choose Overseas or China, and the key link follows your choice, because a key works only on its own region's service. Existing connections keep the service they use.\\n- **Ollama Cloud asks whether your account is on a plan.** Every account stays on a plan, recorded at $0, unless you untick it when you connect. Ollama's models now carry its per-token prices, which apply only to an account you mark as not on a plan.\\n- **Agents see when a model is due to shut down.** When a provider has announced a shutdown date, an agent listing models sees it: xAI's Grok Imagine Image Quality on 2 November 2026, and OpenAI's GPT-4o mini Transcribe on 26 February 2027. Easy moves you to the replacement before then."
    },
    {
      "revision": 145,
      "text": "## Quick models for small jobs, and faster, fixed voice\\n\\n- **Small jobs use a cheap model.** Chat titles, Telegram topic labels, Fold's file summaries, file summaries, the summary read before a long spoken reply, and memory file names now run on the cheapest suitable model your accounts can use, at its quickest setting. A plan you pay for is used first. A rule in Advanced Routing still wins.\\n- **Agents know the models.** An agent's models tool lists every kind of model with its grades and price, and can pick one by need. The main agent can change the installation's model defaults; any other agent asks you on a card, such as \\"Nova asks to make ElevenLabs Flash v2.5 the default speech model\\".\\n- **The model info card** shows each model's power, cost and speed.\\n- **Fast voice** (the speech-to-speech mode) starts without a hidden agent turn, and its chats can be deleted like any other.\\n- **Judgement** skips a provider whose accounts are all switched off.\\n- **Easy starts faster** on small servers, and the Providers page opens at once."
    },
    {
      "revision": 144,
      "text": "## Model grades, $0 plans and new model pages\\n\\n- **Every model is graded.** Each chat model now carries a power, cost and speed grade from 0 to 10. Easy uses them to pick a quick or low-cost model for small jobs, and never picks a plan whose terms rule out background work.\\n- **Plans record $0.** Turns on a Claude, ChatGPT or SuperGrok sign-in, a Claude setup token, or an account you mark as on a plan are recorded at $0 on the Usage page. Earlier figures stay as they were.\\n- **New pages under Admin, Models.** Image Models gains an image understanding list, Agent Models gains a Web Search tab, and there are new Memory Models and Large Judgement Models pages. Voice is rebuilt as a model page, with one pick per voice provider for spoken replies, narration, live calls and Fast voice.\\n- **Links and data terms.** Each provider's connect card and panel now link its pricing, docs, status page, terms and how it uses your data. The data-terms notes say plainly what each provider's terms allow.\\n- **Transcription.** OpenAI's GPT Transcribe replaces gpt-4o-transcribe and whisper-1. Saved choices move on their own."
    },
    {
      "revision": 143,
      "text": "## Synthetic joins the model catalogue\\n\\nConnect Synthetic under Settings, Providers, More providers for Kimi K3 (recommended), GLM 5.3 Flash and five more open-weight models, billed per token or covered by a Synthetic Subscription Pack. If your account has a pack, tick \\"This account is on a plan\\" when you connect it, and its turns are recorded at $0."
    },
    {
      "revision": 137,
      "text": "## Live voice on OpenAI moves to GPT Realtime 2.1\\n\\nFull Realtime calls on OpenAI now run on GPT Realtime 2.1, OpenAI's replacement for gpt-realtime, which OpenAI retires on 20 January 2027. Audio costs the same, and a call can run about four times as long before its context fills. GPT Realtime 2.1 mini is also available, at about a third of the price. Agents set to the older models move across on their own."
    },
    {
      "revision": 136,
      "text": "## Voice and memory models come from the catalogue\\n\\nSpoken replies, transcription, live calls and memory search now take their models from Easy's catalogue:\\n\\n- Spoken replies on ElevenLabs use Flash v2.5, at half the price of Multilingual v2. Narration stays on Eleven v3.\\n- Voice calls transcribe with gpt-4o-mini-transcribe. Deepgram (Nova-3) and Groq (Whisper Large v3 Turbo) join for transcription.\\n- Full Realtime calls on OpenAI run on gpt-realtime. It stays off until you switch it on for an agent.\\n- Memory search lists embedding models for OpenAI, Google, Mistral and Voyage. Existing memory indexes are untouched."
    },
    {
      "revision": 131,
      "text": "## More providers in the model catalogue\\n\\nThese providers now take their models from Easy's catalogue:\\n\\n- MiniMax, pay as you go and the Token Plan\\n- OpenCode Zen and OpenCode Go\\n- Hugging Face, each model pinned to one serving provider\\n- GitHub Copilot, on your Copilot plan\\n- Vercel AI Gateway\\n- The Volcengine Coding Plan and the Qianfan Token Plan\\n- Anthropic on Vertex\\n\\nModels a provider has retired now move to their successor, so a saved choice keeps working.\\n\\nConnect them under Settings, Providers, More providers."
    },
    {
      "revision": 113,
      "text": "## Nine more providers in the model catalogue\\n\\nThese providers now take their models from Easy's catalogue, with their prices and limits kept up to date:\\n\\n- Venice, billed per token\\n- Xiaomi MiMo, pay as you go and the Token Plan\\n- Together AI\\n- Chutes\\n- Mistral\\n- DeepSeek\\n- Alibaba Model Studio, the Coding Plan and pay as you go\\n- NVIDIA, a free trial API for evaluation only\\n- OpenRouter\\n\\nConnect them under Settings, Providers, More providers."
    },
    {
      "revision": 105,
      "text": "## Venice is now a curated provider\\n\\nVenice joins the model catalogue with ten models, billed per token by Venice:\\n\\n- Kimi K3 (recommended)\\n- Claude Opus 5.5 and Claude Sonnet 5\\n- GPT-6 Sol and GPT-6 Luna\\n- GLM 5.3 Flash\\n- DeepSeek V4.1 Flash and DeepSeek V4 Pro\\n- Kimi K2.7 Code\\n- Venice Uncensored 1.2\\n\\nConnect it under Settings, Providers, More providers."
    }
  ],
  "providers": [
    {
      "id": "anthropic",
      "sha256": "9ac4ae5598806d6518c231fad0550433f9e4ff746b67f4cd32051978a7719c0d",
      "url": "anthropic.9ac4ae5598806d65.json"
    },
    {
      "id": "openai",
      "sha256": "ef4275ceb2e63ddef086f3dca8d2357b3cfa47e930d33c6aba494a686ccef3ce",
      "url": "openai.ef4275ceb2e63dde.json"
    },
    {
      "id": "openai-codex",
      "sha256": "7ad464d6c15912e44b90bfe5500bd7040c8deeaf57093ce02e75c7f951311d24",
      "url": "openai-codex.7ad464d6c15912e4.json"
    },
    {
      "id": "xai",
      "sha256": "9f711e386416bd8b13581286fb894bba1a4d46482b777922855e0c8db2701196",
      "url": "xai.9f711e386416bd8b.json"
    },
    {
      "id": "google",
      "sha256": "dc6765fdb20f0592e0cf99a2e1cef142b231f2c60c7ec15200a61a93e00106fc",
      "url": "google.dc6765fdb20f0592.json"
    },
    {
      "id": "cloud-ollama",
      "sha256": "ebfb568d3340cfff393366b8a1e59734dd46fd65351d965c63547fb23d78c530",
      "url": "cloud-ollama.ebfb568d3340cfff.json"
    },
    {
      "id": "zai",
      "sha256": "64b8349e6b698ca9ef87871a06c8c837931dfd17417a225be182a0ba7c793045",
      "url": "zai.64b8349e6b698ca9.json"
    },
    {
      "id": "moonshot",
      "sha256": "0edb8eecdf76801e52a553e0982b3f19f181c8fee8e332e3960dba0a60b70ca7",
      "url": "moonshot.0edb8eecdf76801e.json"
    },
    {
      "id": "kimi",
      "sha256": "5bd1ef978e631b87f7d143c6f2a7cd56fe014b10f943839a4e4f530bf486fb83",
      "url": "kimi.5bd1ef978e631b87.json"
    },
    {
      "id": "fal",
      "sha256": "49e5920b517e92e9649ce6608e8effb3e14d483eebbf651191688dc5b50815a8",
      "url": "fal.49e5920b517e92e9.json"
    },
    {
      "id": "typesafe",
      "sha256": "5dbbdd3629e80a7e3bc7886575f1ae9c919c51bf24990fe010f5b90d2cf632c6",
      "url": "typesafe.5dbbdd3629e80a7e.json"
    },
    {
      "id": "venice",
      "sha256": "35a8c93101d9d2c687ac0e5c9900c376939c5a92141232e91b86cdc507264f3f",
      "url": "venice.35a8c93101d9d2c6.json"
    },
    {
      "id": "xiaomi",
      "sha256": "c8526f6b82925b35b116d04dfb341ff761e756b60a4d6ccf9d8c88cd5cada92d",
      "url": "xiaomi.c8526f6b82925b35.json"
    },
    {
      "id": "xiaomi-token-plan",
      "sha256": "6f5b30f2642a435e28043cc1be155a3641365c04be849508f58fb43a249eea74",
      "url": "xiaomi-token-plan.6f5b30f2642a435e.json"
    },
    {
      "id": "together",
      "sha256": "9d7ec8e5954a8a3ff8791e0a40ade8e66718cbdcdb04750935866f29dc61ae4a",
      "url": "together.9d7ec8e5954a8a3f.json"
    },
    {
      "id": "chutes",
      "sha256": "fa40fb8547fb2307fb67f25ecdecccf3116cde649604f428e269c3e5ad5eeb6c",
      "url": "chutes.fa40fb8547fb2307.json"
    },
    {
      "id": "mistral",
      "sha256": "fd5666eb368911568796924796b18ee8a919d2f5414bbe5c37c15236bc3fcd47",
      "url": "mistral.fd5666eb36891156.json"
    },
    {
      "id": "deepseek",
      "sha256": "4b5560c1c039f8cdc1c27b72458719eb97d39adf413771a3c47207198e4cb936",
      "url": "deepseek.4b5560c1c039f8cd.json"
    },
    {
      "id": "modelstudio",
      "sha256": "c0152fd8b9af855291e7ee7055fc46e93749aeace53d7328a59937fbb637f1e8",
      "url": "modelstudio.c0152fd8b9af8552.json"
    },
    {
      "id": "modelstudio-api",
      "sha256": "c17c70c57ca01ff7f56cdfdbe73d591fb918ef00f3fe0601ca05e4f7a7580753",
      "url": "modelstudio-api.c17c70c57ca01ff7.json"
    },
    {
      "id": "nvidia",
      "sha256": "73d37a942322e395a8da2c39f2e8f22e720fc8172da7228e9dc2da3757d3cad7",
      "url": "nvidia.73d37a942322e395.json"
    },
    {
      "id": "openrouter",
      "sha256": "79c72ede9191c8ab47356207321982e9ba5ff47b73701c402243df521f7c0660",
      "url": "openrouter.79c72ede9191c8ab.json"
    },
    {
      "id": "anthropic-vertex",
      "sha256": "f3856268ef88130700a10207e99419fcd3e683b1643a4967f100e3d840dec436",
      "url": "anthropic-vertex.f3856268ef881307.json"
    },
    {
      "id": "volcengine-plan",
      "sha256": "05a92553371315b1396e416d51137c5e6a08ce415e8ec9602268afec820692ae",
      "url": "volcengine-plan.05a92553371315b1.json"
    },
    {
      "id": "vercel-ai-gateway",
      "sha256": "a306093af397781a51ea09869dbec79509c119aa39348d5cfd9b509826468d95",
      "url": "vercel-ai-gateway.a306093af397781a.json"
    },
    {
      "id": "minimax",
      "sha256": "16c656e0866f4da8203d8866714a3766861001aed63ce167af434f34fbfd1b3d",
      "url": "minimax.16c656e0866f4da8.json"
    },
    {
      "id": "minimax-portal",
      "sha256": "43a58d6f53aca3e02565ad065c967e25ec69a87c04d5502e67994c65fd62dc66",
      "url": "minimax-portal.43a58d6f53aca3e0.json"
    },
    {
      "id": "qianfan-token-plan",
      "sha256": "9310e516956ea66f8e030692734d7e65591ca512b23ae25e2aaa6eb9ede0d1eb",
      "url": "qianfan-token-plan.9310e516956ea66f.json"
    },
    {
      "id": "opencode",
      "sha256": "7a728617980ab112f2b830a97c5e4834259075e5f0fde8e96ec2e21005441f85",
      "url": "opencode.7a728617980ab112.json"
    },
    {
      "id": "opencode-go",
      "sha256": "5ec2c3832ccf1bfb1d60e3a7ed271e8e43c0e4fac525262d69c7e2971ec82923",
      "url": "opencode-go.5ec2c3832ccf1bfb.json"
    },
    {
      "id": "huggingface",
      "sha256": "25bffc0829729d5f27969d4cb7840bc646d3bc954e36c31b85f0cd7e7c89c785",
      "url": "huggingface.25bffc0829729d5f.json"
    },
    {
      "id": "github-copilot",
      "sha256": "81476dd443a0af93f97f2928bd260ca352496c70cb1684fcf3666d86c8b0ec68",
      "url": "github-copilot.81476dd443a0af93.json"
    },
    {
      "id": "elevenlabs",
      "sha256": "2feb4015142a52946d8395601c07a160895c218a340d8c0ba45ce02cddcd47b8",
      "url": "elevenlabs.2feb4015142a5294.json"
    },
    {
      "id": "deepgram",
      "sha256": "d6e0e350f31eea5e7db16a2b3f5c99d422150125b292ab645f97039c16b5cafa",
      "url": "deepgram.d6e0e350f31eea5e.json"
    },
    {
      "id": "groq",
      "sha256": "10cc1661d53ae1f416454ddb096bc7ed33c99ec65f9de7180e2049c65f2bf75d",
      "url": "groq.10cc1661d53ae1f4.json"
    },
    {
      "id": "voyage",
      "sha256": "57512c0a0032297cdb607636176775ad1357adbd2220222ca0ca185e578f267c",
      "url": "voyage.57512c0a0032297c.json"
    },
    {
      "id": "synthetic",
      "sha256": "c2159dabbf6fe044fec888f2432a0cd700f33d1d343465b72da4b28b72ad967c",
      "url": "synthetic.c2159dabbf6fe044.json"
    }
  ],
  "rankingSources": [
    {
      "name": "Epoch AI",
      "url": "https://epoch.ai/benchmarks",
      "licence": "CC BY 4.0",
      "credit": "Epoch AI, 'Capabilities & Benchmarking'. Published online at epoch.ai.",
      "readAt": "2026-09-25",
      "covers": [
        "global"
      ]
    },
    {
      "name": "Artificial Analysis",
      "url": "https://artificialanalysis.ai",
      "licence": "attribution required; raw data not republished",
      "credit": "Artificial Analysis, artificialanalysis.ai",
      "readAt": "2026-09-24",
      "covers": [
        "power",
        "speed"
      ]
    }
  ],
  "families": {
    "claude-opus-5.5": {
      "name": "Claude Opus 5.5",
      "grades": {
        "overall": 10,
        "reasoning": 9,
        "agent": 10
      },
      "evidence": "maker-reported",
      "reference": "anthropic/claude-opus-5-5"
    },
    "claude-fable-5.1": {
      "name": "Claude Fable 5.1",
      "grades": {
        "overall": 9,
        "reasoning": 8,
        "coding": 10,
        "agent": 9
      },
      "evidence": {
        "overall": "independent",
        "reasoning": "independent",
        "coding": "independent",
        "agent": "maker-reported"
      },
      "reference": "anthropic/claude-fable-5-1"
    },
    "claude-sonnet-5": {
      "name": "Claude Sonnet 5",
      "grades": {
        "overall": 7,
        "reasoning": 6,
        "coding": 7,
        "agent": 7
      },
      "evidence": {
        "overall": "independent",
        "reasoning": "independent",
        "coding": "independent",
        "agent": "maker-reported"
      },
      "reference": "anthropic/claude-sonnet-5"
    },
    "claude-haiku-4.5": {
      "name": "Claude Haiku 4.5",
      "grades": {
        "overall": 3,
        "reasoning": 3,
        "coding": 4,
        "agent": 4
      },
      "evidence": "independent",
      "reference": "anthropic/claude-haiku-4-5-20251001"
    },
    "claude-sonnet-4.6": {
      "name": "Claude Sonnet 4.6",
      "grades": {
        "overall": 6,
        "reasoning": 4,
        "coding": 5,
        "agent": 5
      },
      "evidence": "independent",
      "reference": "anthropic/claude-sonnet-4-6"
    },
    "codestral-25.08": {
      "name": "Codestral 25.08",
      "reference": "mistral/codestral-2508"
    },
    "deepseek-v4-flash-0731": {
      "name": "DeepSeek V4 Flash 0731",
      "grades": {
        "overall": 6,
        "reasoning": 6
      },
      "evidence": "independent"
    },
    "deepseek-v4-pro-0813": {
      "name": "DeepSeek V4 Pro 0813",
      "grades": {
        "overall": 6,
        "reasoning": 6
      },
      "evidence": "independent"
    },
    "deepseek-v4.1-flash": {
      "name": "DeepSeek V4.1 Flash",
      "grades": {
        "overall": 6,
        "reasoning": 6
      },
      "evidence": {
        "overall": "independent",
        "reasoning": "maker-reported"
      },
      "reference": "deepseek/deepseek-flash"
    },
    "doubao-seed-2.0-mini": {
      "name": "Doubao Seed 2.0 Mini",
      "grades": {
        "overall": 3,
        "reasoning": 3
      },
      "evidence": "maker-reported",
      "listPrice": {
        "input": 0.1,
        "output": 0.4,
        "cacheRead": 0.02
      }
    },
    "doubao-seed-2.1-lite": {
      "name": "Doubao Seed 2.1 Lite",
      "listPrice": {
        "input": 0.119,
        "output": 0.402,
        "cacheRead": 0.0238
      }
    },
    "doubao-seed-2.1-pro": {
      "name": "Doubao Seed 2.1 Pro",
      "grades": {
        "reasoning": 6
      },
      "evidence": "maker-reported",
      "listPrice": {
        "input": 0.894,
        "output": 4.47,
        "cacheRead": 0.179
      }
    },
    "doubao-seed-evolving": {
      "name": "Doubao Seed Evolving",
      "listPrice": {
        "input": 0.894,
        "output": 4.47,
        "cacheRead": 0.179
      }
    },
    "glm-4.7-flash": {
      "name": "GLM-4.7-Flash",
      "grades": {
        "overall": 3,
        "reasoning": 3,
        "coding": 3
      },
      "evidence": "maker-reported"
    },
    "glm-5": {
      "name": "GLM-5",
      "grades": {
        "overall": 4,
        "reasoning": 4,
        "coding": 5,
        "agent": 5
      },
      "evidence": "independent",
      "listPrice": {
        "input": 1,
        "output": 3.2,
        "cacheRead": 0.2
      }
    },
    "glm-5.1": {
      "name": "GLM-5.1",
      "grades": {
        "overall": 5,
        "reasoning": 5,
        "coding": 5,
        "agent": 6
      },
      "evidence": {
        "overall": "independent",
        "reasoning": "independent",
        "coding": "independent",
        "agent": "maker-reported"
      }
    },
    "glm-5.2": {
      "name": "GLM-5.2",
      "grades": {
        "overall": 5,
        "reasoning": 5,
        "coding": 6
      },
      "evidence": "independent"
    },
    "glm-5.3": {
      "name": "GLM-5.3",
      "grades": {
        "overall": 6,
        "reasoning": 6
      },
      "evidence": "independent",
      "reference": "zai/glm-5.3"
    },
    "glm-5.3-flash": {
      "name": "GLM-5.3 Flash",
      "grades": {
        "overall": 5,
        "reasoning": 4
      },
      "evidence": "independent",
      "reference": "zai/glm-5.3-flash"
    },
    "gpt-5.3": {
      "name": "GPT-5.3",
      "reference": "openai/gpt-5.3"
    },
    "gpt-5.3-codex": {
      "name": "GPT-5.3-Codex",
      "grades": {
        "overall": 7,
        "coding": 6,
        "agent": 7
      },
      "evidence": "independent"
    },
    "gpt-6-astra": {
      "name": "GPT-6 Astra",
      "grades": {
        "overall": 9,
        "reasoning": 9,
        "coding": 8
      },
      "evidence": "independent",
      "reference": "openai/gpt-6-astra"
    },
    "gpt-6-sol": {
      "name": "GPT-6 Sol",
      "reference": "openai/gpt-6-sol"
    },
    "gpt-6-luna": {
      "name": "GPT-6 Luna",
      "reference": "openai/gpt-6-luna"
    },
    "gpt-oss-120b": {
      "name": "gpt-oss-120b",
      "grades": {
        "overall": 2,
        "reasoning": 3,
        "coding": 2,
        "agent": 3
      },
      "evidence": "independent"
    },
    "gemini-3-flash": {
      "name": "Gemini 3 Flash",
      "grades": {
        "overall": 5,
        "reasoning": 6,
        "coding": 5,
        "agent": 6
      },
      "evidence": "independent",
      "reference": "google/gemini-3-flash-preview"
    },
    "gemini-3.1-flash-lite": {
      "name": "Gemini 3.1 Flash-Lite",
      "grades": {
        "overall": 4,
        "reasoning": 4,
        "agent": 4
      },
      "evidence": {
        "overall": "independent",
        "reasoning": "independent",
        "agent": "maker-reported"
      },
      "reference": "google/gemini-3.1-flash-lite"
    },
    "gemini-3.1-pro": {
      "name": "Gemini 3.1 Pro",
      "grades": {
        "overall": 6,
        "reasoning": 6,
        "coding": 6,
        "agent": 7
      },
      "evidence": "independent",
      "reference": "google/gemini-3.1-pro-preview"
    },
    "gemini-3.5-flash-lite": {
      "name": "Gemini 3.5 Flash-Lite",
      "grades": {
        "overall": 4,
        "reasoning": 4,
        "agent": 6
      },
      "evidence": {
        "overall": "independent",
        "reasoning": "independent",
        "agent": "maker-reported"
      },
      "reference": "google/gemini-3.5-flash-lite"
    },
    "gemini-3.8-flash": {
      "name": "Gemini 3.8 Flash",
      "grades": {
        "overall": 7,
        "reasoning": 7
      },
      "evidence": "independent",
      "reference": "google/gemini-3.8-flash"
    },
    "gemma-4-31b": {
      "name": "Gemma 4 31B",
      "grades": {
        "overall": 3,
        "reasoning": 2
      },
      "evidence": "independent"
    },
    "grok-4.20-reasoning": {
      "name": "Grok 4.20 Reasoning",
      "grades": {
        "overall": 6,
        "reasoning": 5,
        "coding": 5,
        "agent": 5
      },
      "evidence": "independent",
      "reference": "xai/grok-4.20-0309-reasoning"
    },
    "grok-4.20-non-reasoning": {
      "name": "Grok 4.20 Non-Reasoning",
      "reference": "xai/grok-4.20-0309-non-reasoning"
    },
    "grok-4.7": {
      "name": "Grok 4.7",
      "reference": "xai/grok-4.7"
    },
    "grok-build-0.1": {
      "name": "Grok Build 0.1",
      "reference": "xai/grok-build-0.1"
    },
    "kimi-k2.5": {
      "name": "Kimi K2.5",
      "grades": {
        "overall": 5,
        "reasoning": 4,
        "coding": 5,
        "agent": 4
      },
      "evidence": "independent"
    },
    "kimi-k2.6": {
      "name": "Kimi K2.6",
      "grades": {
        "overall": 5,
        "reasoning": 5,
        "coding": 6,
        "agent": 6
      },
      "evidence": {
        "overall": "independent",
        "reasoning": "independent",
        "coding": "independent",
        "agent": "maker-reported"
      }
    },
    "kimi-k2.7-code": {
      "name": "Kimi K2.7 Code",
      "grades": {
        "overall": 5,
        "reasoning": 5
      },
      "evidence": "independent",
      "reference": "moonshot/kimi-k2.7-code"
    },
    "kimi-k2.8-preview": {
      "name": "Kimi K2.8 Preview"
    },
    "kimi-k3": {
      "name": "Kimi K3",
      "grades": {
        "overall": 7,
        "reasoning": 6,
        "agent": 7
      },
      "evidence": {
        "overall": "independent",
        "reasoning": "independent",
        "agent": "maker-reported"
      },
      "reference": "moonshot/kimi-k3"
    },
    "mimo-v2.6-pro": {
      "name": "MiMo V2.6 Pro",
      "grades": {
        "agent": 7
      },
      "evidence": "maker-reported",
      "reference": "xiaomi/mimo-v2.6-pro"
    },
    "mimo-v2.6-flash": {
      "name": "MiMo V2.6 Flash",
      "grades": {
        "agent": 7
      },
      "evidence": "maker-reported",
      "reference": "xiaomi/mimo-v2.6-flash"
    },
    "minimax-m2.5": {
      "name": "MiniMax M2.5",
      "grades": {
        "overall": 4,
        "reasoning": 4,
        "coding": 4,
        "agent": 4
      },
      "evidence": {
        "overall": "independent",
        "reasoning": "maker-reported",
        "coding": "independent",
        "agent": "independent"
      },
      "listPrice": {
        "input": 0.3,
        "output": 1.2,
        "cacheRead": 0.03
      }
    },
    "minimax-m2.7": {
      "name": "MiniMax M2.7",
      "grades": {
        "overall": 4,
        "reasoning": 5,
        "coding": 4,
        "agent": 4
      },
      "evidence": {
        "overall": "independent",
        "reasoning": "maker-reported",
        "coding": "independent",
        "agent": "independent"
      },
      "reference": "minimax/MiniMax-M2.7"
    },
    "minimax-m3": {
      "name": "MiniMax M3",
      "grades": {
        "overall": 4,
        "reasoning": 3,
        "coding": 7,
        "agent": 6
      },
      "evidence": {
        "overall": "independent",
        "reasoning": "independent",
        "coding": "maker-reported",
        "agent": "maker-reported"
      },
      "reference": "minimax/MiniMax-M3"
    },
    "ministral-3-14b": {
      "name": "Ministral 3 14B",
      "reference": "mistral/ministral-14b-2512"
    },
    "ministral-3-8b": {
      "name": "Ministral 3 8B",
      "reference": "mistral/ministral-8b-2512"
    },
    "ministral-3-3b": {
      "name": "Ministral 3 3B",
      "reference": "mistral/ministral-3b-2512"
    },
    "mistral-large-3": {
      "name": "Mistral Large 3",
      "grades": {
        "reasoning": 2
      },
      "evidence": "maker-reported",
      "reference": "mistral/mistral-large-2512"
    },
    "mistral-medium-3.5": {
      "name": "Mistral Medium 3.5",
      "grades": {
        "overall": 3,
        "coding": 6
      },
      "evidence": {
        "overall": "independent",
        "coding": "maker-reported"
      },
      "reference": "mistral/mistral-medium-3-5"
    },
    "mistral-small-4": {
      "name": "Mistral Small 4",
      "grades": {
        "reasoning": 2
      },
      "evidence": "maker-reported",
      "reference": "mistral/mistral-small-2603"
    },
    "nemotron-3-nano-omni-30b": {
      "name": "Nemotron 3 Nano Omni 30B",
      "grades": {
        "reasoning": 3
      },
      "evidence": "maker-reported",
      "reference": "nvidia/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning"
    },
    "nemotron-3-super-120b": {
      "name": "Nemotron 3 Super 120B",
      "grades": {
        "overall": 3,
        "reasoning": 4,
        "coding": 3,
        "agent": 4
      },
      "evidence": "maker-reported",
      "reference": "nvidia/nvidia/nemotron-3-super-120b-a12b"
    },
    "nemotron-3-ultra-550b": {
      "name": "Nemotron 3 Ultra 550B",
      "grades": {
        "overall": 4,
        "reasoning": 4,
        "coding": 5,
        "agent": 5
      },
      "evidence": {
        "overall": "independent",
        "reasoning": "independent",
        "coding": "maker-reported",
        "agent": "maker-reported"
      },
      "reference": "nvidia/nvidia/nemotron-3-ultra-550b-a55b"
    },
    "nemotron-3.5-lightning-30b": {
      "name": "Nemotron 3.5 Lightning 30B",
      "grades": {
        "overall": 2,
        "reasoning": 3,
        "coding": 2
      },
      "evidence": "maker-reported",
      "reference": "nvidia/nvidia/nemotron-3.5-lightning-30b-a3b"
    },
    "qwen3.5-397b-a17b": {
      "name": "Qwen3.5 397B A17B",
      "grades": {
        "overall": 4,
        "reasoning": 4,
        "coding": 5,
        "agent": 5
      },
      "evidence": {
        "overall": "independent",
        "reasoning": "independent",
        "coding": "maker-reported",
        "agent": "maker-reported"
      }
    },
    "qwen3.5-9b": {
      "name": "Qwen3.5 9B",
      "grades": {
        "overall": 2,
        "reasoning": 3,
        "coding": 1,
        "agent": 1
      },
      "evidence": "independent"
    },
    "qwen3.7-flash": {
      "name": "Qwen3.7 Flash",
      "grades": {
        "overall": 4,
        "reasoning": 4
      },
      "evidence": "independent",
      "reference": "modelstudio-api/qwen3.7-flash"
    },
    "qwen3.7-plus": {
      "name": "Qwen3.7 Plus",
      "grades": {
        "overall": 4,
        "reasoning": 5,
        "coding": 6,
        "agent": 6
      },
      "evidence": {
        "overall": "independent",
        "reasoning": "independent",
        "coding": "maker-reported",
        "agent": "maker-reported"
      },
      "reference": "modelstudio-api/qwen3.7-plus"
    },
    "qwen3.8-27b": {
      "name": "Qwen3.8 27B",
      "grades": {
        "overall": 5,
        "reasoning": 5,
        "agent": 7
      },
      "evidence": {
        "overall": "independent",
        "reasoning": "maker-reported",
        "agent": "maker-reported"
      }
    },
    "qwen3.8-flash": {
      "name": "Qwen3.8 Flash",
      "grades": {
        "overall": 6,
        "reasoning": 6
      },
      "evidence": "maker-reported",
      "reference": "modelstudio-api/qwen3.8-flash"
    },
    "qwen3.8-max": {
      "name": "Qwen3.8 Max",
      "grades": {
        "overall": 7,
        "reasoning": 6,
        "agent": 7
      },
      "evidence": {
        "overall": "independent",
        "reasoning": "independent",
        "agent": "maker-reported"
      },
      "reference": "modelstudio-api/qwen3.8-max"
    },
    "venice-uncensored-1.2": {
      "name": "Venice Uncensored 1.2",
      "reference": "venice/venice-uncensored-1-2"
    }
  }
}
`;

export const BUNDLED_CATALOGUE_PROVIDER_BYTES: Readonly<Record<string, string>> = {
  anthropic: `{
  "provider": "anthropic",
  "links": {
    "models": "https://platform.claude.com/docs/en/models/overview",
    "pricing": "https://platform.claude.com/docs/en/about-claude/pricing",
    "deprecations": "https://platform.claude.com/docs/en/about-claude/model-deprecations",
    "changelog": "https://platform.claude.com/docs/en/release-notes/overview",
    "docs": "https://platform.claude.com/docs/en/api/overview",
    "status": "https://status.claude.com/",
    "keys": "https://platform.claude.com/settings/keys",
    "terms": "https://www.anthropic.com/legal/commercial-terms",
    "dataUse": "https://platform.claude.com/docs/en/manage-claude/api-and-data-retention",
    "subscriptionTerms": "https://www.anthropic.com/legal/consumer-terms",
    "subscriptionDataUse": "https://privacy.claude.com/en/articles/10023580-is-my-data-used-for-model-training",
    "modelsEndpoint": {
      "url": "https://api.anthropic.com/v1/models",
      "auth": "key"
    }
  },
  "account": {
    "billingNote": "A Claude Pro or Max sign-in uses your plan's usage limits, shared with Claude. An API key is billed per token at standard API rates.",
    "plan": "oauth"
  },
  "billing": {
    "perToken": true,
    "plan": true
  },
  "speedSource": {
    "basis": "measured",
    "url": "https://artificialanalysis.ai/providers/anthropic",
    "readAt": "2026-09-24",
    "note": "Artificial Analysis's measurements of this provider's own API (end-to-end time for 500 tokens), graded 0 to 10; its figures are not published here"
  },
  "models": [
    {
      "id": "claude-opus-5-5",
      "name": "Claude Opus 5.5",
      "family": "claude-opus-5.5",
      "alias": "opus",
      "harnessNames": {
        "claude": "opus",
        "claude-cli": "opus"
      },
      "recommended": true,
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 4,
        "output": 20,
        "cacheRead": 0.2,
        "cacheWrite": 8
      },
      "grades": {
        "power": 10,
        "speed": 4,
        "cost": 8
      },
      "tokenizerFamily": "anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "high",
        "adaptive": true,
        "note": "Always thinks; reasoning cannot be switched off. Anthropic's own default effort is medium."
      },
      "compat": {
        "supportsDeferredToolUniverse": true,
        "anthropicAdaptiveThinking": true
      },
      "params": {
        "cache_control": {
          "type": "ephemeral",
          "ttl": "1h"
        }
      },
      "systemRoleMessages": true,
      "forcedToolChoice": false,
      "releasedAt": "2026-09-22",
      "tagline": "Flagship Claude for long-running agentic coding and knowledge work",
      "description": "Claude Opus 5.5 (22 Sep 2026): Anthropic's latest Opus, built for long-running agentic coding and knowledge work. Anthropic reports it performs at Fable 5.1's level on most work, ahead of it on agentic coding, knowledge work and computer use, and about 40% cheaper to run than Opus 5 on typical workloads. Sharper reading of charts, diagrams and screenshots. 1M-token context, 128K output, adaptive thinking always on. $4/$20 per 1M tokens with $0.20 cache reads.",
      "docs": "https://platform.claude.com/docs/en/models/opus-5-5/overview",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "claude-fable-5-1",
      "name": "Claude Fable 5.1",
      "family": "claude-fable-5.1",
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 10,
        "output": 50,
        "cacheRead": 0.25,
        "cacheWrite": 20
      },
      "grades": {
        "power": 9,
        "speed": 3,
        "cost": 9
      },
      "tokenizerFamily": "anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "high",
        "adaptive": true,
        "note": "Always thinks — reasoning cannot be switched off."
      },
      "compat": {
        "supportsDeferredToolUniverse": true,
        "anthropicAdaptiveThinking": true
      },
      "params": {
        "cache_control": {
          "type": "ephemeral",
          "ttl": "1h"
        }
      },
      "systemRoleMessages": true,
      "forcedToolChoice": false,
      "releasedAt": "2026-09-01",
      "tagline": "Mythos-class Claude, at 2.5x Opus 5.5's price",
      "description": "Claude Fable 5.1 (1 Sep 2026): Anthropic's most capable model, the Mythos-class tier above Opus. It extends Fable 5 at the same $10/$50 per 1M token pricing but cuts cache reads by 75% to $0.25, roughly 25% cheaper for typical workloads and up to about 45% cheaper for highly agentic, long-context loops. Stronger long-horizon agentic coding, multistep research and document, spreadsheet and slide work. 1M-token context, 128K output, adaptive thinking always on. 2.5x Opus 5.5's input/output price, and Anthropic reports Opus 5.5 matches it on most work, so route it at work that earns it.",
      "docs": "https://platform.claude.com/docs/en/models/fable-5-1/overview",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "claude-sonnet-5",
      "name": "Claude Sonnet 5",
      "family": "claude-sonnet-5",
      "alias": "sonnet",
      "harnessNames": {
        "claude": "default",
        "claude-cli": "sonnet"
      },
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 2,
        "output": 10,
        "cacheRead": 0.2,
        "cacheWrite": 4
      },
      "grades": {
        "power": 6,
        "speed": 6,
        "powerOff": 4,
        "cost": 7
      },
      "tokenizerFamily": "anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "off",
          "minimal",
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "high",
        "adaptive": true,
        "note": "Thinking is on by default; off is an explicit opt-out."
      },
      "compat": {
        "supportsDeferredToolUniverse": true,
        "anthropicAdaptiveThinking": true
      },
      "params": {
        "cache_control": {
          "type": "ephemeral",
          "ttl": "1h"
        }
      },
      "releasedAt": "2026-06-30",
      "tagline": "Best speed-to-intelligence Claude: near-Opus coding at Sonnet cost",
      "description": "Claude Sonnet 5 (30 Jun 2026): the next-generation Sonnet, reaching near-Opus quality on coding and agentic work at mid-tier price. Adaptive thinking on by default with low-to-max effort, high-resolution vision, a 1M-token context and 128K output. $2/$10 per 1M tokens. Uses a new tokenizer that produces ~30% more tokens than Sonnet 4.6.",
      "docs": "https://platform.claude.com/docs/en/models/sonnet-5/overview",
      "knowledgeCutoff": "2026-01"
    },
    {
      "id": "claude-haiku-4-5-20251001",
      "name": "Claude Haiku 4.5",
      "family": "claude-haiku-4.5",
      "harnessNames": {
        "claude": "haiku",
        "claude-cli": "haiku"
      },
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 200000,
      "maxTokens": 64000,
      "cost": {
        "input": 1,
        "output": 5,
        "cacheRead": 0.1,
        "cacheWrite": 2
      },
      "grades": {
        "power": 3,
        "speed": 3,
        "powerOff": 3,
        "cost": 6
      },
      "tokenizerFamily": "anthropic-pre-4.7",
      "capabilities": {
        "agentic": "limited",
        "tool-use": "limited",
        "reasoning": "limited",
        "chat": "native",
        "passthrough": "native"
      },
      "effort": {
        "levels": [
          "off",
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "native": "off",
        "default": "high",
        "note": "Budget-based thinking only."
      },
      "params": {
        "cache_control": {
          "type": "ephemeral",
          "ttl": "1h"
        }
      },
      "releasedAt": "2025-10-15",
      "tagline": "Fastest, cheapest Claude; near-frontier quality",
      "description": "Haiku 4.5 (15 Oct 2025): around 4-5x faster than Sonnet 4.5 at a fraction of the cost, while reaching about 90% of Sonnet 4.5's agentic-coding quality. 200k-token context, priced $1/$5. Ideal for high-volume, latency-sensitive work.",
      "docs": "https://platform.claude.com/docs/en/models/haiku-4-5/overview",
      "knowledgeCutoff": "2025-02"
    }
  ],
  "superseded": {
    "claude-opus-4": "claude-opus-5-5",
    "claude-opus-4-1": "claude-opus-5-5",
    "claude-opus-4-5": "claude-opus-5-5",
    "claude-opus-4-6": "claude-opus-5-5",
    "claude-opus-4-7": "claude-opus-5-5",
    "claude-opus-4-8": "claude-opus-5-5",
    "claude-opus-5": "claude-opus-5-5",
    "claude-sonnet-4": "claude-sonnet-5",
    "claude-sonnet-4-5": "claude-sonnet-5",
    "claude-sonnet-4-6": "claude-sonnet-5",
    "claude-fable-5": "claude-fable-5-1",
    "opus-4": "claude-opus-5-5",
    "opus-4.5": "claude-opus-5-5",
    "opus-4.6": "claude-opus-5-5",
    "sonnet-4.0": "claude-sonnet-5",
    "sonnet-4.1": "claude-sonnet-5",
    "sonnet-4.5": "claude-sonnet-5",
    "sonnet-4.6": "claude-sonnet-5",
    "claude-sonnet-4-0": "claude-sonnet-5",
    "claude-sonnet-4-1": "claude-sonnet-5",
    "haiku-3.5": "claude-haiku-4-5-20251001",
    "claude-haiku-3-5": "claude-haiku-4-5-20251001"
  },
  "removed": [],
  "disabled": [
    {
      "id": "claude-sonnet-4-6",
      "name": "Claude Sonnet 4.6",
      "family": "claude-sonnet-4.6",
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 1000000,
      "maxTokens": 64000,
      "cost": {
        "input": 3,
        "output": 15,
        "cacheRead": 0.3,
        "cacheWrite": 6
      },
      "grades": {
        "power": 5,
        "speed": 1,
        "powerOff": 4,
        "cost": 8
      },
      "tokenizerFamily": "anthropic-pre-4.7",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "off",
          "minimal",
          "low",
          "medium",
          "high",
          "max",
          "adaptive"
        ],
        "native": "off",
        "default": "high",
        "adaptive": true
      },
      "params": {
        "cache_control": {
          "type": "ephemeral",
          "ttl": "1h"
        }
      },
      "releasedAt": "2026-02-17",
      "tagline": "Flagship-class quality at mid-tier cost",
      "description": "Sonnet 4.6 (17 Feb 2026): matches older Opus-class quality on long-horizon coding, with a big computer-use jump (72.5% OSWorld-Verified). 1M-token context, priced from $3/$15. Often preferred over the previous Opus."
    }
  ]
}
`,
  openai: `{
  "provider": "openai",
  "links": {
    "models": "https://developers.openai.com/api/docs/models",
    "pricing": "https://developers.openai.com/api/docs/pricing",
    "deprecations": "https://developers.openai.com/api/docs/deprecations",
    "changelog": "https://developers.openai.com/api/docs/changelog",
    "docs": "https://developers.openai.com/api/reference/overview",
    "status": "https://status.openai.com/",
    "keys": "https://platform.openai.com/settings/organization/api-keys",
    "terms": "https://openai.com/policies/services-agreement/",
    "dataUse": "https://developers.openai.com/api/docs/guides/your-data",
    "modelsEndpoint": {
      "url": "https://api.openai.com/v1/models",
      "auth": "key"
    }
  },
  "billing": {
    "perToken": true,
    "plan": false
  },
  "speedSource": {
    "basis": "measured",
    "url": "https://artificialanalysis.ai/providers/openai",
    "readAt": "2026-09-24",
    "note": "Artificial Analysis's measurements of this provider's own API (end-to-end time for 500 tokens), graded 0 to 10; its figures are not published here"
  },
  "models": [
    {
      "id": "gpt-6-astra",
      "name": "GPT-6 Astra",
      "family": "gpt-6-astra",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 10,
        "output": 50,
        "cacheRead": 1,
        "cacheWrite": 0
      },
      "grades": {
        "power": 9,
        "speed": 4,
        "cost": 10
      },
      "tokenizerFamily": "openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high",
          "xhigh",
          "max"
        ],
        "native": "medium",
        "default": "high"
      },
      "fast": {
        "kind": "service-tier",
        "tier": "priority"
      },
      "compat": {
        "supportsToolSearch": true,
        "supportsExplicitPromptCacheMode": true
      },
      "releasedAt": "2026-09-03",
      "tagline": "OpenAI's GPT-6 frontier tier, at 5x GPT-6 Sol's price",
      "description": "GPT-6 Astra (3 Sep 2026): OpenAI's first GPT-6 model and a generational step above the GPT-5.6 line for the hardest reasoning, coding and agentic work. 1.05M-token context (922k of it input), 128k-token output cap, and reasoning effort from low through max that cannot be switched off. At $10/$50 per 1M tokens it is five times GPT-6 Sol, so route it at work that earns it. Rollout is phased and began with OpenAI's cybersecurity access programme, so an account outside it may not resolve the id yet.",
      "docs": "https://developers.openai.com/api/docs/models/gpt-6-astra",
      "knowledgeCutoff": "2026-04-30"
    },
    {
      "id": "gpt-6-sol",
      "name": "GPT-6 Sol",
      "family": "gpt-6-sol",
      "defaultFor": [
        "image-description"
      ],
      "alias": "gpt",
      "recommended": true,
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 2,
        "output": 10,
        "cacheRead": 0.2,
        "cacheWrite": 2.5
      },
      "grades": {
        "power": 8,
        "speed": 5,
        "powerOff": 5,
        "cost": 7
      },
      "tokenizerFamily": "openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "off",
          "low",
          "medium",
          "high",
          "xhigh",
          "max"
        ],
        "native": "medium",
        "default": "high",
        "toggles": {
          "verbosity": true
        }
      },
      "fast": {
        "kind": "service-tier",
        "tier": "priority"
      },
      "compat": {
        "supportsToolSearch": true,
        "supportsExplicitPromptCacheMode": true
      },
      "releasedAt": "2026-09-22",
      "tagline": "Workhorse GPT-6 for coding and everyday work",
      "description": "GPT-6 Sol (22 Sep 2026): built for complex coding and agentic workflows, bringing much of GPT-6 Astra's strengths into a faster, cheaper model. OpenAI reports about half as many mistakes as GPT-5.6 Sol, with stronger factual reliability and clearer communication. 1.05M-token context (922k of it input), 128k-token output cap and reasoning effort from none through max. $2/$10 per 1M tokens.",
      "docs": "https://developers.openai.com/api/docs/models/gpt-6-sol",
      "knowledgeCutoff": "2026-04-20"
    },
    {
      "id": "gpt-image-2",
      "name": "GPT Image 2",
      "reasoning": false,
      "input": [
        "text"
      ],
      "tokenizerFamily": "openai",
      "capabilities": {
        "agentic": "limited",
        "vision": "unsupported",
        "image": "native",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2026-04-21",
      "tagline": "OpenAI image generation",
      "description": "gpt-image-2: OpenAI's current image generation model, billed per token on the API ($5 text in, $8 image in, $30 out per 1M). An image-generation specialist -- it does not chat or drive agent loops.",
      "docs": "https://developers.openai.com/api/docs/models/gpt-image-2"
    }
  ],
  "superseded": {
    "gpt-5.4": "gpt-6-sol",
    "gpt-5.4-mini": "gpt-6-sol",
    "gpt-5.4-nano": "gpt-6-sol",
    "gpt-5.4-pro": "gpt-6-astra",
    "gpt-5.5": "gpt-6-sol",
    "gpt-5.5-pro": "gpt-6-astra",
    "gpt-image-1": "gpt-image-2",
    "gpt-5.6-sol": "gpt-6-sol",
    "gpt-5.6-terra": "gpt-6-sol",
    "gpt-5.6-luna": "gpt-6-sol"
  },
  "removed": [],
  "disabled": [
    {
      "id": "gpt-6-luna",
      "name": "GPT-6 Luna",
      "family": "gpt-6-luna",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 0.1,
        "output": 0.5,
        "cacheRead": 0.01,
        "cacheWrite": 0.125
      },
      "grades": {
        "power": 6,
        "speed": 6,
        "powerOff": 3,
        "cost": 3
      },
      "tokenizerFamily": "openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "off",
          "low",
          "medium",
          "high",
          "xhigh",
          "max"
        ],
        "native": "medium",
        "default": "high",
        "toggles": {
          "verbosity": true
        }
      },
      "fast": {
        "kind": "service-tier",
        "tier": "priority"
      },
      "compat": {
        "supportsToolSearch": true,
        "supportsExplicitPromptCacheMode": true
      },
      "releasedAt": "2026-09-22",
      "tagline": "OpenAI's most efficient model for high-volume work",
      "description": "GPT-6 Luna (22 Sep 2026): OpenAI's most efficient model for focused, high-volume tasks such as summarisation, extraction and focused coding, built on GPT-6 Astra's advances. 1.05M-token context (922k of it input), 128k-token output cap and reasoning effort from none through max. $0.10/$0.50 per 1M tokens.",
      "docs": "https://developers.openai.com/api/docs/models/gpt-6-luna",
      "knowledgeCutoff": "2026-05-18"
    },
    {
      "id": "gpt-5.3",
      "name": "GPT-5.3",
      "family": "gpt-5.3",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 6,
        "speed": 1,
        "cost": 0
      },
      "tokenizerFamily": "openai-o200k",
      "capabilities": {
        "agentic": "native"
      },
      "effort": {
        "levels": [
          "off",
          "minimal",
          "low",
          "medium",
          "high",
          "adaptive"
        ],
        "native": "off",
        "default": "medium"
      },
      "tagline": "Earlier GPT-5 series model; tone-focused update",
      "description": "GPT-5.3: an earlier GPT-5.x release focused on tone, relevance and conversational flow, since superseded by GPT-5.4 and GPT-5.5. Exact release date unconfirmed."
    }
  ],
  "speech": {
    "models": [
      {
        "id": "gpt-4o-mini-tts",
        "name": "GPT-4o mini TTS",
        "defaultFor": [
          "speech",
          "narration"
        ],
        "voices": [
          "alloy",
          "ash",
          "ballad",
          "coral",
          "echo",
          "fable",
          "nova",
          "onyx",
          "sage",
          "shimmer",
          "verse",
          "marin",
          "cedar"
        ],
        "instructions": true,
        "price": {
          "textInput": 0.6,
          "audioOutput": 12
        },
        "releasedAt": "2025-03-20",
        "tagline": "Fast, natural voices that take speaking instructions",
        "docs": "https://developers.openai.com/api/docs/models/gpt-4o-mini-tts"
      },
      {
        "id": "tts-1",
        "name": "TTS-1",
        "voices": [
          "alloy",
          "ash",
          "coral",
          "echo",
          "fable",
          "onyx",
          "nova",
          "sage",
          "shimmer"
        ],
        "price": {
          "perMillionCharacters": 15
        },
        "releasedAt": "2023-11-06",
        "tagline": "Classic low-latency speech",
        "docs": "https://developers.openai.com/api/docs/models/tts-1"
      },
      {
        "id": "tts-1-hd",
        "name": "TTS-1 HD",
        "voices": [
          "alloy",
          "ash",
          "coral",
          "echo",
          "fable",
          "onyx",
          "nova",
          "sage",
          "shimmer"
        ],
        "price": {
          "perMillionCharacters": 30
        },
        "releasedAt": "2023-11-06",
        "tagline": "Classic higher-fidelity speech",
        "docs": "https://developers.openai.com/api/docs/models/tts-1-hd"
      }
    ],
    "superseded": {},
    "removed": [],
    "disabled": []
  },
  "transcription": {
    "models": [
      {
        "id": "gpt-4o-mini-transcribe",
        "name": "GPT-4o mini Transcribe",
        "defaultFor": [
          "transcription",
          "realtime-transcription"
        ],
        "realtime": true,
        "price": {
          "audioInput": 1.25,
          "textOutput": 5
        },
        "releasedAt": "2025-03-20",
        "tagline": "Low-latency transcription, live or from a file",
        "docs": "https://developers.openai.com/api/docs/models/gpt-4o-mini-transcribe",
        "retiresOn": "2027-02-26"
      },
      {
        "id": "gpt-transcribe",
        "name": "GPT Transcribe",
        "realtime": true,
        "price": {
          "perMinute": 0.0045
        },
        "releasedAt": "2026-07-28",
        "tagline": "OpenAI's most accurate transcription, live or from a file",
        "docs": "https://developers.openai.com/api/docs/models/gpt-transcribe"
      }
    ],
    "superseded": {
      "gpt-4o-transcribe": "gpt-transcribe",
      "whisper-1": "gpt-transcribe"
    },
    "removed": [],
    "disabled": []
  },
  "realtime": {
    "models": [
      {
        "id": "gpt-realtime-2.1",
        "name": "GPT Realtime 2.1",
        "defaultFor": [
          "realtime-voice"
        ],
        "voices": [
          "alloy",
          "ash",
          "ballad",
          "coral",
          "echo",
          "sage",
          "shimmer",
          "verse",
          "marin",
          "cedar"
        ],
        "price": {
          "textInput": 4,
          "textCachedInput": 0.4,
          "textOutput": 24,
          "audioInput": 32,
          "audioCachedInput": 0.4,
          "audioOutput": 64,
          "imageInput": 5
        },
        "releasedAt": "2026-07-06",
        "tagline": "OpenAI's most capable live voice, with reasoning",
        "docs": "https://developers.openai.com/api/docs/models/gpt-realtime-2.1"
      },
      {
        "id": "gpt-realtime-2.1-mini",
        "name": "GPT Realtime 2.1 mini",
        "voices": [
          "alloy",
          "ash",
          "ballad",
          "coral",
          "echo",
          "sage",
          "shimmer",
          "verse",
          "marin",
          "cedar"
        ],
        "price": {
          "textInput": 0.6,
          "textCachedInput": 0.06,
          "textOutput": 2.4,
          "audioInput": 10,
          "audioCachedInput": 0.3,
          "audioOutput": 20,
          "imageInput": 0.8
        },
        "releasedAt": "2026-07-06",
        "tagline": "Faster, lower-cost live voice, with reasoning",
        "docs": "https://developers.openai.com/api/docs/models/gpt-realtime-2.1-mini"
      }
    ],
    "superseded": {
      "gpt-realtime": "gpt-realtime-2.1",
      "gpt-realtime-mini": "gpt-realtime-2.1-mini",
      "gpt-4o-realtime-preview": "gpt-realtime-2.1",
      "gpt-4o-mini-realtime-preview": "gpt-realtime-2.1-mini"
    },
    "removed": [],
    "disabled": []
  },
  "embedding": {
    "models": [
      {
        "id": "text-embedding-3-small",
        "name": "Text Embedding 3 Small",
        "defaultFor": [
          "embedding"
        ],
        "input": [
          "text"
        ],
        "dimensions": 1536,
        "maxInputTokens": 8192,
        "price": {
          "textInput": 0.02
        },
        "releasedAt": "2024-01-25",
        "tagline": "Cheap, capable text embeddings",
        "docs": "https://developers.openai.com/api/docs/models/text-embedding-3-small"
      },
      {
        "id": "text-embedding-3-large",
        "name": "Text Embedding 3 Large",
        "input": [
          "text"
        ],
        "dimensions": 3072,
        "maxInputTokens": 8192,
        "price": {
          "textInput": 0.13
        },
        "releasedAt": "2024-01-25",
        "tagline": "OpenAI's most capable text embeddings",
        "docs": "https://developers.openai.com/api/docs/models/text-embedding-3-large"
      },
      {
        "id": "text-embedding-ada-002",
        "name": "Text Embedding Ada 002",
        "input": [
          "text"
        ],
        "dimensions": 1536,
        "maxInputTokens": 8192,
        "price": {
          "textInput": 0.1
        },
        "tagline": "OpenAI's older embedding model",
        "docs": "https://developers.openai.com/api/docs/models/text-embedding-ada-002"
      }
    ],
    "superseded": {},
    "removed": [],
    "disabled": []
  }
}
`,
  "openai-codex": `{
  "provider": "openai-codex",
  "links": {
    "models": "https://learn.chatgpt.com/docs/models",
    "pricing": "https://learn.chatgpt.com/docs/pricing",
    "deprecations": "https://learn.chatgpt.com/docs/models#deprecated-codex-models",
    "changelog": "https://learn.chatgpt.com/docs/changelog",
    "docs": "https://learn.chatgpt.com/docs",
    "status": "https://status.openai.com/",
    "terms": "https://openai.com/policies/row-terms-of-use/",
    "dataUse": "https://help.openai.com/en/articles/5722486-how-your-data-is-used-to-improve-model-performance",
    "modelsEndpoint": {
      "url": "https://chatgpt.com/backend-api/codex/models",
      "auth": "sign-in"
    }
  },
  "account": {
    "billingNote": "Usage draws on your ChatGPT plan's Codex usage limits. Past them, Plus and Pro can buy credits to keep working.",
    "plan": "always"
  },
  "billing": {
    "perToken": false,
    "plan": true
  },
  "speedSource": {
    "basis": "borrowed",
    "note": "nothing measures the ChatGPT sign-in's endpoint; each row takes OpenAI's API timing"
  },
  "models": [
    {
      "id": "gpt-6-astra",
      "name": "GPT-6 Astra",
      "family": "gpt-6-astra",
      "api": "openai-codex-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 872000,
      "maxTokens": 128000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 9,
        "speed": 4,
        "cost": 0
      },
      "tokenizerFamily": "openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high",
          "xhigh",
          "max"
        ],
        "native": "medium",
        "default": "high"
      },
      "fast": {
        "kind": "service-tier",
        "tier": "priority"
      },
      "compat": {
        "supportsToolSearch": true
      },
      "releasedAt": "2026-09-03",
      "tagline": "GPT-6 frontier tier on the ChatGPT subscription",
      "description": "GPT-6 Astra (3 Sep 2026) on the ChatGPT subscription surface: OpenAI's first GPT-6 model, a generational step above the GPT-5.6 tiers for the hardest reasoning, coding and agentic work. Plan-gated: confirmed for Pro, Business and Enterprise plans, and OpenAI's own pages disagree on Plus. The rollout is phased over days, so an eligible account may not see it immediately. Reasoning effort from low through max, plus a Fast tier. Plan-billed, so no per-token price.",
      "docs": "https://developers.openai.com/api/docs/models/gpt-6-astra",
      "knowledgeCutoff": "2026-04-30"
    },
    {
      "id": "gpt-6-sol",
      "name": "GPT-6 Sol",
      "family": "gpt-6-sol",
      "recommended": true,
      "api": "openai-codex-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 872000,
      "maxTokens": 128000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 5,
        "cost": 0
      },
      "tokenizerFamily": "openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high",
          "xhigh",
          "max"
        ],
        "native": "medium",
        "default": "high",
        "toggles": {
          "verbosity": true
        }
      },
      "fast": {
        "kind": "service-tier",
        "tier": "priority"
      },
      "compat": {
        "supportsToolSearch": true
      },
      "releasedAt": "2026-09-22",
      "tagline": "Workhorse GPT-6 for coding and everyday work",
      "description": "GPT-6 Sol (22 Sep 2026) on the ChatGPT subscription surface: built for complex coding and agentic workflows, with stronger factual reliability and clearer communication than GPT-5.6 Sol. On Plus, Pro, Business, Enterprise and Edu plans in ChatGPT Work and Codex, rolling out, and Enterprise administrators must enable it. Reasoning effort from low through max, plus a Fast tier. Plan-billed, so no per-token price.",
      "docs": "https://developers.openai.com/api/docs/models/gpt-6-sol",
      "knowledgeCutoff": "2026-04-20"
    },
    {
      "id": "gpt-image-2",
      "name": "GPT Image 2",
      "reasoning": false,
      "input": [
        "text",
        "image"
      ],
      "tokenizerFamily": "openai-codex",
      "capabilities": {
        "agentic": "limited",
        "image": "native",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2026-04-21",
      "tagline": "ChatGPT-subscription image generation",
      "description": "gpt-image-2: OpenAI's image generation model, billed to the connected ChatGPT plan's quota rather than API credits. Supports reference-image edits. An image-generation specialist -- it does not chat or drive agent loops. The ChatGPT surface serves a fixed size and quality: size, aspect-ratio and resolution overrides are not honoured.",
      "docs": "https://developers.openai.com/api/docs/models/gpt-image-2"
    }
  ],
  "superseded": {
    "gpt-5.4": "gpt-6-sol",
    "gpt-5.4-mini": "gpt-6-sol",
    "gpt-5.5": "gpt-6-sol",
    "gpt-5.6-sol": "gpt-6-sol",
    "gpt-5.6-terra": "gpt-6-sol",
    "gpt-5.6-luna": "gpt-6-sol"
  },
  "removed": [
    {
      "idPattern": "gpt-5[.-]3-codex",
      "flags": "i"
    },
    {
      "idPattern": "gpt-5[.-][45]-codex",
      "flags": "i",
      "anyProvider": true
    }
  ],
  "disabled": [
    {
      "id": "gpt-6-luna",
      "name": "GPT-6 Luna",
      "family": "gpt-6-luna",
      "api": "openai-codex-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 872000,
      "maxTokens": 128000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 6,
        "speed": 6,
        "cost": 0
      },
      "tokenizerFamily": "openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high",
          "xhigh",
          "max"
        ],
        "native": "medium",
        "default": "high",
        "toggles": {
          "verbosity": true
        }
      },
      "fast": {
        "kind": "service-tier",
        "tier": "priority"
      },
      "compat": {
        "supportsToolSearch": true
      },
      "releasedAt": "2026-09-22",
      "tagline": "Most efficient GPT-6 for focused, high-volume work",
      "description": "GPT-6 Luna (22 Sep 2026) on the ChatGPT subscription surface: OpenAI's most efficient model for focused, high-volume tasks, including summarisation, extraction and focused coding. On Plus, Pro, Business, Enterprise and Edu plans in ChatGPT Work and Codex, and in the desktop app for Free and Go. Reasoning effort from low through max, plus a Fast tier. Plan-billed, so no per-token price.",
      "docs": "https://developers.openai.com/api/docs/models/gpt-6-luna",
      "knowledgeCutoff": "2026-05-18"
    }
  ]
}
`,
  xai: `{
  "provider": "xai",
  "links": {
    "models": "https://docs.x.ai/developers/models",
    "pricing": "https://docs.x.ai/developers/pricing",
    "changelog": "https://docs.x.ai/developers/release-notes",
    "docs": "https://docs.x.ai/developers/rest-api-reference/inference",
    "status": "https://status.x.ai/",
    "keys": "https://console.x.ai/team/default/api-keys",
    "terms": "https://x.ai/legal/terms-of-service-enterprise",
    "dataUse": "https://docs.x.ai/developers/faq/security",
    "subscriptionTerms": "https://x.ai/legal/terms-of-service",
    "subscriptionDataUse": "https://x.ai/legal/faq",
    "modelsEndpoint": {
      "url": "https://api.x.ai/v1/models",
      "auth": "key"
    }
  },
  "account": {
    "billingNote": "A SuperGrok or X Premium+ sign-in uses your subscription. An API key is billed per token against your xAI API credits.",
    "plan": "oauth"
  },
  "billing": {
    "perToken": true,
    "plan": true
  },
  "speedSource": {
    "basis": "measured",
    "url": "https://artificialanalysis.ai/providers/xai",
    "readAt": "2026-09-24",
    "note": "Artificial Analysis's measurements of this provider's own API (end-to-end time for 500 tokens), graded 0 to 10; its figures are not published here"
  },
  "models": [
    {
      "id": "grok-4.7",
      "name": "Grok 4.7",
      "family": "grok-4.7",
      "recommended": true,
      "defaultFor": [
        "web-search"
      ],
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 500000,
      "maxTokens": 64000,
      "cost": {
        "input": 2,
        "output": 6,
        "cacheRead": 0.5,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 5,
        "cost": 7
      },
      "tokenizerFamily": "xai",
      "capabilities": {
        "agentic": "native",
        "tool-use": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high",
          "xhigh"
        ],
        "native": "high",
        "default": "high"
      },
      "releasedAt": "2026-09-21",
      "tagline": "xAI's frontier Grok for coding, agentic and knowledge work",
      "description": "Grok 4.7 (21 Sep 2026): xAI's most capable model for coding, agentic tasks and knowledge work, on a new, larger base model with a longer reinforcement-learning run. It works longer on difficult tasks and checks its own work more carefully, at Grok 4.6's price and speed: $2/$6 per 1M in/out ($0.50 cached input), doubling above a 200k long-context band. 500k-token context, text-plus-image input.",
      "docs": "https://docs.x.ai/developers/models/grok-4.7",
      "knowledgeCutoff": "2026-05"
    },
    {
      "id": "grok-4.20-0309-reasoning",
      "name": "Grok 4.20 Reasoning",
      "family": "grok-4.20-reasoning",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 64000,
      "cost": {
        "input": 1.25,
        "output": 2.5,
        "cacheRead": 0.2,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 2,
        "cost": 6
      },
      "tokenizerFamily": "xai",
      "capabilities": {
        "agentic": "native",
        "tool-use": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Reasoning variant; use the separate non-reasoning model to disable thinking."
      },
      "releasedAt": "2026-04-07",
      "tagline": "Fast, low-hallucination agentic model with fixed reasoning",
      "description": "Grok 4.20 Reasoning (7 Apr 2026): the reasoning variant of xAI's fast, prompt-adherent 1M-context model, with text-plus-image input, structured outputs and agentic function calling. This exact dated id is served to the configured EU account.",
      "docs": "https://docs.x.ai/developers/models/grok-4.20-0309-reasoning"
    },
    {
      "id": "grok-4.20-0309-non-reasoning",
      "name": "Grok 4.20 Non-Reasoning",
      "family": "grok-4.20-non-reasoning",
      "api": "openai-responses",
      "reasoning": false,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 64000,
      "cost": {
        "input": 1.25,
        "output": 2.5,
        "cacheRead": 0.2,
        "cacheWrite": 0
      },
      "grades": {
        "power": 3,
        "speed": 6,
        "cost": 6
      },
      "tokenizerFamily": "xai",
      "capabilities": {
        "agentic": "limited",
        "tool-use": "native",
        "reasoning": "limited",
        "chat": "native"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2026-04-07",
      "tagline": "Fast 1M-context Grok 4.20 without reasoning latency",
      "description": "Grok 4.20 Non-Reasoning (7 Apr 2026): the low-latency variant of xAI's prompt-adherent 1M-context model, with text-plus-image input, structured outputs and function calling but no reasoning pass.",
      "docs": "https://docs.x.ai/developers/models/grok-4.20-0309-non-reasoning"
    },
    {
      "id": "grok-build-0.1",
      "name": "Grok Build 0.1",
      "family": "grok-build-0.1",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 256000,
      "maxTokens": 64000,
      "cost": {
        "input": 1,
        "output": 2,
        "cacheRead": 0.2,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 0,
        "cost": 6
      },
      "tokenizerFamily": "xai",
      "capabilities": {
        "agentic": "limited",
        "tool-use": "limited",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always-on reasoning — not adjustable."
      },
      "releasedAt": "2026-05-29",
      "tagline": "xAI's coding model behind the Grok Build agent",
      "description": "grok-build-0.1 (29 May 2026): the public-beta API coding model powering xAI's Grok Build terminal agent. 256k-token context, text-plus-image input, 70.8% on SWE-Bench Verified. Tuned for software engineering and complex build tasks.",
      "docs": "https://docs.x.ai/developers/models/grok-build-0.1"
    },
    {
      "id": "grok-imagine-image-2.0",
      "name": "Grok Imagine Image 2.0",
      "reasoning": false,
      "input": [
        "text"
      ],
      "tokenizerFamily": "xai",
      "capabilities": {
        "agentic": "limited",
        "vision": "unsupported",
        "image": "native",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "tagline": "xAI's recommended image generation model",
      "description": "grok-imagine-image-2.0: xAI's current Grok Imagine image model and the one xAI recommends, billed $0.04 per image. Takes aspect ratio and 1K/2K resolution. An image-generation specialist -- it does not chat or drive agent loops.",
      "docs": "https://docs.x.ai/developers/models/grok-imagine-image-2.0"
    },
    {
      "id": "grok-imagine-image-quality",
      "name": "Grok Imagine Image Quality",
      "reasoning": false,
      "input": [
        "text"
      ],
      "tokenizerFamily": "xai",
      "capabilities": {
        "agentic": "limited",
        "vision": "unsupported",
        "image": "native",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "tagline": "Highest-quality Grok Imagine output",
      "description": "grok-imagine-image-quality: the highest-quality Grok Imagine tier, billed $0.05 per image. Takes aspect ratio and 1K/2K resolution. An image-generation specialist -- it does not chat or drive agent loops.",
      "docs": "https://docs.x.ai/developers/models/grok-imagine-image-quality",
      "retiresOn": "2026-11-02"
    },
    {
      "id": "grok-imagine-image",
      "name": "Grok Imagine Image",
      "reasoning": false,
      "input": [
        "text"
      ],
      "tokenizerFamily": "xai",
      "capabilities": {
        "agentic": "limited",
        "vision": "unsupported",
        "image": "native",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "tagline": "Cheapest Grok Imagine tier",
      "description": "grok-imagine-image: the base Grok Imagine image model, billed $0.02 per image. Takes aspect ratio and 1K/2K resolution. An image-generation specialist -- it does not chat or drive agent loops.",
      "docs": "https://docs.x.ai/developers/models/grok-imagine-image"
    }
  ],
  "superseded": {
    "grok-4.6": "grok-4.7",
    "grok-4.5": "grok-4.7",
    "grok-4.20-reasoning": "grok-4.20-0309-reasoning",
    "grok-4.20-beta-latest-reasoning": "grok-4.20-0309-reasoning",
    "grok-4.20-experimental-beta-0304-reasoning": "grok-4.20-0309-reasoning",
    "grok-4.20-non-reasoning": "grok-4.20-0309-non-reasoning",
    "grok-4.20-beta-latest-non-reasoning": "grok-4.20-0309-non-reasoning",
    "grok-4.20-experimental-beta-0304-non-reasoning": "grok-4.20-0309-non-reasoning",
    "grok-code-fast-1": "grok-build-0.1",
    "grok-3": "grok-4.20-0309-non-reasoning",
    "grok-4-0709": "grok-4.20-0309-reasoning",
    "grok-4-fast-reasoning": "grok-4.20-0309-reasoning",
    "grok-4-fast-non-reasoning": "grok-4.20-0309-non-reasoning",
    "grok-4-1-fast-reasoning": "grok-4.20-0309-reasoning",
    "grok-4-1-fast-non-reasoning": "grok-4.20-0309-non-reasoning",
    "grok-4-fast": "grok-4.20-0309-reasoning",
    "grok-4-1-fast": "grok-4.20-0309-reasoning"
  },
  "removed": [],
  "disabled": [],
  "speech": {
    "models": [
      {
        "id": "grok-tts",
        "name": "Grok TTS",
        "defaultFor": [
          "speech",
          "narration"
        ],
        "voices": [
          "carina",
          "zagan",
          "helix",
          "orion",
          "luna",
          "iris",
          "altair",
          "zenith",
          "perseus",
          "helios",
          "lux",
          "kepler",
          "rigel",
          "cosmo",
          "celeste",
          "ursa",
          "sirius",
          "lumen",
          "castor",
          "naksh",
          "atlas",
          "aurora",
          "liora",
          "ara",
          "eve",
          "leo",
          "rex",
          "sal"
        ],
        "voiceDetails": {
          "carina": {
            "description": "Soft, empathetic, and soothing",
            "useCases": [
              "Wellness",
              "Support"
            ]
          },
          "zagan": {
            "description": "Powerful, dramatic, and unmistakable",
            "useCases": [
              "Characters",
              "Narration"
            ]
          },
          "helix": {
            "description": "Bold, dynamic, and adrenaline-fueled",
            "useCases": [
              "Commentary",
              "Podcast"
            ]
          },
          "orion": {
            "description": "Rich, cinematic, and resonant",
            "useCases": [
              "Narration",
              "Audiobooks"
            ]
          },
          "luna": {
            "description": "Gentle, patient, and deeply nurturing",
            "useCases": [
              "Education",
              "Assistant"
            ]
          },
          "iris": {
            "description": "Friendly, upbeat, and naturally charming",
            "useCases": [
              "Sales",
              "Support"
            ]
          },
          "altair": {
            "description": "Elegant, refined, and effortlessly premium",
            "useCases": [
              "Advertising",
              "Narration"
            ]
          },
          "zenith": {
            "description": "Sharp, focused, and driven",
            "useCases": [
              "Sales",
              "Advertising"
            ]
          },
          "perseus": {
            "description": "Strong, confident, and trustworthy",
            "useCases": [
              "Advertising",
              "Narration"
            ]
          },
          "helios": {
            "description": "Upbeat, energetic, and endlessly versatile",
            "useCases": [
              "Assistant",
              "Wellness"
            ]
          },
          "lux": {
            "description": "Grounded, calm, and quietly wise",
            "useCases": [
              "Wellness",
              "Narration"
            ]
          },
          "kepler": {
            "description": "Inventive, forward-thinking, and charismatic",
            "useCases": [
              "Advertising",
              "Podcast"
            ]
          },
          "rigel": {
            "description": "Precise, professional, and calmly confident",
            "accent": "Australian",
            "useCases": [
              "Assistant",
              "Support"
            ]
          },
          "cosmo": {
            "description": "Bright, curious, and easy to follow",
            "useCases": [
              "Education",
              "Podcast"
            ]
          },
          "celeste": {
            "description": "Compassionate, confident, and reassuring",
            "useCases": [
              "Support",
              "Assistant"
            ]
          },
          "ursa": {
            "description": "Friendly, warm, and steadfast",
            "useCases": [
              "Assistant",
              "Podcast"
            ]
          },
          "sirius": {
            "description": "Quick-witted, clever, and playful",
            "useCases": [
              "Commentary",
              "Characters"
            ]
          },
          "lumen": {
            "description": "Warm, articulate, and engaging",
            "useCases": [
              "Education",
              "Advertising"
            ]
          },
          "castor": {
            "description": "Charismatic, down-to-earth, and easygoing",
            "useCases": [
              "Sales",
              "Support"
            ]
          },
          "naksh": {
            "description": "Warm, thoughtful, and wise",
            "accent": "Indian",
            "useCases": [
              "Assistant",
              "Support"
            ]
          },
          "atlas": {
            "description": "Confident, commanding, and reassuring",
            "useCases": [
              "Sales",
              "Assistant"
            ]
          },
          "aurora": {
            "description": "Serene, steady, and radiant",
            "useCases": [
              "Support",
              "Assistant"
            ]
          },
          "liora": {
            "description": "Calm, grounded, and luminous",
            "useCases": [
              "Wellness",
              "Assistant"
            ]
          },
          "ara": {
            "description": "Warm and friendly"
          },
          "eve": {
            "description": "Energetic and upbeat",
            "accent": "British"
          },
          "leo": {
            "description": "Authoritative and strong",
            "accent": "British"
          },
          "rex": {
            "description": "Confident and clear"
          },
          "sal": {
            "description": "Smooth and balanced"
          }
        },
        "price": {
          "perMillionCharacters": 15
        },
        "tagline": "Expressive speech with inline speech tags",
        "docs": "https://docs.x.ai/developers/models/grok-tts"
      }
    ],
    "superseded": {},
    "removed": [],
    "disabled": []
  },
  "transcription": {
    "models": [
      {
        "id": "grok-voice-transcribe-2.0",
        "name": "Grok Voice Transcribe 2.0",
        "defaultFor": [
          "transcription",
          "realtime-transcription"
        ],
        "realtime": true,
        "price": {
          "perHour": 0.2
        },
        "tagline": "Files and live calls, 25 languages",
        "docs": "https://docs.x.ai/developers/models/grok-voice-transcribe-2.0"
      }
    ],
    "superseded": {
      "grok-voice-transcribe-1.0": "grok-voice-transcribe-2.0"
    },
    "removed": [],
    "disabled": []
  },
  "realtime": {
    "models": [
      {
        "id": "grok-voice-think-fast-2.0",
        "name": "Grok Voice Think Fast 2.0",
        "otherIds": [
          "grok-voice-latest"
        ],
        "defaultFor": [
          "realtime-voice"
        ],
        "voices": [
          "carina",
          "zagan",
          "helix",
          "orion",
          "luna",
          "iris",
          "altair",
          "zenith",
          "perseus",
          "helios",
          "lux",
          "kepler",
          "rigel",
          "cosmo",
          "celeste",
          "ursa",
          "sirius",
          "lumen",
          "castor",
          "naksh",
          "atlas",
          "aurora",
          "liora",
          "ara",
          "eve",
          "leo",
          "rex",
          "sal"
        ],
        "voiceDetails": {
          "carina": {
            "description": "Soft, empathetic, and soothing",
            "useCases": [
              "Wellness",
              "Support"
            ]
          },
          "zagan": {
            "description": "Powerful, dramatic, and unmistakable",
            "useCases": [
              "Characters",
              "Narration"
            ]
          },
          "helix": {
            "description": "Bold, dynamic, and adrenaline-fueled",
            "useCases": [
              "Commentary",
              "Podcast"
            ]
          },
          "orion": {
            "description": "Rich, cinematic, and resonant",
            "useCases": [
              "Narration",
              "Audiobooks"
            ]
          },
          "luna": {
            "description": "Gentle, patient, and deeply nurturing",
            "useCases": [
              "Education",
              "Assistant"
            ]
          },
          "iris": {
            "description": "Friendly, upbeat, and naturally charming",
            "useCases": [
              "Sales",
              "Support"
            ]
          },
          "altair": {
            "description": "Elegant, refined, and effortlessly premium",
            "useCases": [
              "Advertising",
              "Narration"
            ]
          },
          "zenith": {
            "description": "Sharp, focused, and driven",
            "useCases": [
              "Sales",
              "Advertising"
            ]
          },
          "perseus": {
            "description": "Strong, confident, and trustworthy",
            "useCases": [
              "Advertising",
              "Narration"
            ]
          },
          "helios": {
            "description": "Upbeat, energetic, and endlessly versatile",
            "useCases": [
              "Assistant",
              "Wellness"
            ]
          },
          "lux": {
            "description": "Grounded, calm, and quietly wise",
            "useCases": [
              "Wellness",
              "Narration"
            ]
          },
          "kepler": {
            "description": "Inventive, forward-thinking, and charismatic",
            "useCases": [
              "Advertising",
              "Podcast"
            ]
          },
          "rigel": {
            "description": "Precise, professional, and calmly confident",
            "accent": "Australian",
            "useCases": [
              "Assistant",
              "Support"
            ]
          },
          "cosmo": {
            "description": "Bright, curious, and easy to follow",
            "useCases": [
              "Education",
              "Podcast"
            ]
          },
          "celeste": {
            "description": "Compassionate, confident, and reassuring",
            "useCases": [
              "Support",
              "Assistant"
            ]
          },
          "ursa": {
            "description": "Friendly, warm, and steadfast",
            "useCases": [
              "Assistant",
              "Podcast"
            ]
          },
          "sirius": {
            "description": "Quick-witted, clever, and playful",
            "useCases": [
              "Commentary",
              "Characters"
            ]
          },
          "lumen": {
            "description": "Warm, articulate, and engaging",
            "useCases": [
              "Education",
              "Advertising"
            ]
          },
          "castor": {
            "description": "Charismatic, down-to-earth, and easygoing",
            "useCases": [
              "Sales",
              "Support"
            ]
          },
          "naksh": {
            "description": "Warm, thoughtful, and wise",
            "accent": "Indian",
            "useCases": [
              "Assistant",
              "Support"
            ]
          },
          "atlas": {
            "description": "Confident, commanding, and reassuring",
            "useCases": [
              "Sales",
              "Assistant"
            ]
          },
          "aurora": {
            "description": "Serene, steady, and radiant",
            "useCases": [
              "Support",
              "Assistant"
            ]
          },
          "liora": {
            "description": "Calm, grounded, and luminous",
            "useCases": [
              "Wellness",
              "Assistant"
            ]
          },
          "ara": {
            "description": "Warm and friendly"
          },
          "eve": {
            "description": "Energetic and upbeat",
            "accent": "British"
          },
          "leo": {
            "description": "Authoritative and strong",
            "accent": "British"
          },
          "rex": {
            "description": "Confident and clear"
          },
          "sal": {
            "description": "Smooth and balanced"
          }
        },
        "price": {
          "perMinute": 0.08
        },
        "releasedAt": "2026-07-29",
        "tagline": "Grok live voice, reasoning while it speaks",
        "docs": "https://docs.x.ai/developers/models/grok-voice-think-fast-2.0"
      }
    ],
    "superseded": {
      "grok-voice-think-fast-1.0": "grok-voice-think-fast-2.0"
    },
    "removed": [],
    "disabled": []
  }
}
`,
  google: `{
  "provider": "google",
  "links": {
    "models": "https://ai.google.dev/gemini-api/docs/models",
    "pricing": "https://ai.google.dev/gemini-api/docs/pricing",
    "deprecations": "https://ai.google.dev/gemini-api/docs/deprecations",
    "changelog": "https://ai.google.dev/gemini-api/docs/changelog",
    "docs": "https://ai.google.dev/api",
    "status": "https://aistudio.google.com/status",
    "keys": "https://aistudio.google.com/apikey",
    "terms": "https://ai.google.dev/gemini-api/terms",
    "dataUse": "https://ai.google.dev/gemini-api/terms#data-use-unpaid",
    "modelsEndpoint": {
      "url": "https://generativelanguage.googleapis.com/v1beta/models",
      "auth": "key"
    }
  },
  "billing": {
    "perToken": true,
    "plan": false
  },
  "speedSource": {
    "basis": "measured",
    "url": "https://artificialanalysis.ai/providers/google",
    "readAt": "2026-09-24",
    "note": "Artificial Analysis's measurements of this provider's own API (end-to-end time for 500 tokens), graded 0 to 10; its figures are not published here"
  },
  "models": [
    {
      "id": "gemini-3.8-flash",
      "name": "Gemini 3.8 Flash",
      "family": "gemini-3.8-flash",
      "alias": "gemini",
      "recommended": true,
      "defaultFor": [
        "web-search"
      ],
      "api": "google-generative-ai",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 1000000,
      "maxTokens": 65536,
      "cost": {
        "input": 1.5,
        "output": 7.5,
        "cacheRead": 0.15,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 4,
        "cost": 7
      },
      "tokenizerFamily": "google",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "tool-use": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "medium",
        "default": "high"
      },
      "releasedAt": "2026-09-02",
      "tagline": "Google's newest Flash generation, tuned for long-horizon agents",
      "description": "Gemini 3.8 Flash (GA 2 Sep 2026): Google's newest Flash generation, tuned for long-horizon coding and autonomous agents. 1M-token context, 64K output, thinking, function calling and text, image, audio, video and PDF input. Standard $1.50/$7.50 per 1M in/out (introductory $0.75/$3.75 through 31 Dec 2026). Computer Use (preview). Thinking runs low, medium or high; there is no minimal tier.",
      "docs": "https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash"
    },
    {
      "id": "gemini-3.1-pro-preview",
      "name": "Gemini 3.1 Pro",
      "family": "gemini-3.1-pro",
      "otherIds": [
        "gemini-3.1-pro"
      ],
      "api": "google-generative-ai",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 1000000,
      "maxTokens": 65536,
      "cost": {
        "input": 2.5,
        "output": 15,
        "cacheRead": 0.25,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 3,
        "cost": 8
      },
      "tokenizerFamily": "google",
      "capabilities": {
        "agentic": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "high",
        "adaptive": true,
        "note": "Thinking cannot be disabled; high is dynamic."
      },
      "releasedAt": "2026-02-19",
      "tagline": "Google's most advanced reasoning model, natively multimodal",
      "description": "Gemini 3.1 Pro (preview, 19 Feb 2026): Google's most capable model for complex tasks, with a 1M-token context and native multimodal reasoning over text, audio, images, video, PDFs and whole code repositories. 77.1% on ARC-AGI-2 (more than double Gemini 3 Pro), stronger agentic and coding behaviour, and a new MEDIUM thinking level.",
      "docs": "https://ai.google.dev/gemini-api/docs/models/gemini-3.1-pro-preview"
    },
    {
      "id": "gemini-3.5-flash-lite",
      "name": "Gemini 3.5 Flash-Lite",
      "family": "gemini-3.5-flash-lite",
      "alias": "gemini-flash-lite",
      "api": "google-generative-ai",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 1000000,
      "maxTokens": 65536,
      "cost": {
        "input": 0.3,
        "output": 2.5,
        "cacheRead": 0.03,
        "cacheWrite": 0
      },
      "grades": {
        "power": 4,
        "speed": 8,
        "cost": 5
      },
      "tokenizerFamily": "google",
      "capabilities": {
        "agentic": "limited",
        "tool-use": "native",
        "reasoning": "limited",
        "chat": "native"
      },
      "effort": {
        "levels": [
          "minimal",
          "low",
          "medium",
          "high",
          "adaptive"
        ],
        "native": "minimal",
        "default": "high",
        "adaptive": true,
        "note": "Minimal is near-off, not guaranteed silent."
      },
      "releasedAt": "2026-07-21",
      "tagline": "Low-latency, low-cost Gemini for high-throughput subagent work",
      "description": "Gemini 3.5 Flash-Lite (GA 21 Jul 2026): Google's fast, cost-efficient model for high-volume automation, document extraction, structured output and autonomous subagent tasks. It has a 1M-token context, 64K output, thinking, function calling and Computer Use, at $0.30/$2.50 per 1M input/output tokens.",
      "docs": "https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite"
    },
    {
      "id": "gemini-3.1-pro-preview-customtools",
      "name": "Gemini 3.1 Pro (Custom Tools)",
      "family": "gemini-3.1-pro",
      "api": "google-generative-ai",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 1000000,
      "maxTokens": 65536,
      "cost": {
        "input": 2.5,
        "output": 15,
        "cacheRead": 0.25,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 3,
        "cost": 8
      },
      "tokenizerFamily": "google",
      "capabilities": {
        "agentic": "native",
        "tool-use": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "high",
        "adaptive": true,
        "note": "Thinking cannot be disabled; high is dynamic."
      },
      "releasedAt": "2026-02-19",
      "tagline": "Gemini 3.1 Pro tuned for custom tool use",
      "description": "Gemini 3.1 Pro Preview (custom tools): the 19 Feb 2026 Gemini 3.1 Pro configured for custom tool / function calling, over the same 1M-token multimodal reasoning core.",
      "docs": "https://ai.google.dev/gemini-api/docs/models/gemini-3.1-pro-preview"
    },
    {
      "id": "gemini-3-flash-preview",
      "name": "Gemini 3 Flash",
      "family": "gemini-3-flash",
      "otherIds": [
        "gemini-3-flash",
        "gemini-3.1-flash",
        "gemini-3.1-flash-preview"
      ],
      "defaultFor": [
        "audio-description",
        "video-description"
      ],
      "api": "google-generative-ai",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 1000000,
      "maxTokens": 65536,
      "cost": {
        "input": 0.5,
        "output": 3,
        "cacheRead": 0.05,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 6,
        "cost": 5
      },
      "tokenizerFamily": "google",
      "capabilities": {
        "agentic": "limited",
        "chat": "native"
      },
      "effort": {
        "levels": [
          "minimal",
          "low",
          "medium",
          "high",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "high",
        "adaptive": true
      },
      "releasedAt": "2025-12-17",
      "tagline": "Fast Gemini 3 with near-Pro performance",
      "description": "Gemini 3 Flash (17 Dec 2025): the fast tier of the Gemini 3 generation, delivering close to Pro-level quality at much lower latency and cost. Became the default model in the Gemini app, replacing 2.5 Flash.",
      "docs": "https://ai.google.dev/gemini-api/docs/models/gemini-3-flash-preview"
    },
    {
      "id": "gemini-3.1-flash-lite",
      "name": "Gemini 3.1 Flash-Lite",
      "family": "gemini-3.1-flash-lite",
      "otherIds": [
        "gemini-3.1-flash-lite-preview"
      ],
      "api": "google-generative-ai",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 1000000,
      "maxTokens": 65536,
      "cost": {
        "input": 0.25,
        "output": 1.5,
        "cacheRead": 0.025,
        "cacheWrite": 0
      },
      "grades": {
        "power": 3,
        "speed": 8,
        "cost": 4
      },
      "tokenizerFamily": "google",
      "capabilities": {
        "agentic": "limited",
        "reasoning": "limited",
        "chat": "native"
      },
      "effort": {
        "levels": [
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "native": "minimal",
        "default": "high"
      },
      "releasedAt": "2026-05-07",
      "tagline": "Gemini's most cost-effective, low-latency tier",
      "description": "Gemini 3.1 Flash-Lite (GA 7 May 2026; replaces the shut-down preview id): the most cost-effective model in the Gemini 3.1 line, tuned for high-volume, latency-sensitive work while keeping Gemini 3 multimodal capabilities.",
      "docs": "https://ai.google.dev/gemini-api/docs/models/gemini-3.1-flash-lite"
    },
    {
      "id": "gemini-3.5-live-translate-preview",
      "name": "Gemini 3.5 Live Translate",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 1000000,
      "maxTokens": 65536,
      "tokenizerFamily": "google",
      "capabilities": {
        "agentic": "limited",
        "translate": "native",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "effort": {
        "levels": [
          "off",
          "minimal",
          "low",
          "medium",
          "high",
          "adaptive"
        ],
        "native": "off",
        "default": "medium"
      },
      "releasedAt": "2026-05-20",
      "tagline": "Real-time translation across 70+ languages",
      "description": "Gemini 3.5 Live Translate (preview): Google's dedicated real-time speech/text translation model covering 70+ languages. A translation specialist -- not a general chat or agent model.",
      "docs": "https://ai.google.dev/gemini-api/docs/models/gemini-3.5-live-translate-preview"
    },
    {
      "id": "gemini-3.1-flash-image",
      "name": "Gemini 3.1 Flash Image (Nano Banana 2)",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 131072,
      "maxTokens": 32768,
      "tokenizerFamily": "google",
      "capabilities": {
        "agentic": "limited",
        "image": "native",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "effort": {
        "levels": [
          "off",
          "minimal",
          "low",
          "medium",
          "high",
          "adaptive"
        ],
        "native": "off",
        "default": "medium"
      },
      "releasedAt": "2026-05-28",
      "tagline": "Fast, high-volume image generation and editing",
      "description": "Gemini 3.1 Flash Image, a.k.a. Nano Banana 2 (GA 28 May 2026): high-quality image generation and conversational editing optimized for speed and volume. An image-generation specialist -- it does not chat and cannot drive agent loops.",
      "docs": "https://ai.google.dev/gemini-api/docs/models/gemini-3.1-flash-image"
    },
    {
      "id": "gemini-3.1-flash-lite-image",
      "name": "Gemini 3.1 Flash-Lite Image (Nano Banana 2 Lite)",
      "imageGeometry": {
        "sizes": [
          "1024x1024"
        ],
        "resolutions": [
          "1K"
        ]
      },
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 65536,
      "maxTokens": 4096,
      "tokenizerFamily": "google",
      "capabilities": {
        "agentic": "limited",
        "image": "native",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "effort": {
        "levels": [
          "off",
          "minimal",
          "low",
          "medium",
          "high",
          "adaptive"
        ],
        "native": "off",
        "default": "medium"
      },
      "releasedAt": "2026-06-30",
      "tagline": "Ultra-low-latency image generation for interactive use",
      "description": "Gemini 3.1 Flash-Lite Image, a.k.a. Nano Banana 2 Lite (GA 30 Jun 2026): Google's ultra-low-latency, cost-efficient image generation and editing specialist for high-volume interactive work. It does not chat or drive agent loops.",
      "docs": "https://ai.google.dev/gemini-api/docs/models/gemini-3.1-flash-lite-image"
    },
    {
      "id": "gemini-3-pro-image",
      "name": "Gemini 3 Pro Image (Nano Banana Pro)",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 65536,
      "maxTokens": 32768,
      "tokenizerFamily": "google",
      "capabilities": {
        "agentic": "limited",
        "image": "native",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "effort": {
        "levels": [
          "off",
          "minimal",
          "low",
          "medium",
          "high",
          "adaptive"
        ],
        "native": "off",
        "default": "medium"
      },
      "releasedAt": "2026-05-28",
      "tagline": "Professional-grade image creation and precise editing",
      "description": "Gemini 3 Pro Image, a.k.a. Nano Banana Pro (GA 28 May 2026): professional-grade image creation and editing for complex design, high-fidelity mock-ups and accurate visual text. It does not chat or drive agent loops.",
      "docs": "https://ai.google.dev/gemini-api/docs/models/gemini-3-pro-image"
    }
  ],
  "superseded": {
    "gemini-3.7-flash": "gemini-3.8-flash",
    "gemini-3.6-flash": "gemini-3.8-flash",
    "gemini-3.5-flash": "gemini-3.8-flash",
    "gemini-3-pro-preview": "gemini-3.1-pro-preview",
    "gemini-3-pro": "gemini-3.1-pro-preview"
  },
  "removed": [
    {
      "idPattern": "gemini-3\\\\.1-flash-image-preview",
      "flags": "i"
    },
    {
      "idPattern": "gemini-3-pro-image-preview",
      "flags": "i"
    }
  ],
  "disabled": [],
  "embedding": {
    "models": [
      {
        "id": "gemini-embedding-001",
        "name": "Gemini Embedding",
        "defaultFor": [
          "embedding"
        ],
        "input": [
          "text"
        ],
        "dimensions": 3072,
        "dimensionOptions": [
          768,
          1536,
          3072
        ],
        "maxInputTokens": 2048,
        "taskTypes": true,
        "price": {
          "textInput": 0.15
        },
        "releasedAt": "2025-07-14",
        "tagline": "Google's text embeddings",
        "docs": "https://ai.google.dev/gemini-api/docs/models/gemini-embedding-001"
      },
      {
        "id": "gemini-embedding-2",
        "name": "Gemini Embedding 2",
        "input": [
          "text",
          "image",
          "audio",
          "video",
          "document"
        ],
        "dimensions": 3072,
        "dimensionOptions": [
          768,
          1536,
          3072
        ],
        "maxInputTokens": 8192,
        "price": {
          "textInput": 0.2,
          "imageInput": 0.45,
          "audioInput": 6.5,
          "videoInput": 12
        },
        "releasedAt": "2026-04-22",
        "tagline": "Multimodal embeddings: text, images, audio, video and PDF",
        "docs": "https://ai.google.dev/gemini-api/docs/models/gemini-embedding-2"
      }
    ],
    "superseded": {
      "gemini-embedding-2-preview": "gemini-embedding-2",
      "text-embedding-004": "gemini-embedding-2"
    },
    "removed": [],
    "disabled": []
  }
}
`,
  "cloud-ollama": `{
  "provider": "cloud-ollama",
  "links": {
    "models": "https://ollama.com/search?c=cloud",
    "pricing": "https://ollama.com/pricing",
    "docs": "https://docs.ollama.com/api/introduction",
    "keys": "https://ollama.com/settings/keys",
    "terms": "https://ollama.com/terms",
    "dataUse": "https://docs.ollama.com/cloud#data-handling",
    "modelsEndpoint": {
      "url": "https://ollama.com/api/tags",
      "auth": "none"
    }
  },
  "account": {
    "billingNote": "Usage is metered per token at each model's rates, drawn first from your plan's monthly included credits and then from credits you buy.",
    "plan": "always",
    "planUnlessDeclined": true
  },
  "billing": {
    "perToken": true,
    "plan": true,
    "overage": "per-token"
  },
  "speedSource": {
    "basis": "borrowed",
    "note": "nothing measures this provider's endpoints; each row takes its model's timing on the maker's own API, or the median across the hosts Artificial Analysis measures for an open model"
  },
  "models": [
    {
      "id": "deepseek-v4-pro",
      "name": "DeepSeek V4 Pro",
      "family": "deepseek-v4-pro-0813",
      "recommended": true,
      "api": "ollama",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1048576,
      "maxTokens": 32768,
      "cost": {
        "input": 1.32,
        "output": 3.96,
        "cacheRead": 0.044,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 1,
        "powerOff": 4,
        "cost": 6
      },
      "tokenizerFamily": "cloud-ollama",
      "capabilities": {
        "agentic": "native",
        "vision": "unsupported",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "off",
          "low",
          "high",
          "max"
        ],
        "native": "low",
        "default": "high"
      },
      "releasedAt": "2026-08-13",
      "tagline": "Frontier open MoE: top coding, reasoning and agents",
      "description": "DeepSeek-V4-Pro (GA 13 Aug 2026, build 0813; in preview since 24 Apr): a 1.6T-parameter Mixture-of-Experts model (49B active) with a 1M-token context and three reasoning modes; the GA release sharpens agentic tool use, code execution and multi-step workflows. Frontier open-weight coding -- 93.5% LiveCodeBench, 3206 Codeforces, 80.6% SWE-bench Verified.",
      "docs": "https://ollama.com/library/deepseek-v4-pro"
    },
    {
      "id": "deepseek-v4.1-flash",
      "name": "DeepSeek V4.1 Flash",
      "family": "deepseek-v4.1-flash",
      "api": "ollama",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 32768,
      "cost": {
        "input": 0.3,
        "output": 1.2,
        "cacheRead": 0.006,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 4,
        "powerOff": 4,
        "cost": 4
      },
      "tokenizerFamily": "cloud-ollama",
      "capabilities": {
        "agentic": "native"
      },
      "effort": {
        "levels": [
          "off",
          "low",
          "high",
          "max"
        ],
        "native": "high",
        "default": "high"
      },
      "releasedAt": "2026-09-10",
      "tagline": "Multimodal DeepSeek Flash with 1M context",
      "description": "DeepSeek-V4.1-Flash (10 Sep 2026): the next Flash generation, a 552B-parameter sparse MoE on DeepSeek's Causal Encoder-Decoder architecture (8B active on input, 16B on output) with native visual understanding, the first DeepSeek Flash to take image input. 1M-token context, thinking and tool use. On DeepSeek's own API it is the \`deepseek-flash\` alias.",
      "docs": "https://ollama.com/library/deepseek-v4.1-flash"
    },
    {
      "id": "minimax-m3",
      "name": "MiniMax M3",
      "family": "minimax-m3",
      "api": "ollama",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 524288,
      "maxTokens": 32768,
      "cost": {
        "input": 0.6,
        "output": 2.4,
        "cacheRead": 0.12,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 6,
        "cost": 5
      },
      "tokenizerFamily": "cloud-ollama",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "off",
          "adaptive"
        ],
        "binary": true,
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true
      },
      "releasedAt": "2026-06-01",
      "tagline": "Open frontier coding with 1M-token context",
      "description": "MiniMax M3 (1 Jun 2026): MiniMax's agentic model using a sparse-attention architecture for a 1M-token context (512k guaranteed) with native text+image input. The first open model to combine frontier coding, million-token context and multimodality -- 83.5 on BrowseComp, ahead of Opus 4.7.",
      "docs": "https://ollama.com/library/minimax-m3"
    },
    {
      "id": "kimi-k2.7-code",
      "name": "Kimi K2.7 Code",
      "family": "kimi-k2.7-code",
      "compat": {
        "openAiPayloadNormalization": "moonshot-thinking"
      },
      "api": "ollama",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 32768,
      "cost": {
        "input": 0.95,
        "output": 4,
        "cacheRead": 0.19,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 1,
        "cost": 6
      },
      "tokenizerFamily": "cloud-ollama",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks — cannot be disabled."
      },
      "releasedAt": "2026-06-12",
      "tagline": "Moonshot's token-efficient 1T coding agent",
      "description": "Kimi K2.7 Code (12 Jun 2026): Moonshot AI's coding-focused 1.04T-parameter open MoE with a 256k-token context and vision, tuned for end-to-end software engineering across 10+ languages and production tech stacks. Uses ~30% fewer thinking tokens than K2.6 while scoring markedly higher on coding -- +21.8% on Kimi Code Bench v2 and +11.0% on Program Bench.",
      "docs": "https://ollama.com/library/kimi-k2.7-code"
    },
    {
      "id": "qwen3.5:397b",
      "name": "Qwen 3.5 397B",
      "family": "qwen3.5-397b-a17b",
      "api": "ollama",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 32768,
      "cost": {
        "input": 0.6,
        "output": 3.6,
        "cacheRead": 0.6,
        "cacheWrite": 0
      },
      "grades": {
        "power": 3,
        "speed": 5,
        "powerOff": 3,
        "cost": 6
      },
      "tokenizerFamily": "cloud-ollama",
      "capabilities": {
        "agentic": "native"
      },
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "high",
        "default": "high",
        "note": "Boolean thinking only — level strings are rejected."
      },
      "releasedAt": "2026-02-16",
      "tagline": "Alibaba's flagship reasoning + vision model",
      "description": "Qwen3.5 397B (16 Feb 2026): Alibaba's flagship open multimodal model -- a 256k-token context with unified vision-language training and strong reasoning, coding and agentic use. Competitive with GPT-5.2 and Opus-class models; 88.6 on MathVision.",
      "docs": "https://ollama.com/library/qwen3.5"
    },
    {
      "id": "mistral-large-3:675b",
      "name": "Mistral Large 3 675B",
      "family": "mistral-large-3",
      "api": "ollama",
      "reasoning": false,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 32768,
      "cost": {
        "input": 0.5,
        "output": 1.5,
        "cacheRead": 0.5,
        "cacheWrite": 0
      },
      "grades": {
        "power": 2,
        "speed": 5,
        "cost": 6
      },
      "tokenizerFamily": "cloud-ollama",
      "capabilities": {
        "agentic": "limited",
        "reasoning": "limited",
        "chat": "native"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2025-12-02",
      "tagline": "Mistral's multimodal enterprise flagship",
      "description": "Mistral Large 3 675B (2 Dec 2025): Mistral AI's general-purpose multimodal MoE for production workloads -- a 256k-token context, vision, strong multilingual support and agentic function calling, released under Apache 2.0.",
      "docs": "https://ollama.com/library/mistral-large-3"
    },
    {
      "id": "nemotron-3-ultra",
      "name": "Nemotron 3 Ultra",
      "family": "nemotron-3-ultra-550b",
      "api": "ollama",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 262144,
      "maxTokens": 32768,
      "cost": {
        "input": 0.1,
        "output": 3,
        "cacheRead": 0.1,
        "cacheWrite": 0
      },
      "grades": {
        "power": 4,
        "speed": 5,
        "cost": 5
      },
      "tokenizerFamily": "cloud-ollama",
      "capabilities": {
        "agentic": "native",
        "vision": "unsupported"
      },
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "high",
        "default": "high"
      },
      "releasedAt": "2026-06-04",
      "tagline": "NVIDIA's 550B open flagship for long-horizon agents",
      "description": "NVIDIA Nemotron 3 Ultra (4 Jun 2026): a fully open 550B-parameter Mixture-of-Experts reasoning model (55B active) built for long-running agentic workflows -- agent orchestration, coding agents and deep research across hundreds of tool calls. NVFP4 4-bit optimisation delivers leading throughput at up to 30% lower cost than other open models, while leading on agent-productivity, instruction-following and long-context accuracy. 1M-token capable; served on Ollama Cloud at a 256k context.",
      "docs": "https://ollama.com/library/nemotron-3-ultra"
    },
    {
      "id": "nemotron-3-super",
      "name": "Nemotron 3 Super",
      "family": "nemotron-3-super-120b",
      "api": "ollama",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 262144,
      "maxTokens": 32768,
      "cost": {
        "input": 0.015,
        "output": 0.6,
        "cacheRead": 0.015,
        "cacheWrite": 0
      },
      "grades": {
        "power": 2,
        "speed": 6,
        "cost": 3
      },
      "tokenizerFamily": "cloud-ollama",
      "capabilities": {
        "agentic": "native",
        "vision": "unsupported"
      },
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "high",
        "default": "high"
      },
      "releasedAt": "2026-03-11",
      "tagline": "NVIDIA's efficient agentic MoE",
      "description": "NVIDIA Nemotron 3 Super (11 Mar 2026): a 120B open Mixture-of-Experts model activating just 12B parameters, with a 256k-token context. Tuned for reasoning, tool use and multi-agent workflows at high computational efficiency.",
      "docs": "https://ollama.com/library/nemotron-3-super"
    },
    {
      "id": "gemma4:31b",
      "name": "Gemma 4 31B",
      "family": "gemma-4-31b",
      "api": "ollama",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 16384,
      "cost": {
        "input": 0.14,
        "output": 0.4,
        "cacheRead": 0.05,
        "cacheWrite": 0
      },
      "grades": {
        "power": 3,
        "speed": 4,
        "powerOff": 3,
        "cost": 3
      },
      "tokenizerFamily": "cloud-ollama",
      "capabilities": {
        "agentic": "limited",
        "vision": "native"
      },
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "off",
        "default": "high"
      },
      "releasedAt": "2026-06-03",
      "tagline": "Google's open multimodal model, 31B dense",
      "description": "Gemma 4 31B (3 Jun 2026): the largest dense tier of Google's Apache-2.0 Gemma 4 family -- a 256k-token context with configurable thinking and native text+image input (the smaller E2B/E4B tiers add audio). Strong for its size: 85.2% MMLU-Pro, 89.2% AIME 2026, 80.0% LiveCodeBench v6, 2150 Codeforces ELO. A capable generalist and vision model, not a frontier agentic driver.",
      "docs": "https://ollama.com/library/gemma4"
    },
    {
      "id": "glm-5.3",
      "name": "GLM 5.3",
      "family": "glm-5.3",
      "api": "ollama",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1048576,
      "maxTokens": 32768,
      "cost": {
        "input": 1.4,
        "output": 4.4,
        "cacheRead": 0.26,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 1,
        "cost": 6
      },
      "tokenizerFamily": "cloud-ollama",
      "capabilities": {
        "agentic": "native",
        "vision": "unsupported",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high",
          "max"
        ],
        "native": "max",
        "default": "max"
      },
      "releasedAt": "2026-08-26",
      "tagline": "Z.ai's GLM-5.3 reasoning flagship, open weights",
      "description": "GLM-5.3 (26 Aug 2026): Z.ai's GLM-5.3 reasoning flagship for complex software engineering and long-horizon agents; open weights served on Ollama Cloud at a ~1M context with thinking and tools.",
      "docs": "https://ollama.com/library/glm-5.3"
    },
    {
      "id": "glm-5.3-flash",
      "name": "GLM 5.3 Flash",
      "family": "glm-5.3-flash",
      "api": "ollama",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 32768,
      "cost": {
        "input": 0.15,
        "output": 0.5,
        "cacheRead": 0.03,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 3
      },
      "tokenizerFamily": "cloud-ollama",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high",
          "max"
        ],
        "native": "max",
        "default": "max"
      },
      "releasedAt": "2026-08-26",
      "tagline": "Z.ai's first natively multimodal GLM-5, open weights",
      "description": "GLM-5.3-Flash (26 Aug 2026): Z.ai's first natively multimodal GLM-5 -- a 320B-A18B MoE with text+image input, thinking and tools; open weights served on Ollama Cloud at a ~1M context.",
      "docs": "https://ollama.com/library/glm-5.3-flash"
    }
  ],
  "superseded": {
    "glm-5.2": "glm-5.3",
    "glm-5.1": "glm-5.3",
    "deepseek-v4-flash": "deepseek-v4.1-flash"
  },
  "removed": [
    {
      "idPattern": "qwen3-next:80b|qwen3-vl:235b|qwen3-coder:480b|devstral-2:123b|gemini-3-flash-preview",
      "flags": "i"
    }
  ],
  "disabled": []
}
`,
  zai: `{
  "provider": "zai",
  "links": {
    "models": "https://docs.z.ai/guides/overview/overview",
    "pricing": "https://docs.z.ai/guides/overview/pricing",
    "changelog": "https://docs.z.ai/release-notes/new-released",
    "docs": "https://docs.z.ai/api-reference/introduction",
    "keys": "https://z.ai/manage-apikey/apikey-list",
    "terms": "https://docs.z.ai/legal-agreement/terms-of-use",
    "dataUse": "https://docs.z.ai/legal-agreement/privacy-policy#data-processing-addendum-for-api-services",
    "modelsEndpoint": {
      "url": "https://api.z.ai/api/paas/v4/models",
      "auth": "key"
    }
  },
  "billing": {
    "perToken": true,
    "plan": false
  },
  "speedSource": {
    "basis": "measured",
    "url": "https://artificialanalysis.ai/providers/zai",
    "readAt": "2026-09-24",
    "note": "Artificial Analysis's measurements of this provider's own API (end-to-end time for 500 tokens), graded 0 to 10; its figures are not published here"
  },
  "models": [
    {
      "id": "glm-5.3",
      "name": "GLM-5.3",
      "family": "glm-5.3",
      "recommended": true,
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1310720,
      "maxTokens": 131072,
      "cost": {
        "input": 1.4,
        "output": 4.4,
        "cacheRead": 0.26,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 1,
        "cost": 6
      },
      "tokenizerFamily": "zai",
      "capabilities": {
        "agentic": "native",
        "vision": "unsupported",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high",
          "max"
        ],
        "native": "max",
        "default": "max",
        "note": "Always thinks; effort maps to reasoning_effort low/high/max (default max)."
      },
      "releasedAt": "2026-08-26",
      "tagline": "Z.ai's GLM-5.3 flagship: reasoning-heavy engineering and agents",
      "description": "GLM-5.3 (26 Aug 2026): Z.ai's GLM-5.3 flagship, a large-scale reasoning model for complex software engineering and long-horizon agent tasks. 1.31M-token context, 131k output, reasoning always on with low/high/max effort. $1.40/$4.40 per 1M in/out.",
      "docs": "https://docs.z.ai/guides/llm/glm-5.3"
    },
    {
      "id": "glm-5.3-flash",
      "name": "GLM-5.3 Flash",
      "family": "glm-5.3-flash",
      "defaultFor": [
        "image-description"
      ],
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1310720,
      "maxTokens": 131072,
      "cost": {
        "input": 0.15,
        "output": 0.5,
        "cacheRead": 0.03,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 1,
        "cost": 3
      },
      "tokenizerFamily": "zai",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high",
          "max"
        ],
        "native": "max",
        "default": "max",
        "note": "Always thinks; effort maps to reasoning_effort low/high/max (default max)."
      },
      "releasedAt": "2026-08-26",
      "tagline": "Z.ai's first natively multimodal GLM-5, at flash price",
      "description": "GLM-5.3-Flash (26 Aug 2026): Z.ai's first natively multimodal GLM-5 -- a 320B-A18B MoE (18B active) with a 1.31M-token context, 131k output, text+image input and open weights. Beats GLM-5.2 on Z.ai's agentic and coding benchmarks (63.4 vs 46.2 DeepSWE v1.1, 48.8 vs 26.2 AutomationBench) at $0.15/$0.50 per 1M in/out ($0.03 cached). Always thinks.",
      "docs": "https://docs.z.ai/guides/vlm/glm-5.3-flash"
    }
  ],
  "superseded": {
    "glm-5.2": "glm-5.3",
    "glm-5.1": "glm-5.3",
    "glm-5": "glm-5.3-flash",
    "glm-5-turbo": "glm-5.3-flash",
    "glm-4.7": "glm-5.3-flash",
    "glm-4.6": "glm-5.3-flash",
    "glm-4.5": "glm-5.3-flash",
    "glm-4.5-air": "glm-5.3-flash",
    "glm-4.6v": "glm-5.3-flash",
    "glm-4.5v": "glm-5.3-flash"
  },
  "removed": [],
  "disabled": []
}
`,
  moonshot: `{
  "provider": "moonshot",
  "links": {
    "models": "https://platform.kimi.ai/docs/models",
    "pricing": "https://platform.kimi.ai/docs/pricing/chat",
    "deprecations": "https://platform.kimi.ai/docs/models#deprecated-models",
    "changelog": "https://platform.kimi.ai/docs/platform-changelog",
    "docs": "https://platform.kimi.ai/docs/api/overview",
    "keys": "https://platform.kimi.ai/console/api-keys",
    "terms": "https://platform.kimi.ai/docs/agreement/modeluse",
    "dataUse": "https://platform.kimi.ai/docs/agreement/userprivacy",
    "modelsEndpoint": {
      "url": "https://api.moonshot.ai/v1/models",
      "auth": "key"
    }
  },
  "billing": {
    "perToken": true,
    "plan": false
  },
  "speedSource": {
    "basis": "measured",
    "url": "https://artificialanalysis.ai/providers/kimi",
    "readAt": "2026-09-24",
    "note": "Artificial Analysis's measurements of this provider's own API (end-to-end time for 500 tokens), graded 0 to 10; its figures are not published here"
  },
  "models": [
    {
      "id": "kimi-k3",
      "name": "Kimi K3",
      "family": "kimi-k3",
      "recommended": true,
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 3,
        "output": 15,
        "cacheRead": 0.3,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 8
      },
      "tokenizerFamily": "moonshot",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high",
          "max"
        ],
        "native": "max",
        "default": "max",
        "note": "Always thinks; effort is reasoning_effort low/high/max."
      },
      "releasedAt": "2026-07-16",
      "tagline": "Moonshot's 2.8T flagship: 1M context, always thinking",
      "description": "Kimi K3 (16 Jul 2026): Moonshot AI's 2.8T-parameter MoE flagship (Kimi Delta Attention, 16-of-896 active experts) with a 1M-token context, native vision and always-on thinking, built for long-horizon coding and end-to-end knowledge work. Vision input takes base64 or uploaded files only (no public URLs). Output defaults to 131k tokens and can be raised to 1M.",
      "docs": "https://platform.kimi.ai/docs/guide/kimi-k3-quickstart"
    },
    {
      "id": "kimi-k2.7-code",
      "name": "Kimi K2.7 Code",
      "family": "kimi-k2.7-code",
      "defaultFor": [
        "image-description"
      ],
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 32768,
      "cost": {
        "input": 0.95,
        "output": 4,
        "cacheRead": 0.19,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 1,
        "cost": 6
      },
      "tokenizerFamily": "moonshot",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks — cannot be disabled."
      },
      "releasedAt": "2026-06-12",
      "tagline": "Moonshot's token-efficient 1T coding agent",
      "description": "Kimi K2.7 Code (12 Jun 2026): Moonshot AI's coding-dedicated 1T-class open MoE with a 256k-token context and vision, tuned for end-to-end software engineering across 10+ languages and production tech stacks. Uses ~30% fewer thinking tokens than K2.6 while scoring markedly higher on coding.",
      "docs": "https://platform.kimi.ai/docs/guide/kimi-k2-7-code-quickstart"
    },
    {
      "id": "kimi-k2.7-code-highspeed",
      "name": "Kimi K2.7 Code HighSpeed",
      "family": "kimi-k2.7-code",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 32768,
      "cost": {
        "input": 1.9,
        "output": 8,
        "cacheRead": 0.38,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 3,
        "tokensPerSecond": 180,
        "speedBasis": "claim",
        "cost": 7
      },
      "tokenizerFamily": "moonshot",
      "capabilities": {
        "agentic": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks — cannot be disabled."
      },
      "releasedAt": "2026-07-09",
      "tagline": "K2.7 Code served ~2x faster at 2x the price",
      "description": "Kimi K2.7 Code HighSpeed (9 Jul 2026): the same K2.7 Code model on a faster serving tier (~180 tok/s, bursts up to 260 tok/s) at double the per-token price. Pick it when wall-clock latency matters more than cost."
    }
  ],
  "superseded": {
    "kimi-k2.5": "kimi-k3",
    "moonshot-v1-8k": "kimi-k3",
    "moonshot-v1-32k": "kimi-k3",
    "moonshot-v1-128k": "kimi-k3",
    "moonshot-v1-auto": "kimi-k3",
    "moonshot-v1-8k-vision-preview": "kimi-k3",
    "moonshot-v1-32k-vision-preview": "kimi-k3",
    "moonshot-v1-128k-vision-preview": "kimi-k3",
    "kimi-k2-0711-preview": "kimi-k3",
    "kimi-k2-0905-preview": "kimi-k3",
    "kimi-k2-turbo-preview": "kimi-k3",
    "kimi-k2-turbo": "kimi-k3",
    "kimi-k2-thinking": "kimi-k3",
    "kimi-k2-thinking-turbo": "kimi-k3",
    "kimi-latest": "kimi-k3",
    "kimi-thinking-preview": "kimi-k3"
  },
  "removed": [],
  "disabled": []
}
`,
  kimi: `{
  "provider": "kimi",
  "links": {
    "models": "https://www.kimi.com/code/docs/en/kimi-code/models.html",
    "pricing": "https://www.kimi.ai/membership/pricing",
    "changelog": "https://www.kimi.com/code/docs/en/kimi-code/whats-new.html",
    "docs": "https://www.kimi.com/code/docs/en/",
    "keys": "https://www.kimi.ai/code/console",
    "terms": "https://www.kimi.ai/user/agreement/modelUse?version=v2",
    "dataUse": "https://www.kimi.ai/user/agreement/userPrivacy?version=v2",
    "modelsEndpoint": {
      "url": "https://api.kimi.ai/coding/v1/models",
      "auth": "key"
    }
  },
  "account": {
    "termsNote": "Kimi Code is a plan for coding, used in coding agents such as Claude Code; changing the client's identity breaks its terms and can suspend the membership.",
    "unattended": false,
    "billingNote": "Usage draws on your Kimi Code plan's quota, which refreshes on a rolling window across all your keys and devices. Extra Usage, if you turn it on, is billed per use.",
    "plan": "always"
  },
  "billing": {
    "perToken": false,
    "plan": true
  },
  "speedSource": {
    "basis": "borrowed",
    "note": "nothing measures Kimi Code's endpoint; each row takes Moonshot's API timing"
  },
  "models": [
    {
      "id": "kimi-for-coding",
      "name": "Kimi for Coding",
      "family": "kimi-k2.7-code",
      "otherIds": [
        "kimi-code",
        "k2p5"
      ],
      "recommended": true,
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 32768,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 1,
        "cost": 0
      },
      "tokenizerFamily": "kimi",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks — effort is not configurable on this model."
      },
      "releasedAt": "2026-06-12",
      "tagline": "Kimi K2.7 Code on the coding subscription — the default",
      "description": "Kimi for Coding: Kimi K2.7 Code served on the Kimi Code subscription — plan-billed coding with a 256k-token context, vision and always-on thinking. The default Kimi Code model, available on every paid membership tier."
    },
    {
      "id": "k3",
      "name": "Kimi K3 (subscription)",
      "family": "kimi-k3",
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 0,
        "cost": 0
      },
      "tokenizerFamily": "kimi",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high",
          "max"
        ],
        "native": "high",
        "default": "high",
        "note": "Always thinks; effort is reasoning_effort low/high/max (default high)."
      },
      "releasedAt": "2026-07-16",
      "tagline": "Kimi K3 flagship with the full 1M context",
      "description": "Kimi K3 on the Kimi Code subscription: the 2.8T flagship with the full 1M-token context, vision and configurable thinking (low/high/max, default high). Requires the Allegretto tier or higher; the 1M context draws roughly twice the quota of k3-256k."
    },
    {
      "id": "k3-256k",
      "name": "Kimi K3 256k (subscription)",
      "family": "kimi-k3",
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 131072,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 0,
        "cost": 0
      },
      "tokenizerFamily": "kimi",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high",
          "max"
        ],
        "native": "high",
        "default": "high",
        "note": "Always thinks; effort is reasoning_effort low/high/max (default high)."
      },
      "releasedAt": "2026-07-16",
      "tagline": "Kimi K3 capped at 256k for lighter quota use",
      "description": "Kimi K3 on the Kimi Code subscription capped at a 256k-token context: the same K3 quality within 256k at roughly half the quota of the full 1M row. Requires the Moderato tier or higher."
    },
    {
      "id": "kimi-for-coding-highspeed",
      "name": "Kimi for Coding HighSpeed",
      "family": "kimi-k2.7-code",
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 32768,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 3,
        "cost": 0
      },
      "tokenizerFamily": "kimi",
      "capabilities": {
        "agentic": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks — effort is not configurable on this model."
      },
      "releasedAt": "2026-07-09",
      "tagline": "K2.7 Code on Kimi Code's fast serving tier",
      "description": "Kimi for Coding HighSpeed: the same K2.7 Code model on Kimi Code's fast serving tier at higher quota consumption. Requires the Allegretto tier or higher."
    }
  ],
  "superseded": {},
  "removed": [],
  "disabled": []
}
`,
  fal: `{
  "provider": "fal",
  "links": {
    "models": "https://fal.ai/explore/image",
    "pricing": "https://fal.ai/pricing",
    "changelog": "https://fal.ai/docs/changelog",
    "docs": "https://fal.ai/docs/api-reference",
    "status": "https://status.fal.ai/",
    "keys": "https://fal.ai/dashboard/keys",
    "terms": "https://fal.ai/legal/api-services",
    "dataUse": "https://fal.ai/docs/documentation/model-apis/media-expiration",
    "modelsEndpoint": {
      "url": "https://api.fal.ai/v1/models",
      "auth": "none"
    }
  },
  "models": [
    {
      "id": "fal-ai/flux/dev",
      "name": "FLUX.1 [dev]",
      "reasoning": false,
      "input": [
        "text"
      ],
      "tokenizerFamily": "fal",
      "capabilities": {
        "agentic": "limited",
        "vision": "unsupported",
        "image": "native",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2024-08-01",
      "tagline": "Open-weight FLUX image generation on fal",
      "description": "FLUX.1 [dev] on fal: a 12B open-weight image model for high-quality text-to-image and single-reference editing. An image-generation specialist -- it does not chat or drive agent loops.",
      "docs": "https://fal.ai/models/fal-ai/flux/dev"
    }
  ],
  "superseded": {},
  "removed": [],
  "disabled": []
}
`,
  typesafe: `{
  "provider": "typesafe",
  "links": {
    "models": "https://docs.typesafe.ai/models",
    "pricing": "https://docs.typesafe.ai/models",
    "docs": "https://docs.typesafe.ai/api",
    "status": "https://status.typesafe.ai/",
    "keys": "https://console.typesafe.ai/keys",
    "terms": "https://typesafe.ai/legal/mca",
    "dataUse": "https://typesafe.ai/legal/privacy-policy",
    "modelsEndpoint": {
      "url": "https://api.typesafe.ai/v1/models",
      "auth": "key"
    }
  },
  "models": [
    {
      "id": "jev-1.13.0",
      "name": "Jev 1.13",
      "reasoning": false,
      "input": [
        "text"
      ],
      "contextWindow": 64000,
      "cost": {
        "input": 0.042,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "tokenizerFamily": "typesafe",
      "capabilities": {
        "agentic": "limited",
        "vision": "unsupported",
        "judgement": "native",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2026-09-10",
      "tagline": "Typed judgments with probabilities, in private preview",
      "description": "Jev 1.13 from TypeSafe answers narrow typed questions about a piece of text -- pick one option, rate against a rubric, or yes/no -- and returns probabilities in a fraction of a second. A judgment specialist: it writes no text, calls no tools, and cannot chat or drive agent loops. TypeSafe is in private preview, so a key needs an invitation."
    }
  ],
  "superseded": {},
  "removed": [],
  "disabled": []
}
`,
  venice: `{
  "provider": "venice",
  "links": {
    "models": "https://docs.venice.ai/models/overview",
    "pricing": "https://docs.venice.ai/overview/pricing",
    "deprecations": "https://docs.venice.ai/overview/deprecations",
    "changelog": "https://featurebase.venice.ai/changelog",
    "docs": "https://docs.venice.ai/api-reference/api-spec",
    "status": "https://veniceai-status.com/",
    "keys": "https://venice.ai/settings/api",
    "terms": "https://venice.ai/legal/tos",
    "dataUse": "https://docs.venice.ai/overview/privacy",
    "modelsEndpoint": {
      "url": "https://api.venice.ai/api/v1/models",
      "auth": "none"
    }
  },
  "billing": {
    "perToken": true,
    "plan": false
  },
  "speedSource": {
    "basis": "borrowed",
    "note": "nothing measures this provider's endpoints; each row takes its model's timing on the maker's own API, or the median across the hosts Artificial Analysis measures for an open model"
  },
  "models": [
    {
      "id": "kimi-k3",
      "name": "Kimi K3",
      "family": "kimi-k3",
      "recommended": true,
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 131072,
      "cost": {
        "input": 3.75,
        "output": 18.75,
        "cacheRead": 0.375,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 0,
        "cost": 8
      },
      "tokenizerFamily": "venice-moonshot",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high"
        ],
        "native": "high",
        "default": "high",
        "note": "Always thinks; effort is reasoning_effort low or high. Venice's own default is max."
      },
      "releasedAt": "2026-07-16",
      "tagline": "Moonshot's 1M-context flagship, run privately by Venice",
      "description": "Kimi K3 on Venice: Moonshot AI's open-weight 1M-context flagship with vision and always-on reasoning, strong on long-horizon coding and agentic work. Private: Venice runs it on its own inference and does not log it. $3.75/$18.75 per 1M tokens, $0.375 cache reads.",
      "docs": "https://venice.ai/models/kimi-k3"
    },
    {
      "id": "claude-opus-5-5",
      "name": "Claude Opus 5.5",
      "family": "claude-opus-5.5",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 4.8,
        "output": 24,
        "cacheRead": 0.24,
        "cacheWrite": 6
      },
      "grades": {
        "power": 10,
        "speed": 4,
        "cost": 8
      },
      "tokenizerFamily": "venice-anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "medium",
        "default": "high",
        "note": "Always thinks; effort is reasoning_effort low, medium or high."
      },
      "releasedAt": "2026-09-22",
      "tagline": "Anthropic's flagship Claude, through Venice",
      "description": "Claude Opus 5.5 on Venice: Anthropic's flagship for long-running agentic coding and knowledge work, with a 1M-token context, 128K output and vision. Anonymized: Venice proxies it to Anthropic with identifying metadata stripped. $4.80/$24 per 1M tokens, $0.24 cache reads, $6 cache writes.",
      "docs": "https://venice.ai/models/claude-opus-5-5",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "claude-sonnet-5",
      "name": "Claude Sonnet 5",
      "family": "claude-sonnet-5",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 64000,
      "cost": {
        "input": 3,
        "output": 15,
        "cacheRead": 0.3,
        "cacheWrite": 3.75
      },
      "grades": {
        "power": 6,
        "speed": 5,
        "cost": 8
      },
      "tokenizerFamily": "venice-anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "medium",
        "default": "high",
        "note": "Effort is reasoning_effort low, medium or high."
      },
      "releasedAt": "2026-06-30",
      "tagline": "Near-Opus Claude at Sonnet price, through Venice",
      "description": "Claude Sonnet 5 on Venice: Anthropic's latest Sonnet, near Opus quality on coding and agentic work, with a 1M-token context and vision. Anonymized: Venice proxies it to Anthropic with identifying metadata stripped. $3/$15 per 1M tokens, $0.30 cache reads, $3.75 cache writes.",
      "docs": "https://venice.ai/models/claude-sonnet-5",
      "knowledgeCutoff": "2026-01"
    },
    {
      "id": "openai-gpt-6-sol",
      "name": "GPT-6 Sol",
      "family": "gpt-6-sol",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 2.5,
        "output": 12.5,
        "cacheRead": 0.25,
        "cacheWrite": 3.125
      },
      "grades": {
        "power": 8,
        "speed": 5,
        "cost": 8
      },
      "tokenizerFamily": "venice-openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "high",
        "default": "high",
        "note": "Effort is reasoning_effort low, medium or high."
      },
      "releasedAt": "2026-09-22",
      "tagline": "OpenAI's GPT-6 coding and agent model, through Venice",
      "description": "GPT-6 Sol on Venice: OpenAI's GPT-6 model for complex coding and agentic work, with a 1.05M-token context (922K input, 128K output) and vision. Anonymized: Venice proxies it to OpenAI with identifying metadata stripped. $2.50/$12.50 per 1M tokens, $0.25 cache reads; requests above 272K input tokens are billed at $5/$18.75.",
      "docs": "https://venice.ai/models/openai-gpt-6-sol",
      "knowledgeCutoff": "2026-04-20"
    },
    {
      "id": "z-ai-glm-5-3-flash",
      "name": "GLM 5.3 Flash",
      "family": "glm-5.3-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 0.15,
        "output": 0.5,
        "cacheRead": 0.03,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 3
      },
      "tokenizerFamily": "venice-zai",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "high",
        "default": "high",
        "note": "Effort is reasoning_effort low, medium or high."
      },
      "releasedAt": "2026-08-26",
      "tagline": "Z.ai's multimodal GLM-5 at flash price, run privately",
      "description": "GLM 5.3 Flash on Venice: Z.ai's first natively multimodal GLM-5, a reasoning model for coding and sustained agentic work with a 1M-token context and 131K output. Private: Venice runs it on its own inference and does not log it. $0.15/$0.50 per 1M tokens, $0.03 cache reads.",
      "docs": "https://venice.ai/models/z-ai-glm-5-3-flash"
    },
    {
      "id": "deepseek-v4-1-flash",
      "name": "DeepSeek V4.1 Flash",
      "family": "deepseek-v4.1-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 131072,
      "cost": {
        "input": 0.375,
        "output": 1.5,
        "cacheRead": 0.0075,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 4,
        "cost": 5
      },
      "tokenizerFamily": "venice-deepseek-v4.1",
      "capabilities": {
        "agentic": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high"
        ],
        "native": "high",
        "default": "high",
        "note": "Effort is reasoning_effort low or high."
      },
      "releasedAt": "2026-09-10",
      "tagline": "Multimodal DeepSeek Flash with 1M context, run privately",
      "description": "DeepSeek V4.1 Flash on Venice: a 552B-parameter sparse MoE (8B active on input, 16B on output) with native image input, a 1M-token context and 131K output, strong on reasoning, coding and agentic work. Private: Venice runs it on its own inference and does not log it. $0.375/$1.50 per 1M tokens, $0.0075 cache reads.",
      "docs": "https://venice.ai/models/deepseek-v4-1-flash"
    },
    {
      "id": "deepseek-v4-pro-0813",
      "name": "DeepSeek V4 Pro 0813",
      "family": "deepseek-v4-pro-0813",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1000000,
      "maxTokens": 32768,
      "cost": {
        "input": 1.65,
        "output": 4.95,
        "cacheRead": 0.165,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 1,
        "cost": 7
      },
      "tokenizerFamily": "venice-deepseek-v4",
      "capabilities": {
        "agentic": "native",
        "vision": "unsupported",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high"
        ],
        "native": "high",
        "default": "high",
        "note": "Effort is reasoning_effort low or high."
      },
      "releasedAt": "2026-08-13",
      "tagline": "DeepSeek's frontier open coder, run privately",
      "description": "DeepSeek V4 Pro 0813 on Venice: the GA build of DeepSeek's 1.6T-parameter MoE (49B active), built for reasoning, coding and long-horizon agentic work, with a 1M-token context and 32K output. Text only. Private: Venice runs it on its own inference and does not log it. $1.65/$4.95 per 1M tokens, $0.165 cache reads.",
      "docs": "https://venice.ai/models/deepseek-v4-pro-0813"
    },
    {
      "id": "kimi-k2-7-code",
      "name": "Kimi K2.7 Code",
      "family": "kimi-k2.7-code",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 256000,
      "maxTokens": 65536,
      "cost": {
        "input": 0.75,
        "output": 3.5,
        "cacheRead": 0.16,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 1,
        "cost": 6
      },
      "tokenizerFamily": "venice-moonshot",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "high",
        "default": "high",
        "note": "Always thinks; effort is reasoning_effort low, medium or high."
      },
      "releasedAt": "2026-06-12",
      "tagline": "Moonshot's coding agent, run privately by Venice",
      "description": "Kimi K2.7 Code on Venice: Moonshot AI's coding-focused 1T-parameter MoE (32B active), always in thinking mode, for long-horizon software engineering and multi-turn coding, with a 256K context and vision. Private: Venice runs it on its own inference and does not log it. $0.75/$3.50 per 1M tokens, $0.16 cache reads.",
      "docs": "https://venice.ai/models/kimi-k2-7-code"
    },
    {
      "id": "venice-uncensored-1-2",
      "name": "Venice Uncensored 1.2",
      "family": "venice-uncensored-1.2",
      "api": "openai-completions",
      "reasoning": false,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 128000,
      "maxTokens": 8192,
      "cost": {
        "input": 0.2,
        "output": 0.9,
        "cacheRead": 0.2,
        "cacheWrite": 0
      },
      "grades": {
        "power": 1,
        "speed": 5,
        "cost": 5
      },
      "tokenizerFamily": "venice-uncensored",
      "capabilities": {
        "agentic": "limited",
        "tool-use": "limited",
        "reasoning": "limited",
        "chat": "native"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2026-04-01",
      "tagline": "Venice's own uncensored model for open-ended chat",
      "description": "Venice Uncensored 1.2: Venice's own model, a Dolphin fine-tune of Mistral 24B built for creative freedom, role play and unfiltered dialogue. No reasoning; takes tools and images; 128K context, 8K output. Private: Venice runs it on its own inference and does not log it. $0.20/$0.90 per 1M tokens.",
      "docs": "https://venice.ai/models/venice-uncensored-1-2"
    }
  ],
  "superseded": {
    "claude-opus-4-5": "claude-opus-5-5",
    "claude-opus-4-6": "claude-opus-5-5",
    "claude-sonnet-4-5": "claude-sonnet-5",
    "claude-sonnet-4-6": "claude-sonnet-5",
    "openai-gpt-54": "openai-gpt-6-sol",
    "openai-gpt-4o-2024-11-20": "openai-gpt-6-sol",
    "openai-gpt-4o-mini-2024-07-18": "openai-gpt-6-sol",
    "zai-org-glm-4.6": "z-ai-glm-5-3-flash",
    "zai-org-glm-4.7": "z-ai-glm-5-3-flash",
    "zai-org-glm-5": "z-ai-glm-5-3-flash",
    "venice-uncensored": "venice-uncensored-1-2",
    "kimi-k2-thinking": "kimi-k3"
  },
  "removed": [
    {
      "idPattern": "qwen3-coder-480b-a35b-instruct|qwen3-4b|mistral-31-24b|minimax-m21|openai-gpt-52-codex|gemini-3-pro-preview|grok-41-fast|grok-code-fast-1",
      "flags": "i"
    }
  ],
  "disabled": [
    {
      "id": "openai-gpt-6-luna",
      "name": "GPT-6 Luna",
      "family": "gpt-6-luna",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 0.125,
        "output": 0.625,
        "cacheRead": 0.0125,
        "cacheWrite": 0.15625
      },
      "grades": {
        "power": 6,
        "speed": 6,
        "cost": 3
      },
      "tokenizerFamily": "venice-openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "high",
        "default": "high",
        "note": "Effort is reasoning_effort low, medium or high."
      },
      "releasedAt": "2026-09-22",
      "tagline": "OpenAI's most efficient GPT-6, through Venice",
      "description": "GPT-6 Luna on Venice: OpenAI's most efficient GPT-6 model, for high-volume and lightweight agentic work, with a 1.05M-token context (922K input, 128K output) and vision. Anonymized: Venice proxies it to OpenAI with identifying metadata stripped. $0.125/$0.625 per 1M tokens; requests above 272K input tokens are billed at $0.25/$0.9375.",
      "docs": "https://venice.ai/models/openai-gpt-6-luna",
      "knowledgeCutoff": "2026-05-18"
    }
  ]
}
`,
  xiaomi: `{
  "provider": "xiaomi",
  "links": {
    "models": "https://mimo.mi.com/docs/en-US/quick-start/summary/model",
    "pricing": "https://mimo.mi.com/docs/en-US/price/pay-as-you-go",
    "deprecations": "https://mimo.mi.com/docs/en-US/updates/deprecate",
    "changelog": "https://mimo.mi.com/docs/en-US/updates/feature/platform",
    "docs": "https://mimo.mi.com/docs/en-US/api/chat/openai-api",
    "keys": "https://platform.xiaomimimo.com/console/api-keys",
    "terms": "https://mimo.mi.com/docs/terms/user-agreement",
    "dataUse": "https://privacy.mi.com/XiaomiMiMoPlatformos/en_GB/",
    "modelsEndpoint": {
      "url": "https://api.xiaomimimo.com/v1/models",
      "auth": "key"
    }
  },
  "billing": {
    "perToken": true,
    "plan": false
  },
  "speedSource": {
    "basis": "measured",
    "url": "https://artificialanalysis.ai/providers/xiaomi",
    "readAt": "2026-09-24",
    "note": "Artificial Analysis's measurements of this provider's own API (end-to-end time for 500 tokens), graded 0 to 10; its figures are not published here"
  },
  "models": [
    {
      "id": "mimo-v2.6-pro",
      "name": "MiMo V2.6 Pro",
      "family": "mimo-v2.6-pro",
      "recommended": true,
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 0.435,
        "output": 0.87,
        "cacheRead": 0.0036,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 4,
        "cost": 4
      },
      "tokenizerFamily": "xiaomi",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "forcedToolChoice": false,
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "high",
        "default": "high",
        "note": "Thinking is on or off; MiMo has no effort levels."
      },
      "releasedAt": "2026-09-22",
      "tagline": "Xiaomi's 1T flagship: 1M context, omni-modal thinking",
      "description": "MiMo V2.6 Pro (22 Sep 2026): Xiaomi's flagship reasoning model, a 1.02T-parameter sparse MoE with 42B active, a 1M-token context and native understanding of text, images, video and audio. Built for long-horizon coding and agent work. Thinking is on by default and can be switched off; temperature and top_p are fixed while it thinks.",
      "docs": "https://mimo.mi.com/models/en-US/mimo-v2.6-pro"
    },
    {
      "id": "mimo-v2.6-flash",
      "name": "MiMo V2.6 Flash",
      "family": "mimo-v2.6-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 0.14,
        "output": 0.28,
        "cacheRead": 0.0028,
        "cacheWrite": 0
      },
      "grades": {
        "power": 4,
        "speed": 4,
        "cost": 3
      },
      "tokenizerFamily": "xiaomi",
      "capabilities": {
        "agentic": "native"
      },
      "forcedToolChoice": false,
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "high",
        "default": "high",
        "note": "Thinking is on or off; MiMo has no effort levels."
      },
      "releasedAt": "2026-09-22",
      "tagline": "Xiaomi's low-cost omni-modal reasoner, 1M context",
      "description": "MiMo V2.6 Flash (22 Sep 2026): Xiaomi's low-cost omni-modal reasoning model, a 309B sparse MoE with 15B active and a 1M-token context, tuned for high-frequency calls. Its agent scores sit close to Pro's at about a third of the price.",
      "docs": "https://mimo.mi.com/models/en-US/mimo-v2.6-flash"
    },
    {
      "id": "mimo-v2.6-pro-ultraspeed",
      "name": "MiMo V2.6 Pro UltraSpeed",
      "family": "mimo-v2.6-pro",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 4.35,
        "output": 8.7,
        "cacheRead": 0.036,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 5,
        "cost": 7
      },
      "tokenizerFamily": "xiaomi",
      "capabilities": {
        "agentic": "native"
      },
      "forcedToolChoice": false,
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "high",
        "default": "high",
        "note": "Thinking is on or off; MiMo has no effort levels."
      },
      "releasedAt": "2026-09-22",
      "tagline": "V2.6 Pro served up to 20x faster, at 10x the price",
      "description": "MiMo V2.6 Pro UltraSpeed (22 Sep 2026): the same V2.6 Pro model on Xiaomi's fastest serving tier, with up to 20 times faster output at ten times the Pro price. Pick it when latency matters more than cost. Xiaomi publishes no standard rate limit for it.",
      "docs": "https://mimo.mi.com/models/en-US/mimo-v2.6-pro-ultraspeed"
    }
  ],
  "superseded": {
    "mimo-v2.5-pro": "mimo-v2.6-pro",
    "mimo-v2.5": "mimo-v2.6-flash",
    "mimo-v2-pro": "mimo-v2.6-pro",
    "mimo-v2-omni": "mimo-v2.6-flash",
    "mimo-v2-flash": "mimo-v2.6-flash"
  },
  "removed": [],
  "disabled": []
}
`,
  "xiaomi-token-plan": `{
  "provider": "xiaomi-token-plan",
  "links": {
    "models": "https://mimo.mi.com/docs/en-US/tokenplan/Token%20Plan/subscription",
    "pricing": "https://mimo.mi.com/docs/en-US/price/token-plan",
    "deprecations": "https://mimo.mi.com/docs/en-US/updates/deprecate",
    "changelog": "https://mimo.mi.com/docs/en-US/updates/feature/platform",
    "docs": "https://mimo.mi.com/docs/en-US/tokenplan/Token%20Plan/quick-access",
    "keys": "https://platform.xiaomimimo.com/console/plan-manage",
    "terms": "https://mimo.mi.com/docs/terms/user-agreement",
    "dataUse": "https://privacy.mi.com/XiaomiMiMoPlatformos/en_GB/",
    "modelsEndpoint": {
      "url": "https://token-plan-sgp.xiaomimimo.com/v1/models",
      "auth": "key"
    }
  },
  "account": {
    "termsNote": "Xiaomi's Token Plan may be used only in programming tools such as OpenClaw or OpenCode, not for automated scripts or app backends. Breaking this can get the subscription suspended and the API key blocked.",
    "billingNote": "Usage draws on your Token Plan's monthly Credits. When they run out, Xiaomi suspends the service; it never charges your bonus or account balance.",
    "plan": "always",
    "unattended": false
  },
  "billing": {
    "perToken": false,
    "plan": true,
    "overage": "none"
  },
  "speedSource": {
    "basis": "borrowed",
    "note": "nothing measures the Token Plan's endpoint; each row takes Xiaomi's API timing"
  },
  "models": [
    {
      "id": "mimo-v2.6-pro",
      "name": "MiMo V2.6 Pro (Token Plan)",
      "family": "mimo-v2.6-pro",
      "recommended": true,
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 4,
        "cost": 0
      },
      "tokenizerFamily": "xiaomi",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "forcedToolChoice": false,
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "high",
        "default": "high",
        "note": "Thinking is on or off; MiMo has no effort levels."
      },
      "releasedAt": "2026-09-22",
      "tagline": "Xiaomi's 1T flagship on your Token Plan",
      "description": "MiMo V2.6 Pro on the MiMo Token Plan: Xiaomi's flagship 1.02T-parameter reasoning model with a 1M-token context and omni-modal input, billed from the plan's monthly Credits at three times Flash's rate.",
      "docs": "https://mimo.mi.com/models/en-US/mimo-v2.6-pro"
    },
    {
      "id": "mimo-v2.6-flash",
      "name": "MiMo V2.6 Flash (Token Plan)",
      "family": "mimo-v2.6-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 4,
        "speed": 4,
        "cost": 0
      },
      "tokenizerFamily": "xiaomi",
      "capabilities": {
        "agentic": "native"
      },
      "forcedToolChoice": false,
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "high",
        "default": "high",
        "note": "Thinking is on or off; MiMo has no effort levels."
      },
      "releasedAt": "2026-09-22",
      "tagline": "Xiaomi's low-cost reasoner, easy on plan Credits",
      "description": "MiMo V2.6 Flash on the MiMo Token Plan: Xiaomi's low-cost omni-modal reasoning model with a 1M-token context, using a third of Pro's Credits per token.",
      "docs": "https://mimo.mi.com/models/en-US/mimo-v2.6-flash"
    }
  ],
  "superseded": {
    "mimo-v2.5-pro": "mimo-v2.6-pro",
    "mimo-v2.5": "mimo-v2.6-flash"
  },
  "removed": [],
  "disabled": []
}
`,
  together: `{
  "provider": "together",
  "links": {
    "models": "https://docs.together.ai/docs/serverless/models",
    "pricing": "https://www.together.ai/pricing",
    "deprecations": "https://docs.together.ai/docs/deprecations",
    "changelog": "https://docs.together.ai/docs/changelog",
    "docs": "https://docs.together.ai/reference/chat-completions",
    "status": "https://status.together.ai/",
    "keys": "https://api.together.ai/settings/projects/~current/api-keys",
    "terms": "https://www.together.ai/terms-of-service",
    "dataUse": "https://docs.together.ai/docs/privacy-and-security",
    "modelsEndpoint": {
      "url": "https://api.together.ai/v1/models",
      "auth": "key"
    }
  },
  "billing": {
    "perToken": true,
    "plan": false
  },
  "speedSource": {
    "basis": "measured",
    "url": "https://artificialanalysis.ai/providers/togetherai",
    "readAt": "2026-09-24",
    "note": "Artificial Analysis's measurements of this provider's own API (end-to-end time for 500 tokens), graded 0 to 10; its figures are not published here"
  },
  "models": [
    {
      "id": "moonshotai/Kimi-K3",
      "name": "Kimi K3",
      "family": "kimi-k3",
      "recommended": true,
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 3,
        "output": 15,
        "cacheRead": 0.3,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 5,
        "cost": 8
      },
      "tokenizerFamily": "together-moonshot",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "off",
          "max"
        ],
        "native": "max",
        "default": "max",
        "binary": true,
        "note": "On thinks at Kimi K3's own default depth (max); off skips thinking."
      },
      "releasedAt": "2026-07-16",
      "tagline": "Moonshot's 1M-context flagship on Together",
      "description": "Kimi K3 on Together: Moonshot AI's 2.8T-parameter open-weight flagship with a 1M-token context and vision, built for long-horizon coding, knowledge work and deep reasoning. Together's recommended pick for chat and reasoning. $3/$15 per 1M tokens, $0.30 cached, flat across the window.",
      "docs": "https://www.together.ai/models/kimi-k3"
    },
    {
      "id": "zai-org/GLM-5.3",
      "name": "GLM-5.3",
      "family": "glm-5.3",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1048575,
      "maxTokens": 131072,
      "cost": {
        "input": 1.4,
        "output": 4.4,
        "cacheRead": 0.26,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 5,
        "cost": 6
      },
      "tokenizerFamily": "together-zai",
      "capabilities": {
        "agentic": "native",
        "vision": "unsupported",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks, at the model's own depth; cannot be disabled."
      },
      "releasedAt": "2026-08-26",
      "tagline": "Z.ai's GLM-5.3 flagship, Together's coding-agent pick",
      "description": "GLM-5.3 on Together: Z.ai's flagship MoE for long-horizon coding and agentic work, with a 1M-token context, tool calling with reasoning between steps, and thinking always on. Together's recommended pick for coding agents. $1.40/$4.40 per 1M tokens, $0.26 cached.",
      "docs": "https://www.together.ai/models/glm-5-3"
    },
    {
      "id": "zai-org/GLM-5.3-Flash",
      "name": "GLM-5.3 Flash",
      "family": "glm-5.3-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1048575,
      "maxTokens": 131072,
      "cost": {
        "input": 0.15,
        "output": 0.5,
        "cacheRead": 0.03,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 2,
        "cost": 3
      },
      "tokenizerFamily": "together-zai",
      "capabilities": {
        "agentic": "native",
        "vision": "unsupported",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks, at the model's own depth; cannot be disabled."
      },
      "releasedAt": "2026-08-26",
      "tagline": "Fast, cheap GLM-5.3 for tool calls, on Together",
      "description": "GLM-5.3 Flash on Together: the fast GLM-5.3 tier, Together's recommended pick for function calling and other high-volume calls, with a 1M-token context and thinking always on. $0.15/$0.50 per 1M tokens, $0.03 cached.",
      "docs": "https://www.together.ai/models/glm-5-3-flash"
    },
    {
      "id": "deepseek-ai/DeepSeek-V4-Pro-0813",
      "name": "DeepSeek V4 Pro 0813",
      "family": "deepseek-v4-pro-0813",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1048576,
      "maxTokens": 384000,
      "cost": {
        "input": 1.32,
        "output": 3.96,
        "cacheRead": 0.13,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 5,
        "powerOff": 4,
        "speedBasis": "borrowed",
        "cost": 6
      },
      "tokenizerFamily": "together-deepseek-v4",
      "capabilities": {
        "agentic": "native",
        "vision": "unsupported",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "native": "high",
        "default": "high",
        "binary": true,
        "note": "On thinks at DeepSeek's default depth (high); off skips thinking."
      },
      "releasedAt": "2026-08-13",
      "tagline": "DeepSeek's frontier open coder on Together",
      "description": "DeepSeek V4 Pro 0813 on Together: the GA build of DeepSeek's 1.6T-parameter MoE (49B active) for reasoning, long-context and tool-using work, with a 1M-token context. Hybrid thinking, on by default. Text only. $1.32/$3.96 per 1M tokens, $0.13 cached.",
      "docs": "https://www.together.ai/models/deepseek-v4-pro-0813"
    },
    {
      "id": "Qwen/Qwen3.5-9B",
      "name": "Qwen3.5 9B",
      "family": "qwen3.5-9b",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 32768,
      "cost": {
        "input": 0.17,
        "output": 0.25,
        "cacheRead": 0.17,
        "cacheWrite": 0
      },
      "grades": {
        "power": 2,
        "speed": 6,
        "powerOff": 2,
        "speedBasis": "borrowed",
        "cost": 4
      },
      "tokenizerFamily": "together-qwen3.5",
      "capabilities": {
        "agentic": "limited",
        "tool-use": "limited",
        "reasoning": "limited",
        "chat": "native"
      },
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "native": "high",
        "default": "high",
        "binary": true,
        "note": "On thinks at the model's own depth; off skips thinking."
      },
      "tagline": "Small, fast Qwen with vision on Together",
      "description": "Qwen3.5 9B on Together: a small dense Qwen model with a 262K-token context, vision, function calling and hybrid thinking, on by default. Together's recommended small and fast model. $0.17/$0.25 per 1M tokens.",
      "docs": "https://www.together.ai/models/qwen3-5-9b"
    }
  ],
  "superseded": {
    "meta-llama/Llama-3.3-70B-Instruct-Turbo": "zai-org/GLM-5.3-Flash",
    "zai-org/GLM-4.7": "zai-org/GLM-5.3-Flash",
    "moonshotai/Kimi-K2.5": "moonshotai/Kimi-K3",
    "moonshotai/Kimi-K2-Instruct-0905": "moonshotai/Kimi-K3"
  },
  "removed": [
    {
      "idPattern": "meta-llama/Llama-4-Scout-17B-16E-Instruct|meta-llama/Llama-4-Maverick-17B-128E-Instruct-FP8|deepseek-ai/DeepSeek-V3\\\\.1|deepseek-ai/DeepSeek-R1",
      "flags": "i"
    }
  ],
  "disabled": []
}
`,
  chutes: `{
  "provider": "chutes",
  "links": {
    "models": "https://chutes.ai/models",
    "pricing": "https://chutes.ai/pricing",
    "docs": "https://chutes.ai/docs/api-reference/overview",
    "status": "https://status.chutes.ai/",
    "keys": "https://chutes.ai/app/settings/api-keys",
    "terms": "https://chutes.ai/terms",
    "dataUse": "https://chutes.ai/privacy",
    "modelsEndpoint": {
      "url": "https://llm.chutes.ai/v1/models",
      "auth": "none"
    }
  },
  "billing": {
    "perToken": true,
    "plan": false
  },
  "speedSource": {
    "basis": "borrowed",
    "note": "nothing measures this provider's endpoints; each row takes its model's timing on the maker's own API, or the median across the hosts Artificial Analysis measures for an open model"
  },
  "models": [
    {
      "id": "zai-org/GLM-5.2-TEE",
      "name": "GLM-5.2",
      "family": "glm-5.2",
      "recommended": true,
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1048576,
      "maxTokens": 65535,
      "cost": {
        "input": 1.25,
        "output": 3.95,
        "cacheRead": 0.125,
        "cacheWrite": 0
      },
      "grades": {
        "power": 6,
        "speed": 1,
        "cost": 6
      },
      "tokenizerFamily": "chutes-zai",
      "capabilities": {
        "agentic": "native",
        "vision": "unsupported",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Chutes documents no reasoning control; the model thinks at its own depth."
      },
      "tagline": "Z.ai's GLM-5.2 in a confidential enclave",
      "description": "GLM-5.2 on Chutes: Z.ai's reasoning MoE for coding and agentic work, with a 1M-token context and 65K output, run in a trusted execution environment. $1.25/$3.95 per 1M tokens, $0.125 cached.",
      "docs": "https://chutes.ai/app/chute/08901219-159f-55a7-87cf-9d0d02744668"
    },
    {
      "id": "moonshotai/Kimi-K3-TEE",
      "name": "Kimi K3",
      "family": "kimi-k3",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 65535,
      "cost": {
        "input": 3,
        "output": 15,
        "cacheRead": 0.3,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 8
      },
      "tokenizerFamily": "chutes-moonshot",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Chutes documents no reasoning control; the model thinks at its own depth."
      },
      "releasedAt": "2026-07-16",
      "tagline": "Moonshot's 1M-context flagship in a confidential enclave",
      "description": "Kimi K3 on Chutes: Moonshot AI's open-weight flagship with a 1M-token context, image and video input and 65K output, run in a trusted execution environment. One of Chutes' two featured models. $3/$15 per 1M tokens, $0.30 cached.",
      "docs": "https://chutes.ai/app/chute/0bb5d4c2-b5da-587d-b88e-62b4839028ec"
    },
    {
      "id": "deepseek-ai/DeepSeek-V4-Flash-0731-TEE",
      "name": "DeepSeek V4 Flash 0731",
      "family": "deepseek-v4-flash-0731",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 0.44,
        "output": 1.32,
        "cacheRead": 0.044,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 4,
        "cost": 5
      },
      "tokenizerFamily": "chutes-deepseek-v4",
      "capabilities": {
        "agentic": "native",
        "vision": "unsupported"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Chutes documents no reasoning control; the model thinks at its own depth."
      },
      "tagline": "Fast 1M-context DeepSeek in a confidential enclave",
      "description": "DeepSeek V4 Flash 0731 on Chutes: DeepSeek's fast V4 tier with a 1M-token context and 131K output, run in a trusted execution environment. One of Chutes' two featured models. Text only. $0.44/$1.32 per 1M tokens, $0.044 cached.",
      "docs": "https://chutes.ai/app/chute/b4d58772-e72b-55d1-9d73-d30dff6d2ed8"
    },
    {
      "id": "moonshotai/Kimi-K2.6-TEE",
      "name": "Kimi K2.6",
      "family": "kimi-k2.6",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 65535,
      "cost": {
        "input": 0.5,
        "output": 2.85,
        "cacheRead": 0.05,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 0,
        "cost": 5
      },
      "tokenizerFamily": "chutes-moonshot",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Chutes documents no reasoning control; the model thinks at its own depth."
      },
      "tagline": "Cheaper Kimi agent model in a confidential enclave",
      "description": "Kimi K2.6 on Chutes: Moonshot AI's previous-generation agentic MoE with a 256K-token context, image and video input and 65K output, run in a trusted execution environment. $0.50/$2.85 per 1M tokens, $0.05 cached.",
      "docs": "https://chutes.ai/app/chute/aac09863-35b4-5d9b-9b67-6e6a9d54273a"
    },
    {
      "id": "Qwen/Qwen3.5-397B-A17B-TEE",
      "name": "Qwen3.5 397B A17B",
      "family": "qwen3.5-397b-a17b",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 65536,
      "cost": {
        "input": 0.45,
        "output": 3,
        "cacheRead": 0.045,
        "cacheWrite": 0
      },
      "grades": {
        "power": 3,
        "speed": 1,
        "cost": 5
      },
      "tokenizerFamily": "chutes-qwen3.5",
      "capabilities": {
        "agentic": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Chutes documents no reasoning control; the model thinks at its own depth."
      },
      "tagline": "Qwen's large Qwen3.5 MoE in a confidential enclave",
      "description": "Qwen3.5 397B A17B on Chutes: Qwen's large Qwen3.5 MoE with a 256K-token context, image input and 65K output, run in a trusted execution environment. $0.45/$3 per 1M tokens, $0.045 cached.",
      "docs": "https://chutes.ai/app/chute/51a4284a-a5a0-5e44-a9cc-6af5a2abfbcf"
    },
    {
      "id": "Qwen/Qwen3.8-27B-TEE",
      "name": "Qwen3.8 27B",
      "family": "qwen3.8-27b",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 65536,
      "cost": {
        "input": 0.24,
        "output": 2.2,
        "cacheRead": 0.024,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 0,
        "cost": 5
      },
      "tokenizerFamily": "chutes-qwen3.8",
      "capabilities": {
        "agentic": "limited",
        "tool-use": "limited",
        "reasoning": "limited",
        "chat": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Chutes documents no reasoning control; the model thinks at its own depth."
      },
      "tagline": "Small, current Qwen with vision in a confidential enclave",
      "description": "Qwen3.8 27B on Chutes: Qwen's current dense 27B model with a 256K-token context, image input, tool calling and 65K output, run in a trusted execution environment. $0.24/$2.20 per 1M tokens, $0.024 cached.",
      "docs": "https://chutes.ai/app/chute/9ecb73cc-909b-5334-9cd8-74985945cff5"
    },
    {
      "id": "google/gemma-4-31B-turbo-TEE",
      "name": "Gemma 4 31B Turbo",
      "family": "gemma-4-31b",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 131072,
      "maxTokens": 65536,
      "cost": {
        "input": 0.12,
        "output": 0.37,
        "cacheRead": 0.012,
        "cacheWrite": 0
      },
      "grades": {
        "power": 3,
        "speed": 0,
        "cost": 3
      },
      "tokenizerFamily": "chutes-gemma4",
      "capabilities": {
        "agentic": "limited",
        "tool-use": "limited",
        "reasoning": "limited",
        "chat": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Chutes documents no reasoning control; the model thinks at its own depth."
      },
      "tagline": "Cheap Gemma 4 with vision in a confidential enclave",
      "description": "Gemma 4 31B Turbo on Chutes: Google's open Gemma 4 31B in an FP4 build, with a 128K-token context, image input, tool calling and 65K output, run in a trusted execution environment. $0.12/$0.37 per 1M tokens, $0.012 cached.",
      "docs": "https://chutes.ai/app/chute/42ee92ba-a537-5a73-8741-876067750db7"
    },
    {
      "id": "zai-org/GLM-5.1-TEE",
      "name": "GLM-5.1",
      "family": "glm-5.1",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 202752,
      "maxTokens": 65535,
      "cost": {
        "input": 0.98,
        "output": 3.08,
        "cacheRead": 0.098,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 0,
        "cost": 6
      },
      "tokenizerFamily": "chutes-zai",
      "capabilities": {
        "agentic": "native",
        "vision": "unsupported",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Chutes documents no reasoning control; the model thinks at its own depth."
      },
      "tagline": "Cheaper GLM tier in a confidential enclave",
      "description": "GLM-5.1 on Chutes: Z.ai's previous GLM generation with a 200K-token context and 65K output, run in a trusted execution environment. $0.98/$3.08 per 1M tokens, $0.098 cached.",
      "docs": "https://chutes.ai/app/chute/b048fe26-0352-5c46-acf7-335e527e7f3d"
    }
  ],
  "superseded": {
    "zai-org/GLM-4.7-TEE": "zai-org/GLM-5.2-TEE",
    "zai-org/GLM-4.7-FP8": "zai-org/GLM-5.2-TEE",
    "zai-org/GLM-5-TEE": "zai-org/GLM-5.2-TEE",
    "moonshotai/Kimi-K2.5-TEE": "moonshotai/Kimi-K3-TEE"
  },
  "removed": [],
  "disabled": []
}
`,
  mistral: `{
  "provider": "mistral",
  "links": {
    "models": "https://docs.mistral.ai/models",
    "pricing": "https://mistral.ai/pricing/api/",
    "deprecations": "https://docs.mistral.ai/models#legacy-models",
    "changelog": "https://docs.mistral.ai/resources/changelogs",
    "docs": "https://docs.mistral.ai/api",
    "status": "https://status.mistral.ai/",
    "keys": "https://console.mistral.ai/home?profile_dialog=api-keys",
    "terms": "https://legal.mistral.ai/terms/commercial-terms-of-service/",
    "dataUse": "https://help.mistral.ai/en/articles/347617-do-you-use-my-user-data-to-train-your-artificial-intelligence-models",
    "modelsEndpoint": {
      "url": "https://api.mistral.ai/v1/models",
      "auth": "key"
    }
  },
  "billing": {
    "perToken": true,
    "plan": false
  },
  "speedSource": {
    "basis": "measured",
    "url": "https://artificialanalysis.ai/providers/mistral",
    "readAt": "2026-09-24",
    "note": "Artificial Analysis's measurements of this provider's own API (end-to-end time for 500 tokens), graded 0 to 10; its figures are not published here"
  },
  "models": [
    {
      "id": "mistral-medium-3-5",
      "name": "Mistral Medium 3.5",
      "family": "mistral-medium-3.5",
      "otherIds": [
        "mistral-medium-3",
        "mistral-medium-latest"
      ],
      "recommended": true,
      "api": "openai-completions",
      "reasoning": false,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 16384,
      "cost": {
        "input": 1.5,
        "output": 7.5,
        "cacheRead": 0.15,
        "cacheWrite": 0
      },
      "grades": {
        "power": 3,
        "speed": 6,
        "cost": 7
      },
      "tokenizerFamily": "mistral-tekken-2603",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off",
        "note": "Thinking is not requested: Mistral returns it in a shape this adapter cannot read yet."
      },
      "releasedAt": "2026-04-28",
      "tagline": "Mistral's frontier model for agents and coding",
      "description": "Mistral Medium 3.5 (28 Apr 2026): Mistral AI's 128B dense frontier model, open weights under a modified MIT licence, with a 256k context, vision and function calling, built for long-horizon agentic and coding work. It can reason (reasoning_effort), which Easy does not request yet.",
      "docs": "https://docs.mistral.ai/models/mistral-medium-3-5-26-04"
    },
    {
      "id": "mistral-large-2512",
      "name": "Mistral Large 3",
      "family": "mistral-large-3",
      "otherIds": [
        "mistral-large-latest"
      ],
      "api": "openai-completions",
      "reasoning": false,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 16384,
      "cost": {
        "input": 0.5,
        "output": 1.5,
        "cacheRead": 0.05,
        "cacheWrite": 0
      },
      "grades": {
        "power": 2,
        "speed": 5,
        "cost": 5
      },
      "tokenizerFamily": "mistral-tekken-large-3",
      "capabilities": {
        "agentic": "limited",
        "chat": "native"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2025-12-02",
      "tagline": "Mistral's open multimodal generalist",
      "description": "Mistral Large 3 (2 Dec 2025): Mistral AI's 675B open-weight general-purpose multimodal model (Apache 2.0) with a 256k context, vision, function calling and strong multilingual output. No reasoning mode; priced below Medium 3.5.",
      "docs": "https://docs.mistral.ai/models/mistral-large-3-25-12"
    },
    {
      "id": "mistral-small-2603",
      "name": "Mistral Small 4",
      "family": "mistral-small-4",
      "otherIds": [
        "mistral-small-latest"
      ],
      "api": "openai-completions",
      "reasoning": false,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 16384,
      "cost": {
        "input": 0.15,
        "output": 0.6,
        "cacheRead": 0.015,
        "cacheWrite": 0
      },
      "grades": {
        "power": 2,
        "speed": 7,
        "cost": 3
      },
      "tokenizerFamily": "mistral-tekken-2603",
      "capabilities": {
        "agentic": "limited",
        "chat": "native"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off",
        "note": "Thinking is not requested: Mistral returns it in a shape this adapter cannot read yet."
      },
      "releasedAt": "2026-03-16",
      "tagline": "Mistral's efficient multimodal all-rounder",
      "description": "Mistral Small 4 (16 Mar 2026): Mistral AI's 119B open model (Apache 2.0) that unifies instruct, reasoning and coding, with a 256k context, vision and function calling at a low per-token price. It can reason (reasoning_effort), which Easy does not request yet.",
      "docs": "https://docs.mistral.ai/models/mistral-small-4-0-26-03"
    },
    {
      "id": "ministral-14b-2512",
      "name": "Ministral 3 14B",
      "family": "ministral-3-14b",
      "otherIds": [
        "ministral-14b-latest"
      ],
      "api": "openai-completions",
      "reasoning": false,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 16384,
      "cost": {
        "input": 0.2,
        "output": 0.2,
        "cacheRead": 0.02,
        "cacheWrite": 0
      },
      "grades": {
        "power": 1,
        "speed": 5,
        "cost": 3
      },
      "tokenizerFamily": "mistral-tekken-ministral-3",
      "capabilities": {
        "agentic": "limited",
        "chat": "native"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2025-12-02",
      "tagline": "Mistral's largest small model, text and vision",
      "description": "Ministral 3 14B (2 Dec 2025): the largest of Mistral AI's open Ministral 3 edge models (Apache 2.0), with a 256k context, vision and function calling.",
      "docs": "https://docs.mistral.ai/models/ministral-3-14b-25-12"
    },
    {
      "id": "ministral-8b-2512",
      "name": "Ministral 3 8B",
      "family": "ministral-3-8b",
      "otherIds": [
        "ministral-8b-latest"
      ],
      "api": "openai-completions",
      "reasoning": false,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 16384,
      "cost": {
        "input": 0.15,
        "output": 0.15,
        "cacheRead": 0.015,
        "cacheWrite": 0
      },
      "grades": {
        "power": 1,
        "speed": 6,
        "cost": 2
      },
      "tokenizerFamily": "mistral-tekken-ministral-3",
      "capabilities": {
        "agentic": "limited",
        "chat": "native"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2025-12-02",
      "tagline": "Mistral's efficient small model, text and vision",
      "description": "Ministral 3 8B (2 Dec 2025): Mistral AI's mid-size open Ministral 3 edge model (Apache 2.0), with a 256k context, vision and function calling.",
      "docs": "https://docs.mistral.ai/models/ministral-3-8b-25-12"
    },
    {
      "id": "ministral-3b-2512",
      "name": "Ministral 3 3B",
      "family": "ministral-3-3b",
      "otherIds": [
        "ministral-3b-latest"
      ],
      "api": "openai-completions",
      "reasoning": false,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 16384,
      "cost": {
        "input": 0.1,
        "output": 0.1,
        "cacheRead": 0.01,
        "cacheWrite": 0
      },
      "grades": {
        "power": 1,
        "speed": 7,
        "cost": 2
      },
      "tokenizerFamily": "mistral-tekken-ministral-3",
      "capabilities": {
        "agentic": "limited",
        "chat": "native"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2025-12-02",
      "tagline": "Mistral's smallest model, text and vision",
      "description": "Ministral 3 3B (2 Dec 2025): the smallest of Mistral AI's open Ministral 3 edge models (Apache 2.0), with a 256k context, vision and function calling, for light, high-volume work.",
      "docs": "https://docs.mistral.ai/models/ministral-3-3b-25-12"
    },
    {
      "id": "codestral-2508",
      "name": "Codestral 25.08",
      "family": "codestral-25.08",
      "otherIds": [
        "codestral-latest"
      ],
      "api": "openai-completions",
      "reasoning": false,
      "input": [
        "text"
      ],
      "contextWindow": 131072,
      "maxTokens": 16384,
      "cost": {
        "input": 0.3,
        "output": 0.9,
        "cacheRead": 0.03,
        "cacheWrite": 0
      },
      "grades": {
        "power": 1,
        "speed": 5,
        "cost": 4
      },
      "tokenizerFamily": "mistral-codestral-2508",
      "capabilities": {
        "agentic": "limited",
        "coding": "limited",
        "vision": "unsupported",
        "chat": "native"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2025-07-30",
      "tagline": "Mistral's low-latency code model",
      "description": "Codestral 25.08 (30 Jul 2025): Mistral AI's low-latency coding model for high-frequency completion, fill-in-the-middle and code generation, with a 128k context. Text only.",
      "docs": "https://docs.mistral.ai/models/codestral-25-08"
    }
  ],
  "superseded": {
    "mistral-medium-2508": "mistral-medium-3-5",
    "mistral-medium-2505": "mistral-medium-3-5",
    "mistral-medium-2312": "mistral-medium-3-5",
    "magistral-medium-2509": "mistral-medium-3-5",
    "magistral-medium-2507": "mistral-medium-3-5",
    "magistral-medium-2506": "mistral-medium-3-5",
    "magistral-medium-latest": "mistral-medium-3-5",
    "devstral-2512": "mistral-medium-3-5",
    "devstral-medium-2507": "mistral-medium-3-5",
    "devstral-medium-latest": "mistral-medium-3-5",
    "devstral-small-2505": "mistral-medium-3-5",
    "labs-devstral-small-2512": "mistral-medium-3-5",
    "mistral-large-2411": "mistral-medium-3-5",
    "pixtral-large-2411": "mistral-medium-3-5",
    "pixtral-large-latest": "mistral-medium-3-5",
    "mistral-large-2407": "mistral-large-2512",
    "mistral-large-2402": "mistral-large-2512",
    "mistral-small-2506": "mistral-small-2603",
    "mistral-small-2503": "mistral-small-2603",
    "mistral-small-2501": "mistral-small-2603",
    "mistral-small-2409": "mistral-small-2603",
    "mistral-small-2402": "mistral-small-2603",
    "magistral-small-2509": "mistral-small-2603",
    "magistral-small-2507": "mistral-small-2603",
    "magistral-small-2506": "mistral-small-2603",
    "magistral-small-latest": "mistral-small-2603",
    "magistral-small": "mistral-small-2603",
    "devstral-small-2507": "mistral-small-2603",
    "mistral-saba-2502": "mistral-small-2603",
    "open-mixtral-8x22b": "mistral-small-2603",
    "open-mixtral-8x7b": "mistral-small-2603",
    "ministral-8b-2410": "ministral-8b-2512",
    "ministral-3b-2410": "ministral-3b-2512",
    "pixtral-12b-2409": "ministral-14b-2512",
    "open-mistral-nemo-2407": "ministral-8b-2512",
    "open-mistral-7b": "ministral-8b-2512",
    "labs-mistral-small-creative": "ministral-8b-2512",
    "codestral-2501": "codestral-2508",
    "codestral-2405": "codestral-2508",
    "open-codestral-mamba": "codestral-2508"
  },
  "removed": [],
  "disabled": [],
  "transcription": {
    "models": [
      {
        "id": "voxtral-mini-2602",
        "name": "Voxtral Mini Transcribe 2",
        "otherIds": [
          "voxtral-mini-latest"
        ],
        "defaultFor": [
          "transcription"
        ],
        "realtime": false,
        "price": {
          "perMinute": 0.003
        },
        "releasedAt": "2026-02-04",
        "tagline": "Mistral's transcription model, recordings up to 3 hours"
      }
    ],
    "superseded": {
      "voxtral-mini-2507": "voxtral-mini-2602"
    },
    "removed": [],
    "disabled": []
  },
  "embedding": {
    "models": [
      {
        "id": "mistral-embed",
        "name": "Mistral Embed",
        "otherIds": [
          "mistral-embed-2312"
        ],
        "defaultFor": [
          "embedding"
        ],
        "input": [
          "text"
        ],
        "dimensions": 1024,
        "maxInputTokens": 8000,
        "price": {
          "textInput": 0.1
        },
        "tagline": "Mistral's text embeddings",
        "docs": "https://docs.mistral.ai/models/mistral-embed-23-12"
      }
    ],
    "superseded": {},
    "removed": [],
    "disabled": []
  }
}
`,
  deepseek: `{
  "provider": "deepseek",
  "links": {
    "models": "https://api-docs.deepseek.com/quick_start/pricing/",
    "pricing": "https://api-docs.deepseek.com/quick_start/pricing/",
    "changelog": "https://api-docs.deepseek.com/updates/",
    "docs": "https://api-docs.deepseek.com/api/deepseek-api/",
    "status": "https://status.deepseek.com/",
    "keys": "https://platform.deepseek.com/api_keys",
    "terms": "https://cdn.deepseek.com/policies/en-US/deepseek-open-platform-terms-of-service.html",
    "dataUse": "https://cdn.deepseek.com/policies/en-US/model-algorithm-disclosure.html",
    "modelsEndpoint": {
      "url": "https://api.deepseek.com/models",
      "auth": "key"
    }
  },
  "billing": {
    "perToken": true,
    "plan": false
  },
  "speedSource": {
    "basis": "measured",
    "url": "https://artificialanalysis.ai/providers/deepseek",
    "readAt": "2026-09-24",
    "note": "Artificial Analysis's measurements of this provider's own API (end-to-end time for 500 tokens), graded 0 to 10; its figures are not published here"
  },
  "models": [
    {
      "id": "deepseek-flash",
      "name": "DeepSeek V4.1 Flash",
      "family": "deepseek-v4.1-flash",
      "recommended": true,
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 393216,
      "cost": {
        "input": 0.3,
        "output": 1.2,
        "cacheRead": 0.006,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 5,
        "powerOff": 4,
        "cost": 4
      },
      "tokenizerFamily": "deepseek",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "off",
          "low",
          "high",
          "max"
        ],
        "native": "high",
        "default": "high",
        "note": "Thinks by default; effort is reasoning_effort low, high or max."
      },
      "releasedAt": "2026-09-10",
      "tagline": "DeepSeek's fast multimodal agent model, 1M context",
      "description": "DeepSeek V4.1 Flash (10 Sep 2026): DeepSeek's 552B mixture-of-experts model with native vision, a 1M-token context and up to 384K output tokens, built for agentic and coding work. It thinks by default (off, low, high or max), and bills off-peak hours at half the peak rate shown."
    }
  ],
  "superseded": {
    "deepseek-v4-pro": "deepseek-flash",
    "deepseek-v4-flash": "deepseek-flash",
    "deepseek-v4-flash-vision-exp": "deepseek-flash",
    "deepseek-chat": "deepseek-flash",
    "deepseek-reasoner": "deepseek-flash"
  },
  "removed": [],
  "disabled": []
}
`,
  modelstudio: `{
  "provider": "modelstudio",
  "links": {
    "models": "https://www.alibabacloud.com/help/en/model-studio/coding-plan",
    "pricing": "https://www.alibabacloud.com/help/en/model-studio/coding-plan",
    "deprecations": "https://www.alibabacloud.com/help/en/model-studio/model-depreciation",
    "changelog": "https://www.alibabacloud.com/help/en/model-studio/model-release-notes",
    "docs": "https://www.alibabacloud.com/help/en/model-studio/coding-plan",
    "keys": "https://modelstudio.console.alibabacloud.com/ap-southeast-1/subscription/coding-plan",
    "terms": "https://www.alibabacloud.com/help/en/model-studio/coding-plan",
    "dataUse": "https://www.alibabacloud.com/help/en/model-studio/privacy-notice",
    "modelsEndpoint": {
      "url": "https://coding-intl.dashscope.aliyuncs.com/v1/models",
      "auth": "none"
    }
  },
  "account": {
    "termsNote": "Alibaba's Coding Plan terms allow it only for interactive use in coding tools such as Claude Code or OpenClaw. Using its key for automated scripts, app backends or other non-interactive work breaks the terms and can get the subscription suspended or the key revoked. On the China region, the plan's terms also let Alibaba use your inputs and outputs to improve its models.",
    "plan": "always",
    "unattended": false
  },
  "billing": {
    "perToken": false,
    "plan": true,
    "overage": "none"
  },
  "speedSource": {
    "basis": "borrowed",
    "note": "nothing measures the Coding Plan's endpoint; each row takes its maker's API timing"
  },
  "models": [
    {
      "id": "qwen3.7-plus",
      "name": "Qwen3.7 Plus (Coding Plan)",
      "family": "qwen3.7-plus",
      "recommended": true,
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 65536,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 5,
        "cost": 0
      },
      "tokenizerFamily": "qwen3.7",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "forcedToolChoice": false,
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "high",
        "default": "high",
        "note": "Thinking is on or off here; its depth is Qwen's default."
      },
      "releasedAt": "2026-06-01",
      "tagline": "Qwen3.7 Plus on the Coding Plan, the recommended pick",
      "description": "Qwen3.7 Plus on Alibaba's Coding Plan: Qwen's balanced model, with a 1M-token context, image input and hybrid thinking, billed from the plan's request quota. The plan's terms restrict it to interactive use in coding tools.",
      "docs": "https://www.alibabacloud.com/help/en/model-studio/qwen3-7-plus"
    },
    {
      "id": "kimi-k2.5",
      "name": "Kimi K2.5 (Coding Plan)",
      "family": "kimi-k2.5",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 16384,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 4,
        "speed": 1,
        "speedBasis": "estimate",
        "cost": 0
      },
      "tokenizerFamily": "kimi-k2.5",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks by default; the plan documents no way to turn it off."
      },
      "tagline": "Moonshot's Kimi K2.5, served on Alibaba's Coding Plan",
      "description": "Kimi K2.5 as served on Alibaba's Coding Plan: Moonshot AI's open coding model, with a 256K-token context and image input, billed from the plan's request quota.",
      "docs": "https://www.alibabacloud.com/help/en/model-studio/kimi-api"
    },
    {
      "id": "glm-5",
      "name": "GLM-5 (Coding Plan)",
      "family": "glm-5",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 202752,
      "maxTokens": 16384,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 0,
        "cost": 0
      },
      "tokenizerFamily": "glm-5",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "vision": "unsupported"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks by default; the plan documents no way to turn it off."
      },
      "tagline": "Z.AI's GLM-5, served on Alibaba's Coding Plan",
      "description": "GLM-5 as served on Alibaba's Coding Plan: Z.AI's open agentic model, with a 200K-token context and text input, billed from the plan's request quota.",
      "docs": "https://www.alibabacloud.com/help/en/model-studio/glm"
    },
    {
      "id": "MiniMax-M2.5",
      "name": "MiniMax M2.5 (Coding Plan)",
      "family": "minimax-m2.5",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 196608,
      "maxTokens": 131072,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 4,
        "speed": 2,
        "cost": 0
      },
      "tokenizerFamily": "minimax",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "vision": "unsupported"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks; MiniMax M2.x cannot turn thinking off."
      },
      "tagline": "MiniMax M2.5, served on Alibaba's Coding Plan",
      "description": "MiniMax M2.5 as served on Alibaba's Coding Plan: MiniMax's agentic coding model, with a 196K-token context and always-on thinking, billed from the plan's request quota.",
      "docs": "https://www.alibabacloud.com/help/en/model-studio/minimax-api"
    }
  ],
  "superseded": {
    "qwen3.6-plus": "qwen3.7-plus",
    "qwen3.5-plus": "qwen3.7-plus",
    "qwen3-max-2026-01-23": "qwen3.7-plus",
    "qwen3-coder-plus": "qwen3.7-plus",
    "qwen3-coder-next": "qwen3.7-plus",
    "glm-4.7": "glm-5",
    "qwen3.8-max": "qwen3.7-plus",
    "qwen3.8-flash-next": "qwen3.7-plus"
  },
  "removed": [],
  "disabled": []
}
`,
  "modelstudio-api": `{
  "provider": "modelstudio-api",
  "links": {
    "models": "https://www.alibabacloud.com/help/en/model-studio/models",
    "pricing": "https://www.alibabacloud.com/help/en/model-studio/model-pricing",
    "deprecations": "https://www.alibabacloud.com/help/en/model-studio/model-depreciation",
    "changelog": "https://www.alibabacloud.com/help/en/model-studio/model-release-notes",
    "docs": "https://www.alibabacloud.com/help/en/model-studio/model-api-reference",
    "keys": "https://modelstudio.console.alibabacloud.com/ap-southeast-1/settings/api-key",
    "terms": "https://www.alibabacloud.com/help/en/legal/latest/alibaba-cloud-international-website-product-terms-of-service-v-3-8-0",
    "dataUse": "https://www.alibabacloud.com/help/en/model-studio/privacy-notice",
    "modelsEndpoint": {
      "url": "https://dashscope-intl.aliyuncs.com/api/v1/models",
      "auth": "key"
    }
  },
  "billing": {
    "perToken": true,
    "plan": false
  },
  "speedSource": {
    "basis": "measured",
    "url": "https://artificialanalysis.ai/models/qwen3-8-max/providers",
    "readAt": "2026-09-24",
    "note": "Artificial Analysis's measurements of this provider's own API (end-to-end time for 500 tokens), graded 0 to 10; its figures are not published here"
  },
  "models": [
    {
      "id": "qwen3.8-max",
      "name": "Qwen3.8 Max",
      "family": "qwen3.8-max",
      "recommended": true,
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 131072,
      "cost": {
        "input": 2,
        "output": 6,
        "cacheRead": 0.25,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 3,
        "cost": 7
      },
      "tokenizerFamily": "qwen",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "forcedToolChoice": false,
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "high",
        "default": "high",
        "note": "Thinking is on or off here; its depth is Qwen's default."
      },
      "releasedAt": "2026-08-02",
      "tagline": "Alibaba's 2.4T flagship: 1M context, hybrid thinking",
      "description": "Qwen3.8 Max (2 Aug 2026): Alibaba's 2.4-trillion-parameter MoE flagship, with a 1M-token context, image and video input and hybrid thinking that is on by default. Built for coding and long agent tasks. Singapore list price $2 in and $6 out per 1M tokens.",
      "docs": "https://www.alibabacloud.com/help/en/model-studio/qwen3-8-max"
    },
    {
      "id": "qwen3.8-flash",
      "name": "Qwen3.8 Flash",
      "family": "qwen3.8-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 131072,
      "cost": {
        "input": 0.15,
        "output": 0.47,
        "cacheRead": 0.016,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 4,
        "cost": 3
      },
      "tokenizerFamily": "qwen",
      "capabilities": {
        "agentic": "limited"
      },
      "forcedToolChoice": false,
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "high",
        "default": "high",
        "note": "Thinking is on or off here; its depth is Qwen's default."
      },
      "releasedAt": "2026-08-26",
      "tagline": "Qwen3.8's fast, low-cost tier with a 1M context",
      "description": "Qwen3.8 Flash (26 Aug 2026): the cost-efficient tier of the Qwen3.8 line, with a 1M-token context, image and video input and hybrid thinking on by default. $0.15 in and $0.47 out per 1M tokens in Singapore.",
      "docs": "https://www.alibabacloud.com/help/en/model-studio/qwen3-8-flash"
    },
    {
      "id": "qwen3.7-plus",
      "name": "Qwen3.7 Plus",
      "family": "qwen3.7-plus",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 131072,
      "cost": {
        "input": 0.4,
        "output": 1.6,
        "cacheRead": 0.08,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 5,
        "cost": 5
      },
      "tokenizerFamily": "qwen3.7",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "forcedToolChoice": false,
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "high",
        "default": "high",
        "note": "Thinking is on or off here; its depth is Qwen's default."
      },
      "releasedAt": "2026-06-01",
      "tagline": "Qwen's balanced Plus tier, 1M context with vision",
      "description": "Qwen3.7 Plus (1 Jun 2026): Qwen's balanced tier, with a 1M-token context, image and video input and hybrid thinking on by default. $0.40 in and $1.60 out per 1M tokens up to 256K input, and $1.20 / $4.80 beyond.",
      "docs": "https://www.alibabacloud.com/help/en/model-studio/qwen3-7-plus"
    },
    {
      "id": "qwen3.7-flash",
      "name": "Qwen3.7 Flash",
      "family": "qwen3.7-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 131072,
      "cost": {
        "input": 0.1,
        "output": 0.4,
        "cacheRead": 0.02,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 5,
        "cost": 3
      },
      "tokenizerFamily": "qwen3.7",
      "capabilities": {
        "agentic": "limited"
      },
      "forcedToolChoice": false,
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "high",
        "default": "high",
        "note": "Thinking is on or off here; its depth is Qwen's default."
      },
      "releasedAt": "2026-07-21",
      "tagline": "Qwen's cheapest tier, tiered by prompt length",
      "description": "Qwen3.7 Flash (21 Jul 2026): Qwen's lowest-cost tier, with a 1M-token context, image and video input and hybrid thinking on by default. Priced by prompt length: $0.03 / $0.13 per 1M up to 32K input, $0.10 / $0.40 up to 256K, and $0.20 / $0.80 beyond.",
      "docs": "https://www.alibabacloud.com/help/en/model-studio/qwen3-7-flash"
    }
  ],
  "superseded": {
    "qwen3.7-max": "qwen3.8-max"
  },
  "removed": [],
  "disabled": []
}
`,
  nvidia: `{
  "provider": "nvidia",
  "links": {
    "models": "https://build.nvidia.com/models",
    "docs": "https://docs.api.nvidia.com/nim/reference/llm-apis",
    "status": "https://status.ngc.nvidia.com/",
    "keys": "https://build.nvidia.com/settings",
    "terms": "https://assets.ngc.nvidia.com/products/api-catalog/legal/NVIDIA%20API%20Trial%20Terms%20of%20Service.pdf",
    "dataUse": "https://assets.ngc.nvidia.com/products/api-catalog/legal/NVIDIA%20API%20Trial%20Terms%20of%20Service.pdf",
    "modelsEndpoint": {
      "url": "https://integrate.api.nvidia.com/v1/models",
      "auth": "none"
    }
  },
  "account": {
    "billingNote": "NVIDIA's hosted API is a free trial: for evaluation and prototyping only, not production use, and rate-limited (about 40 requests a minute).",
    "unattended": false
  },
  "billing": {
    "perToken": true,
    "plan": false
  },
  "speedSource": {
    "basis": "borrowed",
    "note": "nothing measures this provider's endpoints; each row takes its model's timing on the maker's own API, or the median across the hosts Artificial Analysis measures for an open model"
  },
  "models": [
    {
      "id": "nvidia/nemotron-3-ultra-550b-a55b",
      "name": "Nemotron 3 Ultra 550B",
      "family": "nemotron-3-ultra-550b",
      "recommended": true,
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1048576,
      "maxTokens": 32000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 4,
        "speed": 2,
        "cost": 0
      },
      "tokenizerFamily": "nvidia/nemotron-3-ultra-550b-a55b",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "vision": "unsupported"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks by default; this endpoint's thinking switch is not wired yet."
      },
      "releasedAt": "2026-06-04",
      "tagline": "NVIDIA's flagship open agentic model, 1M context",
      "description": "Nemotron 3 Ultra (4 Jun 2026): NVIDIA's 550B-parameter (55B active) hybrid Mamba-Transformer mixture-of-experts, with a 1M-token context, tool calling and reasoning on by default, built for complex agentic workflows and coding. Free on NVIDIA's trial API.",
      "docs": "https://build.nvidia.com/nvidia/nemotron-3-ultra-550b-a55b"
    },
    {
      "id": "nvidia/nemotron-3-super-120b-a12b",
      "name": "Nemotron 3 Super 120B",
      "family": "nemotron-3-super-120b",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1048576,
      "maxTokens": 32000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 2,
        "speed": 3,
        "cost": 0
      },
      "tokenizerFamily": "nvidia/nemotron-3-super-120b-a12b",
      "capabilities": {
        "agentic": "limited",
        "coding": "limited",
        "vision": "unsupported"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks by default; this endpoint's thinking switch is not wired yet."
      },
      "releasedAt": "2026-03-11",
      "tagline": "NVIDIA's efficient open agentic model",
      "description": "Nemotron 3 Super (11 Mar 2026): NVIDIA's 120B-parameter (12B active) hybrid Mamba-Transformer mixture-of-experts, with a 1M-token context, tool calling and reasoning on by default. Free on NVIDIA's trial API.",
      "docs": "https://build.nvidia.com/nvidia/nemotron-3-super-120b-a12b"
    },
    {
      "id": "nvidia/nemotron-3.5-lightning-30b-a3b",
      "name": "Nemotron 3.5 Lightning 30B",
      "family": "nemotron-3.5-lightning-30b",
      "api": "openai-completions",
      "reasoning": false,
      "input": [
        "text"
      ],
      "contextWindow": 1048576,
      "maxTokens": 32000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 2,
        "speed": 8,
        "cost": 0
      },
      "tokenizerFamily": "nvidia/nemotron-3.5-lightning-30b-a3b",
      "capabilities": {
        "agentic": "limited",
        "vision": "unsupported",
        "chat": "native"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2026-08-11",
      "tagline": "NVIDIA's fastest small agentic model",
      "description": "Nemotron 3.5 Lightning (11 Aug 2026): NVIDIA's fast 30B-parameter (3B active) mixture-of-experts with a 1M-token context and tool calling, for specialised agentic tasks. Free on NVIDIA's trial API.",
      "docs": "https://build.nvidia.com/nvidia/nemotron-3.5-lightning-30b-a3b"
    },
    {
      "id": "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
      "name": "Nemotron 3 Nano Omni 30B",
      "family": "nemotron-3-nano-omni-30b",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 32000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 2,
        "speed": 5,
        "cost": 0
      },
      "tokenizerFamily": "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
      "capabilities": {
        "agentic": "limited",
        "chat": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks by default; this endpoint's thinking switch is not wired yet."
      },
      "releasedAt": "2026-04-28",
      "tagline": "NVIDIA's small omni-modal reasoning model",
      "description": "Nemotron 3 Nano Omni (28 Apr 2026): NVIDIA's 30B-parameter (3B active) omni-modal reasoning model that reads images, video, speech and text, with a 256K-token context and tool calling. Free on NVIDIA's trial API.",
      "docs": "https://build.nvidia.com/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning"
    },
    {
      "id": "moonshotai/kimi-k3",
      "name": "Kimi K3",
      "family": "kimi-k3",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 32000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 0
      },
      "tokenizerFamily": "moonshotai/kimi-k3",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks, at the endpoint's default effort."
      },
      "releasedAt": "2026-07-16",
      "tagline": "Moonshot's 2.8T multimodal flagship, free trial",
      "description": "Kimi K3 (16 Jul 2026) on NVIDIA: Moonshot AI's 2.8T-parameter multimodal mixture-of-experts for long-horizon coding and agentic tool use, with a 1M-token context and always-on thinking. Free on NVIDIA's trial API.",
      "docs": "https://build.nvidia.com/moonshotai/kimi-k3"
    },
    {
      "id": "deepseek-ai/deepseek-v4.1-flash",
      "name": "DeepSeek V4.1 Flash",
      "family": "deepseek-v4.1-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 32000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 4,
        "cost": 0
      },
      "tokenizerFamily": "deepseek-ai/deepseek-v4.1-flash",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks at the endpoint's default; this endpoint's thinking switch is not wired yet."
      },
      "releasedAt": "2026-09-10",
      "tagline": "DeepSeek's multimodal agent model, free trial",
      "description": "DeepSeek V4.1 Flash (10 Sep 2026) on NVIDIA: DeepSeek's 552B mixture-of-experts with native vision, a 1M-token context and tool calling. Free on NVIDIA's trial API.",
      "docs": "https://build.nvidia.com/deepseek-ai/deepseek-v4.1-flash"
    },
    {
      "id": "z-ai/glm-5.3",
      "name": "GLM-5.3",
      "family": "glm-5.3",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1048576,
      "maxTokens": 32000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 1,
        "cost": 0
      },
      "tokenizerFamily": "z-ai/glm-5.3",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "vision": "unsupported"
      },
      "effort": {
        "levels": [
          "max"
        ],
        "native": "max",
        "default": "max",
        "note": "Thinks at the endpoint's default effort, max."
      },
      "releasedAt": "2026-08-27",
      "tagline": "Z.ai's coding and agent flagship, free trial",
      "description": "GLM-5.3 (27 Aug 2026) on NVIDIA: Z.ai's 753B-parameter text mixture-of-experts for complex coding and long-horizon agentic work, with a 1M-token context, reasoning and tool calling. Free on NVIDIA's trial API."
    },
    {
      "id": "z-ai/glm-5.3-flash",
      "name": "GLM-5.3 Flash",
      "family": "glm-5.3-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 32000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 0
      },
      "tokenizerFamily": "z-ai/glm-5.3-flash",
      "capabilities": {
        "agentic": "limited",
        "coding": "limited"
      },
      "effort": {
        "levels": [
          "max"
        ],
        "native": "max",
        "default": "max",
        "note": "Thinks at the endpoint's default effort, max."
      },
      "releasedAt": "2026-08-25",
      "tagline": "Z.ai's efficient multimodal model, free trial",
      "description": "GLM-5.3 Flash (25 Aug 2026) on NVIDIA: Z.ai's 320B-parameter (18B active) multimodal mixture-of-experts with a 1M-token context, reasoning and tool calling. Free on NVIDIA's trial API."
    },
    {
      "id": "google/gemma-4-31b-it",
      "name": "Gemma 4 31B",
      "family": "gemma-4-31b",
      "api": "openai-completions",
      "reasoning": false,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 32000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 3,
        "speed": 4,
        "cost": 0
      },
      "tokenizerFamily": "google/gemma-4-31b-it",
      "capabilities": {
        "agentic": "limited",
        "chat": "native"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2026-04-02",
      "tagline": "Google's open 31B multimodal model, free trial",
      "description": "Gemma 4 31B (2 Apr 2026) on NVIDIA: Google DeepMind's dense 31B open multimodal model for text, image and video understanding, coding and function calling, with a 256K-token context. Free on NVIDIA's trial API.",
      "docs": "https://build.nvidia.com/google/gemma-4-31b-it"
    }
  ],
  "superseded": {
    "nvidia/llama-3.1-nemotron-70b-instruct": "nvidia/nemotron-3-super-120b-a12b",
    "meta/llama-3.3-70b-instruct": "nvidia/nemotron-3-super-120b-a12b",
    "nvidia/mistral-nemo-minitron-8b-8k-instruct": "nvidia/nemotron-3.5-lightning-30b-a3b"
  },
  "removed": [],
  "disabled": []
}
`,
  openrouter: `{
  "provider": "openrouter",
  "links": {
    "models": "https://openrouter.ai/models",
    "pricing": "https://openrouter.ai/pricing",
    "changelog": "https://openrouter.ai/docs/changelog",
    "docs": "https://openrouter.ai/docs/api_reference/overview",
    "status": "https://status.openrouter.ai/",
    "keys": "https://openrouter.ai/settings/keys",
    "terms": "https://openrouter.ai/terms",
    "dataUse": "https://openrouter.ai/docs/guides/privacy/data-collection",
    "modelsEndpoint": {
      "url": "https://openrouter.ai/api/v1/models",
      "auth": "none"
    }
  },
  "billing": {
    "perToken": true,
    "plan": false
  },
  "speedSource": {
    "basis": "measured",
    "url": "https://artificialanalysis.ai/methodology/performance-benchmarking",
    "readAt": "2026-09-24",
    "note": "Artificial Analysis's measurements: each row is pinned to its maker's own endpoint, which Artificial Analysis measures; graded 0 to 10, its figures not published here"
  },
  "models": [
    {
      "id": "anthropic/claude-opus-5.5",
      "name": "Claude Opus 5.5",
      "family": "claude-opus-5.5",
      "recommended": true,
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 4,
        "output": 20,
        "cacheRead": 0.2,
        "cacheWrite": 5
      },
      "grades": {
        "power": 10,
        "speed": 4,
        "cost": 8
      },
      "tokenizerFamily": "openrouter-anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "high",
        "default": "high",
        "note": "Always thinks; effort is low, medium or high on OpenRouter."
      },
      "forcedToolChoice": false,
      "releasedAt": "2026-09-22",
      "tagline": "Anthropic's flagship Claude, through OpenRouter",
      "description": "Claude Opus 5.5 through OpenRouter: Anthropic's flagship for long-running agentic coding and knowledge work, with a 1M-token context, 128K output and vision, at Anthropic's own price. $4/$20 per 1M tokens, $0.20 cache reads, $5 cache writes.",
      "docs": "https://openrouter.ai/anthropic/claude-opus-5.5",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "anthropic/claude-sonnet-5",
      "name": "Claude Sonnet 5",
      "family": "claude-sonnet-5",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 2,
        "output": 10,
        "cacheRead": 0.2,
        "cacheWrite": 2.5
      },
      "grades": {
        "power": 6,
        "speed": 5,
        "cost": 7
      },
      "tokenizerFamily": "openrouter-anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "high",
        "default": "high",
        "note": "Effort is low, medium or high on OpenRouter."
      },
      "releasedAt": "2026-06-30",
      "tagline": "Near-Opus Claude at Sonnet price, through OpenRouter",
      "description": "Claude Sonnet 5 through OpenRouter: Anthropic's latest Sonnet, near Opus quality on coding and agentic work, with a 1M-token context, 128K output and vision, at Anthropic's own price. $2/$10 per 1M tokens, $0.20 cache reads, $2.50 cache writes.",
      "docs": "https://openrouter.ai/anthropic/claude-sonnet-5",
      "knowledgeCutoff": "2026-01"
    },
    {
      "id": "openai/gpt-6-sol",
      "name": "GPT-6 Sol",
      "family": "gpt-6-sol",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 2,
        "output": 10,
        "cacheRead": 0.2,
        "cacheWrite": 2.5
      },
      "grades": {
        "power": 8,
        "speed": 5,
        "powerOff": 5,
        "cost": 7
      },
      "tokenizerFamily": "openrouter-openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "off",
          "low",
          "medium",
          "high"
        ],
        "native": "medium",
        "default": "high",
        "note": "Effort is low, medium or high on OpenRouter; off sends none."
      },
      "releasedAt": "2026-09-22",
      "tagline": "OpenAI's GPT-6 coding and agent model, through OpenRouter",
      "description": "GPT-6 Sol through OpenRouter: OpenAI's GPT-6 model for complex coding and agentic work, with a 1.05M-token context, 128K output and vision, at OpenAI's own price. $2/$10 per 1M tokens, $0.20 cache reads, $2.50 cache writes.",
      "docs": "https://openrouter.ai/openai/gpt-6-sol",
      "knowledgeCutoff": "2026-04-20"
    },
    {
      "id": "google/gemini-3.8-flash",
      "name": "Gemini 3.8 Flash",
      "family": "gemini-3.8-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 65536,
      "cost": {
        "input": 1.5,
        "output": 7.5,
        "cacheRead": 0.15,
        "cacheWrite": 0.083333
      },
      "grades": {
        "power": 7,
        "speed": 4,
        "cost": 7
      },
      "tokenizerFamily": "openrouter-google",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "tool-use": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "medium",
        "default": "high",
        "note": "Always thinks; effort is low, medium or high on OpenRouter."
      },
      "releasedAt": "2026-09-02",
      "tagline": "Google's current Gemini Flash, through OpenRouter",
      "description": "Gemini 3.8 Flash through OpenRouter: Google's current Flash model for agentic and coding work, with a 1M-token context, 65K output and vision. $1.50/$7.50 per 1M tokens at Google's list price; OpenRouter currently shows a temporary 50% discount.",
      "docs": "https://openrouter.ai/google/gemini-3.8-flash"
    },
    {
      "id": "x-ai/grok-4.7",
      "name": "Grok 4.7",
      "family": "grok-4.7",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 500000,
      "maxTokens": 450000,
      "cost": {
        "input": 1.6,
        "output": 4.8,
        "cacheRead": 0.4,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 5,
        "cost": 7
      },
      "tokenizerFamily": "openrouter-xai",
      "capabilities": {
        "agentic": "native",
        "tool-use": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "high",
        "default": "high",
        "note": "Always thinks; effort is low, medium or high on OpenRouter."
      },
      "releasedAt": "2026-09-21",
      "tagline": "xAI's current Grok, through OpenRouter",
      "description": "Grok 4.7 through OpenRouter: xAI's current flagship with a 500K-token context, 450K output, vision and always-on reasoning, served by xAI. $1.60/$4.80 per 1M tokens, $0.40 cache reads.",
      "docs": "https://openrouter.ai/x-ai/grok-4.7",
      "knowledgeCutoff": "2026-05"
    },
    {
      "id": "moonshotai/kimi-k3",
      "name": "Kimi K3",
      "family": "kimi-k3",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 943718,
      "cost": {
        "input": 3,
        "output": 15,
        "cacheRead": 0.3,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 0,
        "cost": 8
      },
      "tokenizerFamily": "openrouter-moonshot",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high"
        ],
        "native": "high",
        "default": "high",
        "note": "Always thinks; effort is low or high on OpenRouter. Kimi K3's own default is max."
      },
      "params": {
        "provider": {
          "order": [
            "moonshotai"
          ]
        }
      },
      "releasedAt": "2026-07-16",
      "tagline": "Moonshot's 1M-context flagship, from Moonshot via OpenRouter",
      "description": "Kimi K3 through OpenRouter, routed to Moonshot AI's own endpoint: the open-weight 1M-context flagship with vision, strong on long-horizon coding and agentic work. $3/$15 per 1M tokens, $0.30 cache reads; if Moonshot's endpoint is down another provider serves it at its own price.",
      "docs": "https://openrouter.ai/moonshotai/kimi-k3"
    },
    {
      "id": "z-ai/glm-5.3",
      "name": "GLM-5.3",
      "family": "glm-5.3",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 1.4,
        "output": 4.4,
        "cacheRead": 0.26,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 1,
        "cost": 6
      },
      "tokenizerFamily": "openrouter-zai",
      "capabilities": {
        "agentic": "native",
        "vision": "unsupported",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high"
        ],
        "native": "high",
        "default": "high",
        "note": "Always thinks; effort is low or high on OpenRouter. GLM-5.3's own default is max."
      },
      "params": {
        "provider": {
          "order": [
            "z-ai"
          ]
        }
      },
      "releasedAt": "2026-08-26",
      "tagline": "Z.ai's GLM-5.3 flagship, from Z.ai via OpenRouter",
      "description": "GLM-5.3 through OpenRouter, routed to Z.ai's own endpoint: Z.ai's reasoning flagship for software engineering and long-horizon agent work, with a 1M-token context and 131K output. $1.40/$4.40 per 1M tokens, $0.26 cache reads; if Z.ai's endpoint is down another provider serves it at its own price.",
      "docs": "https://openrouter.ai/z-ai/glm-5.3"
    },
    {
      "id": "z-ai/glm-5.3-flash",
      "name": "GLM-5.3 Flash",
      "family": "glm-5.3-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 0.15,
        "output": 0.5,
        "cacheRead": 0.03,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 1,
        "cost": 3
      },
      "tokenizerFamily": "openrouter-zai",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high"
        ],
        "native": "high",
        "default": "high",
        "note": "Always thinks; effort is low or high on OpenRouter. GLM-5.3 Flash's own default is max."
      },
      "params": {
        "provider": {
          "order": [
            "z-ai"
          ]
        }
      },
      "releasedAt": "2026-08-26",
      "tagline": "Z.ai's multimodal GLM-5 at flash price, via OpenRouter",
      "description": "GLM-5.3 Flash through OpenRouter, routed to Z.ai's own endpoint: Z.ai's first natively multimodal GLM-5, with a 1M-token context and 131K output. $0.15/$0.50 per 1M tokens, $0.03 cache reads; if Z.ai's endpoint is down another provider serves it at its own price.",
      "docs": "https://openrouter.ai/z-ai/glm-5.3-flash"
    },
    {
      "id": "deepseek/deepseek-v4.1-flash",
      "name": "DeepSeek V4.1 Flash",
      "family": "deepseek-v4.1-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 393216,
      "cost": {
        "input": 0.3,
        "output": 1.2,
        "cacheRead": 0.006,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 5,
        "cost": 4
      },
      "tokenizerFamily": "openrouter-deepseek-v4.1",
      "capabilities": {
        "agentic": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high"
        ],
        "native": "high",
        "default": "high",
        "note": "Effort is low or high on OpenRouter."
      },
      "params": {
        "provider": {
          "order": [
            "deepseek"
          ]
        }
      },
      "releasedAt": "2026-09-10",
      "tagline": "Multimodal DeepSeek Flash, from DeepSeek via OpenRouter",
      "description": "DeepSeek V4.1 Flash through OpenRouter, routed to DeepSeek's own endpoint: DeepSeek's multimodal Flash generation with a 1M-token context and 384K output. $0.30/$1.20 per 1M tokens at DeepSeek's standard rate; if DeepSeek's endpoint is down another provider serves it at its own price.",
      "docs": "https://openrouter.ai/deepseek/deepseek-v4.1-flash"
    },
    {
      "id": "deepseek/deepseek-v4-pro-0813",
      "name": "DeepSeek V4 Pro 0813",
      "family": "deepseek-v4-pro-0813",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1048576,
      "maxTokens": 393216,
      "cost": {
        "input": 1.32,
        "output": 3.96,
        "cacheRead": 0.044,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 2,
        "cost": 6
      },
      "tokenizerFamily": "openrouter-deepseek-v4",
      "capabilities": {
        "agentic": "native",
        "vision": "unsupported",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high"
        ],
        "native": "high",
        "default": "high",
        "note": "Effort is low or high on OpenRouter."
      },
      "params": {
        "provider": {
          "order": [
            "deepseek"
          ]
        }
      },
      "releasedAt": "2026-08-13",
      "tagline": "DeepSeek's frontier open coder, from DeepSeek via OpenRouter",
      "description": "DeepSeek V4 Pro 0813 through OpenRouter, routed to DeepSeek's own endpoint: the GA build of DeepSeek's 1.6T-parameter MoE for reasoning, coding and long-horizon agentic work, with a 1M-token context and 384K output. Text only. $1.32/$3.96 per 1M tokens at DeepSeek's standard rate; if DeepSeek's endpoint is down another provider serves it at its own price.",
      "docs": "https://openrouter.ai/deepseek/deepseek-v4-pro-0813"
    },
    {
      "id": "perplexity/sonar-pro",
      "name": "Sonar Pro",
      "defaultFor": [
        "web-search"
      ],
      "api": "openai-completions",
      "reasoning": false,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 200000,
      "maxTokens": 8000,
      "cost": {
        "input": 3,
        "output": 15,
        "cacheRead": 3,
        "cacheWrite": 0
      },
      "tokenizerFamily": "openrouter-perplexity",
      "capabilities": {
        "agentic": "limited",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2025-03-07",
      "tagline": "Perplexity's web-grounded answers with citations, via OpenRouter",
      "description": "Perplexity Sonar Pro through OpenRouter, on Perplexity's own endpoint: answers grounded in a live web search, with citations, and a 200K-token context. A search specialist: it takes no tools and does not chat. $3/$15 per 1M tokens, plus $0.005 per search request. Easy's Perplexity web search runs on it when it searches through OpenRouter.",
      "docs": "https://openrouter.ai/perplexity/sonar-pro"
    },
    {
      "id": "google/gemini-3.1-flash-image",
      "name": "Gemini 3.1 Flash Image (Nano Banana 2)",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 65536,
      "maxTokens": 32768,
      "tokenizerFamily": "openrouter-google",
      "capabilities": {
        "agentic": "limited",
        "image": "native",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2026-05-28",
      "tagline": "Fast image generation and editing, through OpenRouter",
      "description": "Gemini 3.1 Flash Image (Nano Banana 2) through OpenRouter: Google's fast image generation and editing model. An image-generation specialist; it does not chat.",
      "docs": "https://openrouter.ai/google/gemini-3.1-flash-image"
    },
    {
      "id": "google/gemini-3.1-flash-lite-image",
      "name": "Gemini 3.1 Flash-Lite Image (Nano Banana 2 Lite)",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 65536,
      "maxTokens": 4096,
      "tokenizerFamily": "openrouter-google",
      "capabilities": {
        "agentic": "limited",
        "image": "native",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2026-06-30",
      "tagline": "Cheapest Gemini image generation, through OpenRouter",
      "description": "Gemini 3.1 Flash-Lite Image (Nano Banana 2 Lite) through OpenRouter: Google's lowest-cost image generation model. An image-generation specialist; it does not chat.",
      "docs": "https://openrouter.ai/google/gemini-3.1-flash-lite-image"
    },
    {
      "id": "google/gemini-3-pro-image",
      "name": "Gemini 3 Pro Image (Nano Banana Pro)",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 65536,
      "maxTokens": 32768,
      "tokenizerFamily": "openrouter-google",
      "capabilities": {
        "agentic": "limited",
        "image": "native",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2026-05-28",
      "tagline": "Google's highest-quality image generation, through OpenRouter",
      "description": "Gemini 3 Pro Image (Nano Banana Pro) through OpenRouter: Google's highest-quality image generation and editing model. An image-generation specialist; it does not chat.",
      "docs": "https://openrouter.ai/google/gemini-3-pro-image"
    },
    {
      "id": "openai/gpt-5.4-image-2",
      "name": "GPT-5.4 Image 2",
      "reasoning": false,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 272000,
      "maxTokens": 128000,
      "tokenizerFamily": "openrouter-openai-image",
      "capabilities": {
        "agentic": "limited",
        "image": "native",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "tagline": "OpenAI image generation, through OpenRouter",
      "description": "GPT-5.4 Image 2 through OpenRouter: OpenAI's image generation and editing model. An image-generation specialist; it does not chat.",
      "docs": "https://openrouter.ai/openai/gpt-5.4-image-2"
    }
  ],
  "superseded": {
    "auto": "anthropic/claude-opus-5.5"
  },
  "removed": [],
  "disabled": [
    {
      "id": "openai/gpt-6-luna",
      "name": "GPT-6 Luna",
      "family": "gpt-6-luna",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 0.1,
        "output": 0.5,
        "cacheRead": 0.01,
        "cacheWrite": 0.125
      },
      "grades": {
        "power": 6,
        "speed": 6,
        "powerOff": 3,
        "cost": 3
      },
      "tokenizerFamily": "openrouter-openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "off",
          "low",
          "medium",
          "high"
        ],
        "native": "medium",
        "default": "high",
        "note": "Effort is low, medium or high on OpenRouter; off sends none."
      },
      "releasedAt": "2026-09-22",
      "tagline": "OpenAI's most efficient GPT-6, through OpenRouter",
      "description": "GPT-6 Luna through OpenRouter: OpenAI's most efficient GPT-6 model, for high-volume and lightweight agentic work, with a 1.05M-token context, 128K output and vision, at OpenAI's own price. $0.10/$0.50 per 1M tokens.",
      "docs": "https://openrouter.ai/openai/gpt-6-luna",
      "knowledgeCutoff": "2026-05-18"
    }
  ]
}
`,
  "anthropic-vertex": `{
  "provider": "anthropic-vertex",
  "links": {
    "models": "https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/partner-models/claude",
    "pricing": "https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing#anthropics-claude-models",
    "changelog": "https://docs.cloud.google.com/gemini-enterprise-agent-platform/release-notes",
    "docs": "https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/partner-models/claude/use-claude",
    "status": "https://status.cloud.google.com/",
    "terms": "https://cloud.google.com/terms",
    "dataUse": "https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/zero-data-retention",
    "modelsEndpoint": {
      "url": "https://aiplatform.googleapis.com/v1beta1/publishers/anthropic/models",
      "auth": "sign-in"
    }
  },
  "billing": {
    "perToken": true,
    "plan": false
  },
  "speedSource": {
    "basis": "borrowed",
    "note": "Artificial Analysis measures Vertex for Claude Haiku 4.5 only; the other rows take Anthropic's own API timing"
  },
  "models": [
    {
      "id": "claude-opus-5-5",
      "name": "Claude Opus 5.5",
      "family": "claude-opus-5.5",
      "recommended": true,
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 4,
        "output": 20,
        "cacheRead": 0.2,
        "cacheWrite": 8
      },
      "grades": {
        "power": 10,
        "speed": 4,
        "cost": 8
      },
      "tokenizerFamily": "anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "high",
        "adaptive": true,
        "note": "Always thinks; reasoning cannot be switched off. Anthropic's own default effort is medium."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "params": {
        "cache_control": {
          "type": "ephemeral",
          "ttl": "1h"
        }
      },
      "systemRoleMessages": true,
      "forcedToolChoice": false,
      "releasedAt": "2026-09-22",
      "tagline": "Flagship Claude for long-running agentic coding and knowledge work",
      "description": "Claude Opus 5.5 (22 Sep 2026): Anthropic's latest Opus, built for long-running agentic coding and knowledge work. Anthropic reports it performs at Fable 5.1's level on most work, ahead of it on agentic coding, knowledge work and computer use, and about 40% cheaper to run than Opus 5 on typical workloads. Sharper reading of charts, diagrams and screenshots. 1M-token context, 128K output, adaptive thinking always on. $4/$20 per 1M tokens with $0.20 cache reads.",
      "docs": "https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/partner-models/claude/opus-5-5",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "claude-fable-5-1",
      "name": "Claude Fable 5.1",
      "family": "claude-fable-5.1",
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 10,
        "output": 50,
        "cacheRead": 0.25,
        "cacheWrite": 20
      },
      "grades": {
        "power": 9,
        "speed": 3,
        "cost": 9
      },
      "tokenizerFamily": "anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "high",
        "adaptive": true,
        "note": "Always thinks; reasoning cannot be switched off."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "params": {
        "cache_control": {
          "type": "ephemeral",
          "ttl": "1h"
        }
      },
      "systemRoleMessages": true,
      "forcedToolChoice": false,
      "releasedAt": "2026-09-01",
      "tagline": "Mythos-class Claude, at 2.5x Opus 5.5's price",
      "description": "Claude Fable 5.1 (1 Sep 2026): Anthropic's most capable model, the Mythos-class tier above Opus. It extends Fable 5 at the same $10/$50 per 1M token pricing but cuts cache reads by 75% to $0.25, roughly 25% cheaper for typical workloads and up to about 45% cheaper for highly agentic, long-context loops. Stronger long-horizon agentic coding, multistep research and document, spreadsheet and slide work. 1M-token context, 128K output, adaptive thinking always on. 2.5x Opus 5.5's input/output price, and Anthropic reports Opus 5.5 matches it on most work, so route it at work that earns it.",
      "docs": "https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/partner-models/claude/fable-5-1",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "claude-sonnet-5",
      "name": "Claude Sonnet 5",
      "family": "claude-sonnet-5",
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 2,
        "output": 10,
        "cacheRead": 0.2,
        "cacheWrite": 4
      },
      "grades": {
        "power": 6,
        "speed": 5,
        "powerOff": 4,
        "cost": 7
      },
      "tokenizerFamily": "anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "off",
          "minimal",
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "high",
        "adaptive": true,
        "note": "Thinking is on by default; off is an explicit opt-out."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "params": {
        "cache_control": {
          "type": "ephemeral",
          "ttl": "1h"
        }
      },
      "releasedAt": "2026-06-30",
      "tagline": "Best speed-to-intelligence Claude: near-Opus coding at Sonnet cost",
      "description": "Claude Sonnet 5 (30 Jun 2026): the next-generation Sonnet, reaching near-Opus quality on coding and agentic work at mid-tier price. Adaptive thinking on by default with low-to-max effort, high-resolution vision, a 1M-token context and 128K output. $2/$10 per 1M tokens. Uses a new tokenizer that produces ~30% more tokens than Sonnet 4.6.",
      "docs": "https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/partner-models/claude/sonnet-5",
      "knowledgeCutoff": "2026-01"
    },
    {
      "id": "claude-haiku-4-5",
      "name": "Claude Haiku 4.5",
      "family": "claude-haiku-4.5",
      "otherIds": [
        "claude-haiku-4-5@20251001"
      ],
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 200000,
      "maxTokens": 64000,
      "cost": {
        "input": 1,
        "output": 5,
        "cacheRead": 0.1,
        "cacheWrite": 2
      },
      "grades": {
        "power": 3,
        "speed": 4,
        "powerOff": 3,
        "speedBasis": "measured",
        "cost": 6
      },
      "tokenizerFamily": "anthropic-pre-4.7",
      "capabilities": {
        "agentic": "limited",
        "tool-use": "limited",
        "reasoning": "limited",
        "chat": "native",
        "passthrough": "native"
      },
      "effort": {
        "levels": [
          "off",
          "minimal",
          "low",
          "medium",
          "high"
        ],
        "native": "off",
        "default": "high",
        "note": "Budget-based thinking only."
      },
      "params": {
        "cache_control": {
          "type": "ephemeral",
          "ttl": "1h"
        }
      },
      "releasedAt": "2025-10-15",
      "tagline": "Fastest, cheapest Claude; near-frontier quality",
      "description": "Haiku 4.5 (15 Oct 2025): around 4-5x faster than Sonnet 4.5 at a fraction of the cost, while reaching about 90% of Sonnet 4.5's agentic-coding quality. 200k-token context, priced $1/$5. Ideal for high-volume, latency-sensitive work.",
      "docs": "https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/partner-models/claude/haiku-4-5",
      "knowledgeCutoff": "2025-02"
    }
  ],
  "superseded": {
    "claude-opus-4": "claude-opus-5-5",
    "claude-opus-4-1": "claude-opus-5-5",
    "claude-opus-4-5": "claude-opus-5-5",
    "claude-opus-4-6": "claude-opus-5-5",
    "claude-opus-4-7": "claude-opus-5-5",
    "claude-opus-4-8": "claude-opus-5-5",
    "claude-opus-5": "claude-opus-5-5",
    "claude-sonnet-4": "claude-sonnet-5",
    "claude-sonnet-4-5": "claude-sonnet-5",
    "claude-sonnet-4-6": "claude-sonnet-5",
    "claude-fable-5": "claude-fable-5-1",
    "claude-sonnet-4-0": "claude-sonnet-5",
    "claude-sonnet-4-1": "claude-sonnet-5",
    "claude-haiku-3-5": "claude-haiku-4-5",
    "claude-opus-4-5@20251101": "claude-opus-5-5",
    "claude-opus-4-1@20250805": "claude-opus-5-5",
    "claude-opus-4@20250514": "claude-opus-5-5",
    "claude-sonnet-4-5@20250929": "claude-sonnet-5",
    "claude-sonnet-4@20250514": "claude-sonnet-5",
    "claude-3-5-haiku@20241022": "claude-haiku-4-5"
  },
  "removed": [],
  "disabled": []
}
`,
  "volcengine-plan": `{
  "provider": "volcengine-plan",
  "links": {
    "models": "https://docs.volcengine.com/docs/ark/coding-plan-personal-plan-overview?lang=zh",
    "pricing": "https://www.volcengine.com/activity/codingplan",
    "deprecations": "https://docs.volcengine.com/docs/ark/coding-plan-personal-model-deprecation?lang=zh",
    "changelog": "https://docs.volcengine.com/docs/ark/coding-plan-personal-feature-release?lang=zh",
    "docs": "https://docs.volcengine.com/docs/ark/chat-api?lang=zh",
    "status": "https://status.volcengine.com/",
    "keys": "https://ark.volcengine.com/region:cn-beijing/apikey",
    "terms": "https://docs.volcengine.com/docs/ark/coding-plan-personal-plan-overview?lang=zh",
    "dataUse": "https://docs.volcengine.com/docs/ark/volcengine-data-authorization-agreement?lang=zh",
    "modelsEndpoint": {
      "url": "https://ark.cn-beijing.volces.com/api/coding/v3/models",
      "auth": "key"
    }
  },
  "account": {
    "termsNote": "Volcengine's Coding Plan quota works only inside AI coding tools, not for API calls. Using its base URL and key elsewhere may be treated as abuse and can get the subscription suspended or the account banned. Buying the plan also grants Volcengine a perpetual, free licence to use the plan's prompts and outputs to develop and improve its models; stopping the plan stops new data only.",
    "billingNote": "Usage draws on your Coding Plan's quota, which has 5-hour, weekly and monthly limits. When it runs out, Volcengine waits for the next period to refill it; it never draws on your other packages or account balance.",
    "plan": "always",
    "unattended": false
  },
  "billing": {
    "perToken": false,
    "plan": true,
    "overage": "none"
  },
  "speedSource": {
    "basis": "borrowed",
    "note": "nothing measures this provider's endpoints; each row takes its model's timing on the maker's own API, or the median across the hosts Artificial Analysis measures for an open model"
  },
  "models": [
    {
      "id": "doubao-seed-2.1-pro",
      "name": "Doubao Seed 2.1 Pro (Coding Plan)",
      "family": "doubao-seed-2.1-pro",
      "recommended": true,
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 256000,
      "maxTokens": 256000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 5,
        "speedBasis": "estimate",
        "cost": 0
      },
      "tokenizerFamily": "doubao-seed-2.1-pro",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "high",
        "default": "high",
        "note": "Thinking is on or off here; its depth is Volcengine's default."
      },
      "tagline": "Volcengine's Doubao flagship on the Coding Plan",
      "description": "Doubao Seed 2.1 Pro on Volcengine's Coding Plan: ByteDance's new flagship Doubao model for complex reasoning, deep analysis and long agent tasks, with image input, billed from the plan's quota. The plan's terms restrict it to AI coding tools."
    },
    {
      "id": "doubao-seed-evolving",
      "name": "Doubao Seed Evolving (Coding Plan)",
      "family": "doubao-seed-evolving",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1024000,
      "maxTokens": 256000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 4,
        "speed": 5,
        "speedBasis": "estimate",
        "cost": 0
      },
      "tokenizerFamily": "doubao-seed-evolving",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "high",
        "default": "high",
        "note": "Thinking is on or off here; its depth is Volcengine's default."
      },
      "tagline": "Doubao's weekly-upgraded coding and agent model",
      "description": "Doubao Seed Evolving on Volcengine's Coding Plan: a Doubao model for coding and agent work that Volcengine upgrades weekly under one id, with a 1M-token context and image input, billed from the plan's quota."
    },
    {
      "id": "doubao-seed-2.1-lite",
      "name": "Doubao Seed 2.1 Lite (Coding Plan)",
      "family": "doubao-seed-2.1-lite",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 256000,
      "maxTokens": 256000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 3,
        "speed": 6,
        "speedBasis": "estimate",
        "cost": 0
      },
      "tokenizerFamily": "doubao-seed-2.1-lite",
      "capabilities": {
        "agentic": "limited"
      },
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "high",
        "default": "high",
        "note": "Thinking is on or off here; its depth is Volcengine's default."
      },
      "tagline": "Doubao's light, fast model for everyday coding",
      "description": "Doubao Seed 2.1 Lite on Volcengine's Coding Plan: a light, fast Doubao model for everyday coding and routine development, with image input, billed from the plan's quota."
    },
    {
      "id": "doubao-seed-2.0-mini",
      "name": "Doubao Seed 2.0 Mini (Coding Plan)",
      "family": "doubao-seed-2.0-mini",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 256000,
      "maxTokens": 128000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 2,
        "speed": 7,
        "speedBasis": "estimate",
        "cost": 0
      },
      "tokenizerFamily": "doubao-seed-2.0-mini",
      "capabilities": {
        "agentic": "limited"
      },
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "high",
        "default": "high",
        "note": "Thinking is on or off here; its depth is Volcengine's default."
      },
      "tagline": "Doubao's quickest model, for simple coding tasks",
      "description": "Doubao Seed 2.0 Mini on Volcengine's Coding Plan: Doubao's fastest model, for simple coding tasks and code completion, with a 256K-token context, billed from the plan's quota."
    },
    {
      "id": "minimax-m3",
      "name": "MiniMax M3 (Coding Plan)",
      "family": "minimax-m3",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 256000,
      "maxTokens": 128000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 3,
        "cost": 0
      },
      "tokenizerFamily": "minimax-m3",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks by default; the plan documents no way to turn it off."
      },
      "tagline": "MiniMax's M3, served on Volcengine's Coding Plan",
      "description": "MiniMax M3 as served on Volcengine's Coding Plan: MiniMax's agentic coding model with image input, billed from the plan's quota."
    },
    {
      "id": "glm-5.3",
      "name": "GLM-5.3 (Coding Plan)",
      "family": "glm-5.3",
      "otherIds": [
        "glm-latest"
      ],
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1024000,
      "maxTokens": 128000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 1,
        "cost": 0
      },
      "tokenizerFamily": "glm-5.3",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "vision": "unsupported"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks; thinking cannot be turned off on this plan."
      },
      "tagline": "Z.AI's GLM-5.3 flagship on Volcengine's Coding Plan",
      "description": "GLM-5.3 as served on Volcengine's Coding Plan: Zhipu's flagship coding model with a 1M-token context and always-on thinking. It draws the plan's quota faster than most rows, so Volcengine suggests it for hard problems."
    },
    {
      "id": "glm-5.3-flash",
      "name": "GLM-5.3 Flash (Coding Plan)",
      "family": "glm-5.3-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1024000,
      "maxTokens": 128000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 0
      },
      "tokenizerFamily": "glm-5.3-flash",
      "capabilities": {
        "agentic": "limited"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks; thinking cannot be turned off."
      },
      "tagline": "Z.AI's low-cost multimodal GLM on the Coding Plan",
      "description": "GLM-5.3 Flash as served on Volcengine's Coding Plan: Zhipu's first native multimodal model, low cost with image input and a 1M-token context, billed from the plan's quota."
    },
    {
      "id": "deepseek-v4.1-flash",
      "name": "DeepSeek V4.1 Flash (Coding Plan)",
      "family": "deepseek-v4.1-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1024000,
      "maxTokens": 384000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 7,
        "powerOff": 4,
        "cost": 0
      },
      "tokenizerFamily": "deepseek-v4.1-flash",
      "capabilities": {
        "agentic": "limited"
      },
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "high",
        "default": "high",
        "note": "Thinking is on or off here; its depth is Volcengine's default."
      },
      "tagline": "DeepSeek's light multimodal flagship on the Coding Plan",
      "description": "DeepSeek V4.1 Flash as served on Volcengine's Coding Plan: a 552B-parameter MoE with image input, a 1M-token context and thinking on by default, billed from the plan's quota."
    },
    {
      "id": "deepseek-v4-flash",
      "name": "DeepSeek V4 Flash (Coding Plan)",
      "family": "deepseek-v4-flash-0731",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1024000,
      "maxTokens": 384000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 7,
        "powerOff": 3,
        "cost": 0
      },
      "tokenizerFamily": "deepseek-v4-flash",
      "capabilities": {
        "agentic": "limited",
        "vision": "unsupported"
      },
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "high",
        "default": "high",
        "note": "Thinking is on or off here; its depth is Volcengine's default."
      },
      "tagline": "DeepSeek's fast, economical V4 on the Coding Plan",
      "description": "DeepSeek V4 Flash as served on Volcengine's Coding Plan: DeepSeek's faster, more economical V4 model with a 1M-token context and thinking on by default, billed from the plan's quota."
    },
    {
      "id": "deepseek-v4-pro",
      "name": "DeepSeek V4 Pro (Coding Plan)",
      "family": "deepseek-v4-pro-0813",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1024000,
      "maxTokens": 384000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 5,
        "powerOff": 4,
        "cost": 0
      },
      "tokenizerFamily": "deepseek-v4-pro",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "vision": "unsupported"
      },
      "effort": {
        "levels": [
          "off",
          "high"
        ],
        "binary": true,
        "native": "high",
        "default": "high",
        "note": "Thinking is on or off here; its depth is Volcengine's default."
      },
      "tagline": "DeepSeek's agentic V4 Pro on the Coding Plan",
      "description": "DeepSeek V4 Pro as served on Volcengine's Coding Plan: DeepSeek's stronger agent model with broad world knowledge and a 1M-token context. It draws the plan's quota faster, so Volcengine suggests it for hard problems."
    },
    {
      "id": "kimi-k2.7-code",
      "name": "Kimi K2.7 Code (Coding Plan)",
      "family": "kimi-k2.7-code",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 256000,
      "maxTokens": 32000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 1,
        "cost": 0
      },
      "tokenizerFamily": "kimi-k2.7-code",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks by default; the plan documents no way to turn it off."
      },
      "tagline": "Moonshot's coding model, served on the Coding Plan",
      "description": "Kimi K2.7 Code as served on Volcengine's Coding Plan: Moonshot AI's coding model, with image and video input and a 256K-token context. Its 32K output includes its reasoning."
    },
    {
      "id": "kimi-k2.8-preview",
      "name": "Kimi K2.8 Preview (Coding Plan)",
      "family": "kimi-k2.8-preview",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1024000,
      "maxTokens": 1024000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 1,
        "cost": 0
      },
      "tokenizerFamily": "kimi-k2.8-preview",
      "capabilities": {
        "agentic": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks by default; the plan documents no way to turn it off."
      },
      "tagline": "Kimi K2.8 preview, close to K3, on the Coding Plan",
      "description": "Kimi K2.8 Preview as served on Volcengine's Coding Plan: a preview Moonshot AI model close to K3 in overall performance with more efficient thinking, image input and a 1M-token context."
    },
    {
      "id": "kimi-k3",
      "name": "Kimi K3 (Coding Plan)",
      "family": "kimi-k3",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1024000,
      "maxTokens": 128000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 0
      },
      "tokenizerFamily": "kimi-k3",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks; thinking cannot be turned off on this plan."
      },
      "tagline": "Moonshot's K3 flagship, heavy on plan quota",
      "description": "Kimi K3 as served on Volcengine's Coding Plan: Moonshot AI's flagship with native vision, a 1M-token context and always-on thinking. It draws the plan's quota fastest, so Volcengine advises it for Pro subscribers only."
    }
  ],
  "superseded": {
    "ark-code-latest": "doubao-seed-2.1-pro",
    "doubao-seed-code": "doubao-seed-evolving",
    "doubao-seed-code-preview-251028": "doubao-seed-evolving",
    "glm-4.7": "glm-5.3",
    "kimi-k2.5": "kimi-k2.7-code",
    "kimi-k2-thinking": "kimi-k2.7-code"
  },
  "removed": [],
  "disabled": []
}
`,
  "vercel-ai-gateway": `{
  "provider": "vercel-ai-gateway",
  "links": {
    "models": "https://vercel.com/ai-gateway/models",
    "pricing": "https://vercel.com/docs/ai-gateway/pricing",
    "changelog": "https://vercel.com/changelog",
    "docs": "https://vercel.com/docs/ai-gateway/sdks-and-apis",
    "status": "https://www.vercel-status.com/",
    "keys": "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Fapi-keys&title=AI+Gateway+API+Keys",
    "terms": "https://vercel.com/legal/ai-product-terms",
    "dataUse": "https://vercel.com/docs/ai-gateway/security-and-compliance/zdr",
    "modelsEndpoint": {
      "url": "https://ai-gateway.vercel.sh/v1/models",
      "auth": "none"
    }
  },
  "billing": {
    "perToken": true,
    "plan": false
  },
  "speedSource": {
    "basis": "borrowed",
    "note": "nothing measures this provider's endpoints; each row takes its model's timing on the maker's own API, or the median across the hosts Artificial Analysis measures for an open model"
  },
  "models": [
    {
      "id": "anthropic/claude-opus-5.5",
      "name": "Claude Opus 5.5",
      "family": "claude-opus-5.5",
      "recommended": true,
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 4,
        "output": 20,
        "cacheRead": 0.2,
        "cacheWrite": 5
      },
      "grades": {
        "power": 10,
        "speed": 4,
        "cost": 8
      },
      "tokenizerFamily": "vercel-anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "high",
        "adaptive": true,
        "note": "Always thinks; reasoning cannot be switched off. Anthropic's own default effort is medium."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "forcedToolChoice": false,
      "releasedAt": "2026-09-22",
      "tagline": "Anthropic's flagship Claude, through Vercel AI Gateway",
      "description": "Claude Opus 5.5 through Vercel AI Gateway: Anthropic's flagship for long-running agentic coding and knowledge work, with a 1M-token context, 128K output and vision, at Anthropic's own price. Adaptive thinking is always on. $4/$20 per 1M tokens, $0.20 cache reads, $5 cache writes.",
      "docs": "https://vercel.com/ai-gateway/models/claude-opus-5.5",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "anthropic/claude-fable-5.1",
      "name": "Claude Fable 5.1",
      "family": "claude-fable-5.1",
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 10,
        "output": 50,
        "cacheRead": 0.25,
        "cacheWrite": 12.5
      },
      "grades": {
        "power": 9,
        "speed": 3,
        "cost": 9
      },
      "tokenizerFamily": "vercel-anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high",
          "xhigh",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "high",
        "adaptive": true,
        "note": "Always thinks; reasoning cannot be switched off. Effort goes up to xhigh on Vercel."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "forcedToolChoice": false,
      "releasedAt": "2026-09-01",
      "tagline": "Mythos-class Claude, at 2.5x Opus 5.5's price, through Vercel",
      "description": "Claude Fable 5.1 through Vercel AI Gateway: Anthropic's most capable model, the Mythos-class tier above Opus, with a 1M-token context, 128K output and vision, at Anthropic's own price. At 2.5x Opus 5.5's price, route it at work that earns it. $10/$50 per 1M tokens, $0.25 cache reads, $12.50 cache writes.",
      "docs": "https://vercel.com/ai-gateway/models/claude-fable-5.1",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "anthropic/claude-sonnet-5",
      "name": "Claude Sonnet 5",
      "family": "claude-sonnet-5",
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 2,
        "output": 10,
        "cacheRead": 0.2,
        "cacheWrite": 2.5
      },
      "grades": {
        "power": 6,
        "speed": 5,
        "powerOff": 4,
        "cost": 7
      },
      "tokenizerFamily": "vercel-anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "off",
          "minimal",
          "low",
          "medium",
          "high",
          "xhigh",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "high",
        "adaptive": true,
        "note": "Thinking is on by default; off is an explicit opt-out. Effort goes up to xhigh on Vercel."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "releasedAt": "2026-06-30",
      "tagline": "Near-Opus Claude at Sonnet price, through Vercel",
      "description": "Claude Sonnet 5 through Vercel AI Gateway: Anthropic's latest Sonnet, near Opus quality on coding and agentic work, with a 1M-token context, 128K output and vision, at Anthropic's own price. $2/$10 per 1M tokens, $0.20 cache reads, $2.50 cache writes.",
      "docs": "https://vercel.com/ai-gateway/models/claude-sonnet-5",
      "knowledgeCutoff": "2026-01"
    },
    {
      "id": "openai/gpt-6-sol",
      "name": "GPT-6 Sol",
      "family": "gpt-6-sol",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 2,
        "output": 10,
        "cacheRead": 0.2,
        "cacheWrite": 2.5
      },
      "grades": {
        "power": 8,
        "speed": 5,
        "cost": 7
      },
      "tokenizerFamily": "vercel-openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "medium",
        "default": "high",
        "note": "Effort is low, medium or high on Vercel."
      },
      "releasedAt": "2026-09-22",
      "tagline": "OpenAI's GPT-6 coding and agent model, through Vercel",
      "description": "GPT-6 Sol through Vercel AI Gateway: OpenAI's GPT-6 model for complex coding and agentic work, with a 1.05M-token context, 128K output and vision, at OpenAI's own price. $2/$10 per 1M tokens, $0.20 cache reads.",
      "docs": "https://vercel.com/ai-gateway/models/gpt-6-sol",
      "knowledgeCutoff": "2026-04-20"
    },
    {
      "id": "openai/gpt-6-astra",
      "name": "GPT-6 Astra",
      "family": "gpt-6-astra",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 10,
        "output": 50,
        "cacheRead": 1,
        "cacheWrite": 12.5
      },
      "grades": {
        "power": 9,
        "speed": 4,
        "cost": 10
      },
      "tokenizerFamily": "vercel-openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "medium",
        "default": "high",
        "note": "Always thinks; effort is low, medium or high on Vercel."
      },
      "releasedAt": "2026-09-03",
      "tagline": "OpenAI's GPT-6 frontier tier, at 5x GPT-6 Sol's price, through Vercel",
      "description": "GPT-6 Astra through Vercel AI Gateway: OpenAI's frontier GPT-6 model for the hardest reasoning, coding and agentic work, with a 1.05M-token context, 128K output and vision, at OpenAI's own price. At five times GPT-6 Sol's price, route it at work that earns it. $10/$50 per 1M tokens, $1 cache reads.",
      "docs": "https://vercel.com/ai-gateway/models/gpt-6-astra",
      "knowledgeCutoff": "2026-04-30"
    },
    {
      "id": "google/gemini-3.8-flash",
      "name": "Gemini 3.8 Flash",
      "family": "gemini-3.8-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 65535,
      "cost": {
        "input": 1.5,
        "output": 7.5,
        "cacheRead": 0.15,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 3,
        "cost": 7
      },
      "tokenizerFamily": "vercel-google",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "tool-use": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high"
        ],
        "native": "high",
        "default": "high",
        "note": "Always thinks; effort is low or high on Vercel. Google's own default is medium."
      },
      "releasedAt": "2026-09-02",
      "tagline": "Google's current Gemini Flash, through Vercel",
      "description": "Gemini 3.8 Flash through Vercel AI Gateway: Google's current Flash model for agentic and coding work, with a 1M-token context, 65K output and vision. $1.50/$7.50 per 1M tokens at Google's standard price; Google's introductory price, half that, runs to 31 Dec 2026.",
      "docs": "https://vercel.com/ai-gateway/models/gemini-3.8-flash"
    },
    {
      "id": "moonshotai/kimi-k3",
      "name": "Kimi K3",
      "family": "kimi-k3",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 131072,
      "cost": {
        "input": 3,
        "output": 15,
        "cacheRead": 0.3,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 0,
        "cost": 8
      },
      "tokenizerFamily": "vercel-moonshot",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high"
        ],
        "native": "high",
        "default": "high",
        "note": "Effort is low or high on Vercel. Kimi K3's own default is max."
      },
      "params": {
        "providerOptions": {
          "gateway": {
            "order": [
              "moonshotai"
            ]
          }
        }
      },
      "releasedAt": "2026-07-16",
      "tagline": "Moonshot's 1M-context flagship, from Moonshot via Vercel",
      "description": "Kimi K3 through Vercel AI Gateway, routed to Moonshot AI's own endpoint: the open-weight 1M-context flagship with vision, strong on long-horizon coding and agentic work. $3/$15 per 1M tokens, $0.30 cache reads; if Moonshot's endpoint is down another provider serves it at its own price.",
      "docs": "https://vercel.com/ai-gateway/models/kimi-k3"
    },
    {
      "id": "zai/glm-5.3",
      "name": "GLM-5.3",
      "family": "glm-5.3",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 1.4,
        "output": 4.4,
        "cacheRead": 0.26,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 1,
        "cost": 6
      },
      "tokenizerFamily": "vercel-zai",
      "capabilities": {
        "agentic": "native",
        "vision": "unsupported",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high"
        ],
        "native": "high",
        "default": "high",
        "note": "Always thinks; effort is low or high on Vercel. GLM-5.3's own default is max."
      },
      "params": {
        "providerOptions": {
          "gateway": {
            "order": [
              "zai"
            ]
          }
        }
      },
      "releasedAt": "2026-08-26",
      "tagline": "Z.ai's GLM-5.3 flagship, from Z.ai via Vercel",
      "description": "GLM-5.3 through Vercel AI Gateway, routed to Z.ai's own endpoint: Z.ai's reasoning flagship for software engineering and long-horizon agent work, with a 1M-token context and 128K output. Text only. $1.40/$4.40 per 1M tokens, $0.26 cache reads; if Z.ai's endpoint is down another provider serves it at its own price.",
      "docs": "https://vercel.com/ai-gateway/models/glm-5.3"
    },
    {
      "id": "zai/glm-5.3-flash",
      "name": "GLM-5.3 Flash",
      "family": "glm-5.3-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 131000,
      "cost": {
        "input": 0.15,
        "output": 0.5,
        "cacheRead": 0.03,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 3
      },
      "tokenizerFamily": "vercel-zai",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high"
        ],
        "native": "high",
        "default": "high",
        "note": "Always thinks; effort is low or high on Vercel. GLM-5.3 Flash's own default is max."
      },
      "params": {
        "providerOptions": {
          "gateway": {
            "order": [
              "zai"
            ]
          }
        }
      },
      "releasedAt": "2026-08-26",
      "tagline": "Z.ai's multimodal GLM-5 at flash price, via Vercel",
      "description": "GLM-5.3 Flash through Vercel AI Gateway, routed to Z.ai's own endpoint: Z.ai's first natively multimodal GLM-5, with a 1M-token context and 131K output. $0.15/$0.50 per 1M tokens, $0.03 cache reads; if Z.ai's endpoint is down another provider serves it at its own price.",
      "docs": "https://vercel.com/ai-gateway/models/glm-5.3-flash"
    }
  ],
  "superseded": {
    "anthropic/claude-opus-4.6": "anthropic/claude-opus-5.5",
    "anthropic/claude-opus-4": "anthropic/claude-opus-5.5",
    "anthropic/claude-opus-4.5": "anthropic/claude-opus-5.5",
    "anthropic/claude-opus-4.7": "anthropic/claude-opus-5.5",
    "anthropic/claude-opus-4.8": "anthropic/claude-opus-5.5",
    "anthropic/claude-opus-5": "anthropic/claude-opus-5.5",
    "anthropic/claude-fable-5": "anthropic/claude-fable-5.1",
    "anthropic/claude-sonnet-4": "anthropic/claude-sonnet-5",
    "anthropic/claude-sonnet-4.5": "anthropic/claude-sonnet-5",
    "anthropic/claude-sonnet-4.6": "anthropic/claude-sonnet-5",
    "openai/gpt-5.4": "openai/gpt-6-sol",
    "openai/gpt-5.5": "openai/gpt-6-sol",
    "openai/gpt-5.6-sol": "openai/gpt-6-sol",
    "openai/gpt-5.6-terra": "openai/gpt-6-sol",
    "openai/gpt-5.4-mini": "openai/gpt-6-sol",
    "openai/gpt-5.4-nano": "openai/gpt-6-sol",
    "openai/gpt-5.6-luna": "openai/gpt-6-sol",
    "openai/gpt-5.4-pro": "openai/gpt-6-astra",
    "openai/gpt-5.5-pro": "openai/gpt-6-astra",
    "google/gemini-3.7-flash": "google/gemini-3.8-flash",
    "google/gemini-3.6-flash": "google/gemini-3.8-flash",
    "google/gemini-3.5-flash": "google/gemini-3.8-flash"
  },
  "removed": [],
  "disabled": [
    {
      "id": "openai/gpt-6-luna",
      "name": "GPT-6 Luna",
      "family": "gpt-6-luna",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 0.1,
        "output": 0.5,
        "cacheRead": 0.01,
        "cacheWrite": 0.125
      },
      "grades": {
        "power": 6,
        "speed": 6,
        "cost": 3
      },
      "tokenizerFamily": "vercel-openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "medium",
        "default": "high",
        "note": "Effort is low, medium or high on Vercel."
      },
      "releasedAt": "2026-09-22",
      "tagline": "OpenAI's most efficient GPT-6, through Vercel",
      "description": "GPT-6 Luna through Vercel AI Gateway: OpenAI's most efficient GPT-6 model, for high-volume and lightweight agentic work, with a 1.05M-token context, 128K output and vision, at OpenAI's own price. $0.10/$0.50 per 1M tokens.",
      "docs": "https://vercel.com/ai-gateway/models/gpt-6-luna",
      "knowledgeCutoff": "2026-05-18"
    }
  ]
}
`,
  minimax: `{
  "provider": "minimax",
  "links": {
    "models": "https://platform.minimax.io/docs/guides/models-intro",
    "pricing": "https://platform.minimax.io/docs/guides/pricing-paygo",
    "changelog": "https://platform.minimax.io/docs/release-notes/apis",
    "docs": "https://platform.minimax.io/docs/api-reference/api-overview",
    "status": "https://status.minimax.io/",
    "keys": "https://platform.minimax.io/console/access",
    "terms": "https://platform.minimax.io/protocol/terms-of-service",
    "dataUse": "https://platform.minimax.io/protocol/privacy-policy",
    "modelsEndpoint": {
      "url": "https://api.minimax.io/v1/models",
      "auth": "key"
    }
  },
  "account": {
    "termsNote": "MiniMax's terms let it use your inputs and generated content \\"to provide, maintain, develop, and improve our Services\\", and MiniMax offers no way to opt out."
  },
  "billing": {
    "perToken": true,
    "plan": false
  },
  "speedSource": {
    "basis": "measured",
    "url": "https://artificialanalysis.ai/providers/minimax",
    "readAt": "2026-09-24",
    "note": "Artificial Analysis's measurements of this provider's own API (end-to-end time for 500 tokens), graded 0 to 10; its figures are not published here"
  },
  "models": [
    {
      "id": "MiniMax-M3",
      "name": "MiniMax M3",
      "family": "minimax-m3",
      "defaultFor": [
        "image-description"
      ],
      "recommended": true,
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 131072,
      "cost": {
        "input": 0.3,
        "output": 1.2,
        "cacheRead": 0.06,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 6,
        "cost": 4
      },
      "tokenizerFamily": "minimax",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "off",
          "adaptive"
        ],
        "binary": true,
        "native": "off",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinking is on or off; MiniMax has no effort levels."
      },
      "releasedAt": "2026-06-01",
      "tagline": "MiniMax's multimodal coding flagship, 1M context",
      "description": "MiniMax M3 (1 Jun 2026): MiniMax's frontier multimodal coding model, with a 1M-token context and text, image and video input, built for agent reasoning, tool use and long-context work. Thinking is off by default and switched on per request. $0.30 in and $1.20 out per 1M tokens up to 512K input, and twice that beyond.",
      "docs": "https://www.minimax.io/models/text/m3"
    },
    {
      "id": "MiniMax-M2.7",
      "name": "MiniMax M2.7",
      "family": "minimax-m2.7",
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 204800,
      "maxTokens": 131072,
      "cost": {
        "input": 0.3,
        "output": 1.2,
        "cacheRead": 0.06,
        "cacheWrite": 0.375
      },
      "grades": {
        "power": 4,
        "speed": 1,
        "cost": 4
      },
      "tokenizerFamily": "minimax",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "vision": "unsupported"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks; MiniMax M2.x cannot turn thinking off."
      },
      "releasedAt": "2026-03-18",
      "tagline": "MiniMax's text-only agentic coding model",
      "description": "MiniMax M2.7 (18 Mar 2026): MiniMax's text-only agentic model for real-world engineering and office work, with a 204.8K-token context and always-on thinking.",
      "docs": "https://www.minimax.io/models/text/m27"
    },
    {
      "id": "MiniMax-M2.7-highspeed",
      "name": "MiniMax M2.7 Highspeed",
      "family": "minimax-m2.7",
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 204800,
      "maxTokens": 131072,
      "cost": {
        "input": 0.6,
        "output": 2.4,
        "cacheRead": 0.06,
        "cacheWrite": 0.375
      },
      "grades": {
        "power": 4,
        "speed": 2,
        "tokensPerSecond": 100,
        "speedBasis": "claim",
        "cost": 5
      },
      "tokenizerFamily": "minimax",
      "capabilities": {
        "agentic": "native",
        "vision": "unsupported"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks; MiniMax M2.x cannot turn thinking off."
      },
      "releasedAt": "2026-03-18",
      "tagline": "M2.7 served faster, at twice the price",
      "description": "MiniMax M2.7 Highspeed (18 Mar 2026): the same M2.7 model on a faster serving tier, about 100 tokens a second against 60, at twice the per-token price. Pick it when latency matters more than cost."
    }
  ],
  "superseded": {
    "MiniMax-M2.5": "MiniMax-M3",
    "MiniMax-M2.1": "MiniMax-M3",
    "MiniMax-M2": "MiniMax-M3",
    "MiniMax-M2.5-highspeed": "MiniMax-M2.7-highspeed",
    "MiniMax-M2.1-highspeed": "MiniMax-M2.7-highspeed",
    "MiniMax-VL-01": "MiniMax-M3"
  },
  "removed": [],
  "disabled": []
}
`,
  "minimax-portal": `{
  "provider": "minimax-portal",
  "links": {
    "models": "https://platform.minimax.io/docs/token-plan/intro",
    "pricing": "https://platform.minimax.io/docs/guides/pricing-token-plan",
    "changelog": "https://platform.minimax.io/docs/release-notes/apis",
    "docs": "https://platform.minimax.io/docs/token-plan/quickstart",
    "status": "https://status.minimax.io/",
    "keys": "https://platform.minimax.io/console/plan",
    "terms": "https://platform.minimax.io/protocol/paid-agreement",
    "dataUse": "https://platform.minimax.io/protocol/privacy-policy",
    "modelsEndpoint": {
      "url": "https://api.minimax.io/v1/models",
      "auth": "key"
    }
  },
  "account": {
    "termsNote": "MiniMax's terms let it use your inputs and generated content \\"to provide, maintain, develop, and improve our Services\\", and MiniMax offers no way to opt out.",
    "billingNote": "Usage within your Token Plan quota costs nothing extra. Past the quota, MiniMax bills purchased Credits at the pay-as-you-go list price.",
    "plan": "always"
  },
  "billing": {
    "perToken": false,
    "plan": true,
    "overage": "per-token"
  },
  "speedSource": {
    "basis": "borrowed",
    "note": "nothing measures the Token Plan's endpoint; each row takes MiniMax's API timing"
  },
  "models": [
    {
      "id": "MiniMax-M3",
      "name": "MiniMax M3 (Token Plan)",
      "family": "minimax-m3",
      "defaultFor": [
        "image-description"
      ],
      "recommended": true,
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 131072,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 6,
        "cost": 0
      },
      "tokenizerFamily": "minimax",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "off",
          "adaptive"
        ],
        "binary": true,
        "native": "off",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinking is on or off; MiniMax has no effort levels."
      },
      "releasedAt": "2026-06-01",
      "tagline": "MiniMax's multimodal flagship on your Token Plan",
      "description": "MiniMax M3 on the MiniMax Token Plan: MiniMax's frontier multimodal coding model with a 1M-token context, billed from the plan's quota, and past it from purchased Credits at the list price.",
      "docs": "https://www.minimax.io/models/text/m3"
    },
    {
      "id": "MiniMax-M2.7",
      "name": "MiniMax M2.7 (Token Plan)",
      "family": "minimax-m2.7",
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 204800,
      "maxTokens": 131072,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 4,
        "speed": 1,
        "cost": 0
      },
      "tokenizerFamily": "minimax",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "vision": "unsupported"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks; MiniMax M2.x cannot turn thinking off."
      },
      "releasedAt": "2026-03-18",
      "tagline": "MiniMax's text-only coding model on your Token Plan",
      "description": "MiniMax M2.7 on the MiniMax Token Plan: MiniMax's text-only agentic model with a 204.8K-token context and always-on thinking, billed from the plan's quota.",
      "docs": "https://www.minimax.io/models/text/m27"
    }
  ],
  "superseded": {
    "MiniMax-M2.5": "MiniMax-M3",
    "MiniMax-M2.1": "MiniMax-M3",
    "MiniMax-M2": "MiniMax-M3",
    "MiniMax-M2.5-highspeed": "MiniMax-M2.7",
    "MiniMax-M2.1-highspeed": "MiniMax-M2.7",
    "MiniMax-VL-01": "MiniMax-M3"
  },
  "removed": [],
  "disabled": []
}
`,
  "qianfan-token-plan": `{
  "provider": "qianfan-token-plan",
  "links": {
    "models": "https://cloud.baidu.com/doc/qianfan/s/Dmrabu8b6",
    "pricing": "https://cloud.baidu.com/doc/qianfan/s/Dmrabu8b6",
    "deprecations": "https://cloud.baidu.com/doc/qianfan/s/zmh4stou3",
    "changelog": "https://cloud.baidu.com/doc/qianfan/s/Mmh8l4qwj",
    "docs": "https://cloud.baidu.com/doc/qianfan/s/qmh4sv5vi",
    "keys": "https://console.bce.baidu.com/qianfan/resource/token-plan",
    "terms": "https://cloud.baidu.com/doc/qianfan/s/Dmrabu8b6",
    "dataUse": "https://cloud.baidu.com/doc/qianfan/s/Cmh4stmpy"
  },
  "account": {
    "termsNote": "Qianfan's Token Plan terms allow it only for interactive use in compatible AI coding and agent tools, not automated scripts or app backends. Breaking them can get the subscription suspended or the key banned.",
    "billingNote": "Usage draws on your Token Plan's monthly quota first, then on any credit packs you have bought, which work only while the plan is active. When they run out, Qianfan waits for the next period to refill the quota; it never charges your account balance.",
    "plan": "always",
    "unattended": false
  },
  "billing": {
    "perToken": false,
    "plan": true,
    "overage": "none"
  },
  "speedSource": {
    "basis": "borrowed",
    "note": "nothing measures this provider's endpoints; each row takes its model's timing on the maker's own API, or the median across the hosts Artificial Analysis measures for an open model"
  },
  "models": [
    {
      "id": "deepseek-v4-pro-0813",
      "name": "DeepSeek V4 Pro (Token Plan)",
      "family": "deepseek-v4-pro-0813",
      "recommended": true,
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1000000,
      "maxTokens": 393216,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 1,
        "cost": 0
      },
      "tokenizerFamily": "qianfan-deepseek-v4-pro-0813",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "vision": "unsupported"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks as Qianfan serves it; the plan documents no thinking switch."
      },
      "tagline": "DeepSeek's V4 Pro GA on Qianfan's Token Plan",
      "description": "DeepSeek V4 Pro (0813 GA) on Baidu Qianfan's Token Plan: DeepSeek's model for complex reasoning, deep analysis and multi-step agent work, with a 1M-token context, billed from the plan's quota."
    },
    {
      "id": "deepseek-v4-flash-0731",
      "name": "DeepSeek V4 Flash (Token Plan)",
      "family": "deepseek-v4-flash-0731",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1000000,
      "maxTokens": 393216,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 4,
        "cost": 0
      },
      "tokenizerFamily": "qianfan-deepseek-v4-flash-0731",
      "capabilities": {
        "agentic": "limited",
        "vision": "unsupported"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks as Qianfan serves it; the plan documents no thinking switch."
      },
      "tagline": "DeepSeek's efficient V4 Flash on the Token Plan",
      "description": "DeepSeek V4 Flash (0731 GA) on Baidu Qianfan's Token Plan: DeepSeek's efficient model for everyday agent and development work, with a 1M-token context, billed from the plan's quota."
    },
    {
      "id": "glm-5.3",
      "name": "GLM-5.3 (Token Plan)",
      "family": "glm-5.3",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1000000,
      "maxTokens": 131072,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 1,
        "cost": 0
      },
      "tokenizerFamily": "qianfan-glm-5.3",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "vision": "unsupported"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks as Qianfan serves it; the plan documents no thinking switch."
      },
      "tagline": "Z.AI's GLM-5.3 flagship on Qianfan's Token Plan",
      "description": "GLM-5.3 on Baidu Qianfan's Token Plan: Zhipu's newest flagship, strong at coding and security work, with a 1M-token context, billed from the plan's quota."
    },
    {
      "id": "glm-5.3-flash",
      "name": "GLM-5.3 Flash (Token Plan)",
      "family": "glm-5.3-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 131072,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 0
      },
      "tokenizerFamily": "qianfan-glm-5.3-flash",
      "capabilities": {
        "agentic": "limited"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks as Qianfan serves it; the plan documents no thinking switch."
      },
      "tagline": "Z.AI's low-cost multimodal GLM on the Token Plan",
      "description": "GLM-5.3 Flash on Baidu Qianfan's Token Plan: the GLM-5 line's first native multimodal model, low cost with image input and a 1M-token context, billed from the plan's quota."
    }
  ],
  "superseded": {
    "qianfan-code-latest": "deepseek-v4-pro-0813",
    "deepseek-v4-pro": "deepseek-v4-pro-0813",
    "deepseek-v4-flash": "deepseek-v4-flash-0731",
    "glm-5.2": "glm-5.3",
    "glm-5.1": "glm-5.3",
    "kimi-k2.6": "glm-5.3-flash"
  },
  "removed": [],
  "disabled": []
}
`,
  opencode: `{
  "provider": "opencode",
  "links": {
    "models": "https://opencode.ai/docs/zen/#endpoints",
    "pricing": "https://opencode.ai/docs/zen/#pricing",
    "deprecations": "https://opencode.ai/docs/zen/#deprecated-models",
    "docs": "https://opencode.ai/docs/zen/",
    "keys": "https://opencode.ai/auth",
    "terms": "https://opencode.ai/legal/terms-of-service",
    "dataUse": "https://opencode.ai/docs/zen/#privacy",
    "modelsEndpoint": {
      "url": "https://opencode.ai/zen/v1/models",
      "auth": "none"
    }
  },
  "billing": {
    "perToken": true,
    "plan": false
  },
  "speedSource": {
    "basis": "borrowed",
    "note": "nothing measures this provider's endpoints; each row takes its model's timing on the maker's own API, or the median across the hosts Artificial Analysis measures for an open model"
  },
  "models": [
    {
      "id": "claude-opus-5-5",
      "name": "Claude Opus 5.5",
      "family": "claude-opus-5.5",
      "recommended": true,
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 4,
        "output": 20,
        "cacheRead": 0.2,
        "cacheWrite": 5
      },
      "grades": {
        "power": 10,
        "speed": 4,
        "cost": 8
      },
      "tokenizerFamily": "opencode-anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "high",
        "adaptive": true,
        "note": "Always thinks; reasoning cannot be switched off. Anthropic's own default effort is medium."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "forcedToolChoice": false,
      "releasedAt": "2026-09-22",
      "tagline": "Anthropic's flagship Claude, through OpenCode Zen",
      "description": "Claude Opus 5.5 through OpenCode Zen: Anthropic's flagship for long-running agentic coding and knowledge work, with a 1M-token context, 128K output, vision and PDF input, at Anthropic's own price. Adaptive thinking is always on. $4/$20 per 1M tokens, $0.20 cache reads, $5 cache writes.",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "claude-fable-5-1",
      "name": "Claude Fable 5.1",
      "family": "claude-fable-5.1",
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 10,
        "output": 50,
        "cacheRead": 0.25,
        "cacheWrite": 12.5
      },
      "grades": {
        "power": 9,
        "speed": 3,
        "cost": 9
      },
      "tokenizerFamily": "opencode-anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "high",
        "adaptive": true,
        "note": "Always thinks; reasoning cannot be switched off."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "forcedToolChoice": false,
      "releasedAt": "2026-09-01",
      "tagline": "Mythos-class Claude, at 2.5x Opus 5.5's price, through Zen",
      "description": "Claude Fable 5.1 through OpenCode Zen: Anthropic's most capable model, the Mythos-class tier above Opus, with a 1M-token context, 128K output, vision and PDF input, at Anthropic's own price. At 2.5x Opus 5.5's price, route it at work that earns it. $10/$50 per 1M tokens, $0.25 cache reads, $12.50 cache writes.",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "claude-sonnet-5",
      "name": "Claude Sonnet 5",
      "family": "claude-sonnet-5",
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 2,
        "output": 10,
        "cacheRead": 0.2,
        "cacheWrite": 2.5
      },
      "grades": {
        "power": 6,
        "speed": 5,
        "powerOff": 4,
        "cost": 7
      },
      "tokenizerFamily": "opencode-anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "off",
          "minimal",
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "high",
        "adaptive": true,
        "note": "Thinking is on by default; off is an explicit opt-out."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "releasedAt": "2026-06-30",
      "tagline": "Near-Opus Claude at Sonnet price, through Zen",
      "description": "Claude Sonnet 5 through OpenCode Zen: Anthropic's latest Sonnet, near Opus quality on coding and agentic work, with a 1M-token context, 128K output, vision and PDF input, at Anthropic's own price. $2/$10 per 1M tokens, $0.20 cache reads, $2.50 cache writes.",
      "knowledgeCutoff": "2026-01"
    },
    {
      "id": "gpt-6-sol",
      "name": "GPT-6 Sol",
      "family": "gpt-6-sol",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 2,
        "output": 10,
        "cacheRead": 0.2,
        "cacheWrite": 2.5
      },
      "grades": {
        "power": 8,
        "speed": 5,
        "powerOff": 5,
        "cost": 7
      },
      "tokenizerFamily": "opencode-openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "off",
          "low",
          "medium",
          "high",
          "xhigh",
          "max"
        ],
        "native": "medium",
        "default": "high"
      },
      "releasedAt": "2026-09-22",
      "tagline": "OpenAI's GPT-6 coding and agent model, through Zen",
      "description": "GPT-6 Sol through OpenCode Zen: OpenAI's GPT-6 model for complex coding and agentic work, with a 1.05M-token context (922K of it input), 128K output and vision, at OpenAI's own price. $2/$10 per 1M tokens up to 272K tokens, double input above.",
      "knowledgeCutoff": "2026-04-20"
    },
    {
      "id": "gpt-6-astra",
      "name": "GPT-6 Astra",
      "family": "gpt-6-astra",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 10,
        "output": 50,
        "cacheRead": 1,
        "cacheWrite": 12.5
      },
      "grades": {
        "power": 9,
        "speed": 4,
        "cost": 10
      },
      "tokenizerFamily": "opencode-openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high",
          "xhigh",
          "max"
        ],
        "native": "medium",
        "default": "high",
        "note": "Always thinks; reasoning cannot be switched off."
      },
      "releasedAt": "2026-09-03",
      "tagline": "OpenAI's GPT-6 frontier tier, at 5x GPT-6 Sol's price, through Zen",
      "description": "GPT-6 Astra through OpenCode Zen: OpenAI's frontier GPT-6 model for the hardest reasoning, coding and agentic work, with a 1.05M-token context (922K of it input), 128K output and vision, at OpenAI's own price. At five times GPT-6 Sol's price, route it at work that earns it. $10/$50 per 1M tokens up to 272K tokens.",
      "knowledgeCutoff": "2026-04-30"
    },
    {
      "id": "gemini-3.8-flash",
      "name": "Gemini 3.8 Flash",
      "family": "gemini-3.8-flash",
      "api": "google-generative-ai",
      "reasoning": true,
      "input": [
        "text",
        "image",
        "document"
      ],
      "contextWindow": 1048576,
      "maxTokens": 65536,
      "cost": {
        "input": 1.5,
        "output": 7.5,
        "cacheRead": 0.15,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 3,
        "cost": 7
      },
      "tokenizerFamily": "opencode-google",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "tool-use": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "medium",
        "default": "high"
      },
      "releasedAt": "2026-09-02",
      "tagline": "Google's current Gemini Flash, through Zen",
      "description": "Gemini 3.8 Flash through OpenCode Zen: Google's current Flash model for agentic and coding work, with a 1M-token context, 64K output, vision and PDF input. $1.50/$7.50 per 1M tokens, $0.15 cache reads."
    },
    {
      "id": "kimi-k3",
      "name": "Kimi K3",
      "family": "kimi-k3",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 3,
        "output": 15,
        "cacheRead": 0.3,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 8
      },
      "tokenizerFamily": "opencode-moonshot",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "max"
        ],
        "native": "max",
        "default": "max",
        "note": "Always thinks at max effort on Zen."
      },
      "releasedAt": "2026-07-16",
      "tagline": "Moonshot's 1M-context flagship, through Zen",
      "description": "Kimi K3 through OpenCode Zen: Moonshot's open-weight 1M-context flagship with vision, strong on long-horizon coding and agentic work. It always thinks at max effort here. $3/$15 per 1M tokens, $0.30 cache reads."
    },
    {
      "id": "glm-5.3",
      "name": "GLM-5.3",
      "family": "glm-5.3",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1000000,
      "maxTokens": 131072,
      "cost": {
        "input": 1.4,
        "output": 4.4,
        "cacheRead": 0.26,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 1,
        "cost": 6
      },
      "tokenizerFamily": "opencode-zai",
      "capabilities": {
        "agentic": "native",
        "vision": "unsupported",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high",
          "max"
        ],
        "native": "max",
        "default": "max",
        "note": "Always thinks; effort is low, high or max."
      },
      "releasedAt": "2026-08-26",
      "tagline": "Z.ai's GLM-5.3 flagship, through Zen",
      "description": "GLM-5.3 through OpenCode Zen: Z.ai's reasoning flagship for software engineering and long-horizon agent work, with a 1M-token context and 131K output. Text only. $1.40/$4.40 per 1M tokens, $0.26 cache reads."
    },
    {
      "id": "glm-5.3-flash",
      "name": "GLM-5.3 Flash",
      "family": "glm-5.3-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 131072,
      "cost": {
        "input": 0.15,
        "output": 0.5,
        "cacheRead": 0.03,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 3
      },
      "tokenizerFamily": "opencode-zai",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high",
          "max"
        ],
        "native": "max",
        "default": "max",
        "note": "Always thinks; effort is low, high or max."
      },
      "releasedAt": "2026-08-26",
      "tagline": "Z.ai's multimodal GLM-5 at flash price, through Zen",
      "description": "GLM-5.3 Flash through OpenCode Zen: Z.ai's first natively multimodal GLM-5, with a 1M-token context and 131K output. $0.15/$0.50 per 1M tokens, $0.03 cache reads."
    }
  ],
  "superseded": {
    "claude-opus-4-6": "claude-opus-5-5",
    "claude-opus-4-5": "claude-opus-5-5",
    "claude-opus-4-7": "claude-opus-5-5",
    "claude-opus-4-8": "claude-opus-5-5",
    "claude-opus-5": "claude-opus-5-5",
    "claude-fable-5": "claude-fable-5-1",
    "claude-sonnet-4": "claude-sonnet-5",
    "claude-sonnet-4-5": "claude-sonnet-5",
    "claude-sonnet-4-6": "claude-sonnet-5",
    "gpt-5.4": "gpt-6-sol",
    "gpt-5.5": "gpt-6-sol",
    "gpt-5.6-sol": "gpt-6-sol",
    "gpt-5.6-terra": "gpt-6-sol",
    "gpt-5.4-mini": "gpt-6-sol",
    "gpt-5.4-nano": "gpt-6-sol",
    "gpt-5.6-luna": "gpt-6-sol",
    "gpt-5.4-pro": "gpt-6-astra",
    "gpt-5.5-pro": "gpt-6-astra",
    "gemini-3.5-flash": "gemini-3.8-flash",
    "gemini-3.6-flash": "gemini-3.8-flash",
    "gemini-3.7-flash": "gemini-3.8-flash",
    "glm-5.2": "glm-5.3",
    "glm-5.1": "glm-5.3",
    "glm-5": "glm-5.3-flash"
  },
  "removed": [],
  "disabled": [
    {
      "id": "gpt-6-luna",
      "name": "GPT-6 Luna",
      "family": "gpt-6-luna",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 0.1,
        "output": 0.5,
        "cacheRead": 0.01,
        "cacheWrite": 0.125
      },
      "grades": {
        "power": 6,
        "speed": 6,
        "powerOff": 3,
        "cost": 3
      },
      "tokenizerFamily": "opencode-openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "off",
          "low",
          "medium",
          "high",
          "xhigh",
          "max"
        ],
        "native": "medium",
        "default": "high"
      },
      "releasedAt": "2026-09-22",
      "tagline": "OpenAI's most efficient GPT-6, through Zen",
      "description": "GPT-6 Luna through OpenCode Zen: OpenAI's most efficient GPT-6 model, for high-volume and lightweight agentic work, with a 1.05M-token context (922K of it input), 128K output and vision, at OpenAI's own price. $0.10/$0.50 per 1M tokens up to 272K tokens.",
      "knowledgeCutoff": "2026-05-18"
    }
  ]
}
`,
  "opencode-go": `{
  "provider": "opencode-go",
  "links": {
    "models": "https://opencode.ai/docs/go/#endpoints",
    "pricing": "https://opencode.ai/docs/go/#usage-limits",
    "docs": "https://opencode.ai/docs/go/",
    "keys": "https://opencode.ai/auth",
    "terms": "https://opencode.ai/legal/terms-of-service",
    "dataUse": "https://opencode.ai/docs/go/#privacy",
    "modelsEndpoint": {
      "url": "https://opencode.ai/zen/go/v1/models",
      "auth": "none"
    }
  },
  "account": {
    "termsNote": "OpenCode Go is designed for OpenCode and other coding agents that send similar requests, and OpenCode monitors its traffic for abuse.",
    "billingNote": "Usage is covered by your OpenCode Go subscription, within each model's 5-hour, weekly and monthly limits. Past them, Go refuses requests unless you turn on Use balance, which bills your OpenCode Zen balance at the listed per-token price.",
    "plan": "always",
    "unattended": false
  },
  "billing": {
    "perToken": false,
    "plan": true
  },
  "speedSource": {
    "basis": "borrowed",
    "note": "nothing measures this provider's endpoints; each row takes its model's timing on the maker's own API, or the median across the hosts Artificial Analysis measures for an open model"
  },
  "models": [
    {
      "id": "kimi-k2.7-code",
      "name": "Kimi K2.7 Code",
      "family": "kimi-k2.7-code",
      "recommended": true,
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 32768,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 1,
        "cost": 0
      },
      "tokenizerFamily": "opencode-go-moonshot",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks; effort is not configurable."
      },
      "releasedAt": "2026-06-12",
      "tagline": "Moonshot's coding agent on the Go plan",
      "description": "Kimi K2.7 Code on OpenCode Go: Moonshot's coding-dedicated open model with a 256K-token context and vision, tuned for end-to-end software engineering. Covered by the Go subscription, with a $60 monthly limit (about 6,750 requests a month by OpenCode's estimate)."
    },
    {
      "id": "kimi-k3",
      "name": "Kimi K3",
      "family": "kimi-k3",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 0
      },
      "tokenizerFamily": "opencode-go-moonshot",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "max"
        ],
        "native": "max",
        "default": "max",
        "note": "Always thinks at max effort on Go."
      },
      "releasedAt": "2026-07-16",
      "tagline": "Moonshot's 1M-context flagship on the Go plan",
      "description": "Kimi K3 on OpenCode Go: Moonshot's open-weight 1M-context flagship with vision, strong on long-horizon coding and agentic work. It always thinks at max effort here. Covered by the Go subscription, with a $15 monthly limit (about 490 requests a month)."
    },
    {
      "id": "glm-5.3",
      "name": "GLM-5.3",
      "family": "glm-5.3",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1000000,
      "maxTokens": 131072,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 1,
        "cost": 0
      },
      "tokenizerFamily": "opencode-go-zai",
      "capabilities": {
        "agentic": "native",
        "vision": "unsupported",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high",
          "max"
        ],
        "native": "max",
        "default": "max",
        "note": "Always thinks; effort is low, high or max."
      },
      "releasedAt": "2026-08-26",
      "tagline": "Z.ai's GLM-5.3 flagship on the Go plan",
      "description": "GLM-5.3 on OpenCode Go: Z.ai's reasoning flagship for software engineering and long-horizon agent work, with a 1M-token context and 131K output. Text only. Covered by the Go subscription, with a $15 monthly limit (about 1,080 requests a month)."
    },
    {
      "id": "glm-5.3-flash",
      "name": "GLM-5.3 Flash",
      "family": "glm-5.3-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 131072,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 0
      },
      "tokenizerFamily": "opencode-go-zai",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high",
          "max"
        ],
        "native": "max",
        "default": "max",
        "note": "Always thinks; effort is low, high or max."
      },
      "releasedAt": "2026-08-26",
      "tagline": "Z.ai's multimodal GLM-5 on the Go plan",
      "description": "GLM-5.3 Flash on OpenCode Go: Z.ai's first natively multimodal GLM-5, with a 1M-token context and 131K output. Covered by the Go subscription, with a $60 monthly limit (about 31,580 requests a month)."
    },
    {
      "id": "mimo-v2.6-pro",
      "name": "MiMo V2.6 Pro",
      "family": "mimo-v2.6-pro",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 0
      },
      "tokenizerFamily": "opencode-go-xiaomi",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks at the model's own depth; effort is not configurable on Go."
      },
      "releasedAt": "2026-09-22",
      "tagline": "Xiaomi's 1M-context flagship on the Go plan",
      "description": "MiMo V2.6 Pro on OpenCode Go: Xiaomi's flagship reasoning model with a 1M-token context and image input, built for long-horizon coding and agent work. Covered by the Go subscription, with a $15 monthly limit (about 16,300 requests a month)."
    },
    {
      "id": "mimo-v2.6-flash",
      "name": "MiMo V2.6 Flash",
      "family": "mimo-v2.6-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 4,
        "speed": 0,
        "cost": 0
      },
      "tokenizerFamily": "opencode-go-xiaomi",
      "capabilities": {
        "agentic": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks at the model's own depth; effort is not configurable on Go."
      },
      "releasedAt": "2026-09-22",
      "tagline": "Xiaomi's low-cost reasoner on the Go plan",
      "description": "MiMo V2.6 Flash on OpenCode Go: Xiaomi's low-cost reasoning model with a 1M-token context and image input. Covered by the Go subscription, with a $60 monthly limit (about 150,400 requests a month)."
    },
    {
      "id": "qwen3.8-max",
      "name": "Qwen3.8 Max",
      "family": "qwen3.8-max",
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 131072,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 0
      },
      "tokenizerFamily": "opencode-go-qwen",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks on its default budget; effort is not configurable here."
      },
      "releasedAt": "2026-08-02",
      "tagline": "Alibaba's Qwen3.8 flagship on the Go plan",
      "description": "Qwen3.8 Max on OpenCode Go: Alibaba's MoE flagship with a 1M-token context and image input, built for coding and long agent tasks. Covered by the Go subscription, with a $15 monthly limit (about 810 requests a month)."
    },
    {
      "id": "qwen3.8-flash",
      "name": "Qwen3.8 Flash",
      "family": "qwen3.8-flash",
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 131072,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 1,
        "cost": 0
      },
      "tokenizerFamily": "opencode-go-qwen",
      "capabilities": {
        "agentic": "limited"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks on its default budget; effort is not configurable here."
      },
      "releasedAt": "2026-08-26",
      "tagline": "Alibaba's cost-efficient Qwen3.8 on the Go plan",
      "description": "Qwen3.8 Flash on OpenCode Go: the cost-efficient tier of the Qwen3.8 line, with a 1M-token context and image input. Covered by the Go subscription, with a $30 monthly limit (about 27,000 requests a month)."
    }
  ],
  "superseded": {
    "kimi-k2.5": "kimi-k2.7-code",
    "kimi-k2.6": "kimi-k2.7-code",
    "glm-5.2": "glm-5.3",
    "glm-5.1": "glm-5.3",
    "glm-5": "glm-5.3-flash",
    "mimo-v2.5-pro": "mimo-v2.6-pro",
    "mimo-v2.5": "mimo-v2.6-flash",
    "mimo-v2-pro": "mimo-v2.6-pro",
    "mimo-v2-omni": "mimo-v2.6-flash",
    "qwen3.7-max": "qwen3.8-max",
    "gpt-5.6-luna": "qwen3.8-flash"
  },
  "removed": [],
  "disabled": [
    {
      "id": "gpt-6-luna",
      "name": "GPT-6 Luna",
      "family": "gpt-6-luna",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 6,
        "speed": 6,
        "powerOff": 3,
        "cost": 0
      },
      "tokenizerFamily": "opencode-go-openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "off",
          "low",
          "medium",
          "high",
          "xhigh",
          "max"
        ],
        "native": "medium",
        "default": "high"
      },
      "releasedAt": "2026-09-22",
      "tagline": "OpenAI's most efficient GPT-6 on the Go plan",
      "description": "GPT-6 Luna on OpenCode Go: OpenAI's most efficient GPT-6 model, for high-volume and lightweight agentic work, with a 1.05M-token context (922K of it input), 128K output and vision. Covered by the Go subscription, with a $15 monthly limit (about 21,130 requests a month).",
      "knowledgeCutoff": "2026-05-18"
    }
  ]
}
`,
  huggingface: `{
  "provider": "huggingface",
  "links": {
    "models": "https://huggingface.co/inference/models",
    "pricing": "https://huggingface.co/docs/inference-providers/pricing",
    "docs": "https://huggingface.co/docs/inference-providers/tasks/chat-completion",
    "status": "https://status.huggingface.co/",
    "keys": "https://huggingface.co/settings/tokens/new?ownUserPermissions=inference.serverless.write&tokenType=fineGrained",
    "terms": "https://huggingface.co/terms-of-service",
    "dataUse": "https://huggingface.co/docs/inference-providers/security",
    "modelsEndpoint": {
      "url": "https://router.huggingface.co/v1/models",
      "auth": "none"
    }
  },
  "billing": {
    "perToken": true,
    "plan": false
  },
  "speedSource": {
    "basis": "measured",
    "url": "https://artificialanalysis.ai/methodology/performance-benchmarking",
    "readAt": "2026-09-24",
    "note": "Artificial Analysis's measurements: each row is pinned to a host Artificial Analysis measures (Novita or Together AI); graded 0 to 10, its figures not published here"
  },
  "models": [
    {
      "id": "deepseek-ai/DeepSeek-V4.1-Flash:novita",
      "name": "DeepSeek V4.1 Flash",
      "family": "deepseek-v4.1-flash",
      "recommended": true,
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 393216,
      "cost": {
        "input": 0.3,
        "output": 1.2,
        "cacheRead": 0.3,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 4,
        "cost": 5
      },
      "tokenizerFamily": "huggingface-deepseek",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks at the model's own depth; effort is not configurable on Hugging Face."
      },
      "releasedAt": "2026-09-10",
      "tagline": "DeepSeek's multimodal Flash, served by Novita via Hugging Face",
      "description": "DeepSeek V4.1 Flash through Hugging Face, served by Novita: DeepSeek's multimodal mixture-of-experts model with a 1M-token context and up to 384K output, built for agentic and coding work. $0.30/$1.20 per 1M tokens at Novita's rate.",
      "docs": "https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash"
    },
    {
      "id": "moonshotai/Kimi-K3:together",
      "name": "Kimi K3",
      "family": "kimi-k3",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 3,
        "output": 15,
        "cacheRead": 3,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 1,
        "cost": 9
      },
      "tokenizerFamily": "huggingface-moonshot",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks at the model's own depth; effort is not configurable on Hugging Face."
      },
      "releasedAt": "2026-07-16",
      "tagline": "Moonshot's 1M-context flagship, served by Together via Hugging Face",
      "description": "Kimi K3 through Hugging Face, served by Together: Moonshot's open-weight 1M-context flagship with vision, strong on long-horizon coding and agentic work. $3/$15 per 1M tokens.",
      "docs": "https://huggingface.co/moonshotai/Kimi-K3"
    },
    {
      "id": "moonshotai/Kimi-K2.7-Code:novita",
      "name": "Kimi K2.7 Code",
      "family": "kimi-k2.7-code",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 32768,
      "cost": {
        "input": 0.95,
        "output": 4,
        "cacheRead": 0.95,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 1,
        "cost": 7
      },
      "tokenizerFamily": "huggingface-moonshot",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks; effort is not configurable."
      },
      "releasedAt": "2026-06-12",
      "tagline": "Moonshot's coding agent, served by Novita via Hugging Face",
      "description": "Kimi K2.7 Code through Hugging Face, served by Novita: Moonshot's coding-dedicated open model with a 256K-token context and vision, tuned for end-to-end software engineering. $0.95/$4 per 1M tokens.",
      "docs": "https://huggingface.co/moonshotai/Kimi-K2.7-Code"
    },
    {
      "id": "zai-org/GLM-5.3:novita",
      "name": "GLM-5.3",
      "family": "glm-5.3",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 1.4,
        "output": 4.4,
        "cacheRead": 1.4,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 2,
        "cost": 7
      },
      "tokenizerFamily": "huggingface-zai",
      "capabilities": {
        "agentic": "native",
        "vision": "unsupported",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks, at the model's own depth; effort is not configurable on Hugging Face."
      },
      "releasedAt": "2026-08-26",
      "tagline": "Z.ai's GLM-5.3 flagship, served by Novita via Hugging Face",
      "description": "GLM-5.3 through Hugging Face, served by Novita: Z.ai's reasoning flagship for software engineering and long-horizon agent work, with a 1M-token context and 131K output. Text only. $1.40/$4.40 per 1M tokens.",
      "docs": "https://huggingface.co/zai-org/GLM-5.3"
    },
    {
      "id": "zai-org/GLM-5.3-Flash:novita",
      "name": "GLM-5.3 Flash",
      "family": "glm-5.3-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 0.15,
        "output": 0.5,
        "cacheRead": 0.15,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 4
      },
      "tokenizerFamily": "huggingface-zai",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks, at the model's own depth; effort is not configurable on Hugging Face."
      },
      "releasedAt": "2026-08-26",
      "tagline": "Z.ai's multimodal GLM-5, served by Novita via Hugging Face",
      "description": "GLM-5.3 Flash through Hugging Face, served by Novita: Z.ai's first natively multimodal GLM-5, with a 1M-token context and 131K output. $0.15/$0.50 per 1M tokens.",
      "docs": "https://huggingface.co/zai-org/GLM-5.3-Flash"
    }
  ],
  "superseded": {
    "deepseek-ai/DeepSeek-V4.1-Flash": "deepseek-ai/DeepSeek-V4.1-Flash:novita",
    "moonshotai/Kimi-K3": "moonshotai/Kimi-K3:together",
    "moonshotai/Kimi-K2.7-Code": "moonshotai/Kimi-K2.7-Code:novita",
    "zai-org/GLM-5.3": "zai-org/GLM-5.3:novita",
    "zai-org/GLM-5.3-Flash": "zai-org/GLM-5.3-Flash:novita",
    "deepseek-ai/DeepSeek-R1": "deepseek-ai/DeepSeek-V4.1-Flash:novita",
    "zai-org/GLM-5.2": "zai-org/GLM-5.3:novita",
    "zai-org/GLM-5": "zai-org/GLM-5.3-Flash:novita"
  },
  "removed": [],
  "disabled": []
}
`,
  "github-copilot": `{
  "provider": "github-copilot",
  "links": {
    "models": "https://docs.github.com/en/copilot/reference/ai-models/supported-models",
    "pricing": "https://github.com/features/copilot/plans",
    "deprecations": "https://docs.github.com/en/copilot/reference/ai-models/supported-models#model-retirement-history",
    "changelog": "https://github.blog/changelog/label/copilot/",
    "docs": "https://docs.github.com/en/copilot",
    "status": "https://www.githubstatus.com/",
    "terms": "https://docs.github.com/en/site-policy/github-terms/github-terms-of-service#j-ai-features-training-and-your-data",
    "dataUse": "https://docs.github.com/en/copilot/how-tos/manage-your-account/manage-policies#model-training-and-improvements",
    "modelsEndpoint": {
      "url": "https://api.githubcopilot.com/models",
      "auth": "sign-in"
    }
  },
  "account": {
    "termsNote": "Since 24 April 2026, GitHub may train AI models on your Copilot Free, Pro, Pro+ and Max interactions (inputs, outputs and code context) unless you opt out in your GitHub Copilot settings. It doesn't train on Copilot Business or Enterprise data.",
    "billingNote": "Usage draws on your Copilot plan's allowance. Past it, usage is billed per token only within a budget you set, or that your admins allow; otherwise Copilot pauses until the next cycle.",
    "plan": "always"
  },
  "billing": {
    "perToken": false,
    "plan": true
  },
  "speedSource": {
    "basis": "borrowed",
    "note": "nothing measures this provider's endpoints; each row takes its model's timing on the maker's own API, or the median across the hosts Artificial Analysis measures for an open model"
  },
  "models": [
    {
      "id": "claude-sonnet-5",
      "name": "Claude Sonnet 5",
      "family": "claude-sonnet-5",
      "recommended": true,
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 128000,
      "maxTokens": 8192,
      "cost": {
        "input": 2,
        "output": 10,
        "cacheRead": 0.2,
        "cacheWrite": 2.5
      },
      "grades": {
        "power": 6,
        "speed": 5,
        "powerOff": 4,
        "cost": 7
      },
      "tokenizerFamily": "anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "off",
          "minimal",
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "high",
        "adaptive": true,
        "note": "Thinking is on by default; off is an explicit opt-out."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "releasedAt": "2026-06-30",
      "tagline": "Near-Opus coding at Sonnet cost, on your Copilot plan",
      "description": "Claude Sonnet 5 on GitHub Copilot: Anthropic's next-generation Sonnet, near Opus on coding and agentic work, with adaptive thinking on by default. Draws your plan's AI credits at $2/$10 per 1M tokens in/out.",
      "knowledgeCutoff": "2026-01"
    },
    {
      "id": "claude-opus-5.5",
      "name": "Claude Opus 5.5",
      "family": "claude-opus-5.5",
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 128000,
      "maxTokens": 8192,
      "cost": {
        "input": 4,
        "output": 20,
        "cacheRead": 0.2,
        "cacheWrite": 5
      },
      "grades": {
        "power": 10,
        "speed": 4,
        "cost": 8
      },
      "tokenizerFamily": "anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "high",
        "adaptive": true,
        "note": "Always thinks; reasoning cannot be switched off."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "forcedToolChoice": false,
      "releasedAt": "2026-09-22",
      "tagline": "Flagship Claude for long-running agentic work, on your Copilot plan",
      "description": "Claude Opus 5.5 on GitHub Copilot: Anthropic's latest Opus, built for long-running agentic coding and knowledge work, with adaptive thinking always on. Draws your plan's AI credits at $4/$20 per 1M tokens in/out, below the older Opus models' $5/$25.",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "claude-fable-5.1",
      "name": "Claude Fable 5.1",
      "family": "claude-fable-5.1",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 128000,
      "maxTokens": 8192,
      "cost": {
        "input": 10,
        "output": 50,
        "cacheRead": 0.25,
        "cacheWrite": 12.5
      },
      "grades": {
        "power": 9,
        "speed": 2,
        "cost": 9
      },
      "tokenizerFamily": "anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks; its effort setting is not wired on this endpoint yet."
      },
      "forcedToolChoice": false,
      "releasedAt": "2026-09-01",
      "tagline": "Anthropic's top tier, at 2.5x Opus 5.5's rate",
      "description": "Claude Fable 5.1 on GitHub Copilot: Anthropic's most capable model, for substantial long-running coding and research. Anthropic retains its prompts and outputs by default, unlike the other Claude models on Copilot. Draws your plan's AI credits at $10/$50 per 1M tokens in/out, so route it at work that earns it.",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "gpt-5.3-codex",
      "name": "GPT-5.3-Codex",
      "family": "gpt-5.3-codex",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 128000,
      "maxTokens": 8192,
      "cost": {
        "input": 1.75,
        "output": 14,
        "cacheRead": 0.175,
        "cacheWrite": 0
      },
      "grades": {
        "power": 6,
        "speed": 0,
        "cost": 8
      },
      "tokenizerFamily": "openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "medium",
        "default": "high"
      },
      "tagline": "Copilot's base and long-term-support model",
      "description": "GPT-5.3-Codex on GitHub Copilot: OpenAI's agentic coding model, which GitHub made its base and long-term-support model for Business and Enterprise on 18 March 2026, supported for a year from then. Draws your plan's AI credits at $1.75/$14 per 1M tokens in/out.",
      "knowledgeCutoff": "2025-08-31"
    },
    {
      "id": "gpt-6-astra",
      "name": "GPT-6 Astra",
      "family": "gpt-6-astra",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 128000,
      "maxTokens": 8192,
      "cost": {
        "input": 10,
        "output": 50,
        "cacheRead": 1,
        "cacheWrite": 12.5
      },
      "grades": {
        "power": 9,
        "speed": 4,
        "cost": 10
      },
      "tokenizerFamily": "openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "medium",
        "default": "high"
      },
      "releasedAt": "2026-09-03",
      "tagline": "OpenAI's GPT-6 frontier tier, at 5x GPT-6 Sol's rate",
      "description": "GPT-6 Astra on GitHub Copilot: OpenAI's frontier GPT-6 model for the hardest long-horizon coding and agentic work. Draws your plan's AI credits at $10/$50 per 1M tokens in/out, five times GPT-6 Sol, so route it at work that earns it.",
      "knowledgeCutoff": "2026-04-30"
    },
    {
      "id": "gpt-6-sol",
      "name": "GPT-6 Sol",
      "family": "gpt-6-sol",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 128000,
      "maxTokens": 8192,
      "cost": {
        "input": 2,
        "output": 10,
        "cacheRead": 0.2,
        "cacheWrite": 2.5
      },
      "grades": {
        "power": 8,
        "speed": 5,
        "cost": 7
      },
      "tokenizerFamily": "openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "medium",
        "default": "high"
      },
      "releasedAt": "2026-09-22",
      "tagline": "Workhorse GPT-6 for coding, on your Copilot plan",
      "description": "GPT-6 Sol on GitHub Copilot: OpenAI's workhorse GPT-6 for interactive and agentic coding, with careful multistep validation. Draws your plan's AI credits at $2/$10 per 1M tokens in/out, below every GPT-5 generation model on Copilot.",
      "knowledgeCutoff": "2026-04-20"
    },
    {
      "id": "gemini-3.8-flash",
      "name": "Gemini 3.8 Flash",
      "family": "gemini-3.8-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 128000,
      "maxTokens": 8192,
      "cost": {
        "input": 0.75,
        "output": 3.75,
        "cacheRead": 0.075,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 3,
        "cost": 6
      },
      "tokenizerFamily": "google",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "tool-use": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks at Copilot's default; this endpoint's reasoning setting is not wired yet."
      },
      "releasedAt": "2026-09-02",
      "tagline": "Google's newest Flash, on your Copilot plan",
      "description": "Gemini 3.8 Flash on GitHub Copilot: Google's newest Flash generation, for fast answers and long-horizon agents. Draws your plan's AI credits at $0.75/$3.75 per 1M tokens in/out, a promotional rate through 31 December 2026."
    },
    {
      "id": "grok-4.7",
      "name": "Grok 4.7",
      "family": "grok-4.7",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 128000,
      "maxTokens": 8192,
      "cost": {
        "input": 2,
        "output": 6,
        "cacheRead": 0.5,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 4,
        "cost": 7
      },
      "tokenizerFamily": "xai",
      "capabilities": {
        "agentic": "native",
        "tool-use": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Thinks at Copilot's default; this endpoint's reasoning setting is not wired yet."
      },
      "releasedAt": "2026-09-21",
      "tagline": "xAI's frontier Grok, on your Copilot plan",
      "description": "Grok 4.7 on GitHub Copilot: xAI's most capable model for agentic coding and complex multistep work. Draws your plan's AI credits at $2/$6 per 1M tokens in/out, doubling above 200K input tokens.",
      "knowledgeCutoff": "2026-05"
    },
    {
      "id": "kimi-k3",
      "name": "Kimi K3",
      "family": "kimi-k3",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 128000,
      "maxTokens": 8192,
      "cost": {
        "input": 3,
        "output": 15,
        "cacheRead": 0.3,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 8
      },
      "tokenizerFamily": "moonshot",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks; its effort setting is not wired on this endpoint yet."
      },
      "releasedAt": "2026-07-16",
      "tagline": "Moonshot's open flagship, on your Copilot plan",
      "description": "Kimi K3 on GitHub Copilot: Moonshot AI's open-weight flagship for multi-step agent work across large codebases, always thinking. Draws your plan's AI credits at $3/$15 per 1M tokens in/out."
    }
  ],
  "superseded": {
    "claude-opus-5": "claude-opus-5.5",
    "claude-opus-4.8": "claude-opus-5.5",
    "claude-opus-4.7": "claude-opus-5.5",
    "claude-opus-4.6": "claude-opus-5.5",
    "claude-opus-4.5": "claude-opus-5.5",
    "claude-sonnet-4.6": "claude-sonnet-5",
    "claude-sonnet-4.5": "claude-sonnet-5",
    "claude-sonnet-4": "claude-sonnet-5",
    "claude-fable-5": "claude-fable-5.1",
    "gpt-5.6-sol": "gpt-6-sol",
    "gpt-5.6-terra": "gpt-6-sol",
    "gpt-5.5": "gpt-6-sol",
    "gpt-5.4": "gpt-6-sol",
    "gpt-5.2": "gpt-6-sol",
    "gpt-5": "gpt-6-sol",
    "gpt-4.1": "gpt-6-sol",
    "gpt-4o": "gpt-6-sol",
    "o3": "gpt-6-sol",
    "o1": "gpt-6-sol",
    "gpt-5.2-codex": "gpt-5.3-codex",
    "gpt-5.1": "gpt-5.3-codex",
    "gpt-5.1-codex": "gpt-5.3-codex",
    "gpt-5.1-codex-max": "gpt-5.3-codex",
    "gpt-5.1-codex-mini": "gpt-5.3-codex",
    "gpt-5-codex": "gpt-5.3-codex",
    "gpt-5.6-luna": "gpt-6-sol",
    "gpt-5.4-mini": "gpt-6-sol",
    "gpt-5.4-nano": "gpt-6-sol",
    "gpt-5-mini": "gpt-6-sol",
    "o4-mini": "gpt-6-sol",
    "o3-mini": "gpt-6-sol",
    "o1-mini": "gpt-6-sol",
    "gpt-4.1-mini": "gpt-6-sol",
    "gpt-4.1-nano": "gpt-6-sol",
    "gemini-3.7-flash": "gemini-3.8-flash",
    "gemini-3.6-flash": "gemini-3.8-flash",
    "gemini-3.5-flash": "gemini-3.8-flash",
    "gemini-3.1-pro-preview": "gemini-3.8-flash",
    "gemini-3-pro-preview": "gemini-3.8-flash",
    "gemini-3-flash-preview": "gemini-3.8-flash",
    "gemini-2.5-pro": "gemini-3.8-flash",
    "grok-4.6": "grok-4.7",
    "grok-4.5": "grok-4.7",
    "kimi-k2.7-code": "kimi-k3"
  },
  "removed": [],
  "disabled": [
    {
      "id": "gpt-6-luna",
      "name": "GPT-6 Luna",
      "family": "gpt-6-luna",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 128000,
      "maxTokens": 8192,
      "cost": {
        "input": 0.1,
        "output": 0.5,
        "cacheRead": 0.01,
        "cacheWrite": 0.125
      },
      "grades": {
        "power": 6,
        "speed": 6,
        "cost": 3
      },
      "tokenizerFamily": "openai-o200k",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "medium",
        "default": "high"
      },
      "releasedAt": "2026-09-22",
      "tagline": "The cheapest model on Copilot, for quick high-volume work",
      "description": "GPT-6 Luna on GitHub Copilot: OpenAI's most efficient GPT-6, for quick, focused tasks. Draws your plan's AI credits at $0.10/$0.50 per 1M tokens in/out, the lowest rate on Copilot.",
      "knowledgeCutoff": "2026-05-18"
    }
  ]
}
`,
  elevenlabs: `{
  "provider": "elevenlabs",
  "links": {
    "models": "https://elevenlabs.io/docs/overview/models",
    "pricing": "https://elevenlabs.io/pricing/api",
    "deprecations": "https://elevenlabs.io/docs/overview/models#deprecated-models",
    "changelog": "https://elevenlabs.io/docs/changelog",
    "docs": "https://elevenlabs.io/docs/api-reference/introduction",
    "status": "https://status.elevenlabs.io/",
    "keys": "https://elevenlabs.io/app/developers/api-keys",
    "terms": "https://elevenlabs.io/elevenapi-terms",
    "dataUse": "https://elevenlabs.io/docs/help-center/legal/is-my-data-used-to-improve-eleven-labs-ai-models",
    "modelsEndpoint": {
      "url": "https://api.elevenlabs.io/v1/models",
      "auth": "key"
    }
  },
  "models": [],
  "superseded": {},
  "removed": [],
  "disabled": [],
  "speech": {
    "models": [
      {
        "id": "eleven_flash_v2_5",
        "name": "Eleven Flash v2.5",
        "defaultFor": [
          "speech"
        ],
        "price": {
          "perMillionCharacters": 50
        },
        "releasedAt": "2024-12-18",
        "tagline": "Lowest latency, 32 languages"
      },
      {
        "id": "eleven_multilingual_v2",
        "name": "Eleven Multilingual v2",
        "price": {
          "perMillionCharacters": 100
        },
        "releasedAt": "2023-08-22",
        "tagline": "Lifelike quality, 29 languages"
      },
      {
        "id": "eleven_v3",
        "name": "Eleven v3",
        "defaultFor": [
          "narration"
        ],
        "price": {
          "perMillionCharacters": 100
        },
        "releasedAt": "2025-06-03",
        "tagline": "Most expressive, follows audio tags"
      }
    ],
    "superseded": {
      "eleven_turbo_v2_5": "eleven_flash_v2_5",
      "eleven_monolingual_v1": "eleven_multilingual_v2"
    },
    "removed": [],
    "disabled": []
  },
  "transcription": {
    "models": [
      {
        "id": "scribe_v2_realtime",
        "name": "Scribe v2 Realtime",
        "defaultFor": [
          "realtime-transcription"
        ],
        "realtime": true,
        "price": {
          "perHour": 0.39
        },
        "releasedAt": "2025-11-11",
        "tagline": "Live transcription, about 150 ms latency"
      },
      {
        "id": "scribe_v2",
        "name": "Scribe v2",
        "defaultFor": [
          "transcription"
        ],
        "realtime": false,
        "price": {
          "perHour": 0.22
        },
        "releasedAt": "2026-01-09",
        "tagline": "Accurate transcription of files, 90+ languages"
      }
    ],
    "superseded": {
      "scribe_v1": "scribe_v2"
    },
    "removed": [],
    "disabled": []
  }
}
`,
  deepgram: `{
  "provider": "deepgram",
  "links": {
    "models": "https://developers.deepgram.com/docs/models-languages-overview",
    "pricing": "https://deepgram.com/pricing",
    "changelog": "https://developers.deepgram.com/changelog",
    "docs": "https://developers.deepgram.com/reference/deepgram-api-overview",
    "status": "https://status.deepgram.com/",
    "keys": "https://console.deepgram.com/signup?jump=keys",
    "terms": "https://deepgram.com/terms",
    "dataUse": "https://developers.deepgram.com/trust-security/your-data",
    "modelsEndpoint": {
      "url": "https://api.deepgram.com/v1/models",
      "auth": "none"
    }
  },
  "models": [],
  "superseded": {},
  "removed": [],
  "disabled": [],
  "transcription": {
    "models": [
      {
        "id": "nova-3",
        "name": "Nova-3",
        "otherIds": [
          "nova-3-general"
        ],
        "defaultFor": [
          "transcription"
        ],
        "realtime": true,
        "price": {
          "perMinute": 0.0043
        },
        "releasedAt": "2025-02-12",
        "tagline": "Deepgram's most accurate general-purpose speech recognition"
      }
    ],
    "superseded": {},
    "removed": [],
    "disabled": []
  }
}
`,
  groq: `{
  "provider": "groq",
  "links": {
    "models": "https://console.groq.com/docs/models",
    "pricing": "https://console.groq.com/docs/models",
    "deprecations": "https://console.groq.com/docs/deprecations",
    "changelog": "https://console.groq.com/docs/changelog",
    "docs": "https://console.groq.com/docs/api-reference",
    "status": "https://groqstatus.com/",
    "keys": "https://console.groq.com/keys",
    "terms": "https://console.groq.com/docs/legal/services-agreement",
    "dataUse": "https://console.groq.com/docs/your-data",
    "modelsEndpoint": {
      "url": "https://api.groq.com/openai/v1/models",
      "auth": "key"
    }
  },
  "models": [],
  "superseded": {},
  "removed": [],
  "disabled": [],
  "transcription": {
    "models": [
      {
        "id": "whisper-large-v3-turbo",
        "name": "Whisper Large v3 Turbo",
        "defaultFor": [
          "transcription"
        ],
        "realtime": false,
        "price": {
          "perHour": 0.04
        },
        "tagline": "Fast multilingual Whisper on Groq",
        "docs": "https://console.groq.com/docs/model/whisper-large-v3-turbo"
      }
    ],
    "superseded": {},
    "removed": [],
    "disabled": []
  }
}
`,
  voyage: `{
  "provider": "voyage",
  "links": {
    "models": "https://docs.voyageai.com/docs/embeddings",
    "pricing": "https://docs.voyageai.com/docs/pricing",
    "docs": "https://docs.voyageai.com/reference/embeddings-api",
    "status": "https://voyageai-status.statuspage.io/",
    "keys": "https://dashboard.voyageai.com/organization/api-keys",
    "terms": "https://www.voyageai.com/tos",
    "dataUse": "https://docs.voyageai.com/docs/faq"
  },
  "models": [],
  "superseded": {},
  "removed": [],
  "disabled": [],
  "embedding": {
    "models": [
      {
        "id": "voyage-4-large",
        "name": "Voyage 4 Large",
        "defaultFor": [
          "embedding"
        ],
        "input": [
          "text"
        ],
        "dimensions": 1024,
        "maxInputTokens": 32000,
        "price": {
          "textInput": 0.12
        },
        "tagline": "Voyage's best general-purpose retrieval"
      },
      {
        "id": "voyage-4",
        "name": "Voyage 4",
        "input": [
          "text"
        ],
        "dimensions": 1024,
        "maxInputTokens": 32000,
        "price": {
          "textInput": 0.06
        },
        "tagline": "Balanced Voyage retrieval"
      },
      {
        "id": "voyage-4-lite",
        "name": "Voyage 4 Lite",
        "input": [
          "text"
        ],
        "dimensions": 1024,
        "maxInputTokens": 32000,
        "price": {
          "textInput": 0.02
        },
        "tagline": "Low-cost Voyage retrieval"
      },
      {
        "id": "voyage-code-4",
        "name": "Voyage Code 4",
        "input": [
          "text"
        ],
        "dimensions": 1024,
        "maxInputTokens": 32000,
        "price": {
          "textInput": 0.12
        },
        "tagline": "Voyage retrieval for code"
      },
      {
        "id": "voyage-3",
        "name": "Voyage 3",
        "input": [
          "text"
        ],
        "dimensions": 1024,
        "maxInputTokens": 32000,
        "price": {
          "textInput": 0.06
        },
        "tagline": "Earlier Voyage retrieval"
      },
      {
        "id": "voyage-3-lite",
        "name": "Voyage 3 Lite",
        "input": [
          "text"
        ],
        "dimensions": 512,
        "maxInputTokens": 32000,
        "price": {
          "textInput": 0.02
        },
        "tagline": "Earlier low-cost Voyage retrieval"
      },
      {
        "id": "voyage-code-3",
        "name": "Voyage Code 3",
        "input": [
          "text"
        ],
        "dimensions": 1024,
        "maxInputTokens": 32000,
        "price": {
          "textInput": 0.18
        },
        "tagline": "Earlier Voyage retrieval for code"
      }
    ],
    "superseded": {},
    "removed": [],
    "disabled": []
  }
}
`,
  synthetic: `{
  "provider": "synthetic",
  "links": {
    "models": "https://dev.synthetic.new/docs/api/models",
    "pricing": "https://synthetic.new/pricing",
    "docs": "https://dev.synthetic.new/docs/api/overview",
    "status": "https://status.synthetic.new/",
    "keys": "https://dev.synthetic.new/docs/api/getting-started",
    "terms": "https://synthetic.new/policies/terms-of-service",
    "dataUse": "https://synthetic.new/policies/privacy",
    "modelsEndpoint": {
      "url": "https://api.synthetic.new/openai/v1/models",
      "auth": "none"
    }
  },
  "account": {
    "billingNote": "Billed per token at the listed rates, unless the account has a Subscription Pack, which covers every model here for a flat monthly price within its rate limits. Mark the account as on a plan when you connect it if it has a pack.",
    "accountPlan": true
  },
  "billing": {
    "perToken": true,
    "plan": true
  },
  "speedSource": {
    "basis": "borrowed",
    "note": "nothing measures this provider's endpoints; each row takes its model's timing on the maker's own API, or the median across the hosts Artificial Analysis measures for an open model"
  },
  "models": [
    {
      "id": "hf:moonshotai/Kimi-K3",
      "name": "Kimi K3",
      "family": "kimi-k3",
      "recommended": true,
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 524288,
      "maxTokens": 65536,
      "cost": {
        "input": 3,
        "output": 15,
        "cacheRead": 0.45,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 8
      },
      "tokenizerFamily": "synthetic-moonshot",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high",
          "max"
        ],
        "native": "max",
        "default": "max",
        "note": "Always thinks; effort is reasoning_effort low, high or max, and Kimi K3's own default is max."
      },
      "releasedAt": "2026-07-16",
      "tagline": "Moonshot's open-weight flagship, on Synthetic",
      "description": "Kimi K3 on Synthetic: Moonshot AI's open-weight flagship with vision and always-on reasoning, strong on long-horizon coding and agentic work, served with a 512K-token context and 64K output. $3/$15 per 1M tokens, $0.45 cache reads."
    },
    {
      "id": "hf:zai-org/GLM-5.3-Flash",
      "name": "GLM 5.3 Flash",
      "family": "glm-5.3-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 524288,
      "maxTokens": 65536,
      "cost": {
        "input": 0.15,
        "output": 0.5,
        "cacheRead": 0.04,
        "cacheWrite": 0
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 3
      },
      "tokenizerFamily": "synthetic-zai-glm-5.3",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high",
          "max"
        ],
        "native": "max",
        "default": "max",
        "note": "Always thinks; effort is reasoning_effort low, high or max, and GLM-5.3 Flash's own default is max."
      },
      "releasedAt": "2026-08-26",
      "tagline": "Cheap, strong GLM with vision, on Synthetic",
      "description": "GLM-5.3 Flash on Synthetic: Z.ai's efficient GLM with vision and always-on reasoning, strong on coding and agentic work at a low price, served with a 512K-token context and 64K output. $0.15/$0.50 per 1M tokens, $0.04 cache reads."
    },
    {
      "id": "hf:deepseek-ai/DeepSeek-V4.1-Flash",
      "name": "DeepSeek V4.1 Flash",
      "family": "deepseek-v4.1-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 524288,
      "maxTokens": 65536,
      "cost": {
        "input": 0.6,
        "output": 1.2,
        "cacheRead": 0.03,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 4,
        "cost": 5
      },
      "tokenizerFamily": "synthetic-deepseek-v4.1",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high",
          "xhigh",
          "max"
        ],
        "native": "high",
        "default": "high",
        "note": "Thinks by default; effort is reasoning_effort low, high, xhigh or max, and DeepSeek's own default is high."
      },
      "releasedAt": "2026-09-10",
      "tagline": "DeepSeek's fast reasoning model, beta on Synthetic",
      "description": "DeepSeek V4.1 Flash on Synthetic, where it is a beta: DeepSeek's efficient reasoning model with vision, good for coding and agentic work, served with a 512K-token context and 64K output. $0.60/$1.20 per 1M tokens, $0.03 cache reads."
    },
    {
      "id": "hf:Qwen/Qwen3.8-27B",
      "name": "Qwen 3.8 27B",
      "family": "qwen3.8-27b",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 262144,
      "maxTokens": 65536,
      "cost": {
        "input": 0.45,
        "output": 2.2,
        "cacheRead": 0.09,
        "cacheWrite": 0
      },
      "grades": {
        "power": 6,
        "speed": 0,
        "cost": 5
      },
      "tokenizerFamily": "synthetic-qwen3.8",
      "capabilities": {
        "agentic": "limited",
        "tool-use": "limited",
        "reasoning": "limited",
        "chat": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "xhigh"
        ],
        "native": "medium",
        "default": "xhigh",
        "note": "Effort is reasoning_effort low, medium or xhigh. Synthetic documents no default; Easy starts at xhigh."
      },
      "tagline": "Small Qwen for coding and vision, on Synthetic",
      "description": "Qwen 3.8 27B on Synthetic: a small, fast Qwen model with vision, capable at coding, served with a 256K-token context and 64K output. It uses up a Subscription Pack's rate limit more slowly than the large models. $0.45/$2.20 per 1M tokens, $0.09 cache reads."
    },
    {
      "id": "hf:zai-org/GLM-4.7-Flash",
      "name": "GLM 4.7 Flash",
      "family": "glm-4.7-flash",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 196608,
      "maxTokens": 65536,
      "cost": {
        "input": 0.1,
        "output": 0.5,
        "cacheRead": 0.02,
        "cacheWrite": 0
      },
      "grades": {
        "power": 3,
        "speed": 1,
        "cost": 3
      },
      "tokenizerFamily": "synthetic-zai-glm-4.7",
      "capabilities": {
        "agentic": "limited",
        "vision": "unsupported"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "medium",
        "default": "high",
        "note": "Effort is reasoning_effort low, medium or high. Synthetic documents no default; Easy starts at high."
      },
      "tagline": "Small, fast GLM, on Synthetic",
      "description": "GLM-4.7 Flash on Synthetic: the smaller, faster sibling of GLM-4.7, text only, balancing speed and quality, served with a 192K-token context and 64K output. It uses up a Subscription Pack's rate limit more slowly than the large models. $0.10/$0.50 per 1M tokens, $0.02 cache reads."
    },
    {
      "id": "hf:openai/gpt-oss-120b",
      "name": "GPT-OSS 120B",
      "family": "gpt-oss-120b",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 131072,
      "maxTokens": 65536,
      "cost": {
        "input": 0.1,
        "output": 0.1,
        "cacheRead": 0.02,
        "cacheWrite": 0
      },
      "grades": {
        "power": 2,
        "speed": 3,
        "cost": 2
      },
      "tokenizerFamily": "synthetic-openai-oss",
      "capabilities": {
        "agentic": "limited",
        "vision": "unsupported"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "medium",
        "default": "high",
        "note": "Effort is reasoning_effort low, medium or high. Synthetic documents no default; Easy starts at high."
      },
      "tagline": "OpenAI's open-weight reasoning model, on Synthetic",
      "description": "GPT-OSS 120B on Synthetic: OpenAI's largest open-weight model, a text-only reasoning model with good support for agentic tasks, served with a 128K-token context and 64K output. $0.10/$0.10 per 1M tokens, $0.02 cache reads."
    },
    {
      "id": "hf:nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-NVFP4",
      "name": "Nemotron 3 Super 120B",
      "family": "nemotron-3-super-120b",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 262144,
      "maxTokens": 65536,
      "cost": {
        "input": 0.3,
        "output": 1,
        "cacheRead": 0.06,
        "cacheWrite": 0
      },
      "grades": {
        "power": 2,
        "speed": 3,
        "cost": 4
      },
      "tokenizerFamily": "synthetic-nemotron-3",
      "capabilities": {
        "agentic": "limited",
        "vision": "unsupported"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high"
        ],
        "native": "medium",
        "default": "high",
        "note": "Effort is reasoning_effort low, medium or high. Synthetic documents no default; Easy starts at high."
      },
      "releasedAt": "2026-03-11",
      "tagline": "NVIDIA's fast 120B model for coding agents, on Synthetic",
      "description": "Nemotron 3 Super 120B on Synthetic: NVIDIA's 120B mixture-of-experts model with 12B active, fast and good with coding agents, text only, served with a 256K-token context and 64K output. It uses up a Subscription Pack's rate limit more slowly than the large models. $0.30/$1 per 1M tokens, $0.06 cache reads."
    }
  ],
  "superseded": {
    "hf:moonshotai/Kimi-K2-Thinking": "hf:moonshotai/Kimi-K3",
    "hf:moonshotai/Kimi-K2-Instruct-0905": "hf:moonshotai/Kimi-K3",
    "hf:moonshotai/Kimi-K2.5": "hf:moonshotai/Kimi-K3",
    "hf:zai-org/GLM-4.5": "hf:zai-org/GLM-5.3-Flash",
    "hf:zai-org/GLM-4.6": "hf:zai-org/GLM-5.3-Flash",
    "hf:zai-org/GLM-4.7": "hf:zai-org/GLM-5.3-Flash",
    "hf:zai-org/GLM-5": "hf:zai-org/GLM-5.3-Flash",
    "hf:deepseek-ai/DeepSeek-R1-0528": "hf:deepseek-ai/DeepSeek-V4.1-Flash",
    "hf:deepseek-ai/DeepSeek-V3": "hf:deepseek-ai/DeepSeek-V4.1-Flash",
    "hf:deepseek-ai/DeepSeek-V3-0324": "hf:deepseek-ai/DeepSeek-V4.1-Flash",
    "hf:deepseek-ai/DeepSeek-V3.1": "hf:deepseek-ai/DeepSeek-V4.1-Flash",
    "hf:deepseek-ai/DeepSeek-V3.1-Terminus": "hf:deepseek-ai/DeepSeek-V4.1-Flash",
    "hf:deepseek-ai/DeepSeek-V3.2": "hf:deepseek-ai/DeepSeek-V4.1-Flash"
  },
  "removed": [
    {
      "idPattern": "hf:MiniMaxAI/MiniMax-M2\\\\.5|hf:meta-llama/Llama-3\\\\.3-70B-Instruct|hf:meta-llama/Llama-4-Maverick-17B-128E-Instruct-FP8|hf:Qwen/Qwen3-235B-A22B-Instruct-2507|hf:Qwen/Qwen3-235B-A22B-Thinking-2507|hf:Qwen/Qwen3-Coder-480B-A35B-Instruct|hf:Qwen/Qwen3-VL-235B-A22B-Instruct",
      "flags": "i"
    }
  ],
  "disabled": []
}
`,
};

export const BUNDLED_CATALOGUE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA5mXPom3+tcaNAl1cs7I72O5nyj0iYfTgHDSZd4Xqufc=
-----END PUBLIC KEY-----
`;

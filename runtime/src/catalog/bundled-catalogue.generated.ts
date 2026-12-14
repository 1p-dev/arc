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
  "revision": 235,
  "news": null,
  "newsHistory": [
    {
      "revision": 224,
      "text": "## New models\\n\\nNewest first:\\n\\n- **Gemini 4 Neon**, on Google: frontier Gemini 4 reasoning with fast end-to-end task completion, between Gemini 4 Hydrogen and Gemini 4 Carbon.\\n- **Gemini 4 Hydrogen**, on Google: Google's everyday Gemini 4 model for coding and agentic work, and its recommended upgrade from Gemini 3.8 Flash."
    },
    {
      "revision": 223,
      "text": "## GitHub Copilot\\n\\n- **GitHub Copilot can be added on Accounts** with a fine-grained GitHub token that has the Copilot Requests permission.\\n- **Claude Sonnet 5.5** is now on GitHub Copilot and its default, in place of Claude Sonnet 5.\\n- **GPT-4.1** is back on GitHub Copilot: it draws no AI credits, and it is the one model Copilot Free serves to Player One.\\n- GPT-5.3-Codex, GPT-6.1 Terra, GPT-6.2 Astra, GPT-6.2 Sol, Gemini 4 Carbon and Grok 4.7 are no longer served through Copilot's API, so a chat or setting that names one moves to the nearest model that is."
    },
    {
      "revision": 221,
      "text": "## Kimi Code\\n\\n- **Kimi K3.1 Pro** and **Kimi K3.1 Pro HighSpeed** are now on Kimi Code. K3.1 Pro needs a Plus or Moderato plan or higher, and HighSpeed a Pro or Allegretto plan or higher.\\n- **Kimi for Coding**, the Kimi Code default, now runs **Kimi K2.8 Preview** in place of Kimi K2.7 Code."
    },
    {
      "revision": 219,
      "text": "## OpenAI Codex\\n\\nOpenAI Codex now uses **GPT-6.2 Sol** by default, in place of GPT-6 Sol. GPT-6 Sol stays available, and a chat or setting that names it keeps it. OpenAI lists GPT-6.2 for Plus, Pro, Enterprise and Edu but not Business, so on a ChatGPT Business workspace choose GPT-6 Sol."
    },
    {
      "revision": 218,
      "text": "## New models and providers\\n\\n### New models\\n\\nNewest first:\\n\\n- **GPT-6.2 Astra** and **GPT-6.2 Sol**, on OpenAI, OpenAI Codex, OpenCode Zen, OpenRouter, Venice and Vercel AI Gateway.\\n- **Kimi K3.1 Pro** and **Kimi K3.1 Pro HighSpeed**, on the Kimi API: a post-trained Kimi K3, cheaper than K3, with a 1M-token context.\\n- **Gemini Decision 1**, Google's decision model, on Google, OpenRouter and Vercel AI Gateway: it answers typed questions with probabilities and writes no text. Choose it under Admin, Models, Decision Models.\\n- **Jev 1.13, Perplexity Decider 1.2, Microsoft Decision-1 and GPT-6 Luna Decisions**, decision models on OpenRouter: they answer typed questions with probabilities and write no text. Choose one under Admin, Models, Decision Models.\\n- **Gemini 4 Carbon** and **Gemini 4 Argon**, on Google, OpenRouter, Vercel AI Gateway, OpenCode Zen and GitHub Copilot.\\n- **Claude Fable 5.2**, on Anthropic, Anthropic on Vertex, Amazon Bedrock, OpenCode Zen, OpenRouter, Venice and Vercel AI Gateway.\\n- **GPT-6.1 Terra**, on OpenAI, OpenRouter, Venice and Vercel AI Gateway.\\n- **Claude Haiku 5.5**, on Anthropic, Anthropic on Vertex and Amazon Bedrock.\\n- **Gemini Nano Banana 2.1**, an image model, on Google and OpenRouter.\\n- **Sonar** and **Nemotron 3.5 Super**, on Perplexity.\\n- **Claude Sonnet 5.5**, on Anthropic, Anthropic on Vertex, Amazon Bedrock, OpenRouter, Venice and Vercel AI Gateway.\\n- **Eleven v4 and Eleven v4 Turbo**, on ElevenLabs: its most expressive speech models, in 85 languages, with v4 Turbo the low-latency one for spoken replies. Live calls keep Eleven Flash v2.5 for now.\\n- **Claude Opus 5.5**, on Anthropic, Anthropic on Vertex, Amazon Bedrock, GitHub Copilot, OpenCode Zen, OpenRouter, Venice and Vercel AI Gateway.\\n- **GPT-6 Sol and GPT-6 Luna**, on OpenAI, OpenAI Codex, GitHub Copilot, OpenCode Zen, OpenRouter, Venice and Vercel AI Gateway, and Luna on OpenCode Go too.\\n- **MiMo V2.6 Pro and MiMo V2.6 Flash**, on Xiaomi MiMo and OpenCode Go.\\n- **Grok 4.7**, on xAI, GitHub Copilot and OpenRouter.\\n- **Doubao Seed 2.1 Pro, Seed 2.1 Lite and Seed Evolving**, on the Volcengine Coding Plan.\\n- **Qwen3.8 Max and Qwen3.8 Flash**, on Alibaba Model Studio and OpenCode Go.\\n- **Nemotron 3.5 Lightning** and **Nemotron 3 Nano Omni**, on NVIDIA.\\n- **Qwen3.7 Plus and Qwen3.7 Flash**, on Alibaba Model Studio.\\n- **Mistral Medium 3.5 and Mistral Small 4**, on Mistral.\\n- **Venice Uncensored 1.2**, on Venice, and **MiniMax M2.7**, on MiniMax.\\n- For voice and embeddings: **GPT Realtime 2.1** and **GPT Transcribe** on OpenAI, **Grok TTS** and **Grok Voice Transcribe 2.0** on xAI, **Voxtral Mini Transcribe 2** on Mistral, **Gemini Embedding 2** on Google and **Voyage 4** on Voyage.\\n\\n### New providers\\n\\n- **Amazon Bedrock**, at Bedrock's own prices: connect a Bedrock API key under Providers, or keep your server's AWS credentials. Claude Opus 5.5, Sonnet 5.5, Haiku 5.5 and Fable 5.1, GLM 5.3, Kimi K3 and Amazon Nova 2 Lite come through the Global inference profile, and Mistral Large 3 and DeepSeek V3.2 In-Region. What is listed depends on your region: all nine in US East (N. Virginia), US East (Ohio) and US West (Oregon); elsewhere only the Claude models and Kimi K3, with Sonnet 5.5 not in Tokyo or Osaka, where AWS states no price for it, and Kimi K3 only in the regions its AWS model card lists; none in AWS GovCloud or China. Other Bedrock models are no longer listed (see Replaced models for saved choices).\\n- **Perplexity**, at Perplexity's own prices: connect a Perplexity API key under Providers. Kimi K3, GLM 5.3, GLM 5.3 Flash, DeepSeek V4 Pro, Nemotron 3.5 Super and Sonar run on its Agent API. Sonar answers without Perplexity's web search here.\\n- **Brave Search, Exa, Tavily and Firecrawl**, the web search providers, now connect under Providers like any other provider. Web search runs on its provider's connection: Gemini search on Google's, Kimi's on the Kimi API's, Perplexity's on Perplexity's, and OpenRouter has a search of its own, so connecting one of them is all web search needs.\\n- **Player One Provider** transcribes your voice notes, included with Player One and on from the start. It only transcribes voice.\\n- Connect the rest under Admin, Models, Providers, Add provider, More providers: OpenCode Zen and OpenCode Go, Vercel AI Gateway, Venice, Together AI, Chutes, Synthetic, Hugging Face, DeepSeek, Mistral, MiniMax, Xiaomi MiMo, Alibaba Model Studio, the Volcengine Coding Plan, the Qianfan Token Plan and NVIDIA.\\n\\n### Replaced models\\n\\nA saved choice moves to the new model on its own:\\n\\n- GPT-6 Astra moves to GPT-6.2 Astra on OpenAI, OpenCode Zen and Vercel AI Gateway, and GPT-6.1 Sol moves to GPT-6.2 Sol on OpenAI, OpenCode Zen, OpenRouter, Venice and Vercel AI Gateway.\\n- Kimi K2.7 Code and K2.7 Code HighSpeed move to Kimi K3.1 Pro and K3.1 Pro HighSpeed, on the Kimi API: Moonshot no longer offers the K2 series to new accounts and retires it by the end of December.\\n- Claude Fable 5.1 moves to Claude Fable 5.2, on Anthropic on Vertex, Amazon Bedrock, OpenCode Zen and Vercel AI Gateway.\\n- Claude Haiku 4.5 moves to Claude Haiku 5.5, on Anthropic, Anthropic on Vertex and Amazon Bedrock.\\n- On Amazon Bedrock, Global choices of Claude Opus 4.5, 4.6, 4.7, 4.8 and Opus 5 move to Claude Opus 5.5, Sonnet 4, 4.5, 4.6 and Sonnet 5 to Claude Sonnet 5.5, and Fable 5 to Fable 5.1. Any other Bedrock choice the catalogue does not carry is never moved: a regional (\`us.\`, \`eu.\`) or In-Region one would send its data elsewhere on a Global model, and another Global one is a different model. It stays saved and is refused, with the model to choose instead, until you pick one.\\n- Claude Sonnet 5 moves to Claude Sonnet 5.5, except on GitHub Copilot and OpenCode Zen, where Sonnet 5 stays.\\n- Eleven v3 moves to Eleven v4, which now narrates. Voices cloned before Eleven v4 may need retraining in ElevenLabs to sound their best.\\n- Claude Opus 5 and Claude Opus 4.8 move to Claude Opus 5.5.\\n- GPT-5.5 and the GPT-5.6 models move to GPT-6 Sol and GPT-6 Luna, except GPT-5.6 Terra on OpenAI and Vercel AI Gateway, which moves to GPT-6.1 Terra, and GPT-5.5 Pro moves to GPT-6.2 Astra.\\n- Grok 4.6 and Grok 4.5 move to Grok 4.7.\\n- Gemini 3.7, 3.6 and 3.5 Flash move to Gemini 3.8 Flash.\\n- GLM 5.2 and GLM 5.1 move to GLM 5.3, and DeepSeek V4 Flash to DeepSeek V4.1 Flash.\\n- GPT Image 1 moves to GPT Image 2.\\n- GPT-4o mini Transcribe, GPT-4o Transcribe and Whisper move to GPT Transcribe, on OpenAI.\\n\\n### Starting effort\\n\\nA chat now starts a model at its middle effort level, not its highest: medium where the model offers low, medium and high, and high where it goes up to xhigh or max. Gemini 4 Carbon and Argon start at medium too. A level you chose in a chat, or set for a model, stays.\\n\\n### New model pages\\n\\nUnder Admin, Models: **Voice Models**, **Embedding Models** and **Decision Models**, a **Vision** tab in Image Models, and a **Web Search** tab in Agent Models."
    }
  ],
  "providers": [
    {
      "id": "player-one-voice",
      "sha256": "a95f251a8c1e4d00eec412fba04c25f0a9e3bd1c77aa12ee87314238f6a6f158",
      "url": "player-one-voice.a95f251a8c1e4d00.json"
    },
    {
      "id": "anthropic",
      "sha256": "ed0c014c6421424af186d55066dc50057512cd923afeacd1cc168ace56c95fb4",
      "url": "anthropic.ed0c014c6421424a.json"
    },
    {
      "id": "openai",
      "sha256": "10cdd9f210872a5cc9fca6a09365ace2cba9512f761f42333498453347405fa6",
      "url": "openai.10cdd9f210872a5c.json"
    },
    {
      "id": "openai-codex",
      "sha256": "e64f92f5cf89cb21b3dfe323bda749d7a7b6bedfd2fb1bdcd4bf2414980dbc30",
      "url": "openai-codex.e64f92f5cf89cb21.json"
    },
    {
      "id": "xai",
      "sha256": "aaa81b1c54b7ef0fd99149be08c478384e576b516fc13bb212ce20fc0234ae33",
      "url": "xai.aaa81b1c54b7ef0f.json"
    },
    {
      "id": "google",
      "sha256": "5235bbb5066444dd0f98e3247734d8e25b84e431e5b00de14ede4f8fcf47897f",
      "url": "google.5235bbb5066444dd.json"
    },
    {
      "id": "cloud-ollama",
      "sha256": "6988a03156d414b0b168919ccc6f522d504c86afb99b4e02fc21801e31643eaf",
      "url": "cloud-ollama.6988a03156d414b0.json"
    },
    {
      "id": "zai",
      "sha256": "615320c4958e06d20aa33bdaa9b1195e42a917a7a118336d3137c23a3780dd8a",
      "url": "zai.615320c4958e06d2.json"
    },
    {
      "id": "moonshot",
      "sha256": "f3ef4d726b1c74b97653ecceba04c39403796c7bfd102e61895b86561b643292",
      "url": "moonshot.f3ef4d726b1c74b9.json"
    },
    {
      "id": "kimi",
      "sha256": "0d181b69c97f6bc87a99282104cab5e8a13a1f79f2afab6b2ae7d19b491faa41",
      "url": "kimi.0d181b69c97f6bc8.json"
    },
    {
      "id": "fal",
      "sha256": "49e5920b517e92e9649ce6608e8effb3e14d483eebbf651191688dc5b50815a8",
      "url": "fal.49e5920b517e92e9.json"
    },
    {
      "id": "typesafe",
      "sha256": "d3bdca6810abdfe11e78ff0b11623c68ded19c68b1ee9277ab4fd1c89654b2fa",
      "url": "typesafe.d3bdca6810abdfe1.json"
    },
    {
      "id": "venice",
      "sha256": "a019fc9ffa074c80bacb7cbbbf93f19d94ed05683d23a7e8687b91023e78532d",
      "url": "venice.a019fc9ffa074c80.json"
    },
    {
      "id": "xiaomi",
      "sha256": "c8526f6b82925b35b116d04dfb341ff761e756b60a4d6ccf9d8c88cd5cada92d",
      "url": "xiaomi.c8526f6b82925b35.json"
    },
    {
      "id": "xiaomi-token-plan",
      "sha256": "0d8164804a46baa9b857619211d233cdfe7775809ab717382ff777cfb428192a",
      "url": "xiaomi-token-plan.0d8164804a46baa9.json"
    },
    {
      "id": "together",
      "sha256": "01ede3c10e2f16d21e82962efe2b56d31901f56d0f08dda1583ab5a20f8799b2",
      "url": "together.01ede3c10e2f16d2.json"
    },
    {
      "id": "chutes",
      "sha256": "eb50247661a2f2a80772d32262e0a624565d356601f2d20895f886fba26e1212",
      "url": "chutes.eb50247661a2f2a8.json"
    },
    {
      "id": "mistral",
      "sha256": "6ef922e72ba68e37683ac3c13bf762d6df7258f3be4c2f8639ee44f54f3527f1",
      "url": "mistral.6ef922e72ba68e37.json"
    },
    {
      "id": "deepseek",
      "sha256": "4b5560c1c039f8cdc1c27b72458719eb97d39adf413771a3c47207198e4cb936",
      "url": "deepseek.4b5560c1c039f8cd.json"
    },
    {
      "id": "modelstudio",
      "sha256": "de803da8ed4b581415df59a037d2d74943c5476f6b8a8f56e7062dee189e7e32",
      "url": "modelstudio.de803da8ed4b5814.json"
    },
    {
      "id": "modelstudio-api",
      "sha256": "c17c70c57ca01ff7f56cdfdbe73d591fb918ef00f3fe0601ca05e4f7a7580753",
      "url": "modelstudio-api.c17c70c57ca01ff7.json"
    },
    {
      "id": "nvidia",
      "sha256": "ec54885b00b84362281146b5e0ec8d2d3bd6ecbbfd84719464a056e2ffb28af0",
      "url": "nvidia.ec54885b00b84362.json"
    },
    {
      "id": "openrouter",
      "sha256": "bc73c30e16f2b7e671ad99241dc37ea61d9695359627ca0d34a4e09fb6b9d612",
      "url": "openrouter.bc73c30e16f2b7e6.json"
    },
    {
      "id": "anthropic-vertex",
      "sha256": "fac17e1a095c760f08cf53c904439eb03fa7c5b1511a48ed08e152201407b4a7",
      "url": "anthropic-vertex.fac17e1a095c760f.json"
    },
    {
      "id": "volcengine-plan",
      "sha256": "904b6f14e857694db9240515e2a2d81dbe876c03e39e1977576549a364c9193c",
      "url": "volcengine-plan.904b6f14e857694d.json"
    },
    {
      "id": "vercel-ai-gateway",
      "sha256": "0536e65b945a485fac06a560048545839400149ce755f4e2157115e94055755e",
      "url": "vercel-ai-gateway.0536e65b945a485f.json"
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
      "sha256": "16ff2e59ee5c30e27e0acd94357d8ea3b60fa48ad6bf508dfb0828b5cf6c6a3d",
      "url": "qianfan-token-plan.16ff2e59ee5c30e2.json"
    },
    {
      "id": "opencode",
      "sha256": "d50910d517f5762146dfa3e01f417a98fad54c02b95139a23cc29e13b3859903",
      "url": "opencode.d50910d517f57621.json"
    },
    {
      "id": "opencode-go",
      "sha256": "237eaf2f7059b1922a7d750013941488b9bb9782e51e74f17fc4952de402da57",
      "url": "opencode-go.237eaf2f7059b192.json"
    },
    {
      "id": "huggingface",
      "sha256": "bf7edf52380ea6fe16a73136bc3f75da755fd4e9ca0a71803afac8e1ff5aac1e",
      "url": "huggingface.bf7edf52380ea6fe.json"
    },
    {
      "id": "github-copilot",
      "sha256": "8a87b90e670db7b95f8e5e619fe2d8f82537c1b283ed127657fa1539b929ee74",
      "url": "github-copilot.8a87b90e670db7b9.json"
    },
    {
      "id": "amazon-bedrock",
      "sha256": "30345f9addf714a66571e91e03b92344e07a6bc6533fcf4297c8be9f9698d421",
      "url": "amazon-bedrock.30345f9addf714a6.json"
    },
    {
      "id": "elevenlabs",
      "sha256": "a8139273fcb3b43e6a4743a078357c66b01d7180c12a1ddc7c89ab154fba78d3",
      "url": "elevenlabs.a8139273fcb3b43e.json"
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
      "sha256": "c91652108d716a9e7bf844763c57d071b3d2dc1ed965d07544677bea61cac172",
      "url": "synthetic.c91652108d716a9e.json"
    },
    {
      "id": "perplexity",
      "sha256": "afaa30d320c52081bb4ad942ca8ed85cdaf618ef246a1bb2756776bcfccc5d93",
      "url": "perplexity.afaa30d320c52081.json"
    },
    {
      "id": "player-one-provider",
      "sha256": "e46770e5d61f48a09eb25cbea2748903a2c871c76a7d8cea69dad0f34bf36228",
      "url": "player-one-provider.e46770e5d61f48a0.json"
    },
    {
      "id": "brave",
      "sha256": "88e3e8636670485da56cec490b353c9eb8608d5e408afd692c81f2247781d8e3",
      "url": "brave.88e3e8636670485d.json"
    },
    {
      "id": "exa",
      "sha256": "1ed86bb6f43a46e80acd46655f892c1c78891f8893ee092ea35dd6bb6dd0687c",
      "url": "exa.1ed86bb6f43a46e8.json"
    },
    {
      "id": "tavily",
      "sha256": "e896ee9ce36d9b82fbcfe890158ce48574314a0cde16835045dc76cce94eb951",
      "url": "tavily.e896ee9ce36d9b82.json"
    },
    {
      "id": "firecrawl",
      "sha256": "ad29449922b71ebfaf6010a36de39c9048675b60bcdba2137373646463b8c769",
      "url": "firecrawl.ad29449922b71ebf.json"
    },
    {
      "id": "google-antigravity",
      "sha256": "fb07775ac613e0755a9446d3b3d3b11116e2b59a510c95f357350ec78d8357ea",
      "url": "google-antigravity.fb07775ac613e075.json"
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
    "amazon-nova-2-lite": {
      "name": "Amazon Nova 2 Lite"
    },
    "claude-opus-5.5": {
      "name": "Claude Opus 5.5",
      "grades": {
        "overall": 10,
        "reasoning": 9,
        "coding": 10
      },
      "evidence": "independent",
      "reference": "anthropic/claude-opus-5-5"
    },
    "claude-opus-4.6": {
      "name": "Claude Opus 4.6",
      "grades": {
        "overall": 7,
        "reasoning": 6,
        "coding": 7,
        "agent": 7
      },
      "evidence": "independent",
      "reference": "anthropic/claude-opus-4-6"
    },
    "claude-fable-5.1": {
      "name": "Claude Fable 5.1",
      "grades": {
        "overall": 9,
        "reasoning": 9,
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
    "claude-fable-5.2": {
      "name": "Claude Fable 5.2",
      "grades": {
        "overall": 10,
        "reasoning": 10
      },
      "evidence": "independent",
      "reference": "anthropic/claude-fable-5-2"
    },
    "claude-sonnet-5.5": {
      "name": "Claude Sonnet 5.5",
      "grades": {
        "reasoning": 9
      },
      "evidence": "maker-reported",
      "reference": "anthropic/claude-sonnet-5-5"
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
      "listPrice": {
        "input": 2,
        "output": 10,
        "cacheRead": 0.2
      }
    },
    "claude-haiku-5.5": {
      "name": "Claude Haiku 5.5",
      "grades": {
        "reasoning": 8
      },
      "evidence": "maker-reported",
      "reference": "anthropic/claude-haiku-5-5"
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
    "deepseek-v3.2": {
      "name": "DeepSeek V3.2"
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
    "gpt-4.1": {
      "name": "GPT-4.1"
    },
    "gpt-5.3": {
      "name": "GPT-5.3",
      "reference": "openai/gpt-5.3"
    },
    "gpt-6-astra": {
      "name": "GPT-6 Astra",
      "grades": {
        "overall": 9,
        "reasoning": 9,
        "coding": 8
      },
      "evidence": "independent",
      "listPrice": {
        "input": 10,
        "output": 50,
        "cacheRead": 1
      }
    },
    "gpt-6-sol": {
      "name": "GPT-6 Sol",
      "reference": "openai/gpt-6-sol"
    },
    "gpt-6-luna": {
      "name": "GPT-6 Luna",
      "reference": "openai/gpt-6-luna"
    },
    "gpt-6.1-sol": {
      "name": "GPT-6.1 Sol",
      "listPrice": {
        "input": 2,
        "output": 10,
        "cacheRead": 0.1
      }
    },
    "gpt-6.1-terra": {
      "name": "GPT-6.1 Terra",
      "reference": "openai/gpt-6.1-terra"
    },
    "gpt-6.2-astra": {
      "name": "GPT-6.2 Astra",
      "reference": "openai/gpt-6.2-astra"
    },
    "gpt-6.2-sol": {
      "name": "GPT-6.2 Sol",
      "reference": "openai/gpt-6.2-sol"
    },
    "gpt-6.3-astra": {
      "name": "GPT-6.3 Astra",
      "reference": "openai/gpt-6.3-astra"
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
    "gemini-4-argon": {
      "name": "Gemini 4 Argon",
      "grades": {
        "overall": 9,
        "reasoning": 9,
        "coding": 8
      },
      "evidence": "independent",
      "reference": "google/gemini-4-argon"
    },
    "gemini-4-carbon": {
      "name": "Gemini 4 Carbon",
      "grades": {
        "overall": 10,
        "reasoning": 10
      },
      "evidence": "independent",
      "reference": "google/gemini-4-carbon"
    },
    "gemini-4-hydrogen": {
      "name": "Gemini 4 Hydrogen",
      "reference": "google/gemini-4-hydrogen"
    },
    "gemini-4-neon": {
      "name": "Gemini 4 Neon",
      "reference": "google/gemini-4-neon"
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
      "listPrice": {
        "input": 0.95,
        "output": 4,
        "cacheRead": 0.19
      }
    },
    "kimi-k2.8-preview": {
      "name": "Kimi K2.8 Preview"
    },
    "kimi-k3.1-pro": {
      "name": "Kimi K3.1 Pro",
      "reference": "moonshot/kimi-k3.1-pro"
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
    "nemotron-3.5-super-120b": {
      "name": "Nemotron 3.5 Super"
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
    "sonar": {
      "name": "Sonar",
      "reference": "perplexity/perplexity/sonar"
    },
    "venice-uncensored-1.2": {
      "name": "Venice Uncensored 1.2",
      "reference": "venice/venice-uncensored-1-2"
    }
  }
}
`;

export const BUNDLED_CATALOGUE_PROVIDER_BYTES: Readonly<Record<string, string>> = {
  "player-one-voice": `{
  "provider": "player-one-voice",
  "included": true,
  "links": {
    "docs": "https://console.groq.com/docs/speech-to-text",
    "status": "https://groqstatus.com/",
    "terms": "https://console.groq.com/docs/legal/services-agreement",
    "dataUse": "https://console.groq.com/docs/your-data"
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
          "perHour": 0
        },
        "tagline": "Transcription included with Player One",
        "docs": "https://console.groq.com/docs/model/whisper-large-v3-turbo"
      }
    ],
    "superseded": {},
    "removed": [],
    "disabled": []
  }
}
`,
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
    "plan": "oauth",
    "agentUseDefault": "on",
    "arcUseWarning": "Anthropic's terms don't permit third-party apps to route requests through Pro or Max plan credentials or to intermediate Claude.ai sign-ins. Running Claude Code itself on your own plan is allowed.",
    "arcUseWarningLinks": {
      "label": "Anthropic's terms",
      "urls": [
        "https://code.claude.com/docs/en/legal-and-compliance",
        "https://www.anthropic.com/legal/consumer-terms"
      ]
    },
    "arcUseWarningAppliesTo": "subscription",
    "termsCheckedAt": "2026-12",
    "training": {
      "subscription": {
        "trains": "if_on",
        "setting": "claude.ai › Settings › Privacy › Help Improve our AI models",
        "steps": [
          "Open claude.ai and select your name from the settings menu.",
          "Select Settings, then Privacy (or go to https://claude.ai/settings/data-privacy-controls).",
          "Under Help Improve our AI models, toggle the setting off.",
          "Avoid thumbs up/down feedback on sensitive chats: feedback stores the conversation for up to 5 years and may be used for training."
        ],
        "link": "https://privacy.claude.com/en/articles/12109829-how-do-i-change-my-model-improvement-privacy-settings"
      },
      "apiKey": {
        "trains": "no",
        "link": "https://privacy.claude.com/en/articles/7996868-is-my-data-used-for-model-training"
      }
    }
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
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
      "params": {
        "cache_control": {
          "type": "ephemeral",
          "ttl": "1h"
        }
      },
      "systemRoleMessages": true,
      "forcedToolChoice": false,
      "releasedAt": "2026-09-22",
      "tagline": "Claude Opus for long-running agentic coding and knowledge work",
      "description": "Claude Opus 5.5 (22 Sep 2026): Anthropic's latest Opus, built for long-running agentic coding and knowledge work. Anthropic reports it performs at Fable 5.1's level on most work, ahead of it on agentic coding, knowledge work and computer use, and about 40% cheaper to run than Opus 5 on typical workloads. Sharper reading of charts, diagrams and screenshots. 1M-token context, 128K output, adaptive thinking always on. $4/$20 per 1M tokens with $0.20 cache reads.",
      "docs": "https://platform.claude.com/docs/en/models/opus-5-5/overview",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "claude-fable-5-2",
      "name": "Claude Fable 5.2",
      "family": "claude-fable-5.2",
      "minRuntimeVersion": "4.0.24",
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
        "input": 8,
        "output": 40,
        "cacheRead": 0.2,
        "cacheWrite": 16
      },
      "grades": {
        "power": 10,
        "speed": 3,
        "speedBasis": "estimate",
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
        "note": "Always thinks; reasoning cannot be switched off. Anthropic's own default effort is high. Fast mode needs an API key and bills at twice the standard price."
      },
      "fast": {
        "kind": "speed"
      },
      "compat": {
        "supportsDeferredToolUniverse": true,
        "anthropicAdaptiveThinking": true
      },
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
      "refusedToolTypes": [
        "computer_20251124",
        "computer_20250124"
      ],
      "thinkingBinding": "prefix",
      "params": {
        "cache_control": {
          "type": "ephemeral",
          "ttl": "1h"
        }
      },
      "systemRoleMessages": true,
      "forcedToolChoice": false,
      "releasedAt": "2026-11-09",
      "tagline": "Top-tier Claude for demanding reasoning and long-horizon agentic work",
      "description": "Claude Fable 5.2 (9 Nov 2026): the Mythos-class tier above Opus, which Anthropic reports is a step above Opus 5.5 in almost all the capabilities it evaluated. Built for demanding reasoning and long-horizon agentic work: agent sessions that run for hours, multistep research, and analysis carried through to a finished document, spreadsheet or deck. It succeeds Fable 5.1 at a lower price, $8/$40 per 1M tokens with $0.20 cache reads (from $10/$50 and $0.25), and Anthropic reports it generates output up to 30% faster. 1M-token context, 128K output, adaptive thinking always on. Twice Opus 5.5's input/output price, and Anthropic's advice is to start with Opus for most workloads, so route it at work that earns it. It is not available under zero data retention unless Anthropic has authorised it.",
      "docs": "https://platform.claude.com/docs/en/models/fable-5-2/overview",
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
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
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
      "description": "Claude Fable 5.1 (1 Sep 2026): Anthropic's previous Fable model, in the Mythos-class tier above Opus. It extends Fable 5 at the same $10/$50 per 1M token pricing but cuts cache reads by 75% to $0.25, roughly 25% cheaper for typical workloads and up to about 45% cheaper for highly agentic, long-context loops. Stronger long-horizon agentic coding, multistep research and document, spreadsheet and slide work. 1M-token context, 128K output, adaptive thinking always on. 2.5x Opus 5.5's input/output price, and Anthropic reports Opus 5.5 matches it on most work, so route it at work that earns it.",
      "docs": "https://platform.claude.com/docs/en/models/fable-5-1/overview",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "claude-sonnet-5-5",
      "name": "Claude Sonnet 5.5",
      "family": "claude-sonnet-5.5",
      "alias": "sonnet",
      "harnessNames": {
        "claude": "sonnet",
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
        "cacheRead": 0.1,
        "cacheWrite": 4
      },
      "grades": {
        "power": 7,
        "speed": 6,
        "speedBasis": "estimate",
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
        "note": "Thinks by default; Anthropic's own default effort is high."
      },
      "compat": {
        "supportsDeferredToolUniverse": true,
        "anthropicAdaptiveThinking": true
      },
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
      "params": {
        "cache_control": {
          "type": "ephemeral",
          "ttl": "1h"
        }
      },
      "systemRoleMessages": true,
      "forcedToolChoice": false,
      "releasedAt": "2026-09-28",
      "tagline": "Fast Claude for everyday coding, documents and agent work",
      "description": "Claude Sonnet 5.5 (28 Sep 2026): Anthropic's successor to Sonnet 5, strongest at well-scoped everyday work: building features, fixing bugs and making polished documents, slides and spreadsheets. Anthropic reports it runs over 30% faster than Sonnet 5 and costs up to 30% less per task. Adaptive thinking on by default, a 1M-token context and 128K output. $2/$10 per 1M tokens with $0.10 cache reads (half Sonnet 5's $0.20 since 7 Oct 2026).",
      "docs": "https://platform.claude.com/docs/en/models/sonnet-5-5/overview",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "claude-haiku-5-5",
      "name": "Claude Haiku 5.5",
      "family": "claude-haiku-5.5",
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
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 0.1,
        "output": 0.5,
        "cacheRead": 0.01,
        "cacheWrite": 0.2
      },
      "grades": {
        "power": 4,
        "speed": 6,
        "speedBasis": "estimate",
        "cost": 3
      },
      "tokenizerFamily": "anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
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
          "high",
          "xhigh",
          "max",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "high",
        "adaptive": true,
        "note": "Thinks by default; Anthropic's own default effort is medium. Thinking off runs at high effort at most."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "thinkingOff": {
        "type": "disabled",
        "maxEffort": "high"
      },
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
      "refusedToolTypes": [
        "computer_20250124"
      ],
      "thinkingBinding": "prefix",
      "params": {
        "cache_control": {
          "type": "ephemeral",
          "ttl": "1h"
        }
      },
      "releasedAt": "2026-10-07",
      "tagline": "Fastest, cheapest Claude, for high-volume and subagent work",
      "description": "Claude Haiku 5.5 (7 Oct 2026): Anthropic's cheapest, fastest and most capable small model, built for high-volume, latency-sensitive work such as classification, routing, extraction, summaries, compaction and subagent tasks. Adaptive thinking with effort, a 1M-token context and 128K output. $0.10/$0.50 per 1M tokens with $0.01 cache reads for prompts up to 100K tokens; a prompt over 100K tokens bills five times that, $0.50/$2.50. Sonnet 5.5 and Opus 5.5 remain the better choice for complex agentic coding.",
      "docs": "https://platform.claude.com/docs/en/models/haiku-5-5/overview",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "claude-opus-4-6",
      "name": "Claude Opus 4.6",
      "family": "claude-opus-4.6",
      "manualOnly": true,
      "minRuntimeVersion": "4.0.45",
      "otherIds": [
        "opus-4.6"
      ],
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
        "input": 5,
        "output": 25,
        "cacheRead": 0.5,
        "cacheWrite": 10
      },
      "grades": {
        "power": 6,
        "speed": 3,
        "speedBasis": "estimate",
        "cost": 9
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
        "adaptive": true,
        "note": "Thinking is off by default; adaptive thinking supports low, medium, high (default) and max effort."
      },
      "compat": {
        "supportsDeferredToolUniverse": true,
        "anthropicAdaptiveThinking": true
      },
      "thinkingOff": {
        "type": "disabled"
      },
      "params": {
        "cache_control": {
          "type": "ephemeral",
          "ttl": "1h"
        }
      },
      "releasedAt": "2026-02-05",
      "tagline": "Legacy Claude Opus 4.6 (pre-4.7 tokenizer) for explicit selection",
      "description": "Claude Opus 4.6 (5 Feb 2026): Anthropic's legacy 4.6-generation Opus model with a 1M-token context, 128K output, vision, PDF input and adaptive thinking (off by default, effort up to max). Uses the pre-4.7 tokenizer. $5/$25 per 1M tokens with $0.50 cache reads and $10 one-hour cache writes.",
      "docs": "https://platform.claude.com/docs/en/models/opus-4-6/overview",
      "knowledgeCutoff": "2025-05"
    }
  ],
  "superseded": {
    "claude-opus-4": "claude-opus-5-5",
    "claude-opus-4-1": "claude-opus-5-5",
    "claude-opus-4-5": "claude-opus-5-5",
    "claude-opus-4-7": "claude-opus-5-5",
    "claude-opus-4-8": "claude-opus-5-5",
    "claude-opus-5": "claude-opus-5-5",
    "claude-sonnet-5": "claude-sonnet-5-5",
    "claude-sonnet-4": "claude-sonnet-5-5",
    "claude-sonnet-4-5": "claude-sonnet-5-5",
    "claude-sonnet-4-6": "claude-sonnet-5-5",
    "claude-fable-5": "claude-fable-5-1",
    "opus-4": "claude-opus-5-5",
    "opus-4.5": "claude-opus-5-5",
    "sonnet-4.0": "claude-sonnet-5-5",
    "sonnet-4.1": "claude-sonnet-5-5",
    "sonnet-4.5": "claude-sonnet-5-5",
    "sonnet-4.6": "claude-sonnet-5-5",
    "claude-sonnet-4-0": "claude-sonnet-5-5",
    "claude-sonnet-4-1": "claude-sonnet-5-5",
    "claude-haiku-4-5-20251001": "claude-haiku-5-5",
    "claude-haiku-4-5": "claude-haiku-5-5",
    "haiku-3.5": "claude-haiku-5-5",
    "claude-haiku-3-5": "claude-haiku-5-5"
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
  "account": {
    "billingNote": "Billed per token at OpenAI API rates.",
    "termsCheckedAt": "2026-12",
    "training": {
      "apiKey": {
        "trains": "no",
        "link": "https://developers.openai.com/api/docs/guides/your-data"
      }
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
  "judgementApi": "openai-decisions",
  "models": [
    {
      "id": "gpt-6.2-astra",
      "name": "GPT-6.2 Astra",
      "family": "gpt-6.2-astra",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 8,
        "output": 40,
        "cacheRead": 0.4,
        "cacheWrite": 10
      },
      "grades": {
        "power": 9,
        "speed": 4,
        "speedBasis": "estimate",
        "cost": 9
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
        "supportsExplicitPromptCacheMode": true,
        "supportsStrictMode": true
      },
      "releasedAt": "2026-11-17",
      "tagline": "OpenAI's previous GPT-6.2 frontier tier, at 4x GPT-6.2 Sol's price",
      "description": "GPT-6.2 Astra (17 Nov 2026): OpenAI's previous GPT-6.2 frontier model for the hardest reasoning, coding, professional and scientific work, cheaper than GPT-6 Astra. 1.05M-token context (922k of it input), 128k-token output cap and reasoning effort from low through max that cannot be switched off. $8/$40 per 1M tokens, double input and 1.5 times output above 272K prompt tokens. At four times GPT-6.2 Sol's price, route it at work that earns it.",
      "docs": "https://developers.openai.com/api/docs/models/gpt-6.2-astra",
      "knowledgeCutoff": "2026-05-18"
    },
    {
      "id": "gpt-6.3-astra",
      "name": "GPT-6.3 Astra",
      "family": "gpt-6.3-astra",
      "manualOnly": true,
      "minRuntimeVersion": "4.0.45",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 8,
        "output": 40,
        "cacheRead": 0.4,
        "cacheWrite": 10
      },
      "grades": {
        "power": 10,
        "speed": 4,
        "speedBasis": "estimate",
        "cost": 9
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
        "supportsToolSearch": true,
        "supportsExplicitPromptCacheMode": true,
        "supportsStrictMode": true
      },
      "releasedAt": "2026-12-11",
      "tagline": "OpenAI's GPT-6.3 flagship frontier tier, at 4x GPT-6.2 Sol's price",
      "description": "GPT-6.3 Astra (11 Dec 2026): OpenAI's flagship frontier model for complex coding, visual design, research and professional work, with direct audio input and video understanding in the Responses API and 25% faster API serving than GPT-6.2 Astra. 1.05M-token context (922k of it input), 128k-token output cap and reasoning effort from low through max that cannot be switched off. $8/$40 per 1M tokens ($0.40 cached, $10 30-minute cache write), double input and cache and 1.5 times output above 272K prompt tokens; supports Fast mode (2x) and no Ultrafast mode. At four times GPT-6.2 Sol's price, route it at work that earns it.",
      "docs": "https://developers.openai.com/api/docs/models/gpt-6.3-astra",
      "knowledgeCutoff": "2026-05-18"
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
        "supportsExplicitPromptCacheMode": true,
        "supportsStrictMode": true
      },
      "releasedAt": "2026-09-22",
      "tagline": "The GPT-6 Sol that can switch thinking off",
      "description": "GPT-6 Sol (22 Sep 2026): built for complex coding and agentic workflows, bringing much of GPT-6 Astra's strengths into a faster, cheaper model. OpenAI reports about half as many mistakes as GPT-5.6 Sol, with stronger factual reliability and clearer communication. 1.05M-token context (922k of it input), 128k-token output cap and reasoning effort from none through max. $2/$10 per 1M tokens.",
      "docs": "https://developers.openai.com/api/docs/models/gpt-6-sol",
      "knowledgeCutoff": "2026-04-20"
    },
    {
      "id": "gpt-6-luna",
      "name": "GPT-6 Luna",
      "family": "gpt-6-luna",
      "alias": "gpt-mini",
      "defaultFor": [
        "image-description"
      ],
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
        "coding": "native",
        "judgement": "limited"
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
        "supportsExplicitPromptCacheMode": true,
        "supportsStrictMode": true
      },
      "releasedAt": "2026-09-22",
      "tagline": "OpenAI's most efficient model for high-volume work",
      "description": "GPT-6 Luna (22 Sep 2026): OpenAI's most efficient model for focused, high-volume tasks such as summarisation, extraction and focused coding, built on GPT-6 Astra's advances. 1.05M-token context (922k of it input), 128k-token output cap and reasoning effort from none through max. $0.10/$0.50 per 1M tokens. It also works as a decision model through OpenAI's Decisions API, when no TypeSafe key is connected or when chosen under Admin, Models, Decision Models.",
      "docs": "https://developers.openai.com/api/docs/models/gpt-6-luna",
      "knowledgeCutoff": "2026-05-18"
    },
    {
      "id": "gpt-6.1-terra",
      "name": "GPT-6.1 Terra",
      "family": "gpt-6.1-terra",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 1,
        "output": 5,
        "cacheRead": 0.05,
        "cacheWrite": 1.25
      },
      "grades": {
        "power": 7,
        "speed": 5,
        "speedBasis": "estimate",
        "cost": 6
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
        "supportsExplicitPromptCacheMode": true,
        "supportsStrictMode": true
      },
      "releasedAt": "2026-10-26",
      "tagline": "OpenAI's fast GPT-6.1 for visual reasoning and computer use",
      "description": "GPT-6.1 Terra (26 Oct 2026): a fast, efficient model for visual reasoning, precise computer use and clear, natural writing. 1.05M-token context (922k of it input), 128k-token output cap and reasoning effort from none through max. $1/$5 per 1M tokens, double input and 1.5 times output above 272K prompt tokens.",
      "docs": "https://developers.openai.com/api/docs/models/gpt-6.1-terra",
      "knowledgeCutoff": "2026-06-01"
    },
    {
      "id": "gpt-6.2-sol",
      "name": "GPT-6.2 Sol",
      "family": "gpt-6.2-sol",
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
        "cacheRead": 0.1,
        "cacheWrite": 2.5
      },
      "grades": {
        "power": 8,
        "speed": 5,
        "speedBasis": "estimate",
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
        "supportsExplicitPromptCacheMode": true,
        "supportsStrictMode": true
      },
      "releasedAt": "2026-11-17",
      "tagline": "OpenAI's go-to GPT-6.2 for coding and everyday work",
      "description": "GPT-6.2 Sol (17 Nov 2026): OpenAI's go-to model for everyday work, from complex coding to agents at scale, nearly matching GPT-6.2 Astra on real coding changes at a quarter of its price. 1.05M-token context (922k of it input), 128k-token output cap and reasoning effort from low through max; unlike GPT-6 Sol it cannot be switched to none. $2/$10 per 1M tokens, double input and 1.5 times output above 272K prompt tokens.",
      "docs": "https://developers.openai.com/api/docs/models/gpt-6.2-sol",
      "knowledgeCutoff": "2026-06-01"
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
    "gpt-5.4-mini": "gpt-6-luna",
    "gpt-5.4-nano": "gpt-6-luna",
    "gpt-5.4-pro": "gpt-6.2-astra",
    "gpt-5.5": "gpt-6-sol",
    "gpt-5.5-pro": "gpt-6.2-astra",
    "gpt-6-astra": "gpt-6.2-astra",
    "gpt-6.1-sol": "gpt-6.2-sol",
    "gpt-image-1": "gpt-image-2",
    "gpt-5.6-sol": "gpt-6-sol",
    "gpt-5.6-terra": "gpt-6.1-terra",
    "gpt-5.6-luna": "gpt-6-luna"
  },
  "removed": [],
  "disabled": [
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
        "id": "gpt-transcribe",
        "name": "GPT Transcribe",
        "defaultFor": [
          "transcription",
          "realtime-transcription"
        ],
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
      "gpt-4o-mini-transcribe": "gpt-transcribe",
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
    "plan": "always",
    "agentUseDefault": "on",
    "termsCheckedAt": "2026-12",
    "training": {
      "subscription": {
        "trains": "if_on",
        "setting": "chatgpt.com › Settings › Data controls › Improve the model for everyone",
        "steps": [
          "Open chatgpt.com and open your profile menu.",
          "Select Settings, then Data controls.",
          "Turn off Improve the model for everyone (or select Do not train on my content at https://privacy.openai.com/). One choice covers both ChatGPT and Codex.",
          "Avoid thumbs up/down feedback on sensitive chats: feedback conversations may still be used for model training on individual plans."
        ],
        "link": "https://help.openai.com/en/articles/5722486-how-your-data-is-used-to-improve-model-performance"
      }
    }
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
        "supportsToolSearch": true,
        "supportsStrictMode": true
      },
      "releasedAt": "2026-09-03",
      "tagline": "The first GPT-6 Astra, on the ChatGPT subscription",
      "description": "GPT-6 Astra (3 Sep 2026) on the ChatGPT subscription surface: OpenAI's first GPT-6 model, a generational step above the GPT-5.6 tiers for the hardest reasoning, coding and agentic work. Plan-gated: confirmed for Pro, Business and Enterprise plans, and OpenAI's own pages disagree on Plus. The rollout is phased over days, so an eligible account may not see it immediately. Reasoning effort from low through max, plus a Fast tier. Plan-billed, so no per-token price.",
      "docs": "https://developers.openai.com/api/docs/models/gpt-6-astra",
      "knowledgeCutoff": "2026-04-30"
    },
    {
      "id": "gpt-6-sol",
      "name": "GPT-6 Sol",
      "family": "gpt-6-sol",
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
        "supportsToolSearch": true,
        "supportsStrictMode": true
      },
      "releasedAt": "2026-09-22",
      "tagline": "An earlier Sol, for plans without GPT-6.2",
      "description": "GPT-6 Sol (22 Sep 2026) on the ChatGPT subscription surface: an earlier Sol, kept for plans without GPT-6.2, such as ChatGPT Business, which OpenAI does not list for GPT-6.2. Built for complex coding and agentic workflows, with stronger factual reliability and clearer communication than GPT-5.6 Sol. On Plus, Pro, Business, Enterprise and Edu plans in ChatGPT Work and Codex, rolling out, and Enterprise administrators must enable it. Reasoning effort from low through max, plus a Fast tier. Plan-billed, so no per-token price.",
      "docs": "https://developers.openai.com/api/docs/models/gpt-6-sol",
      "knowledgeCutoff": "2026-04-20"
    },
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
        "supportsToolSearch": true,
        "supportsStrictMode": true
      },
      "releasedAt": "2026-09-22",
      "tagline": "Most efficient GPT-6 for focused, high-volume work",
      "description": "GPT-6 Luna (22 Sep 2026) on the ChatGPT subscription surface: OpenAI's most efficient model for focused, high-volume tasks, including summarisation, extraction and focused coding. On Plus, Pro, Business, Enterprise and Edu plans in ChatGPT Work and Codex, and in the desktop app for Free and Go. Reasoning effort from low through max, plus a Fast tier. Plan-billed, so no per-token price.",
      "docs": "https://developers.openai.com/api/docs/models/gpt-6-luna",
      "knowledgeCutoff": "2026-05-18"
    },
    {
      "id": "gpt-6.2-astra",
      "name": "GPT-6.2 Astra",
      "family": "gpt-6.2-astra",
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
        "speedBasis": "estimate",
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
        "supportsToolSearch": true,
        "supportsStrictMode": true
      },
      "releasedAt": "2026-11-17",
      "tagline": "Previous GPT-6.2 frontier tier on the ChatGPT subscription",
      "description": "GPT-6.2 Astra (17 Nov 2026) on the ChatGPT subscription surface: OpenAI's previous GPT-6.2 frontier model for the hardest reasoning, coding, professional and scientific work. On Plus, Pro, Enterprise and Edu plans in ChatGPT Work and Codex. Reasoning effort from low through max, plus a Fast tier. Plan-billed, so no per-token price; it draws on the plan fastest.",
      "docs": "https://developers.openai.com/api/docs/models/gpt-6.2-astra",
      "knowledgeCutoff": "2026-05-18"
    },
    {
      "id": "gpt-6.3-astra",
      "name": "GPT-6.3 Astra",
      "family": "gpt-6.3-astra",
      "manualOnly": true,
      "minRuntimeVersion": "4.0.45",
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
        "power": 10,
        "speed": 4,
        "speedBasis": "estimate",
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
        "supportsToolSearch": true,
        "supportsStrictMode": true
      },
      "releasedAt": "2026-12-11",
      "tagline": "OpenAI's GPT-6.3 flagship tier on the ChatGPT subscription",
      "description": "GPT-6.3 Astra (11 Dec 2026) on the ChatGPT subscription surface: OpenAI's flagship frontier model for complex coding, visual design, research and professional work, with direct audio and video understanding. Rolling out on Plus, Pro, Business, Edu and Enterprise plans in ChatGPT and Codex, with 3x GPT-6.2 Astra's usage limits on Plus, Pro and Business. Reasoning effort from low through max, plus a Fast tier. Plan-billed, so no per-token price; it draws on the plan faster than Sol.",
      "docs": "https://developers.openai.com/api/docs/models/gpt-6.3-astra",
      "knowledgeCutoff": "2026-05-18"
    },
    {
      "id": "gpt-6.2-sol",
      "name": "GPT-6.2 Sol",
      "family": "gpt-6.2-sol",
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
        "speedBasis": "estimate",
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
        "supportsToolSearch": true,
        "supportsStrictMode": true
      },
      "releasedAt": "2026-11-17",
      "tagline": "OpenAI's go-to GPT-6.2 for coding and everyday work",
      "description": "GPT-6.2 Sol (17 Nov 2026) on the ChatGPT subscription surface: OpenAI's go-to model for everyday coding, writing and multistep work, nearly matching GPT-6.2 Astra on real coding changes, and it completes more tasks on the same plan than GPT-6.1 Sol. On Plus, Pro, Enterprise and Edu plans in ChatGPT Work and Codex. Reasoning effort from low through max, plus a Fast tier. Plan-billed, so no per-token price.",
      "docs": "https://developers.openai.com/api/docs/models/gpt-6.2-sol",
      "knowledgeCutoff": "2026-06-01"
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
    "gpt-5.4-mini": "gpt-6-luna",
    "gpt-5.5": "gpt-6-sol",
    "gpt-5.6-sol": "gpt-6-sol",
    "gpt-5.6-terra": "gpt-6-sol",
    "gpt-5.6-luna": "gpt-6-luna"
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
  "disabled": []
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
    "plan": "oauth",
    "agentUseDefault": "on",
    "arcUseWarning": "xAI's (SpaceXSI) Acceptable Use Policy forbids unauthorized automated or non-human access to Grok.",
    "arcUseWarningLinks": {
      "label": "xAI's terms",
      "urls": [
        "https://spacexsi.com/legal/acceptable-use-policy",
        "https://spacexsi.com/legal/terms-of-service"
      ]
    },
    "arcUseWarningAppliesTo": "subscription",
    "termsCheckedAt": "2026-12",
    "training": {
      "subscription": {
        "trains": "if_on",
        "setting": "grok.com › Settings › Data › Improve the Model",
        "steps": [
          "Open https://grok.com and sign in.",
          "Go to Settings, then Data.",
          "Turn off Improve the Model (on the Grok mobile app: Settings › Data Controls › Improve the model).",
          "If you access Grok through X, also turn off Grok data sharing in X's privacy settings."
        ],
        "link": "https://spacexsi.com/legal/faq"
      },
      "apiKey": {
        "trains": "no",
        "link": "https://docs.grok.com/developers/faq/security"
      }
    }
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
  "removed": [
    {
      "idPattern": "grok-imagine-image-quality",
      "flags": "i"
    }
  ],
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
    "models": "https://aistudio.google.com/docs/models",
    "pricing": "https://aistudio.google.com/docs/pricing",
    "deprecations": "https://aistudio.google.com/docs/deprecations",
    "changelog": "https://aistudio.google.com/docs/changelog",
    "docs": "https://aistudio.google.com/api-reference",
    "status": "https://aistudio.google.com/status",
    "keys": "https://aistudio.google.com/apikey",
    "terms": "https://aistudio.google.com/docs/terms",
    "dataUse": "https://aistudio.google.com/docs/terms#data-use-unpaid",
    "modelsEndpoint": {
      "url": "https://generativelanguage.googleapis.com/v1beta/models",
      "auth": "key"
    }
  },
  "account": {
    "billingNote": "Billed per token on Paid Services (active Google Cloud Billing account), or free under Unpaid Services quota.",
    "termsCheckedAt": "2026-12",
    "training": {
      "apiKey": {
        "trains": "if_on",
        "setting": "Google AI Studio › API keys › Cloud Billing (Paid Services)",
        "steps": [
          "Open https://aistudio.google.com/apikey and find the Google Cloud project for your API key.",
          "Link an active Google Cloud Billing account to that project so requests run under Paid Services terms (Google does not train on Paid Services prompts or responses).",
          "Note: accounts in the EEA, Switzerland and the UK receive Paid Services data-use terms even on unpaid quota."
        ],
        "link": "https://aistudio.google.com/docs/terms#data-use-paid"
      }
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
  "judgementApi": "google-decisions",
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
        "default": "medium"
      },
      "releasedAt": "2026-09-02",
      "tagline": "Google's newest Flash generation, tuned for long-horizon agents",
      "description": "Gemini 3.8 Flash (GA 2 Sep 2026): Google's newest Flash generation, tuned for long-horizon coding and autonomous agents. 1M-token context, 64K output, thinking, function calling and text, image, audio, video and PDF input. Standard $1.50/$7.50 per 1M in/out (introductory $0.75/$3.75 through 31 Dec 2026). Computer Use (preview). Thinking runs low, medium or high; there is no minimal tier.",
      "docs": "https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash"
    },
    {
      "id": "gemini-4-carbon",
      "name": "Gemini 4 Carbon",
      "family": "gemini-4-carbon",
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
        "input": 4,
        "output": 20,
        "cacheRead": 0.2,
        "cacheWrite": 0
      },
      "grades": {
        "power": 10,
        "speed": 2,
        "speedBasis": "estimate",
        "cost": 8
      },
      "tokenizerFamily": "google-gemini-4",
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
        "default": "medium",
        "note": "Google documents thinking levels low, medium and high only (default medium); there is no minimal or off level."
      },
      "releasedAt": "2026-11-10",
      "knowledgeCutoff": "2026-03",
      "tagline": "Google's strongest reasoning model, for sustained agentic coding",
      "description": "Gemini 4 Carbon (GA 10 Nov 2026): Google's strongest reasoning model, for sustained agentic coding, multimodal knowledge work, scientific reasoning and cybersecurity defence. It spends more thinking tokens per turn than Gemini 4 Argon to explore and verify its work, so it is the slower, token-hungrier of the two. 1M-token window shared by input, thinking and output, 64K output per response, thinking low, medium or high, function calling, Computer Use, code execution, Google Search and Maps grounding, and text, image, audio, video and PDF input. Caching is implicit only. Standard $4/$20 per 1M in/out, $0.20 cached input (introductory $2/$10 and $0.10 through 30 Nov 2026).",
      "docs": "https://aistudio.google.com/docs/models/gemini-4-carbon"
    },
    {
      "id": "gemini-4-argon",
      "name": "Gemini 4 Argon",
      "family": "gemini-4-argon",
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
        "input": 4,
        "output": 20,
        "cacheRead": 0.2,
        "cacheWrite": 0
      },
      "grades": {
        "power": 9,
        "speed": 3,
        "speedBasis": "estimate",
        "cost": 8
      },
      "tokenizerFamily": "google-gemini-4",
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
        "default": "medium",
        "note": "Google documents thinking levels low, medium and high only (default medium); there is no minimal or off level."
      },
      "releasedAt": "2026-10-13",
      "knowledgeCutoff": "2026-03",
      "tagline": "Efficient Gemini 4 frontier reasoning, faster than Carbon",
      "description": "Gemini 4 Argon (GA 13 Oct 2026): Google's efficient Gemini 4 frontier reasoning model, for complex coding, agentic, maths and science work, with faster responses and fewer thinking tokens per turn than Gemini 4 Carbon at the same price. 1M-token window shared by input, thinking and output, 64K output per response, thinking low, medium or high, function calling, Computer Use, code execution, Google Search and Maps grounding, and text, image, audio, video and PDF input. Caching is implicit only. Standard $4/$20 per 1M in/out, $0.20 cached input (introductory $2/$10 and $0.10 through 30 Nov 2026).",
      "docs": "https://aistudio.google.com/docs/models/gemini-4-argon"
    },
    {
      "id": "gemini-4-neon",
      "name": "Gemini 4 Neon",
      "family": "gemini-4-neon",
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
        "input": 3,
        "output": 15,
        "cacheRead": 0.15,
        "cacheWrite": 0
      },
      "grades": {
        "power": 10,
        "speed": 3,
        "speedBasis": "estimate",
        "cost": 8
      },
      "tokenizerFamily": "google-gemini-4",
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
        "native": "high",
        "default": "high",
        "note": "Google documents thinking levels low, medium, high (default) and xhigh; xhigh is not offered here yet. There is no minimal or off level."
      },
      "releasedAt": "2026-11-18",
      "knowledgeCutoff": "2026-03",
      "tagline": "Frontier Gemini 4 reasoning with fast end-to-end task completion",
      "description": "Gemini 4 Neon (GA 18 Nov 2026): Google's frontier-level Gemini 4 model for complex software engineering, knowledge work and science, adapted from Gemini 4 Carbon, with leaner token use and faster end-to-end task completion. It sits between Gemini 4 Hydrogen and Gemini 4 Carbon. 1M-token window shared by input, thinking and output, 64K output per response, thinking low, medium or high (default high; Google's xhigh is not offered here yet), function calling, Computer Use, code execution, Google Search and Maps grounding, and text, image, audio, video and PDF input. Caching is implicit only. Paid tier only: $3/$15 per 1M in/out, $0.15 cached input.",
      "docs": "https://aistudio.google.com/docs/models/gemini-4-neon"
    },
    {
      "id": "gemini-4-hydrogen",
      "name": "Gemini 4 Hydrogen",
      "family": "gemini-4-hydrogen",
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
        "cacheRead": 0.075,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 4,
        "speedBasis": "estimate",
        "cost": 7
      },
      "tokenizerFamily": "google-gemini-4",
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
        "native": "high",
        "default": "high",
        "note": "Google documents thinking levels low, medium, high (default) and xhigh; xhigh is not offered here yet. There is no minimal or off level."
      },
      "releasedAt": "2026-11-12",
      "knowledgeCutoff": "2026-03",
      "tagline": "Google's everyday Gemini 4 model for fast coding and agentic work",
      "description": "Gemini 4 Hydrogen (GA 12 Nov 2026): Google's default general-purpose Gemini 4 model, for everyday coding, tool-using agents, multimodal document work and parallel subagents, adapted from Gemini 4 Carbon, and Google's recommended upgrade from Gemini 3.8 Flash. 1M-token window shared by input, thinking and output, 64K output per response, thinking low, medium or high (default high; Google's xhigh is not offered here yet), function calling, Computer Use, code execution, Google Search and Maps grounding, and text, image, audio, video and PDF input. Caching is implicit only. $1.50/$7.50 per 1M in/out, $0.075 cached input; also on the free tier.",
      "docs": "https://aistudio.google.com/docs/models/gemini-4-hydrogen"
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
        "default": "medium",
        "adaptive": true,
        "note": "Thinking cannot be disabled; high is dynamic."
      },
      "releasedAt": "2026-02-19",
      "tagline": "The previous Pro generation, natively multimodal",
      "description": "Gemini 3.1 Pro (preview, 19 Feb 2026): the previous Pro generation, now below Gemini 4 Carbon and Argon and the cheaper tier at $2.50/$15 per 1M in/out against their $4/$20. A 1M-token context and native multimodal reasoning over text, audio, images, video, PDFs and whole code repositories. 77.1% on ARC-AGI-2 (more than double Gemini 3 Pro), stronger agentic and coding behaviour, and a new MEDIUM thinking level.",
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
        "default": "medium",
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
        "default": "medium",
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
        "default": "medium",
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
        "default": "medium"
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
      "id": "gemini-nano-banana-2.1",
      "name": "Gemini Nano Banana 2.1",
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
          "minimal",
          "medium",
          "high"
        ],
        "native": "medium",
        "default": "medium"
      },
      "releasedAt": "2026-10-06",
      "tagline": "Higher-quality image generation and editing at Flash speed",
      "description": "Gemini Nano Banana 2.1 (GA 6 Oct 2026): the update to Nano Banana 2, for fast image generation and conversational editing with better visual quality, prompt adherence, multi-turn character consistency and text rendering, at 1K, 2K and 4K, up to 14 reference images and grounding with Google Web and Image Search. Google names it the replacement for Nano Banana 2. An image-generation specialist: it does not chat or drive agent loops.",
      "docs": "https://aistudio.google.com/docs/models/gemini-nano-banana-2.1"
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
    },
    {
      "id": "gemini-decision-1",
      "name": "Gemini Decision 1",
      "reasoning": false,
      "input": [
        "text",
        "image",
        "document"
      ],
      "minRuntimeVersion": "4.0.25",
      "contextWindow": 262144,
      "cost": {
        "input": 0.1,
        "output": 0,
        "cacheRead": 0.1,
        "cacheWrite": 0
      },
      "tokenizerFamily": "google-decision",
      "capabilities": {
        "agentic": "limited",
        "judgement": "limited",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "judgementFallbackRank": 2,
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2026-11-11",
      "tagline": "Google's decision model: typed answers with probabilities",
      "description": "Gemini Decision 1 (released 11 Nov 2026) on the Gemini API's Decisions API: answers yes/no, pick-one and rubric-score questions about its input with calibrated probabilities, writes no text and calls no tools. 262K-token context shared by the input and all questions, up to 1,000 questions in one request, and text, image, audio, video and PDF input. $0.10 per 1M input tokens, output free. The free tier costs nothing, but Google then uses what is sent to improve its products. It judges after the other decision providers when a Google API key is connected, or when chosen under Admin, Models, Decision Models.",
      "docs": "https://aistudio.google.com/docs/models/gemini-decision-1"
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
        "default": "high"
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
        "default": "high"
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
        "default": "high",
        "note": "Always thinks; effort maps to reasoning_effort low/high/max (Z.ai's default is max)."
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
        "default": "high",
        "note": "Always thinks; effort maps to reasoning_effort low/high/max (Z.ai's default is max)."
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
  "account": {
    "billingNote": "Billed per token on Kimi Open Platform (pay-as-you-go balance).",
    "termsCheckedAt": "2026-12",
    "training": {
      "apiKey": {
        "trains": "yes",
        "setting": "Separate written or enterprise agreement with Moonshot AI",
        "steps": [
          "No self-service opt-out toggle is offered for pay-as-you-go Kimi Open Platform API keys.",
          "Contact Moonshot AI (governance@moonshot.ai) to request an enterprise arrangement or separate written agreement restricting model training on Customer Content."
        ],
        "link": "https://platform.kimi.ai/docs/agreement/modeluse"
      }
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
        "cacheWrite": 3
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
        "default": "high",
        "note": "Always thinks; effort is reasoning_effort low/high/max."
      },
      "releasedAt": "2026-07-16",
      "tagline": "Moonshot's previous 2.8T flagship: 1M context, always thinking",
      "description": "Kimi K3 (16 Jul 2026): Moonshot AI's previous-generation flagship, before K3.1 Pro: a 2.8T-parameter MoE (Kimi Delta Attention, 16-of-896 active experts) with a 1M-token context, native vision and always-on thinking, built for long-horizon coding and end-to-end knowledge work. Vision input takes base64 or uploaded files only (no public URLs). Output defaults to 131k tokens and can be raised to 1M.",
      "docs": "https://platform.kimi.ai/docs/guide/kimi-k3-quickstart"
    },
    {
      "id": "kimi-k3.1-pro",
      "name": "Kimi K3.1 Pro",
      "family": "kimi-k3.1-pro",
      "defaultFor": [
        "image-description"
      ],
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 2,
        "output": 10,
        "cacheRead": 0.2,
        "cacheWrite": 2
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 7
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
        "default": "high",
        "note": "Always thinks; effort is reasoning_effort low/high/max."
      },
      "releasedAt": "2026-10-23",
      "tagline": "K3 post-trained: Moonshot's most capable, for less",
      "description": "Kimi K3.1 Pro (Oct 2026): a post-trained Kimi K3, Moonshot AI's most capable open-weight model, with a 1M-token context, always-on thinking at low, high or max effort, tool calling and strict JSON schema output. It reads images, and video uploaded as a file. Output defaults to 131k tokens and can be raised to 1M. Cheaper than K3 at $2/$10 per 1M tokens.",
      "docs": "https://platform.kimi.ai/docs/guide/kimi-k3-1-pro-quickstart"
    },
    {
      "id": "kimi-k3.1-pro-highspeed",
      "name": "Kimi K3.1 Pro HighSpeed",
      "family": "kimi-k3.1-pro",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 4,
        "output": 20,
        "cacheRead": 0.2,
        "cacheWrite": 4
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 8
      },
      "tokenizerFamily": "moonshot",
      "capabilities": {
        "agentic": "native"
      },
      "effort": {
        "levels": [
          "low",
          "high",
          "max"
        ],
        "native": "max",
        "default": "high",
        "note": "Always thinks; effort is reasoning_effort low/high/max."
      },
      "releasedAt": "2026-10-23",
      "tagline": "K3.1 Pro served 2-3x faster at twice the price",
      "description": "Kimi K3.1 Pro HighSpeed: the same intelligence as K3.1 Pro on a faster serving tier, about 2 to 3 times the speed, at double the per-token price. Pick it when wall-clock latency matters more than cost.",
      "docs": "https://platform.kimi.ai/docs/guide/kimi-k3-1-pro-quickstart"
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
    "kimi-thinking-preview": "kimi-k3",
    "kimi-k2.7-code": "kimi-k3.1-pro",
    "kimi-k2.7-code-highspeed": "kimi-k3.1-pro-highspeed",
    "kimi-k2.6": "kimi-k3.1-pro"
  },
  "removed": [],
  "disabled": [],
  "search": {
    "models": [
      {
        "id": "search_pro",
        "name": "Kimi Web Search Pro",
        "defaultFor": [
          "search"
        ],
        "price": {
          "perThousandRequests": 3
        },
        "tagline": "Results with the page passages most relevant to the query",
        "docs": "https://platform.kimi.ai/docs/guide/use-web-search"
      },
      {
        "id": "search",
        "name": "Kimi Web Search Basic",
        "price": {
          "perThousandRequests": 2
        },
        "tagline": "Title, URL, site, date and a snippet for each result",
        "docs": "https://platform.kimi.ai/docs/guide/use-web-search"
      }
    ],
    "superseded": {},
    "removed": [],
    "disabled": []
  }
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
    "plan": "always",
    "agentUseDefault": "off",
    "agentUseNote": "Kimi's plan is for your own interactive use. If your agents hand it work, Kimi may limit or close access on this account.",
    "termsCheckedAt": "2026-12",
    "training": {
      "subscription": {
        "trains": "if_on",
        "setting": "Email opt-out (membership@moonshot.ai)",
        "steps": [
          "Email membership@moonshot.ai (or the Data Protection Officer at governance@moonshot.ai) from your Kimi account email address.",
          "Request to opt out of allowing your Content to be used to train Kimi's models (applies prospectively).",
          "When submitting feedback in Kimi Code, do not attach session content."
        ],
        "link": "https://www.kimi.ai/user/agreement/modelUse?version=v2"
      }
    }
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
      "family": "kimi-k2.8-preview",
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
        "speedBasis": "estimate",
        "cost": 0
      },
      "tokenizerFamily": "kimi",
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
        "native": "max",
        "default": "high",
        "note": "Thinks at low, high or max effort (Kimi's own default is max); off answers without thinking."
      },
      "releasedAt": "2026-09-11",
      "tagline": "Kimi K2.8 Preview on the coding subscription, the default",
      "description": "Kimi for Coding: Kimi K2.8 Preview on the Kimi Code subscription, close to K3 in performance with more efficient thinking, and good at code completion and routine development. Plan-billed, with vision and thinking at low, high or max effort, or off. The default Kimi Code model, on every plan with coding quota.",
      "docs": "https://www.kimi.com/code/docs/en/kimi-code/models.html"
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
      "tagline": "Kimi K3, the previous flagship, with the full 1M context",
      "description": "Kimi K3 on the Kimi Code subscription: the previous-generation 2.8T flagship, before K3.1 Pro, with vision and configurable thinking (low/high/max, default high). On Plus or Moderato plans and higher; the full 1M-token context needs Pro or Allegretto or higher (256k below that), and it draws roughly twice the quota of k3-256k.",
      "docs": "https://www.kimi.com/code/docs/en/kimi-code/models.html"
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
      "description": "Kimi K3 on the Kimi Code subscription capped at a 256k-token context: the same K3 within 256k at roughly half the quota of the full 1M row, with image input (no video). On Plus or Moderato plans and higher.",
      "docs": "https://www.kimi.com/code/docs/en/kimi-code/models.html"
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
      "description": "Kimi for Coding HighSpeed: Kimi K2.7 Code, the model before K2.8 Preview, on Kimi Code's fast serving tier, at about six times the speed and three times the quota. On Pro or Allegretto plans and higher.",
      "docs": "https://www.kimi.com/code/docs/en/kimi-code/models.html"
    },
    {
      "id": "k3.1-pro",
      "name": "Kimi K3.1 Pro (subscription)",
      "family": "kimi-k3.1-pro",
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
        "power": 8,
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
      "releasedAt": "2026-10-23",
      "tagline": "Kimi's latest flagship, K3.1 Pro, on the coding subscription",
      "description": "Kimi K3.1 Pro on the Kimi Code subscription: Kimi's latest flagship, a post-trained K3 of 3T-class parameters, with vision, a 1M-token context and thinking that is always on, at low, high or max effort (default high). On Plus or Moderato plans and higher; the full 1M-token context needs Pro or Allegretto or higher (256k below that).",
      "docs": "https://www.kimi.com/code/docs/en/kimi-code/models.html"
    },
    {
      "id": "k3.1-pro-highspeed",
      "name": "Kimi K3.1 Pro HighSpeed (subscription)",
      "family": "kimi-k3.1-pro",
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
        "power": 8,
        "speed": 0,
        "cost": 0
      },
      "tokenizerFamily": "kimi",
      "capabilities": {
        "agentic": "native"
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
      "releasedAt": "2026-10-23",
      "tagline": "K3.1 Pro 2 to 3 times faster, at twice the quota",
      "description": "Kimi K3.1 Pro HighSpeed on the Kimi Code subscription: the same K3.1 Pro on a faster serving tier, about 2 to 3 times the speed at twice the quota, with a 1M-token context and thinking that is always on. On Pro or Allegretto plans and higher.",
      "docs": "https://www.kimi.com/code/docs/en/kimi-code/models.html"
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
  "judgementApi": "typesafe-decisions",
  "models": [
    {
      "id": "jev-1.13.0",
      "name": "Jev 1.13",
      "reasoning": false,
      "input": [
        "text"
      ],
      "contextWindow": 64000,
      "judgementLimits": {
        "maxQuestionInputTokens": 32000,
        "maxRequestInputTokens": 64000
      },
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
      "tagline": "Typed decisions with probabilities",
      "description": "Jev 1.13 from TypeSafe answers narrow typed questions about a piece of text -- pick one option, rate against a rubric, or yes/no -- and returns probabilities in a fraction of a second. A decision specialist: it writes no text, calls no tools, and cannot chat or drive agent loops. Anyone can sign up for a key in the TypeSafe console."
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
      "tagline": "Moonshot's previous 1M-context flagship, run privately by Venice",
      "description": "Kimi K3 on Venice: Moonshot AI's previous open-weight 1M-context flagship with vision and always-on reasoning, strong on long-horizon coding and agentic work. Private: Venice runs it on its own inference and does not log it. $3.75/$18.75 per 1M tokens, $0.375 cache reads.",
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
        "default": "medium",
        "note": "Always thinks; effort is reasoning_effort low, medium or high."
      },
      "forcedToolChoice": false,
      "releasedAt": "2026-09-22",
      "tagline": "Anthropic's Opus, for long-running agentic coding, through Venice",
      "description": "Claude Opus 5.5 on Venice: Anthropic's Opus for long-running agentic coding and knowledge work, with a 1M-token context, 128K output and vision. Anonymized: Venice proxies it to Anthropic with identifying metadata stripped. $4/$20 per 1M tokens, $0.20 cache reads, $5 cache writes.",
      "docs": "https://venice.ai/models/claude-opus-5-5",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "claude-fable-5-2",
      "name": "Claude Fable 5.2",
      "family": "claude-fable-5.2",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 8,
        "output": 40,
        "cacheRead": 0.2,
        "cacheWrite": 10
      },
      "grades": {
        "power": 10,
        "speed": 3,
        "speedBasis": "estimate",
        "cost": 9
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
        "native": "high",
        "default": "medium",
        "note": "Always thinks; effort is reasoning_effort low, medium or high."
      },
      "forcedToolChoice": false,
      "releasedAt": "2026-11-09",
      "tagline": "Top-tier Claude for demanding reasoning and long-horizon agentic work, through Venice",
      "description": "Claude Fable 5.2 on Venice: the Mythos-class tier above Opus, which Anthropic reports is a step above Opus 5.5 in almost all the capabilities it evaluated, built for demanding reasoning and long-horizon agentic work, with a 1M-token context, 128K output and vision. Anonymized: Venice proxies it to Anthropic with identifying metadata stripped. At twice Opus 5.5's price, route it at work that earns it. $8/$40 per 1M tokens, $0.20 cache reads, $10 cache writes.",
      "docs": "https://venice.ai/models/claude-fable-5-2",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "claude-sonnet-5-5",
      "name": "Claude Sonnet 5.5",
      "family": "claude-sonnet-5.5",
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
        "cacheRead": 0.1,
        "cacheWrite": 2.5
      },
      "grades": {
        "power": 7,
        "speed": 5,
        "speedBasis": "estimate",
        "cost": 7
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
        "default": "medium",
        "note": "Always thinks; effort is reasoning_effort low, medium or high."
      },
      "forcedToolChoice": false,
      "releasedAt": "2026-09-28",
      "tagline": "Fast Claude for everyday coding and agent work, through Venice",
      "description": "Claude Sonnet 5.5 on Venice: Anthropic's successor to Sonnet 5, strongest at well-scoped everyday coding and document work and over 30% faster than Sonnet 5, with a 1M-token context, 128K output and vision. Anonymized: Venice proxies it to Anthropic with identifying metadata stripped. $2/$10 per 1M tokens, $0.10 cache reads, $2.50 cache writes.",
      "docs": "https://venice.ai/models/claude-sonnet-5-5",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "claude-opus-4-6",
      "name": "Claude Opus 4.6",
      "family": "claude-opus-4.6",
      "manualOnly": true,
      "minRuntimeVersion": "4.0.45",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 5,
        "output": 25,
        "cacheRead": 0.5,
        "cacheWrite": 6.25
      },
      "grades": {
        "power": 6,
        "speed": 3,
        "speedBasis": "estimate",
        "cost": 9
      },
      "tokenizerFamily": "venice-anthropic-pre-4.7",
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
        "default": "medium",
        "note": "Effort is reasoning_effort low, medium or high on Venice (default medium)."
      },
      "releasedAt": "2026-02-05",
      "tagline": "Legacy Claude Opus 4.6 (pre-4.7 tokenizer) through Venice",
      "description": "Claude Opus 4.6 on Venice: Anthropic's legacy 4.6-generation Opus model with a 1M-token context, 128K output and vision. Uses the pre-4.7 tokenizer. Anonymized: Venice proxies it to Anthropic with identifying metadata stripped. $5/$25 per 1M tokens, $0.50 cache reads, $6.25 cache writes.",
      "docs": "https://venice.ai/models/claude-opus-4-6",
      "knowledgeCutoff": "2025-05"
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
        "default": "medium",
        "note": "Effort is reasoning_effort low, medium or high."
      },
      "releasedAt": "2026-09-22",
      "tagline": "OpenAI's GPT-6 coding and agent model, through Venice",
      "description": "GPT-6 Sol on Venice: OpenAI's GPT-6 model for complex coding and agentic work, with a 1.05M-token context (922K input, 128K output) and vision. Anonymized: Venice proxies it to OpenAI with identifying metadata stripped. $2/$10 per 1M tokens, $0.20 cache reads; requests above 272K input tokens are billed at $4/$15.",
      "docs": "https://venice.ai/models/openai-gpt-6-sol",
      "knowledgeCutoff": "2026-04-20"
    },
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
        "default": "medium",
        "note": "Effort is reasoning_effort low, medium or high."
      },
      "releasedAt": "2026-09-22",
      "tagline": "OpenAI's most efficient GPT-6, through Venice",
      "description": "GPT-6 Luna on Venice: OpenAI's most efficient GPT-6 model, for high-volume and lightweight agentic work, with a 1.05M-token context (922K input, 128K output) and vision. Anonymized: Venice proxies it to OpenAI with identifying metadata stripped. $0.10/$0.50 per 1M tokens; requests above 272K input tokens are billed at $0.20/$0.75.",
      "docs": "https://venice.ai/models/openai-gpt-6-luna",
      "knowledgeCutoff": "2026-05-18"
    },
    {
      "id": "openai-gpt-61-terra",
      "name": "GPT-6.1 Terra",
      "family": "gpt-6.1-terra",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 1,
        "output": 5,
        "cacheRead": 0.05,
        "cacheWrite": 1.25
      },
      "grades": {
        "power": 7,
        "speed": 5,
        "speedBasis": "estimate",
        "cost": 6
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
        "default": "medium",
        "note": "Effort is reasoning_effort low, medium or high."
      },
      "releasedAt": "2026-10-26",
      "tagline": "OpenAI's fast GPT-6.1, through Venice",
      "description": "GPT-6.1 Terra on Venice: a fast, efficient OpenAI model for visual reasoning, precise computer use and clear, natural writing, with a 1.05M-token context (922K input, 128K output) and vision. Anonymized: Venice proxies it to OpenAI with identifying metadata stripped. $1/$5 per 1M tokens, $0.05 cache reads; requests above 272K input tokens are billed at $2/$7.50.",
      "docs": "https://venice.ai/models/openai-gpt-61-terra",
      "knowledgeCutoff": "2026-06-01"
    },
    {
      "id": "openai-gpt-62-sol",
      "name": "GPT-6.2 Sol",
      "family": "gpt-6.2-sol",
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
        "cacheRead": 0.1,
        "cacheWrite": 2.5
      },
      "grades": {
        "power": 8,
        "speed": 5,
        "speedBasis": "estimate",
        "cost": 7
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
        "default": "medium",
        "note": "Effort is reasoning_effort low, medium or high; thinking cannot be switched off."
      },
      "releasedAt": "2026-11-17",
      "tagline": "OpenAI's everyday GPT-6.2 for coding and agents, through Venice",
      "description": "GPT-6.2 Sol on Venice: OpenAI's efficient, versatile GPT-6.2 model for everyday coding, writing and multistep agent work, the successor to GPT-6.1 Sol, with a 1.05M-token context (922K input, 128K output) and vision. Anonymized: Venice proxies it to OpenAI with identifying metadata stripped. $2/$10 per 1M tokens, $0.10 cache reads; requests above 272K input tokens are billed at $4/$15. Thinking cannot be switched off.",
      "docs": "https://venice.ai/models/openai-gpt-62-sol",
      "knowledgeCutoff": "2026-06-01"
    },
    {
      "id": "openai-gpt-62-astra",
      "name": "GPT-6.2 Astra",
      "family": "gpt-6.2-astra",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 8,
        "output": 40,
        "cacheRead": 0.4,
        "cacheWrite": 10
      },
      "grades": {
        "power": 9,
        "speed": 4,
        "speedBasis": "estimate",
        "cost": 9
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
        "default": "medium",
        "note": "Effort is reasoning_effort low, medium or high; it always thinks."
      },
      "releasedAt": "2026-11-17",
      "tagline": "OpenAI's GPT-6.2 frontier tier, at 4x GPT-6.2 Sol's price, through Venice",
      "description": "GPT-6.2 Astra on Venice: OpenAI's frontier GPT-6.2 model for the hardest reasoning, coding, professional and scientific work, with a 1.05M-token context (922K input, 128K output) and vision. Anonymized: Venice proxies it to OpenAI with identifying metadata stripped. At four times GPT-6.2 Sol's price, route it at work that earns it. $8/$40 per 1M tokens, $0.40 cache reads; requests above 272K input tokens are billed at $16/$60.",
      "docs": "https://venice.ai/models/openai-gpt-62-astra",
      "knowledgeCutoff": "2026-05-18"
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
        "default": "medium",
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
        "input": 0.3,
        "output": 1.2,
        "cacheRead": 0.0075,
        "cacheWrite": 0
      },
      "grades": {
        "power": 7,
        "speed": 4,
        "cost": 4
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
      "description": "DeepSeek V4.1 Flash on Venice: a 552B-parameter sparse MoE (8B active on input, 16B on output) with native image input, a 1M-token context and 131K output, strong on reasoning, coding and agentic work. Private: Venice runs it on its own inference and does not log it. $0.30/$1.20 per 1M tokens, $0.0075 cache reads.",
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
        "default": "medium",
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
    "claude-sonnet-5": "claude-sonnet-5-5",
    "claude-sonnet-4-5": "claude-sonnet-5-5",
    "claude-sonnet-4-6": "claude-sonnet-5-5",
    "openai-gpt-54": "openai-gpt-6-sol",
    "openai-gpt-61-sol": "openai-gpt-62-sol",
    "openai-gpt-4o-2024-11-20": "openai-gpt-6-luna",
    "openai-gpt-4o-mini-2024-07-18": "openai-gpt-6-luna",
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
  "disabled": []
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
    "termsNote": "Xiaomi's Token Plan may be used only in programming tools such as Player One or OpenCode, not for automated scripts or app backends. Breaking this can get the subscription suspended and the API key blocked.",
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
      "tagline": "Moonshot's previous 1M-context flagship on Together",
      "description": "Kimi K3 on Together: Moonshot AI's previous 2.8T-parameter open-weight flagship with a 1M-token context and vision, built for long-horizon coding, knowledge work and deep reasoning. Together's recommended pick for chat and reasoning. $3/$15 per 1M tokens, $0.30 cached, flat across the window.",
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
      "tagline": "Moonshot's previous 1M-context flagship in a confidential enclave",
      "description": "Kimi K3 on Chutes: Moonshot AI's previous open-weight flagship with a 1M-token context, image and video input and 65K output, run in a trusted execution environment. One of Chutes' two featured models. $3/$15 per 1M tokens, $0.30 cached.",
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
      "releasedAt": "2026-02-16",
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
      "description": "Mistral Medium 3.5 (28 Apr 2026): Mistral AI's 128B dense frontier model, open weights under a modified MIT licence, with a 256k context, vision and function calling, built for long-horizon agentic and coding work. It can reason (reasoning_effort), which Player One does not request yet.",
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
      "description": "Mistral Small 4 (16 Mar 2026): Mistral AI's 119B open model (Apache 2.0) that unifies instruct, reasoning and coding, with a 256k context, vision and function calling at a low per-token price. It can reason (reasoning_effort), which Player One does not request yet.",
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
    "termsNote": "Alibaba's Coding Plan terms allow it only for interactive use in coding tools such as Claude Code or Player One. Using its key for automated scripts, app backends or other non-interactive work breaks the terms and can get the subscription suspended or the key revoked. On the China region, the plan's terms also let Alibaba use your inputs and outputs to improve its models.",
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
      "tagline": "Moonshot's previous 2.8T multimodal flagship, free trial",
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
  "account": {
    "billingNote": "Billed per token against your OpenRouter credits at each upstream provider's rate.",
    "termsCheckedAt": "2026-12",
    "training": {
      "apiKey": {
        "trains": "if_on",
        "setting": "openrouter.ai/settings/privacy",
        "steps": [
          "Open https://openrouter.ai/settings/privacy.",
          "Keep OpenRouter Use of Inputs/Outputs off (off by default).",
          "Turn off routing to upstream providers that may train on your data (separate toggles for paid and free models).",
          "Optionally enable Zero Data Retention (ZDR) globally or per model group (choose ZDR only to also exclude Safety Retention endpoints)."
        ],
        "link": "https://openrouter.ai/docs/guides/privacy/provider-logging"
      }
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
  "judgementApi": "typesafe-decisions",
  "judgementPath": "/api/alpha/decisions",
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
        "default": "medium",
        "note": "Always thinks; effort is low, medium or high on OpenRouter."
      },
      "forcedToolChoice": false,
      "releasedAt": "2026-09-22",
      "tagline": "Anthropic's Opus, for long-running agentic coding, through OpenRouter",
      "description": "Claude Opus 5.5 through OpenRouter: Anthropic's Opus for long-running agentic coding and knowledge work, with a 1M-token context, 128K output and vision, at Anthropic's own price. $4/$20 per 1M tokens, $0.20 cache reads, $5 cache writes.",
      "docs": "https://openrouter.ai/anthropic/claude-opus-5.5",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "anthropic/claude-fable-5.2",
      "name": "Claude Fable 5.2",
      "family": "claude-fable-5.2",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 8,
        "output": 40,
        "cacheRead": 0.2,
        "cacheWrite": 10
      },
      "grades": {
        "power": 10,
        "speed": 3,
        "speedBasis": "estimate",
        "cost": 9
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
        "default": "medium",
        "note": "Always thinks; effort is low, medium or high on OpenRouter."
      },
      "forcedToolChoice": false,
      "releasedAt": "2026-11-09",
      "tagline": "Top-tier Claude for demanding reasoning and long-horizon agentic work, through OpenRouter",
      "description": "Claude Fable 5.2 through OpenRouter: the Mythos-class tier above Opus, which Anthropic reports is a step above Opus 5.5 in almost all the capabilities it evaluated, built for demanding reasoning and long-horizon agentic work, with a 1M-token context, 128K output and vision, at Anthropic's own price. At twice Opus 5.5's price, route it at work that earns it. $8/$40 per 1M tokens, $0.20 cache reads, $10 cache writes.",
      "docs": "https://openrouter.ai/anthropic/claude-fable-5.2",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "anthropic/claude-sonnet-5.5",
      "name": "Claude Sonnet 5.5",
      "family": "claude-sonnet-5.5",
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
        "cacheRead": 0.1,
        "cacheWrite": 2.5
      },
      "grades": {
        "power": 7,
        "speed": 5,
        "speedBasis": "estimate",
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
        "default": "medium",
        "note": "Always thinks; effort is low, medium or high on OpenRouter."
      },
      "forcedToolChoice": false,
      "releasedAt": "2026-09-28",
      "tagline": "Fast Claude for everyday coding and agent work, through OpenRouter",
      "description": "Claude Sonnet 5.5 through OpenRouter: Anthropic's successor to Sonnet 5, strongest at well-scoped everyday coding and document work and over 30% faster than Sonnet 5, with a 1M-token context, 128K output and vision, at Anthropic's own price. $2/$10 per 1M tokens, $0.10 cache reads, $2.50 cache writes.",
      "docs": "https://openrouter.ai/anthropic/claude-sonnet-5.5",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "anthropic/claude-opus-4.6",
      "name": "Claude Opus 4.6",
      "family": "claude-opus-4.6",
      "manualOnly": true,
      "minRuntimeVersion": "4.0.45",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 5,
        "output": 25,
        "cacheRead": 0.5,
        "cacheWrite": 6.25
      },
      "grades": {
        "power": 6,
        "speed": 3,
        "speedBasis": "estimate",
        "cost": 9
      },
      "tokenizerFamily": "openrouter-anthropic-pre-4.7",
      "capabilities": {
        "agentic": "native",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "off",
          "low",
          "medium",
          "high"
        ],
        "native": "off",
        "default": "medium",
        "note": "Thinking is off by default; effort is low, medium or high on OpenRouter, and off sends none."
      },
      "releasedAt": "2026-02-05",
      "tagline": "Legacy Claude Opus 4.6 (pre-4.7 tokenizer) through OpenRouter",
      "description": "Claude Opus 4.6 through OpenRouter: Anthropic's legacy 4.6-generation Opus model with a 1M-token context, 128K output and vision, at Anthropic's own price. Uses the pre-4.7 tokenizer. $5/$25 per 1M tokens, $0.50 cache reads, $6.25 cache writes.",
      "docs": "https://openrouter.ai/anthropic/claude-opus-4.6",
      "knowledgeCutoff": "2025-05"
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
        "default": "medium",
        "note": "Effort is low, medium or high on OpenRouter; off sends none."
      },
      "releasedAt": "2026-09-22",
      "tagline": "OpenAI's GPT-6 coding and agent model, through OpenRouter",
      "description": "GPT-6 Sol through OpenRouter: OpenAI's GPT-6 model for complex coding and agentic work, with a 1.05M-token context, 128K output and vision, at OpenAI's own price. $2/$10 per 1M tokens, $0.20 cache reads, $2.50 cache writes.",
      "docs": "https://openrouter.ai/openai/gpt-6-sol",
      "knowledgeCutoff": "2026-04-20"
    },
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
        "default": "medium",
        "note": "Effort is low, medium or high on OpenRouter; off sends none."
      },
      "releasedAt": "2026-09-22",
      "tagline": "OpenAI's most efficient GPT-6, through OpenRouter",
      "description": "GPT-6 Luna through OpenRouter: OpenAI's most efficient GPT-6 model, for high-volume and lightweight agentic work, with a 1.05M-token context, 128K output and vision, at OpenAI's own price. $0.10/$0.50 per 1M tokens.",
      "docs": "https://openrouter.ai/openai/gpt-6-luna",
      "knowledgeCutoff": "2026-05-18"
    },
    {
      "id": "openai/gpt-6.1-terra",
      "name": "GPT-6.1 Terra",
      "family": "gpt-6.1-terra",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 1,
        "output": 5,
        "cacheRead": 0.05,
        "cacheWrite": 1.25
      },
      "grades": {
        "power": 7,
        "speed": 5,
        "speedBasis": "estimate",
        "cost": 6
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
        "default": "medium",
        "note": "Effort is low, medium or high on OpenRouter; off sends none."
      },
      "releasedAt": "2026-10-26",
      "tagline": "OpenAI's fast GPT-6.1, through OpenRouter",
      "description": "GPT-6.1 Terra through OpenRouter: a fast, efficient OpenAI model for visual reasoning, precise computer use and clear, natural writing, with a 1.05M-token context, 128K output and vision, at OpenAI's own price. $1/$5 per 1M tokens, $0.05 cache reads, $1.25 cache writes.",
      "docs": "https://openrouter.ai/openai/gpt-6.1-terra",
      "knowledgeCutoff": "2026-06-01"
    },
    {
      "id": "openai/gpt-6.2-sol",
      "name": "GPT-6.2 Sol",
      "family": "gpt-6.2-sol",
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
        "cacheRead": 0.1,
        "cacheWrite": 2.5
      },
      "grades": {
        "power": 8,
        "speed": 5,
        "speedBasis": "estimate",
        "cost": 7
      },
      "tokenizerFamily": "openrouter-openai-o200k",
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
        "default": "medium",
        "note": "Effort is low, medium or high on OpenRouter; thinking cannot be switched off."
      },
      "releasedAt": "2026-11-17",
      "tagline": "OpenAI's everyday GPT-6.2 for coding and agents, through OpenRouter",
      "description": "GPT-6.2 Sol through OpenRouter: OpenAI's efficient, versatile GPT-6.2 model for everyday coding, writing and multistep agent work, the successor to GPT-6.1 Sol, with a 1.05M-token context, 128K output and vision, at OpenAI's own price. $2/$10 per 1M tokens, $0.10 cache reads, $2.50 cache writes. Thinking cannot be switched off.",
      "docs": "https://openrouter.ai/openai/gpt-6.2-sol",
      "knowledgeCutoff": "2026-06-01"
    },
    {
      "id": "openai/gpt-6.2-astra",
      "name": "GPT-6.2 Astra",
      "family": "gpt-6.2-astra",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 8,
        "output": 40,
        "cacheRead": 0.4,
        "cacheWrite": 10
      },
      "grades": {
        "power": 9,
        "speed": 4,
        "speedBasis": "estimate",
        "cost": 9
      },
      "tokenizerFamily": "openrouter-openai-o200k",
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
        "default": "medium",
        "note": "Always thinks; effort is low, medium or high on OpenRouter."
      },
      "releasedAt": "2026-11-17",
      "tagline": "OpenAI's GPT-6.2 frontier tier, at 4x GPT-6.2 Sol's price, through OpenRouter",
      "description": "GPT-6.2 Astra through OpenRouter: OpenAI's frontier GPT-6.2 model for the hardest reasoning, coding, professional and scientific work, with a 1.05M-token context, 128K output and vision, at OpenAI's own price. At four times GPT-6.2 Sol's price, route it at work that earns it. $8/$40 per 1M tokens, $0.40 cache reads, $10 cache writes.",
      "docs": "https://openrouter.ai/openai/gpt-6.2-astra",
      "knowledgeCutoff": "2026-05-18"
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
        "default": "medium",
        "note": "Always thinks; effort is low, medium or high on OpenRouter."
      },
      "releasedAt": "2026-09-02",
      "tagline": "Google's current Gemini Flash, through OpenRouter",
      "description": "Gemini 3.8 Flash through OpenRouter: Google's current Flash model for agentic and coding work, with a 1M-token context, 65K output and vision. $1.50/$7.50 per 1M tokens at Google's list price; OpenRouter currently shows a temporary 50% discount.",
      "docs": "https://openrouter.ai/google/gemini-3.8-flash"
    },
    {
      "id": "google/gemini-4-carbon",
      "name": "Gemini 4 Carbon",
      "family": "gemini-4-carbon",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 65536,
      "cost": {
        "input": 4,
        "output": 20,
        "cacheRead": 0.2,
        "cacheWrite": 0.375
      },
      "grades": {
        "power": 10,
        "speed": 2,
        "speedBasis": "estimate",
        "cost": 8
      },
      "tokenizerFamily": "openrouter-google-gemini-4",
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
        "default": "medium",
        "note": "Always thinks; effort is low, medium or high on OpenRouter."
      },
      "releasedAt": "2026-11-10",
      "knowledgeCutoff": "2026-03",
      "tagline": "Google's strongest reasoning model, through OpenRouter",
      "description": "Gemini 4 Carbon through OpenRouter: Google's strongest reasoning model, for sustained agentic coding, multimodal knowledge work, scientific reasoning and cybersecurity defence, with a 1M-token window shared by input, thinking and output, 64K output and vision. It spends more thinking tokens per turn than Gemini 4 Argon. $4/$20 per 1M tokens at Google's list price; OpenRouter currently shows a temporary 50% discount, Google's introductory price, through 30 Nov 2026.",
      "docs": "https://openrouter.ai/google/gemini-4-carbon"
    },
    {
      "id": "google/gemini-4-argon",
      "name": "Gemini 4 Argon",
      "family": "gemini-4-argon",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 65536,
      "cost": {
        "input": 4,
        "output": 20,
        "cacheRead": 0.2,
        "cacheWrite": 0.375
      },
      "grades": {
        "power": 9,
        "speed": 3,
        "speedBasis": "estimate",
        "cost": 8
      },
      "tokenizerFamily": "openrouter-google-gemini-4",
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
        "default": "medium",
        "note": "Always thinks; effort is low, medium or high on OpenRouter."
      },
      "releasedAt": "2026-10-13",
      "knowledgeCutoff": "2026-03",
      "tagline": "Efficient Gemini 4 frontier reasoning, through OpenRouter",
      "description": "Gemini 4 Argon through OpenRouter: Google's efficient Gemini 4 frontier reasoning model, for complex coding, agentic, maths and science work, with faster responses and fewer thinking tokens per turn than Gemini 4 Carbon at the same price. A 1M-token window shared by input, thinking and output, 64K output and vision. $4/$20 per 1M tokens at Google's list price; OpenRouter currently shows a temporary 50% discount, Google's introductory price, through 30 Nov 2026.",
      "docs": "https://openrouter.ai/google/gemini-4-argon"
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
        "default": "medium",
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
      "tagline": "Moonshot's previous 1M-context flagship, from Moonshot via OpenRouter",
      "description": "Kimi K3 through OpenRouter, routed to Moonshot AI's own endpoint: the previous open-weight 1M-context flagship with vision, strong on long-horizon coding and agentic work. $3/$15 per 1M tokens, $0.30 cache reads; if Moonshot's endpoint is down another provider serves it at its own price.",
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
      "description": "Perplexity Sonar Pro through OpenRouter, on Perplexity's own endpoint: answers grounded in a live web search, with citations, and a 200K-token context. A search specialist: it takes no tools and does not chat. $3/$15 per 1M tokens, plus $0.005 per search request. Player One's Perplexity web search runs on it when it searches through OpenRouter.",
      "docs": "https://openrouter.ai/perplexity/sonar-pro"
    },
    {
      "id": "typesafe/jev-1.13",
      "name": "Jev 1.13",
      "reasoning": false,
      "input": [
        "text",
        "image"
      ],
      "minRuntimeVersion": "4.0.25",
      "contextWindow": 262144,
      "cost": {
        "input": 0.042,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "tokenizerFamily": "openrouter-typesafe",
      "capabilities": {
        "agentic": "limited",
        "judgement": "limited",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "judgementFallbackRank": 1,
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2026-09-10",
      "tagline": "TypeSafe's decision model, through OpenRouter",
      "description": "Jev 1.13 from TypeSafe through OpenRouter's Decisions API (an alpha endpoint), served by TypeSafe: answers narrow typed questions about a piece of text with probabilities, and writes no text. 262K-token context. $0.042 per 1M input tokens, output free. The judge falls back to it when no other decision model is connected.",
      "docs": "https://openrouter.ai/typesafe/jev-1.13"
    },
    {
      "id": "microsoft/microsoft-decision-1",
      "name": "Microsoft Decision-1",
      "reasoning": false,
      "input": [
        "text"
      ],
      "minRuntimeVersion": "4.0.25",
      "contextWindow": 32768,
      "cost": {
        "input": 0.042,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "tokenizerFamily": "openrouter-microsoft-decision",
      "capabilities": {
        "agentic": "limited",
        "vision": "unsupported",
        "judgement": "limited",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "judgementFallbackRank": 1,
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "tagline": "Microsoft's decision model, through OpenRouter",
      "description": "Microsoft Decision-1 through OpenRouter's Decisions API (an alpha endpoint), served by Azure: typed answers with probabilities, no text, text input only, with a 32K-token context. $0.042 per 1M input tokens. Judges when chosen under Admin, Models, Decision Models.",
      "docs": "https://openrouter.ai/microsoft/microsoft-decision-1"
    },
    {
      "id": "perplexity/pplx-decider-v1.2",
      "name": "Perplexity Decider 1.2",
      "reasoning": false,
      "input": [
        "text",
        "image"
      ],
      "minRuntimeVersion": "4.0.25",
      "contextWindow": 262144,
      "cost": {
        "input": 0.02,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "tokenizerFamily": "openrouter-perplexity-decider",
      "capabilities": {
        "agentic": "limited",
        "judgement": "limited",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "judgementFallbackRank": 1,
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "tagline": "Perplexity's decision model, the cheapest, through OpenRouter",
      "description": "Perplexity Decider 1.2, a 27B decision model, through OpenRouter's Decisions API (an alpha endpoint), served by Perplexity: typed answers with probabilities, no text, with a 262K-token context. $0.02 per 1M input tokens. Judges when chosen under Admin, Models, Decision Models.",
      "docs": "https://openrouter.ai/perplexity/pplx-decider-v1.2"
    },
    {
      "id": "openai/gpt-6-luna-decisions",
      "name": "GPT-6 Luna Decisions",
      "reasoning": false,
      "input": [
        "text",
        "image"
      ],
      "minRuntimeVersion": "4.0.25",
      "contextWindow": 1050000,
      "cost": {
        "input": 0.1,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "tokenizerFamily": "openrouter-openai-decisions",
      "capabilities": {
        "agentic": "limited",
        "judgement": "limited",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "judgementFallbackRank": 1,
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "tagline": "OpenAI's Decisions API, through OpenRouter",
      "description": "GPT-6 Luna on OpenAI's Decisions API through OpenRouter's Decisions API (an alpha endpoint), served by Azure or OpenAI: typed answers with probabilities, no text, with a 1.05M-token context. $0.10 per 1M input tokens. OpenRouter moderates it, so an input OpenAI flags is refused. Judges when chosen under Admin, Models, Decision Models.",
      "docs": "https://openrouter.ai/openai/gpt-6-luna-decisions"
    },
    {
      "id": "google/gemini-decision-1",
      "name": "Gemini Decision 1",
      "reasoning": false,
      "input": [
        "text",
        "image",
        "document"
      ],
      "minRuntimeVersion": "4.0.25",
      "contextWindow": 262144,
      "cost": {
        "input": 0.1,
        "output": 0,
        "cacheRead": 0.1,
        "cacheWrite": 0
      },
      "tokenizerFamily": "openrouter-google-decision",
      "capabilities": {
        "agentic": "limited",
        "judgement": "limited",
        "chat": "unsupported",
        "tool-use": "unsupported"
      },
      "judgementFallbackRank": 1,
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "releasedAt": "2026-11-11",
      "tagline": "Google's decision model, through OpenRouter",
      "description": "Gemini Decision 1 from Google through OpenRouter's Decisions API (an alpha endpoint), served by Google AI Studio: typed answers with probabilities, no text, with a 262K-token context. $0.10 per 1M input tokens. Judges when chosen under Admin, Models, Decision Models.",
      "docs": "https://openrouter.ai/google/gemini-decision-1"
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
      "id": "google/gemini-nano-banana-2.1",
      "name": "Gemini Nano Banana 2.1",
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
      "releasedAt": "2026-10-06",
      "tagline": "Higher-quality image generation and editing, through OpenRouter",
      "description": "Gemini Nano Banana 2.1 through OpenRouter: Google's update to Nano Banana 2, for fast image generation and editing with better visual quality and text rendering. An image-generation specialist; it does not chat.",
      "docs": "https://openrouter.ai/google/gemini-nano-banana-2.1"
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
    "auto": "anthropic/claude-opus-5.5",
    "anthropic/claude-sonnet-5": "anthropic/claude-sonnet-5.5",
    "openai/gpt-6.1-sol": "openai/gpt-6.2-sol"
  },
  "removed": [],
  "disabled": []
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
    "note": "Artificial Analysis measured Vertex for Claude Haiku 4.5 only (2026-09-24), a row that has since moved to Haiku 5.5; the rows take Anthropic's own API timing, or say they are estimates"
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
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
      "params": {
        "cache_control": {
          "type": "ephemeral",
          "ttl": "1h"
        }
      },
      "systemRoleMessages": true,
      "forcedToolChoice": false,
      "releasedAt": "2026-09-22",
      "tagline": "Claude Opus for long-running agentic coding and knowledge work",
      "description": "Claude Opus 5.5 (22 Sep 2026): Anthropic's latest Opus, built for long-running agentic coding and knowledge work. Anthropic reports it performs at Fable 5.1's level on most work, ahead of it on agentic coding, knowledge work and computer use, and about 40% cheaper to run than Opus 5 on typical workloads. Sharper reading of charts, diagrams and screenshots. 1M-token context, 128K output, adaptive thinking always on. $4/$20 per 1M tokens with $0.20 cache reads.",
      "docs": "https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/partner-models/claude/opus-5-5",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "claude-fable-5-2",
      "name": "Claude Fable 5.2",
      "family": "claude-fable-5.2",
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
        "input": 8,
        "output": 40,
        "cacheRead": 0.2,
        "cacheWrite": 16
      },
      "grades": {
        "power": 10,
        "speed": 3,
        "speedBasis": "estimate",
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
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
      "refusedToolTypes": [
        "computer_20251124"
      ],
      "thinkingBinding": "prefix",
      "params": {
        "cache_control": {
          "type": "ephemeral",
          "ttl": "1h"
        }
      },
      "systemRoleMessages": true,
      "forcedToolChoice": false,
      "releasedAt": "2026-11-09",
      "tagline": "Top-tier Claude for demanding reasoning and long-horizon agentic work",
      "description": "Claude Fable 5.2 (9 Nov 2026): the Mythos-class tier above Opus, which Anthropic reports is a step above Opus 5.5 in almost all the capabilities it evaluated, built for demanding reasoning and long-horizon agentic work. 1M-token context, 128K output, adaptive thinking always on. Global price $8/$40 per 1M tokens with $0.20 cache reads, below Fable 5.1's $10/$50. Twice Opus 5.5's input/output price, so route it at work that earns it.",
      "docs": "https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/partner-models/claude/fable-5-2",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "claude-sonnet-5-5",
      "name": "Claude Sonnet 5.5",
      "family": "claude-sonnet-5.5",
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
        "cacheRead": 0.1,
        "cacheWrite": 4
      },
      "grades": {
        "power": 7,
        "speed": 5,
        "speedBasis": "estimate",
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
        "note": "Thinks by default; Anthropic's own default effort is high."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
      "params": {
        "cache_control": {
          "type": "ephemeral",
          "ttl": "1h"
        }
      },
      "systemRoleMessages": true,
      "forcedToolChoice": false,
      "releasedAt": "2026-09-28",
      "tagline": "Fast Claude for everyday coding, documents and agent work",
      "description": "Claude Sonnet 5.5 (28 Sep 2026): Anthropic's successor to Sonnet 5, strongest at well-scoped everyday work: building features, fixing bugs and making polished documents, slides and spreadsheets. Anthropic reports it runs over 30% faster than Sonnet 5 and costs up to 30% less per task. Adaptive thinking on by default, a 1M-token context and 128K output. $2/$10 per 1M tokens with $0.10 cache reads (half Sonnet 5's $0.20 since 7 Oct 2026).",
      "docs": "https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/partner-models/claude/sonnet-5-5",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "claude-haiku-5-5",
      "name": "Claude Haiku 5.5",
      "family": "claude-haiku-5.5",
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
        "input": 0.1,
        "output": 0.5,
        "cacheRead": 0.01,
        "cacheWrite": 0.2
      },
      "grades": {
        "power": 4,
        "speed": 5,
        "speedBasis": "estimate",
        "cost": 3
      },
      "tokenizerFamily": "anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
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
          "high",
          "xhigh",
          "max",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "high",
        "adaptive": true,
        "note": "Thinks by default; Anthropic's own default effort is medium. Thinking off runs at high effort at most."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "thinkingOff": {
        "type": "disabled",
        "maxEffort": "high"
      },
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
      "refusedToolTypes": [
        "computer_20250124"
      ],
      "thinkingBinding": "prefix",
      "params": {
        "cache_control": {
          "type": "ephemeral",
          "ttl": "1h"
        }
      },
      "releasedAt": "2026-10-07",
      "tagline": "Fastest, cheapest Claude, for high-volume and subagent work",
      "description": "Claude Haiku 5.5 (7 Oct 2026): Anthropic's cheapest, fastest and most capable small model, built for high-volume, latency-sensitive work such as classification, routing, extraction, summaries, compaction and subagent tasks. Adaptive thinking with effort, a 1M-token context and 128K output. $0.10/$0.50 per 1M tokens with $0.01 cache reads for prompts up to 100K tokens; a prompt over 100K tokens bills five times that, $0.50/$2.50. Sonnet 5.5 and Opus 5.5 remain the better choice for complex agentic coding.",
      "docs": "https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/partner-models/claude/haiku-5-5",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "claude-opus-4-6",
      "name": "Claude Opus 4.6",
      "family": "claude-opus-4.6",
      "manualOnly": true,
      "minRuntimeVersion": "4.0.45",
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
        "input": 5,
        "output": 25,
        "cacheRead": 0.5,
        "cacheWrite": 10
      },
      "grades": {
        "power": 6,
        "speed": 3,
        "speedBasis": "estimate",
        "cost": 9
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
        "adaptive": true,
        "note": "Thinking is off by default; adaptive thinking supports low, medium, high (default) and max effort."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "thinkingOff": {
        "type": "disabled"
      },
      "params": {
        "cache_control": {
          "type": "ephemeral",
          "ttl": "1h"
        }
      },
      "releasedAt": "2026-02-05",
      "tagline": "Legacy Claude Opus 4.6 (pre-4.7 tokenizer) for explicit selection",
      "description": "Claude Opus 4.6 (5 Feb 2026) on Google Cloud Vertex AI: Anthropic's legacy 4.6-generation Opus model with a 1M-token context, 128K output, vision, PDF input and adaptive thinking (off by default, effort up to max). Uses the pre-4.7 tokenizer. Global $5/$25 per 1M tokens with $0.50 cache reads and $10 one-hour cache writes.",
      "docs": "https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/partner-models/claude/opus-4-6",
      "knowledgeCutoff": "2025-05"
    }
  ],
  "superseded": {
    "claude-sonnet-5": "claude-sonnet-5-5",
    "claude-opus-4": "claude-opus-5-5",
    "claude-opus-4-1": "claude-opus-5-5",
    "claude-opus-4-5": "claude-opus-5-5",
    "claude-opus-4-7": "claude-opus-5-5",
    "claude-opus-4-8": "claude-opus-5-5",
    "claude-opus-5": "claude-opus-5-5",
    "claude-sonnet-4": "claude-sonnet-5-5",
    "claude-sonnet-4-5": "claude-sonnet-5-5",
    "claude-sonnet-4-6": "claude-sonnet-5-5",
    "claude-fable-5": "claude-fable-5-2",
    "claude-fable-5-1": "claude-fable-5-2",
    "claude-sonnet-4-0": "claude-sonnet-5-5",
    "claude-sonnet-4-1": "claude-sonnet-5-5",
    "claude-haiku-4-5": "claude-haiku-5-5",
    "claude-haiku-4-5@20251001": "claude-haiku-5-5",
    "claude-haiku-3-5": "claude-haiku-5-5",
    "claude-opus-4-5@20251101": "claude-opus-5-5",
    "claude-opus-4-1@20250805": "claude-opus-5-5",
    "claude-opus-4@20250514": "claude-opus-5-5",
    "claude-sonnet-4-5@20250929": "claude-sonnet-5-5",
    "claude-sonnet-4@20250514": "claude-sonnet-5-5",
    "claude-3-5-haiku@20241022": "claude-haiku-5-5"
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
      "releasedAt": "2026-06-01",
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
      "releasedAt": "2026-09-10",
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
      "releasedAt": "2026-08-13",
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
      "releasedAt": "2026-07-16",
      "tagline": "Moonshot's previous flagship, heavy on plan quota",
      "description": "Kimi K3 as served on Volcengine's Coding Plan: Moonshot AI's previous flagship with native vision, a 1M-token context and always-on thinking. It draws the plan's quota fastest, so Volcengine advises it for Pro subscribers only."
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
  "judgementApi": "openai-decisions",
  "judgementPath": "/v1/decisions",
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
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
      "forcedToolChoice": false,
      "releasedAt": "2026-09-22",
      "tagline": "Anthropic's Opus, for long-running agentic coding, through Vercel AI Gateway",
      "description": "Claude Opus 5.5 through Vercel AI Gateway: Anthropic's Opus for long-running agentic coding and knowledge work, with a 1M-token context, 128K output and vision, at Anthropic's own price. Adaptive thinking is always on. $4/$20 per 1M tokens, $0.20 cache reads, $5 cache writes.",
      "docs": "https://vercel.com/ai-gateway/models/claude-opus-5.5",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "anthropic/claude-fable-5.2",
      "name": "Claude Fable 5.2",
      "family": "claude-fable-5.2",
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 8,
        "output": 40,
        "cacheRead": 0.2,
        "cacheWrite": 10
      },
      "grades": {
        "power": 10,
        "speed": 3,
        "speedBasis": "estimate",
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
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
      "forcedToolChoice": false,
      "releasedAt": "2026-11-09",
      "tagline": "Top-tier Claude for demanding reasoning and long-horizon agentic work, through Vercel",
      "description": "Claude Fable 5.2 through Vercel AI Gateway: the Mythos-class tier above Opus, which Anthropic reports is a step above Opus 5.5 in almost all the capabilities it evaluated, built for demanding reasoning and long-horizon agentic work, with a 1M-token context, 128K output and vision, at Anthropic's own price. At twice Opus 5.5's price, route it at work that earns it. $8/$40 per 1M tokens, $0.20 cache reads, $10 cache writes.",
      "docs": "https://vercel.com/ai-gateway/models/claude-fable-5.2",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "anthropic/claude-sonnet-5.5",
      "name": "Claude Sonnet 5.5",
      "family": "claude-sonnet-5.5",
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
        "power": 7,
        "speed": 5,
        "speedBasis": "estimate",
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
        "note": "Thinks by default; Anthropic's own default effort is high."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
      "forcedToolChoice": false,
      "releasedAt": "2026-09-28",
      "tagline": "Fast Claude for everyday coding and agent work, through Vercel",
      "description": "Claude Sonnet 5.5 through Vercel AI Gateway: Anthropic's successor to Sonnet 5, strongest at well-scoped everyday coding and document work and over 30% faster than Sonnet 5, with a 1M-token context, 128K output and vision, at Anthropic's own price. $2/$10 per 1M tokens, $0.20 cache reads, $2.50 cache writes.",
      "docs": "https://vercel.com/ai-gateway/models/claude-sonnet-5.5",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "anthropic/claude-opus-4.6",
      "name": "Claude Opus 4.6",
      "family": "claude-opus-4.6",
      "manualOnly": true,
      "minRuntimeVersion": "4.0.45",
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 5,
        "output": 25,
        "cacheRead": 0.5,
        "cacheWrite": 6.25
      },
      "grades": {
        "power": 6,
        "speed": 3,
        "speedBasis": "estimate",
        "cost": 9
      },
      "tokenizerFamily": "vercel-anthropic-pre-4.7",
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
        "adaptive": true,
        "note": "Thinking is off by default; adaptive thinking supports low, medium, high (default) and max effort."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "thinkingOff": {
        "type": "disabled"
      },
      "releasedAt": "2026-02-05",
      "tagline": "Legacy Claude Opus 4.6 (pre-4.7 tokenizer) through Vercel",
      "description": "Claude Opus 4.6 through Vercel AI Gateway: Anthropic's legacy 4.6-generation Opus model with a 1M-token context, 128K output, vision and adaptive thinking (off by default, effort up to max), at Anthropic's own price. Uses the pre-4.7 tokenizer. $5/$25 per 1M tokens, $0.50 cache reads, $6.25 cache writes.",
      "docs": "https://vercel.com/ai-gateway/models/anthropic/claude-opus-4.6",
      "knowledgeCutoff": "2025-05"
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
        "default": "medium",
        "note": "Effort is low, medium or high on Vercel."
      },
      "releasedAt": "2026-09-22",
      "tagline": "OpenAI's GPT-6 coding and agent model, through Vercel",
      "description": "GPT-6 Sol through Vercel AI Gateway: OpenAI's GPT-6 model for complex coding and agentic work, with a 1.05M-token context, 128K output and vision, at OpenAI's own price. $2/$10 per 1M tokens, $0.20 cache reads.",
      "docs": "https://vercel.com/ai-gateway/models/gpt-6-sol",
      "knowledgeCutoff": "2026-04-20"
    },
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
        "default": "medium",
        "note": "Effort is low, medium or high on Vercel."
      },
      "releasedAt": "2026-09-22",
      "tagline": "OpenAI's most efficient GPT-6, through Vercel",
      "description": "GPT-6 Luna through Vercel AI Gateway: OpenAI's most efficient GPT-6 model, for high-volume and lightweight agentic work, with a 1.05M-token context, 128K output and vision, at OpenAI's own price. $0.10/$0.50 per 1M tokens.",
      "docs": "https://vercel.com/ai-gateway/models/gpt-6-luna",
      "knowledgeCutoff": "2026-05-18"
    },
    {
      "id": "openai/gpt-6.1-terra",
      "name": "GPT-6.1 Terra",
      "family": "gpt-6.1-terra",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 1,
        "output": 5,
        "cacheRead": 0.05,
        "cacheWrite": 1.25
      },
      "grades": {
        "power": 7,
        "speed": 5,
        "speedBasis": "estimate",
        "cost": 6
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
        "default": "medium",
        "note": "Effort is low, medium or high on Vercel."
      },
      "releasedAt": "2026-10-26",
      "tagline": "OpenAI's fast GPT-6.1, through Vercel",
      "description": "GPT-6.1 Terra through Vercel AI Gateway: a fast, efficient OpenAI model for visual reasoning, precise computer use and clear, natural writing, with a 1.05M-token context, 128K output and vision, at OpenAI's own price. $1/$5 per 1M tokens, $0.05 cache reads, $1.25 cache writes.",
      "docs": "https://vercel.com/ai-gateway/models/gpt-6.1-terra",
      "knowledgeCutoff": "2026-06-01"
    },
    {
      "id": "openai/gpt-6.2-sol",
      "name": "GPT-6.2 Sol",
      "family": "gpt-6.2-sol",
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
        "cacheRead": 0.1,
        "cacheWrite": 2.5
      },
      "grades": {
        "power": 8,
        "speed": 5,
        "speedBasis": "estimate",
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
        "default": "medium",
        "note": "Effort is low, medium or high on Vercel; thinking cannot be switched off."
      },
      "releasedAt": "2026-11-17",
      "tagline": "OpenAI's everyday GPT-6.2 for coding and agents, through Vercel",
      "description": "GPT-6.2 Sol through Vercel AI Gateway: OpenAI's efficient, versatile GPT-6.2 model for everyday coding, writing and multistep agent work, the successor to GPT-6.1 Sol, with a 1.05M-token context, 128K output and vision, at OpenAI's own price. $2/$10 per 1M tokens, $0.10 cache reads, $2.50 cache writes. Thinking cannot be switched off.",
      "docs": "https://vercel.com/ai-gateway/models/gpt-6.2-sol",
      "knowledgeCutoff": "2026-06-01"
    },
    {
      "id": "openai/gpt-6.2-astra",
      "name": "GPT-6.2 Astra",
      "family": "gpt-6.2-astra",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 8,
        "output": 40,
        "cacheRead": 0.4,
        "cacheWrite": 10
      },
      "grades": {
        "power": 9,
        "speed": 4,
        "speedBasis": "estimate",
        "cost": 9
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
        "default": "medium",
        "note": "Always thinks; effort is low, medium or high on Vercel."
      },
      "releasedAt": "2026-11-17",
      "tagline": "OpenAI's GPT-6.2 frontier tier, at 4x GPT-6.2 Sol's price, through Vercel",
      "description": "GPT-6.2 Astra through Vercel AI Gateway: OpenAI's frontier GPT-6.2 model for the hardest reasoning, coding, professional and scientific work, the successor to GPT-6 Astra at a lower price, with a 1.05M-token context, 128K output and vision, at OpenAI's own price. At four times GPT-6.2 Sol's price, route it at work that earns it. $8/$40 per 1M tokens, $0.40 cache reads, $10 cache writes.",
      "docs": "https://vercel.com/ai-gateway/models/gpt-6.2-astra",
      "knowledgeCutoff": "2026-05-18"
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
      "id": "google/gemini-4-carbon",
      "name": "Gemini 4 Carbon",
      "family": "gemini-4-carbon",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 65536,
      "cost": {
        "input": 4,
        "output": 20,
        "cacheRead": 0.2,
        "cacheWrite": 0
      },
      "grades": {
        "power": 10,
        "speed": 2,
        "speedBasis": "estimate",
        "cost": 8
      },
      "tokenizerFamily": "vercel-google-gemini-4",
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
        "default": "medium",
        "note": "Always thinks; effort is low, medium or high on Vercel."
      },
      "releasedAt": "2026-11-10",
      "knowledgeCutoff": "2026-03",
      "tagline": "Google's strongest reasoning model, through Vercel",
      "description": "Gemini 4 Carbon through Vercel AI Gateway: Google's strongest reasoning model, for sustained agentic coding, multimodal knowledge work, scientific reasoning and cybersecurity defence, with a 1M-token window shared by input, thinking and output, 64K output and vision. It spends more thinking tokens per turn than Gemini 4 Argon. $4/$20 per 1M tokens at Google's standard price; Google's introductory price, half that, runs through 30 Nov 2026.",
      "docs": "https://vercel.com/ai-gateway/models/gemini-4-carbon"
    },
    {
      "id": "google/gemini-4-argon",
      "name": "Gemini 4 Argon",
      "family": "gemini-4-argon",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 65536,
      "cost": {
        "input": 4,
        "output": 20,
        "cacheRead": 0.2,
        "cacheWrite": 0
      },
      "grades": {
        "power": 9,
        "speed": 3,
        "speedBasis": "estimate",
        "cost": 8
      },
      "tokenizerFamily": "vercel-google-gemini-4",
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
        "default": "medium",
        "note": "Always thinks; effort is low, medium or high on Vercel."
      },
      "releasedAt": "2026-10-13",
      "knowledgeCutoff": "2026-03",
      "tagline": "Efficient Gemini 4 frontier reasoning, through Vercel",
      "description": "Gemini 4 Argon through Vercel AI Gateway: Google's efficient Gemini 4 frontier reasoning model, for complex coding, agentic, maths and science work, with faster responses and fewer thinking tokens per turn than Gemini 4 Carbon at the same price. A 1M-token window shared by input, thinking and output, 64K output and vision. $4/$20 per 1M tokens at Google's standard price; Google's introductory price, half that, runs through 30 Nov 2026.",
      "docs": "https://vercel.com/ai-gateway/models/gemini-4-argon"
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
      "tagline": "Moonshot's previous 1M-context flagship, from Moonshot via Vercel",
      "description": "Kimi K3 through Vercel AI Gateway, routed to Moonshot AI's own endpoint: the previous open-weight 1M-context flagship with vision, strong on long-horizon coding and agentic work. $3/$15 per 1M tokens, $0.30 cache reads; if Moonshot's endpoint is down another provider serves it at its own price.",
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
    },
    {
      "id": "typesafe-ai/jev-1.13.0",
      "name": "Jev 1.13",
      "reasoning": false,
      "input": [
        "text"
      ],
      "contextWindow": 32000,
      "cost": {
        "input": 0.042,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "tokenizerFamily": "vercel-typesafe",
      "capabilities": {
        "agentic": "limited",
        "vision": "unsupported",
        "judgement": "limited",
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
      "tagline": "TypeSafe's decision model, through Vercel",
      "description": "Jev 1.13 from TypeSafe through Vercel AI Gateway: answers narrow typed questions about a piece of text with probabilities in a fraction of a second, and writes no text. $0.042 per 1M input tokens, output free. The judge falls back to it when no other decision model is connected."
    },
    {
      "id": "microsoft/microsoft-decision-1",
      "name": "Microsoft Decision-1",
      "reasoning": false,
      "input": [
        "text"
      ],
      "contextWindow": 32768,
      "cost": {
        "input": 0.042,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "tokenizerFamily": "vercel-microsoft-decision",
      "capabilities": {
        "agentic": "limited",
        "vision": "unsupported",
        "judgement": "limited",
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
      "tagline": "Microsoft's decision model, through Vercel",
      "description": "Microsoft Decision-1 through Vercel AI Gateway, served by Azure: typed answers with probabilities, no text. In public preview. $0.042 per 1M input tokens. Judges when chosen under Admin, Models, Decision Models."
    },
    {
      "id": "perplexity/pplx-decider-v1.2",
      "name": "Perplexity Decider 1.2",
      "reasoning": false,
      "input": [
        "text"
      ],
      "contextWindow": 262144,
      "cost": {
        "input": 0.02,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "tokenizerFamily": "vercel-perplexity-decider",
      "capabilities": {
        "agentic": "limited",
        "vision": "unsupported",
        "judgement": "limited",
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
      "tagline": "Perplexity's decision model, the cheapest, through Vercel",
      "description": "Perplexity Decider 1.2 through Vercel AI Gateway: typed answers with probabilities, no text, with a 262K-token context. $0.02 per 1M input tokens. Judges when chosen under Admin, Models, Decision Models."
    },
    {
      "id": "openai/gpt-6-luna-decisions",
      "name": "GPT-6 Luna Decisions",
      "reasoning": false,
      "input": [
        "text"
      ],
      "contextWindow": 1050000,
      "cost": {
        "input": 0.1,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "tokenizerFamily": "vercel-openai-decisions",
      "capabilities": {
        "agentic": "limited",
        "vision": "unsupported",
        "judgement": "limited",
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
      "releasedAt": "2026-10-22",
      "tagline": "OpenAI's Decisions API, through Vercel",
      "description": "GPT-6 Luna on OpenAI's Decisions API through Vercel AI Gateway: typed answers with probabilities, no text. $0.10 per 1M input tokens. Judges when chosen under Admin, Models, Decision Models."
    },
    {
      "id": "google/gemini-decision-1",
      "name": "Gemini Decision 1",
      "reasoning": false,
      "input": [
        "text",
        "image",
        "document"
      ],
      "minRuntimeVersion": "4.0.24",
      "contextWindow": 262144,
      "cost": {
        "input": 0.1,
        "output": 0,
        "cacheRead": 0.1,
        "cacheWrite": 0
      },
      "tokenizerFamily": "vercel-google-decision",
      "capabilities": {
        "agentic": "limited",
        "judgement": "limited",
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
      "releasedAt": "2026-11-11",
      "tagline": "Google's decision model, through Vercel",
      "description": "Gemini Decision 1 from Google through Vercel AI Gateway: typed answers with probabilities, no text, with a 262K-token context. $0.10 per 1M input tokens. Judges when chosen under Admin, Models, Decision Models.",
      "docs": "https://vercel.com/ai-gateway/models/gemini-decision-1"
    }
  ],
  "superseded": {
    "anthropic/claude-opus-4": "anthropic/claude-opus-5.5",
    "anthropic/claude-opus-4.5": "anthropic/claude-opus-5.5",
    "anthropic/claude-opus-4.7": "anthropic/claude-opus-5.5",
    "anthropic/claude-opus-4.8": "anthropic/claude-opus-5.5",
    "anthropic/claude-opus-5": "anthropic/claude-opus-5.5",
    "anthropic/claude-fable-5": "anthropic/claude-fable-5.2",
    "anthropic/claude-fable-5.1": "anthropic/claude-fable-5.2",
    "anthropic/claude-sonnet-5": "anthropic/claude-sonnet-5.5",
    "anthropic/claude-sonnet-4": "anthropic/claude-sonnet-5.5",
    "anthropic/claude-sonnet-4.5": "anthropic/claude-sonnet-5.5",
    "anthropic/claude-sonnet-4.6": "anthropic/claude-sonnet-5.5",
    "openai/gpt-5.4": "openai/gpt-6-sol",
    "openai/gpt-5.5": "openai/gpt-6-sol",
    "openai/gpt-5.6-sol": "openai/gpt-6-sol",
    "openai/gpt-5.6-terra": "openai/gpt-6.1-terra",
    "openai/gpt-5.4-mini": "openai/gpt-6-luna",
    "openai/gpt-5.4-nano": "openai/gpt-6-luna",
    "openai/gpt-5.6-luna": "openai/gpt-6-luna",
    "openai/gpt-5.4-pro": "openai/gpt-6.2-astra",
    "openai/gpt-5.5-pro": "openai/gpt-6.2-astra",
    "openai/gpt-6-astra": "openai/gpt-6.2-astra",
    "openai/gpt-6.1-sol": "openai/gpt-6.2-sol",
    "google/gemini-3.7-flash": "google/gemini-3.8-flash",
    "google/gemini-3.6-flash": "google/gemini-3.8-flash",
    "google/gemini-3.5-flash": "google/gemini-3.8-flash"
  },
  "removed": [],
  "disabled": []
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
      "releasedAt": "2026-08-13",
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
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
      "forcedToolChoice": false,
      "releasedAt": "2026-09-22",
      "tagline": "Anthropic's Opus, for long-running agentic coding, through OpenCode Zen",
      "description": "Claude Opus 5.5 through OpenCode Zen: Anthropic's Opus for long-running agentic coding and knowledge work, with a 1M-token context, 128K output, vision and PDF input, at Anthropic's own price. Adaptive thinking is always on. $4/$20 per 1M tokens, $0.20 cache reads, $5 cache writes.",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "claude-fable-5-2",
      "name": "Claude Fable 5.2",
      "family": "claude-fable-5.2",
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
        "input": 8,
        "output": 40,
        "cacheRead": 0.2,
        "cacheWrite": 10
      },
      "grades": {
        "power": 10,
        "speed": 3,
        "speedBasis": "estimate",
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
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
      "forcedToolChoice": false,
      "releasedAt": "2026-11-09",
      "tagline": "Top-tier Claude for demanding reasoning and long-horizon agentic work, through Zen",
      "description": "Claude Fable 5.2 through OpenCode Zen: the Mythos-class tier above Opus, which Anthropic reports is a step above Opus 5.5 in almost all the capabilities it evaluated, built for demanding reasoning and long-horizon agentic work, with a 1M-token context, 128K output, vision and PDF input, at Anthropic's own price. At twice Opus 5.5's price, route it at work that earns it. $8/$40 per 1M tokens, $0.20 cache reads, $10 cache writes.",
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
      "thinkingOff": {
        "type": "disabled"
      },
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
      "releasedAt": "2026-06-30",
      "tagline": "Near-Opus Claude at Sonnet price, through Zen",
      "description": "Claude Sonnet 5 through OpenCode Zen: Anthropic's latest Sonnet, near Opus quality on coding and agentic work, with a 1M-token context, 128K output, vision and PDF input, at Anthropic's own price. $2/$10 per 1M tokens, $0.20 cache reads, $2.50 cache writes.",
      "knowledgeCutoff": "2026-01"
    },
    {
      "id": "claude-opus-4-6",
      "name": "Claude Opus 4.6",
      "family": "claude-opus-4.6",
      "manualOnly": true,
      "minRuntimeVersion": "4.0.45",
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
        "input": 5,
        "output": 25,
        "cacheRead": 0.5,
        "cacheWrite": 6.25
      },
      "grades": {
        "power": 6,
        "speed": 3,
        "speedBasis": "estimate",
        "cost": 9
      },
      "tokenizerFamily": "opencode-anthropic-pre-4.7",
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
        "adaptive": true,
        "note": "Thinking is off by default; adaptive thinking supports low, medium, high (default) and max effort."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "thinkingOff": {
        "type": "disabled"
      },
      "releasedAt": "2026-02-05",
      "tagline": "Legacy Claude Opus 4.6 (pre-4.7 tokenizer) through OpenCode Zen",
      "description": "Claude Opus 4.6 through OpenCode Zen: Anthropic's legacy 4.6-generation Opus model with a 1M-token context, 128K output, vision, PDF input and adaptive thinking (off by default, effort up to max), at Anthropic's own price. Uses the pre-4.7 tokenizer. $5/$25 per 1M tokens, $0.50 cache reads, $6.25 cache writes.",
      "knowledgeCutoff": "2025-05"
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
      "compat": {
        "supportsStrictMode": true
      },
      "releasedAt": "2026-09-22",
      "tagline": "OpenAI's GPT-6 coding and agent model, through Zen",
      "description": "GPT-6 Sol through OpenCode Zen: OpenAI's GPT-6 model for complex coding and agentic work, with a 1.05M-token context (922K of it input), 128K output and vision, at OpenAI's own price. $2/$10 per 1M tokens up to 272K tokens, double input above.",
      "knowledgeCutoff": "2026-04-20"
    },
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
      "compat": {
        "supportsStrictMode": true
      },
      "releasedAt": "2026-09-22",
      "tagline": "OpenAI's most efficient GPT-6, through Zen",
      "description": "GPT-6 Luna through OpenCode Zen: OpenAI's most efficient GPT-6 model, for high-volume and lightweight agentic work, with a 1.05M-token context (922K of it input), 128K output and vision, at OpenAI's own price. $0.10/$0.50 per 1M tokens up to 272K tokens.",
      "knowledgeCutoff": "2026-05-18"
    },
    {
      "id": "gpt-6.2-sol",
      "name": "GPT-6.2 Sol",
      "family": "gpt-6.2-sol",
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
        "cacheRead": 0.1,
        "cacheWrite": 2.5
      },
      "grades": {
        "power": 8,
        "speed": 5,
        "speedBasis": "estimate",
        "cost": 7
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
        "default": "high"
      },
      "compat": {
        "supportsStrictMode": true
      },
      "releasedAt": "2026-11-17",
      "tagline": "OpenAI's everyday GPT-6.2 for coding and agents, through Zen",
      "description": "GPT-6.2 Sol through OpenCode Zen: OpenAI's efficient, versatile GPT-6.2 model for everyday coding, writing and multistep agent work, the successor to GPT-6.1 Sol, with a 1.05M-token context (922K of it input), 128K output and vision, at OpenAI's own price. $2/$10 per 1M tokens up to 272K tokens, double input above. Thinking cannot be switched off.",
      "knowledgeCutoff": "2026-06-01"
    },
    {
      "id": "gpt-6.2-astra",
      "name": "GPT-6.2 Astra",
      "family": "gpt-6.2-astra",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1050000,
      "maxTokens": 128000,
      "cost": {
        "input": 8,
        "output": 40,
        "cacheRead": 0.4,
        "cacheWrite": 10
      },
      "grades": {
        "power": 9,
        "speed": 4,
        "speedBasis": "estimate",
        "cost": 9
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
      "compat": {
        "supportsStrictMode": true
      },
      "releasedAt": "2026-11-17",
      "tagline": "OpenAI's GPT-6.2 frontier tier, at 4x GPT-6.2 Sol's price, through Zen",
      "description": "GPT-6.2 Astra through OpenCode Zen: OpenAI's frontier GPT-6.2 model for the hardest reasoning, coding, professional and scientific work, the successor to GPT-6 Astra at a lower price, with a 1.05M-token context (922K of it input), 128K output and vision, at OpenAI's own price. At four times GPT-6.2 Sol's price, route it at work that earns it. $8/$40 per 1M tokens up to 272K tokens.",
      "knowledgeCutoff": "2026-05-18"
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
        "default": "medium"
      },
      "releasedAt": "2026-09-02",
      "tagline": "Google's current Gemini Flash, through Zen",
      "description": "Gemini 3.8 Flash through OpenCode Zen: Google's current Flash model for agentic and coding work, with a 1M-token context, 64K output, vision and PDF input. $1.50/$7.50 per 1M tokens, $0.15 cache reads."
    },
    {
      "id": "gemini-4-carbon",
      "name": "Gemini 4 Carbon",
      "family": "gemini-4-carbon",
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
        "input": 4,
        "output": 20,
        "cacheRead": 0.2,
        "cacheWrite": 0
      },
      "grades": {
        "power": 10,
        "speed": 2,
        "speedBasis": "estimate",
        "cost": 8
      },
      "tokenizerFamily": "opencode-google-gemini-4",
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
        "default": "medium"
      },
      "releasedAt": "2026-11-10",
      "knowledgeCutoff": "2026-03",
      "tagline": "Google's strongest reasoning model, through Zen",
      "description": "Gemini 4 Carbon through OpenCode Zen: Google's strongest reasoning model, for sustained agentic coding, multimodal knowledge work, scientific reasoning and cybersecurity defence, with a 1M-token window shared by input, thinking and output, 64K output, vision and PDF input. It spends more thinking tokens per turn than Gemini 4 Argon. $4/$20 per 1M tokens, $0.20 cache reads; Zen shows Google's introductory half price ($2/$10) through 30 Nov 2026."
    },
    {
      "id": "gemini-4-argon",
      "name": "Gemini 4 Argon",
      "family": "gemini-4-argon",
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
        "input": 4,
        "output": 20,
        "cacheRead": 0.2,
        "cacheWrite": 0
      },
      "grades": {
        "power": 9,
        "speed": 3,
        "speedBasis": "estimate",
        "cost": 8
      },
      "tokenizerFamily": "opencode-google-gemini-4",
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
        "default": "medium"
      },
      "releasedAt": "2026-10-13",
      "knowledgeCutoff": "2026-03",
      "tagline": "Efficient Gemini 4 frontier reasoning, through Zen",
      "description": "Gemini 4 Argon through OpenCode Zen: Google's efficient Gemini 4 frontier reasoning model, for complex coding, agentic, maths and science work, with faster responses and fewer thinking tokens per turn than Gemini 4 Carbon at the same price. A 1M-token window shared by input, thinking and output, 64K output, vision and PDF input. $4/$20 per 1M tokens, $0.20 cache reads; Zen shows Google's introductory half price ($2/$10) through 30 Nov 2026."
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
      "tagline": "Moonshot's previous 1M-context flagship, through Zen",
      "description": "Kimi K3 through OpenCode Zen: Moonshot's previous open-weight 1M-context flagship with vision, strong on long-horizon coding and agentic work. It always thinks at max effort here. $3/$15 per 1M tokens, $0.30 cache reads."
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
        "default": "high",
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
        "default": "high",
        "note": "Always thinks; effort is low, high or max."
      },
      "releasedAt": "2026-08-26",
      "tagline": "Z.ai's multimodal GLM-5 at flash price, through Zen",
      "description": "GLM-5.3 Flash through OpenCode Zen: Z.ai's first natively multimodal GLM-5, with a 1M-token context and 131K output. $0.15/$0.50 per 1M tokens, $0.03 cache reads."
    }
  ],
  "superseded": {
    "claude-opus-4-5": "claude-opus-5-5",
    "claude-opus-4-7": "claude-opus-5-5",
    "claude-opus-4-8": "claude-opus-5-5",
    "claude-opus-5": "claude-opus-5-5",
    "claude-fable-5": "claude-fable-5-2",
    "claude-fable-5-1": "claude-fable-5-2",
    "claude-sonnet-4": "claude-sonnet-5",
    "claude-sonnet-4-5": "claude-sonnet-5",
    "claude-sonnet-4-6": "claude-sonnet-5",
    "gpt-5.4": "gpt-6-sol",
    "gpt-5.5": "gpt-6-sol",
    "gpt-5.6-sol": "gpt-6-sol",
    "gpt-5.6-terra": "gpt-6-sol",
    "gpt-5.4-mini": "gpt-6-luna",
    "gpt-5.4-nano": "gpt-6-luna",
    "gpt-5.6-luna": "gpt-6-luna",
    "gpt-5.4-pro": "gpt-6.2-astra",
    "gpt-5.5-pro": "gpt-6.2-astra",
    "gpt-6-astra": "gpt-6.2-astra",
    "gpt-6.1-sol": "gpt-6.2-sol",
    "gemini-3.5-flash": "gemini-3.8-flash",
    "gemini-3.6-flash": "gemini-3.8-flash",
    "gemini-3.7-flash": "gemini-3.8-flash",
    "glm-5.2": "glm-5.3",
    "glm-5.1": "glm-5.3",
    "glm-5": "glm-5.3-flash"
  },
  "removed": [],
  "disabled": []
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
      "tagline": "Moonshot's previous 1M-context flagship on the Go plan",
      "description": "Kimi K3 on OpenCode Go: Moonshot's previous open-weight 1M-context flagship with vision, strong on long-horizon coding and agentic work. It always thinks at max effort here. Covered by the Go subscription, with a $15 monthly limit (about 490 requests a month)."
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
        "default": "high",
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
        "default": "high",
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
    },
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
      "compat": {
        "supportsStrictMode": true
      },
      "releasedAt": "2026-09-22",
      "tagline": "OpenAI's most efficient GPT-6 on the Go plan",
      "description": "GPT-6 Luna on OpenCode Go: OpenAI's most efficient GPT-6 model, for high-volume and lightweight agentic work, with a 1.05M-token context (922K of it input), 128K output and vision. Covered by the Go subscription, with a $15 monthly limit (about 21,130 requests a month).",
      "knowledgeCutoff": "2026-05-18"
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
    "gpt-5.6-luna": "gpt-6-luna"
  },
  "removed": [],
  "disabled": []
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
      "tagline": "Moonshot's previous 1M-context flagship, served by Together via Hugging Face",
      "description": "Kimi K3 through Hugging Face, served by Together: Moonshot's previous open-weight 1M-context flagship with vision, strong on long-horizon coding and agentic work. $3/$15 per 1M tokens.",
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
    "keys": "https://github.com/settings/personal-access-tokens/new",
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
    "plan": "always",
    "agentUseDefault": "on",
    "termsCheckedAt": "2026-12",
    "training": {
      "subscription": {
        "trains": "if_on",
        "setting": "github.com › Profile picture › Copilot settings › Allow GitHub to use my data for AI model training",
        "steps": [
          "On GitHub, click your profile picture in the upper-right corner and select Copilot settings (or go to https://github.com/settings/copilot).",
          "Open the Allow GitHub to use my data for AI model training dropdown menu.",
          "Select Disabled (this setting is hidden on Copilot Business and Copilot Enterprise seats, where training is off under GitHub's Data Protection Agreement)."
        ],
        "link": "https://docs.github.com/en/copilot/how-tos/manage-your-account/manage-policies#model-training-and-improvements"
      }
    }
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
      "id": "claude-sonnet-5.5",
      "name": "Claude Sonnet 5.5",
      "family": "claude-sonnet-5.5",
      "recommended": true,
      "api": "anthropic-messages",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 200000,
      "maxTokens": 128000,
      "cost": {
        "input": 2,
        "output": 10,
        "cacheRead": 0.1,
        "cacheWrite": 2.5
      },
      "grades": {
        "power": 7,
        "speed": 6,
        "speedBasis": "estimate",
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
        "note": "Thinks by default; Anthropic's own default effort is high."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
      "forcedToolChoice": false,
      "releasedAt": "2026-09-28",
      "tagline": "Fast Claude for everyday coding and agent work, on your Copilot plan",
      "description": "Claude Sonnet 5.5 on GitHub Copilot: Anthropic's successor to Sonnet 5, strongest at well-scoped everyday work such as building features and fixing bugs, with adaptive thinking on by default. Draws your plan's AI credits at $2/$10 per 1M tokens in/out. Needs Copilot Pro or higher.",
      "docs": "https://docs.github.com/en/copilot/reference/ai-models/supported-models",
      "knowledgeCutoff": "2026-06"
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
      "contextWindow": 200000,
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
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
      "forcedToolChoice": false,
      "releasedAt": "2026-09-22",
      "tagline": "Claude Opus for long-running agentic work, on your Copilot plan",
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
      "contextWindow": 200000,
      "maxTokens": 64000,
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
      "description": "Claude Fable 5.1 on GitHub Copilot: Anthropic's previous Fable model, for substantial long-running coding and research. Anthropic retains its prompts and outputs by default, unlike the other Claude models on Copilot. Draws your plan's AI credits at $10/$50 per 1M tokens in/out, so route it at work that earns it.",
      "knowledgeCutoff": "2026-06"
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
      "contextWindow": 272000,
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
        "default": "medium"
      },
      "compat": {
        "supportsStrictMode": true
      },
      "releasedAt": "2026-09-03",
      "tagline": "The first GPT-6 Astra, at 5x GPT-6 Sol's rate",
      "description": "GPT-6 Astra on GitHub Copilot: OpenAI's first GPT-6 Astra, for long-horizon coding and agentic work. Draws your plan's AI credits at $10/$50 per 1M tokens in/out, five times GPT-6 Sol. GPT-6.2 Astra is newer and draws less, at $8/$40.",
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
      "contextWindow": 272000,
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
        "default": "medium"
      },
      "compat": {
        "supportsStrictMode": true
      },
      "releasedAt": "2026-09-22",
      "tagline": "Workhorse GPT-6 for coding, on your Copilot plan",
      "description": "GPT-6 Sol on GitHub Copilot: OpenAI's workhorse GPT-6 for interactive and agentic coding, with careful multistep validation. Draws your plan's AI credits at $2/$10 per 1M tokens in/out, below every GPT-5 generation model on Copilot.",
      "knowledgeCutoff": "2026-04-20"
    },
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
      "contextWindow": 272000,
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
        "default": "medium"
      },
      "compat": {
        "supportsStrictMode": true
      },
      "releasedAt": "2026-09-22",
      "tagline": "The cheapest model on Copilot, for quick high-volume work",
      "description": "GPT-6 Luna on GitHub Copilot: OpenAI's most efficient GPT-6, for quick, focused tasks. Draws your plan's AI credits at $0.10/$0.50 per 1M tokens in/out, the lowest rate on Copilot.",
      "knowledgeCutoff": "2026-05-18"
    },
    {
      "id": "gpt-6.1-sol",
      "name": "GPT-6.1 Sol",
      "family": "gpt-6.1-sol",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 272000,
      "maxTokens": 128000,
      "cost": {
        "input": 2,
        "output": 10,
        "cacheRead": 0.1,
        "cacheWrite": 2.5
      },
      "grades": {
        "power": 8,
        "speed": 5,
        "speedBasis": "estimate",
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
        "default": "medium"
      },
      "compat": {
        "supportsStrictMode": true
      },
      "releasedAt": "2026-09-29",
      "tagline": "The previous Sol, GPT-6.1, on your Copilot plan",
      "description": "GPT-6.1 Sol on GitHub Copilot: OpenAI's GPT-6.1 model for complex coding, computer use and professional work. Draws your plan's AI credits at $2/$10 per 1M tokens in/out, the same as GPT-6 Sol and GPT-6.2 Sol, which is the newer Sol. Thinking cannot be switched off.",
      "knowledgeCutoff": "2026-04-30"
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
      "contextWindow": 200000,
      "maxTokens": 65536,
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
      "id": "gemini-4-argon",
      "name": "Gemini 4 Argon",
      "family": "gemini-4-argon",
      "api": "openai-completions",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 200000,
      "maxTokens": 65536,
      "cost": {
        "input": 2,
        "output": 10,
        "cacheRead": 0.1,
        "cacheWrite": 0
      },
      "grades": {
        "power": 9,
        "speed": 3,
        "speedBasis": "estimate",
        "cost": 7
      },
      "tokenizerFamily": "google-gemini-4",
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
      "releasedAt": "2026-10-13",
      "knowledgeCutoff": "2026-03",
      "tagline": "Efficient Gemini 4 frontier reasoning, on your Copilot plan",
      "description": "Gemini 4 Argon on GitHub Copilot: Google's efficient Gemini 4 frontier reasoning model, for complex coding, agentic, maths and science work, with faster responses and fewer thinking tokens per turn than Gemini 4 Carbon. Draws your plan's AI credits at $2/$10 per 1M tokens in/out, a promotional rate until 1 December 2026."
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
      "contextWindow": 917504,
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
          "adaptive"
        ],
        "native": "adaptive",
        "default": "adaptive",
        "adaptive": true,
        "note": "Always thinks; its effort setting is not wired on this endpoint yet."
      },
      "releasedAt": "2026-07-16",
      "tagline": "Moonshot's previous open flagship, on your Copilot plan",
      "description": "Kimi K3 on GitHub Copilot: Moonshot AI's previous open-weight flagship for multi-step agent work across large codebases, always thinking. Draws your plan's AI credits at $3/$15 per 1M tokens in/out."
    },
    {
      "id": "gpt-4.1",
      "name": "GPT-4.1",
      "family": "gpt-4.1",
      "api": "openai-completions",
      "reasoning": false,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 64000,
      "maxTokens": 16384,
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "grades": {
        "power": 3,
        "speed": 6,
        "cost": 0
      },
      "tokenizerFamily": "openai-o200k",
      "capabilities": {
        "agentic": "limited",
        "coding": "limited"
      },
      "effort": {
        "levels": [
          "off"
        ],
        "native": "off",
        "default": "off"
      },
      "tagline": "Included on every Copilot plan, Copilot Free too",
      "description": "GPT-4.1 on GitHub Copilot: OpenAI's earlier general model, served on every Copilot plan at no AI credits. On Copilot Free it is the one model Arc's own agents can use, since Free reaches GitHub's other models only through auto selection in GitHub's own apps. Not a reasoning model, and weaker at long tool loops than the current rows.",
      "docs": "https://docs.github.com/en/copilot/reference/ai-models/supported-models"
    }
  ],
  "superseded": {
    "gpt-5.3-codex": "gpt-6-sol",
    "gpt-6.1-terra": "gpt-6-sol",
    "gpt-6.2-astra": "gpt-6-astra",
    "gpt-6.2-sol": "gpt-6.1-sol",
    "gemini-4-carbon": "gemini-4-argon",
    "grok-4.7": "claude-sonnet-5.5",
    "claude-sonnet-5": "claude-sonnet-5.5",
    "claude-opus-5": "claude-opus-5.5",
    "claude-opus-4.8": "claude-opus-5.5",
    "claude-opus-4.7": "claude-opus-5.5",
    "claude-opus-4.6": "claude-opus-5.5",
    "claude-opus-4.5": "claude-opus-5.5",
    "claude-sonnet-4.6": "claude-sonnet-5.5",
    "claude-sonnet-4.5": "claude-sonnet-5.5",
    "claude-sonnet-4": "claude-sonnet-5.5",
    "claude-fable-5": "claude-fable-5.1",
    "gpt-5.6-sol": "gpt-6-sol",
    "gpt-5.6-terra": "gpt-6-sol",
    "gpt-5.5": "gpt-6-sol",
    "gpt-5.4": "gpt-6-sol",
    "gpt-5.2": "gpt-6-sol",
    "gpt-5": "gpt-6-sol",
    "gpt-4o": "gpt-6-sol",
    "o3": "gpt-6-sol",
    "o1": "gpt-6-sol",
    "gpt-5.2-codex": "gpt-6-sol",
    "gpt-5.1": "gpt-6-sol",
    "gpt-5.1-codex": "gpt-6-sol",
    "gpt-5.1-codex-max": "gpt-6-sol",
    "gpt-5.1-codex-mini": "gpt-6-sol",
    "gpt-5-codex": "gpt-6-sol",
    "gpt-5.6-luna": "gpt-6-luna",
    "gpt-5.4-mini": "gpt-6-luna",
    "gpt-5.4-nano": "gpt-6-luna",
    "gpt-5-mini": "gpt-6-luna",
    "o4-mini": "gpt-6-luna",
    "o3-mini": "gpt-6-luna",
    "o1-mini": "gpt-6-luna",
    "gpt-4.1-mini": "gpt-6-luna",
    "gpt-4.1-nano": "gpt-6-luna",
    "gemini-3.7-flash": "gemini-3.8-flash",
    "gemini-3.6-flash": "gemini-3.8-flash",
    "gemini-3.5-flash": "gemini-3.8-flash",
    "gemini-3.1-pro-preview": "gemini-3.8-flash",
    "gemini-3-pro-preview": "gemini-3.8-flash",
    "gemini-3-flash-preview": "gemini-3.8-flash",
    "gemini-2.5-pro": "gemini-3.8-flash",
    "grok-4.6": "claude-sonnet-5.5",
    "grok-4.5": "claude-sonnet-5.5",
    "kimi-k2.7-code": "kimi-k3"
  },
  "removed": [],
  "disabled": []
}
`,
  "amazon-bedrock": `{
  "provider": "amazon-bedrock",
  "links": {
    "models": "https://docs.aws.amazon.com/bedrock/latest/userguide/model-cards.html",
    "pricing": "https://aws.amazon.com/bedrock/pricing/",
    "deprecations": "https://docs.aws.amazon.com/bedrock/latest/userguide/model-lifecycle.html",
    "docs": "https://docs.aws.amazon.com/bedrock/latest/userguide/what-is-bedrock.html",
    "status": "https://health.aws.amazon.com/health/status",
    "keys": "https://console.aws.amazon.com/bedrock/home#/api-keys/long-term/create",
    "terms": "https://aws.amazon.com/service-terms/",
    "dataUse": "https://docs.aws.amazon.com/bedrock/latest/userguide/data-protection.html",
    "modelsEndpoint": {
      "url": "https://bedrock.us-east-1.amazonaws.com/foundation-models",
      "auth": "sign-in"
    }
  },
  "billing": {
    "perToken": true,
    "plan": false
  },
  "speedSource": {
    "basis": "borrowed",
    "note": "Artificial Analysis publishes no Bedrock timing for these models except Nova 2 Lite, which only Amazon serves; the other rows take the model's own timing from its maker's API row, or say they are estimates"
  },
  "models": [
    {
      "id": "global.anthropic.claude-opus-5-5",
      "name": "Claude Opus 5.5",
      "family": "claude-opus-5.5",
      "recommended": true,
      "api": "bedrock-converse-stream",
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
          "adaptive"
        ],
        "native": "adaptive",
        "default": "medium",
        "adaptive": true,
        "note": "Always thinks; reasoning cannot be switched off. Bedrock's own default effort is medium."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
      "params": {
        "cachePoint": {
          "type": "default",
          "ttl": "1h"
        }
      },
      "forcedToolChoice": false,
      "releasedAt": "2026-09-22",
      "tagline": "Claude Opus for long-running agentic coding and knowledge work",
      "description": "Claude Opus 5.5 (22 Sep 2026) on Amazon Bedrock, through the Global cross-Region inference profile: Anthropic's latest Opus, built for long-running agentic coding and knowledge work. 1M-token context, 128K output, adaptive thinking always on. Bedrock's Global price, $4/$20 per 1M tokens with $0.20 cache reads.",
      "docs": "https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-opus-5-5.html",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "global.anthropic.claude-fable-5-2",
      "name": "Claude Fable 5.2",
      "family": "claude-fable-5.2",
      "api": "bedrock-converse-stream",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 8,
        "output": 40,
        "cacheRead": 0.2,
        "cacheWrite": 16
      },
      "grades": {
        "power": 10,
        "speed": 3,
        "speedBasis": "estimate",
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
          "adaptive"
        ],
        "native": "adaptive",
        "default": "medium",
        "adaptive": true,
        "note": "Always thinks; reasoning cannot be switched off (thinking disabled returns 400)."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
      "params": {
        "cachePoint": {
          "type": "default",
          "ttl": "1h"
        }
      },
      "forcedToolChoice": false,
      "releasedAt": "2026-11-09",
      "tagline": "Top-tier Claude for demanding reasoning and long-horizon agentic work",
      "description": "Claude Fable 5.2 (9 Nov 2026) on Amazon Bedrock, through the Global cross-Region inference profile: the Mythos-class tier above Opus, which Anthropic reports is a step above Opus 5.5 in almost all the capabilities it evaluated, built for demanding reasoning and long-horizon agentic work. 1M-token context, 128K output, adaptive thinking always on. Bedrock requires the account to opt in to AWS review (data retention mode aws_review). Bedrock's Global price, $8/$40 per 1M tokens with $0.20 cache reads, below Fable 5.1's $10/$50.",
      "docs": "https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-fable-5-2.html",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "global.anthropic.claude-sonnet-5-5",
      "name": "Claude Sonnet 5.5",
      "family": "claude-sonnet-5.5",
      "api": "bedrock-converse-stream",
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
        "cacheRead": 0.1,
        "cacheWrite": 4
      },
      "grades": {
        "power": 7,
        "speed": 5,
        "speedBasis": "estimate",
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
          "low",
          "medium",
          "high",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "medium",
        "adaptive": true,
        "note": "Thinks by default; Bedrock's default effort is high."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
      "params": {
        "cachePoint": {
          "type": "default",
          "ttl": "1h"
        },
        "bedrockRegions": [
          "us-east-1",
          "us-east-2",
          "us-west-1",
          "us-west-2",
          "ca-central-1",
          "ca-west-1",
          "eu-central-1",
          "eu-central-2",
          "eu-north-1",
          "eu-south-1",
          "eu-south-2",
          "eu-west-1",
          "eu-west-2",
          "eu-west-3",
          "ap-east-2",
          "ap-northeast-2",
          "ap-south-1",
          "ap-south-2",
          "ap-southeast-1",
          "ap-southeast-2",
          "ap-southeast-3",
          "ap-southeast-4",
          "ap-southeast-5",
          "ap-southeast-6",
          "ap-southeast-7",
          "il-central-1",
          "me-central-1",
          "me-south-1",
          "af-south-1",
          "sa-east-1",
          "mx-central-1"
        ]
      },
      "forcedToolChoice": false,
      "releasedAt": "2026-09-28",
      "tagline": "Fast Claude for everyday coding, documents and agent work",
      "description": "Claude Sonnet 5.5 (28 Sep 2026) on Amazon Bedrock, through the Global cross-Region inference profile: Anthropic's successor to Sonnet 5, strongest at well-scoped everyday work. Adaptive thinking on by default, a 1M-token context and 128K output. $2/$10 per 1M tokens with $0.10 cache reads (half the earlier $0.20 since 7 Oct 2026).",
      "docs": "https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-sonnet-5-5.html",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "global.anthropic.claude-haiku-5-5",
      "name": "Claude Haiku 5.5",
      "family": "claude-haiku-5.5",
      "api": "bedrock-converse-stream",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 0.1,
        "output": 0.5,
        "cacheRead": 0.01,
        "cacheWrite": 0.2
      },
      "grades": {
        "power": 4,
        "speed": 5,
        "speedBasis": "estimate",
        "cost": 3
      },
      "tokenizerFamily": "anthropic-4.7+",
      "capabilities": {
        "agentic": "native",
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
          "high",
          "xhigh",
          "max",
          "adaptive"
        ],
        "native": "adaptive",
        "default": "high",
        "adaptive": true,
        "note": "Thinks by default; Bedrock's own default effort is medium. Thinking off runs at high effort at most."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "thinkingOff": {
        "type": "disabled",
        "maxEffort": "high"
      },
      "refusedParams": [
        "temperature",
        "top_p",
        "top_k"
      ],
      "thinkingBinding": "prefix",
      "params": {
        "cachePoint": {
          "type": "default",
          "ttl": "1h"
        }
      },
      "releasedAt": "2026-10-07",
      "tagline": "Fastest, cheapest Claude, for high-volume and subagent work",
      "description": "Claude Haiku 5.5 (7 Oct 2026) on Amazon Bedrock, through the Global cross-Region inference profile: Anthropic's cheapest, fastest small model, for classification, routing, extraction, summaries and subagent tasks. Adaptive thinking with effort, which can be switched off, a 1M-token context and 128K output. $0.10/$0.50 per 1M tokens with $0.01 cache reads for prompts up to 100K tokens; a longer prompt bills five times that.",
      "docs": "https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-haiku-5-5.html",
      "knowledgeCutoff": "2026-06"
    },
    {
      "id": "global.anthropic.claude-opus-4-6-v1",
      "name": "Claude Opus 4.6",
      "family": "claude-opus-4.6",
      "manualOnly": true,
      "minRuntimeVersion": "4.0.45",
      "api": "bedrock-converse-stream",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 5,
        "output": 25,
        "cacheRead": 0.5,
        "cacheWrite": 10
      },
      "grades": {
        "power": 6,
        "speed": 3,
        "speedBasis": "estimate",
        "cost": 9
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
        "adaptive": true,
        "note": "Thinking is off by default; adaptive thinking supports low, medium, high (default) and max effort."
      },
      "compat": {
        "anthropicAdaptiveThinking": true
      },
      "thinkingOff": {
        "type": "disabled"
      },
      "params": {
        "cachePoint": {
          "type": "default",
          "ttl": "1h"
        }
      },
      "releasedAt": "2026-02-05",
      "tagline": "Legacy Claude Opus 4.6 (pre-4.7 tokenizer) for explicit selection",
      "description": "Claude Opus 4.6 (5 Feb 2026) on Amazon Bedrock, through the Global cross-Region inference profile: Anthropic's legacy 4.6-generation Opus model with a 1M-token context, 128K output, vision and adaptive thinking (off by default, effort up to max). Uses the pre-4.7 tokenizer. Bedrock's Global price, $5/$25 per 1M tokens with $0.50 cache reads and $10 one-hour cache writes.",
      "docs": "https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-opus-4-6.html",
      "knowledgeCutoff": "2025-05"
    },
    {
      "id": "global.zai.glm-5.3",
      "name": "GLM-5.3",
      "family": "glm-5.3",
      "api": "bedrock-converse-stream",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 1.68,
        "output": 5.28,
        "cacheRead": 0.312,
        "cacheWrite": 2.1
      },
      "grades": {
        "power": 8,
        "speed": 1,
        "cost": 7
      },
      "tokenizerFamily": "amazon-bedrock-glm-5.3",
      "capabilities": {
        "agentic": "native",
        "vision": "unsupported",
        "coding": "native",
        "reasoning": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high",
          "xhigh",
          "max"
        ],
        "native": "max",
        "default": "high",
        "note": "Always reasons; reasoning_effort low to max, and Bedrock's default is max."
      },
      "compat": {
        "bedrockReasoning": "reasoning-effort"
      },
      "params": {
        "bedrockRegions": [
          "us-east-1",
          "us-east-2",
          "us-west-2"
        ]
      },
      "forcedToolChoice": false,
      "releasedAt": "2026-08-26",
      "tagline": "Z.ai's GLM-5.3 flagship: reasoning-heavy engineering and agents",
      "description": "GLM-5.3 on Amazon Bedrock, through the Global cross-Region inference profile: Z.ai's open-weight flagship for complex software engineering and long-horizon agent tasks. 1M-token context, 128K output, reasoning always on with effort low to max. $1.68/$5.28 per 1M tokens. AWS limits access to eligible customers, so an account AWS has not enabled for it is refused.",
      "docs": "https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-zai-glm-5-3.html"
    },
    {
      "id": "global.moonshotai.kimi-k3",
      "name": "Kimi K3",
      "minRuntimeVersion": "4.0.8",
      "family": "kimi-k3",
      "api": "bedrock-converse-stream",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 3,
        "output": 15,
        "cacheRead": 0.3,
        "cacheWrite": 3.75
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 8
      },
      "tokenizerFamily": "amazon-bedrock-kimi-k3",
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
        "native": "max",
        "default": "high",
        "note": "Reasons by default; reasoning.effort none (off) to max, and Bedrock's default is max."
      },
      "compat": {
        "bedrockReasoning": "reasoning-object-effort"
      },
      "params": {
        "bedrockRegions": [
          "us-east-1",
          "us-east-2",
          "us-west-1",
          "us-west-2",
          "ca-central-1",
          "ca-west-1",
          "eu-central-1",
          "eu-central-2",
          "eu-north-1",
          "eu-south-1",
          "eu-south-2",
          "eu-west-1",
          "eu-west-2",
          "eu-west-3",
          "ap-east-2",
          "ap-northeast-1",
          "ap-northeast-2",
          "ap-northeast-3",
          "ap-south-1",
          "ap-south-2",
          "ap-southeast-1",
          "ap-southeast-2",
          "ap-southeast-3",
          "ap-southeast-4",
          "ap-southeast-5",
          "ap-southeast-6",
          "ap-southeast-7",
          "il-central-1",
          "me-central-1",
          "me-south-1",
          "af-south-1",
          "sa-east-1"
        ]
      },
      "forcedToolChoice": false,
      "releasedAt": "2026-07-16",
      "tagline": "Moonshot's previous open-weight flagship: 1M context, vision, reasoning",
      "description": "Kimi K3 on Amazon Bedrock, through the Global cross-Region inference profile: Moonshot AI's previous 2.8T-parameter open-weight flagship with native vision and a 1M-token context, for long-running coding and knowledge work. It reasons by default, with effort from off to max. No PDF or HTML attachments on this route. $3/$15 per 1M tokens.",
      "docs": "https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-moonshot-ai-kimi-k3.html"
    },
    {
      "id": "us.moonshotai.kimi-k3",
      "name": "Kimi K3 (US)",
      "minRuntimeVersion": "4.0.8",
      "family": "kimi-k3",
      "api": "bedrock-converse-stream",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 128000,
      "cost": {
        "input": 3.3,
        "output": 16.5,
        "cacheRead": 0.33,
        "cacheWrite": 4.125
      },
      "grades": {
        "power": 8,
        "speed": 0,
        "cost": 8
      },
      "tokenizerFamily": "amazon-bedrock-kimi-k3",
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
        "native": "max",
        "default": "high",
        "note": "Reasons by default; reasoning.effort none (off) to max, and Bedrock's default is max."
      },
      "compat": {
        "bedrockReasoning": "reasoning-object-effort"
      },
      "params": {
        "bedrockRegions": [
          "us-east-1",
          "us-east-2",
          "us-west-1",
          "us-west-2",
          "ca-central-1",
          "ca-west-1"
        ]
      },
      "forcedToolChoice": false,
      "releasedAt": "2026-07-16",
      "tagline": "Moonshot's previous open-weight flagship, kept in Bedrock's US geography",
      "description": "Kimi K3 on Amazon Bedrock, through the US Geo cross-Region inference profile, which routes requests only among US Regions (and, from Canada, the Canadian Region they start in) rather than worldwide: Moonshot AI's previous 2.8T-parameter open-weight flagship with native vision and a 1M-token context. It reasons by default, with effort from off to max. No PDF or HTML attachments on this route. $3.30/$16.50 per 1M tokens, 1.1 times the Global price. This profile caches prompts on its own: most of a new prompt is billed as a cache write ($4.125 per 1M tokens), and most of one sent again soon after, as a cache read ($0.33 per 1M).",
      "docs": "https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-moonshot-ai-kimi-k3.html"
    },
    {
      "id": "global.amazon.nova-2-lite-v1:0",
      "name": "Amazon Nova 2 Lite",
      "family": "amazon-nova-2-lite",
      "api": "bedrock-converse-stream",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1000000,
      "maxTokens": 64000,
      "cost": {
        "input": 0.3,
        "output": 2.5,
        "cacheRead": 0.075,
        "cacheWrite": 0.3
      },
      "grades": {
        "power": 2,
        "speed": 4,
        "speedBasis": "measured",
        "cost": 5
      },
      "tokenizerFamily": "amazon-bedrock-nova-2-lite",
      "capabilities": {
        "agentic": "limited",
        "chat": "native"
      },
      "effort": {
        "levels": [
          "off",
          "low",
          "medium",
          "high"
        ],
        "native": "off",
        "default": "medium",
        "note": "Bedrock's default is off; Player One starts it at medium. At high, Bedrock refuses a token limit or sampling settings, so the request carries none and output is uncapped."
      },
      "compat": {
        "bedrockReasoning": "reasoning-config"
      },
      "params": {
        "cachePoint": {
          "type": "default",
          "fields": [
            "system",
            "messages"
          ]
        },
        "bedrockRegions": [
          "us-east-1",
          "us-east-2",
          "us-west-2"
        ]
      },
      "releasedAt": "2025-12-02",
      "tagline": "Amazon's low-cost multimodal model with optional reasoning",
      "description": "Amazon Nova 2 Lite (2 Dec 2025) on Amazon Bedrock, through the Global cross-Region inference profile: Amazon's cost-efficient multimodal model for simple automation, document processing and customer support. 1M-token context, 64K output. Bedrock leaves reasoning off by default; Player One starts it at medium effort, with off, low and high to choose; at high the output has no cap. $0.30/$2.50 per 1M tokens with $0.075 cache reads from the US regions; the Global price is higher from EU and Asia Pacific regions.",
      "docs": "https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-2-lite.html",
      "knowledgeCutoff": "2025-10"
    },
    {
      "id": "mistral.mistral-large-3-675b-instruct",
      "name": "Mistral Large 3",
      "family": "mistral-large-3",
      "api": "bedrock-converse-stream",
      "reasoning": false,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 256000,
      "maxTokens": 32000,
      "cost": {
        "input": 0.5,
        "output": 1.5,
        "cacheRead": 0.5,
        "cacheWrite": 0.5
      },
      "grades": {
        "power": 2,
        "speed": 5,
        "cost": 6
      },
      "tokenizerFamily": "amazon-bedrock-mistral-large-3",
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
      "params": {
        "bedrockRegions": [
          "us-east-1",
          "us-east-2",
          "us-west-2"
        ]
      },
      "forcedToolChoice": false,
      "releasedAt": "2025-12-02",
      "tagline": "Mistral's open multimodal generalist",
      "description": "Mistral Large 3 (2 Dec 2025) on Amazon Bedrock, In-Region: Mistral AI's 675B open-weight multimodal model with a 256K context and 32K output, and no reasoning mode. Served in us-east-1, us-east-2 and us-west-2, not in eu-central-1 or eu-west-1. $0.50/$1.50 per 1M tokens.",
      "docs": "https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-mistral-ai-mistral-large-3.html"
    },
    {
      "id": "deepseek.v3.2",
      "name": "DeepSeek V3.2",
      "family": "deepseek-v3.2",
      "api": "bedrock-converse-stream",
      "reasoning": false,
      "input": [
        "text"
      ],
      "contextWindow": 163840,
      "maxTokens": 8000,
      "cost": {
        "input": 0.62,
        "output": 1.85,
        "cacheRead": 0.62,
        "cacheWrite": 0.62
      },
      "grades": {
        "power": 3,
        "speed": 5,
        "speedBasis": "estimate",
        "cost": 6
      },
      "tokenizerFamily": "amazon-bedrock-deepseek-v3.2",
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
        "default": "off",
        "note": "Bedrock documents no reasoning control; served as it answers by default."
      },
      "params": {
        "bedrockRegions": [
          "us-east-1",
          "us-east-2",
          "us-west-2"
        ]
      },
      "forcedToolChoice": false,
      "releasedAt": "2025-12-01",
      "tagline": "DeepSeek's open-weight generalist, without reasoning",
      "description": "DeepSeek V3.2 (1 Dec 2025) on Amazon Bedrock, In-Region: DeepSeek's mixture-of-experts model for reasoning, coding and instruction following, served with no reasoning control. 160K context, 8K output, text only. $0.62/$1.85 per 1M tokens in us-east-1, us-east-2 and us-west-2; other regions price it differently.",
      "docs": "https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-deepseek-deepseek-v3-2.html",
      "knowledgeCutoff": "2025-03"
    }
  ],
  "superseded": {
    "global.anthropic.claude-opus-4-5-20251101-v1:0": "global.anthropic.claude-opus-5-5",
    "global.anthropic.claude-opus-4-7": "global.anthropic.claude-opus-5-5",
    "global.anthropic.claude-opus-4-8": "global.anthropic.claude-opus-5-5",
    "global.anthropic.claude-opus-5": "global.anthropic.claude-opus-5-5",
    "global.anthropic.claude-sonnet-4-20250514-v1:0": "global.anthropic.claude-sonnet-5-5",
    "global.anthropic.claude-sonnet-4-5-20250929-v1:0": "global.anthropic.claude-sonnet-5-5",
    "global.anthropic.claude-sonnet-4-6": "global.anthropic.claude-sonnet-5-5",
    "global.anthropic.claude-sonnet-5": "global.anthropic.claude-sonnet-5-5",
    "global.anthropic.claude-haiku-4-5-20251001-v1:0": "global.anthropic.claude-haiku-5-5",
    "global.anthropic.claude-fable-5": "global.anthropic.claude-fable-5-2",
    "global.anthropic.claude-fable-5-1": "global.anthropic.claude-fable-5-2"
  },
  "removed": [],
  "disabled": []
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
          "perMillionCharacters": 40
        },
        "releasedAt": "2024-12-18",
        "tagline": "Lowest latency, 32 languages",
        "sockets": [
          "text-to-speech"
        ]
      },
      {
        "id": "eleven_multilingual_v2",
        "name": "Eleven Multilingual v2",
        "price": {
          "perMillionCharacters": 80
        },
        "releasedAt": "2023-08-22",
        "tagline": "Lifelike quality, 29 languages",
        "sockets": [
          "text-to-speech"
        ]
      },
      {
        "id": "eleven_v4",
        "name": "Eleven v4",
        "defaultFor": [
          "narration"
        ],
        "price": {
          "perMillionCharacters": 80
        },
        "releasedAt": "2026-09-28",
        "tagline": "Most expressive, follows audio tags, 85 languages",
        "description": "ElevenLabs' highest-quality speech model, for narration, audiobooks and voiceovers. Takes audio tags such as [whispers]; stability and similarity are its only voice settings. Voices cloned before Eleven v4 sound best once retrained on it.",
        "docs": "https://elevenlabs.io/docs/overview/capabilities/text-to-speech/eleven-v4",
        "sockets": [
          "text-to-dialogue"
        ],
        "voiceSettings": [
          "stability",
          "similarity_boost"
        ]
      },
      {
        "id": "eleven_v4_turbo",
        "name": "Eleven v4 Turbo",
        "price": {
          "perMillionCharacters": 40
        },
        "releasedAt": "2026-09-28",
        "tagline": "Expressive at about 100 ms, 85 languages",
        "description": "The low-latency variant of Eleven v4, with its audio tags and expressive range. Stability and similarity are its only voice settings. Voices cloned before Eleven v4 sound best once retrained on it.",
        "docs": "https://elevenlabs.io/docs/overview/capabilities/text-to-speech/eleven-v4",
        "sockets": [
          "text-to-dialogue"
        ],
        "voiceSettings": [
          "stability",
          "similarity_boost"
        ]
      }
    ],
    "superseded": {
      "eleven_turbo_v2_5": "eleven_flash_v2_5",
      "eleven_monolingual_v1": "eleven_multilingual_v2",
      "eleven_v3": "eleven_v4"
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
        "default": "high",
        "note": "Always thinks; effort is reasoning_effort low, high or max, and Kimi K3's own default is max."
      },
      "releasedAt": "2026-07-16",
      "tagline": "Moonshot's previous open-weight flagship, on Synthetic",
      "description": "Kimi K3 on Synthetic: Moonshot AI's previous open-weight flagship with vision and always-on reasoning, strong on long-horizon coding and agentic work, served with a 512K-token context and 64K output. $3/$15 per 1M tokens, $0.45 cache reads."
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
        "default": "high",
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
        "default": "medium",
        "note": "Effort is reasoning_effort low, medium or xhigh. Synthetic documents no default; Player One starts at medium."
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
        "default": "medium",
        "note": "Effort is reasoning_effort low, medium or high. Synthetic documents no default; Player One starts at medium."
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
        "default": "medium",
        "note": "Effort is reasoning_effort low, medium or high. Synthetic documents no default; Player One starts at medium."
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
        "default": "medium",
        "note": "Effort is reasoning_effort low, medium or high. Synthetic documents no default; Player One starts at medium."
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
  perplexity: `{
  "provider": "perplexity",
  "links": {
    "models": "https://docs.perplexity.ai/docs/agent-api/models",
    "pricing": "https://docs.perplexity.ai/docs/getting-started/pricing",
    "changelog": "https://docs.perplexity.ai/docs/resources/changelog",
    "docs": "https://docs.perplexity.ai/docs/agent-api/quickstart",
    "status": "https://status.perplexity.com/",
    "keys": "https://console.perplexity.ai/project/keys",
    "terms": "https://www.perplexity.ai/hub/legal/perplexity-api-terms-of-service",
    "dataUse": "https://docs.perplexity.ai/docs/resources/privacy-security",
    "modelsEndpoint": {
      "url": "https://api.perplexity.ai/v1/models",
      "auth": "key"
    }
  },
  "account": {
    "termsNote": "Perplexity does not train on your content by default, and keeps zero data retention for eligible accounts under a written agreement. Its API terms let it switch off a key used by an application it judges competitive with Perplexity.",
    "billingNote": "Billed per token at Perplexity's own rates, and reasoning tokens bill as output. Player One uses none of Perplexity's per-call tools, so a turn costs tokens only. A new account is held to 1 request a second until you have bought $50 of credit."
  },
  "billing": {
    "perToken": true,
    "plan": false
  },
  "speedSource": {
    "basis": "borrowed",
    "note": "nothing measures this provider's endpoints; each row takes its model's timing on the maker's own API, or the median across the hosts Artificial Analysis measures for an open model, and the two rows with no such timing are estimates"
  },
  "models": [
    {
      "id": "perplexity/kimi-k3",
      "name": "Kimi K3",
      "family": "kimi-k3",
      "recommended": true,
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1048576,
      "maxTokens": 128000,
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
      "tokenizerFamily": "perplexity-moonshot",
      "capabilities": {
        "agentic": "native",
        "coding": "native"
      },
      "effort": {
        "levels": [
          "low",
          "medium",
          "high",
          "max"
        ],
        "native": "max",
        "default": "high",
        "note": "Always thinks; effort is reasoning.effort low, medium, high or max (Perplexity maps minimal to low and xhigh to max)."
      },
      "releasedAt": "2026-07-16",
      "tagline": "Moonshot's previous 1M-context flagship, hosted by Perplexity",
      "description": "Kimi K3 on Perplexity's Agent API: Moonshot AI's previous open-weight 1M-context flagship with vision and always-on reasoning, strong on long-horizon coding and agentic work. Perplexity hosts it. $3/$15 per 1M tokens, $0.30 cache reads, and reasoning tokens bill as output.",
      "docs": "https://huggingface.co/moonshotai/Kimi-K3"
    },
    {
      "id": "perplexity/glm-5.3",
      "name": "GLM-5.3",
      "family": "glm-5.3",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1310720,
      "maxTokens": 128000,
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
      "tokenizerFamily": "perplexity-zai",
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
        "default": "high",
        "note": "Always thinks; effort is reasoning.effort low, high or max (Perplexity also takes none to xhigh, which think no less than low or no more than max)."
      },
      "releasedAt": "2026-08-26",
      "tagline": "Z.AI's GLM-5.3 flagship, hosted by Perplexity",
      "description": "GLM-5.3 on Perplexity's Agent API: Z.AI's large reasoning model for complex software engineering and long-horizon agent tasks, hosted by Perplexity. Text only. $1.40/$4.40 per 1M tokens, $0.26 cache reads, and reasoning tokens bill as output.",
      "docs": "https://docs.z.ai"
    },
    {
      "id": "perplexity/glm-5.3-flash",
      "name": "GLM-5.3 Flash",
      "family": "glm-5.3-flash",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 1310720,
      "maxTokens": 128000,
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
      "tokenizerFamily": "perplexity-zai",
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
        "default": "high",
        "note": "Always thinks; effort is reasoning.effort low, high or max (Perplexity also takes none to xhigh, which think no less than low or no more than max)."
      },
      "releasedAt": "2026-08-26",
      "tagline": "Z.AI's multimodal GLM-5 at flash price, hosted by Perplexity",
      "description": "GLM-5.3 Flash on Perplexity's Agent API: Z.AI's natively multimodal GLM-5 reasoning model for coding and sustained agentic work, with text and image input. The cheapest model here at $0.15/$0.50 per 1M tokens, $0.03 cache reads, and reasoning tokens bill as output.",
      "docs": "https://huggingface.co/zai-org/GLM-5.3-Flash"
    },
    {
      "id": "perplexity/deepseek-v4-pro-0813",
      "name": "DeepSeek V4 Pro 0813",
      "family": "deepseek-v4-pro-0813",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1048576,
      "maxTokens": 128000,
      "cost": {
        "input": 1.32,
        "output": 3.96,
        "cacheRead": 0.044,
        "cacheWrite": 0
      },
      "grades": {
        "power": 5,
        "speed": 1,
        "cost": 6
      },
      "tokenizerFamily": "perplexity-deepseek-v4",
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
        "note": "Thinks as Perplexity serves it; it refuses reasoning.effort, so Player One sends none."
      },
      "releasedAt": "2026-08-13",
      "tagline": "DeepSeek's frontier open coder, hosted by Perplexity",
      "description": "DeepSeek V4 Pro 0813 on Perplexity's Agent API: the GA build of DeepSeek's 1.6T-parameter MoE for reasoning, coding and long-horizon agentic work, hosted by Perplexity. Text only. $1.32/$3.96 per 1M tokens, $0.044 cache reads. Its reasoning does not show in the usage, but it bills as output.",
      "docs": "https://docs.perplexity.ai/docs/agent-api/models"
    },
    {
      "id": "perplexity/nemotron-3.5-super-120b-a12b",
      "name": "Nemotron 3.5 Super",
      "family": "nemotron-3.5-super-120b",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text"
      ],
      "contextWindow": 1048576,
      "maxTokens": 131072,
      "cost": {
        "input": 0.2,
        "output": 0.5,
        "cacheRead": 0.04,
        "cacheWrite": 0
      },
      "grades": {
        "power": 2,
        "speed": 6,
        "speedBasis": "estimate",
        "cost": 4
      },
      "tokenizerFamily": "perplexity-nemotron-3.5",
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
        "note": "Perplexity accepts reasoning.effort for it and ignores it, so Player One sends none."
      },
      "tagline": "NVIDIA's 1M-context open reasoning model, hosted by Perplexity",
      "description": "Nemotron 3.5 Super on Perplexity's Agent API: NVIDIA's 120B-parameter (12B active) open reasoning model with a 1M-token context and up to 131K output, hosted by Perplexity. Text input only. A light model: it did not follow effort levels or hold up on a sum in testing. $0.20/$0.50 per 1M tokens, $0.04 cache reads.",
      "docs": "https://docs.perplexity.ai/docs/agent-api/models"
    },
    {
      "id": "perplexity/sonar",
      "name": "Sonar",
      "family": "sonar",
      "api": "openai-responses",
      "reasoning": true,
      "input": [
        "text",
        "image"
      ],
      "contextWindow": 500000,
      "maxTokens": 128000,
      "cost": {
        "input": 0.25,
        "output": 2.5,
        "cacheRead": 0.0625,
        "cacheWrite": 0
      },
      "grades": {
        "power": 2,
        "speed": 6,
        "speedBasis": "estimate",
        "cost": 5
      },
      "tokenizerFamily": "perplexity-sonar",
      "capabilities": {
        "agentic": "limited"
      },
      "effort": {
        "levels": [
          "off",
          "low",
          "medium",
          "high",
          "max"
        ],
        "native": "off",
        "default": "high",
        "note": "Thinks only from low up; off sends reasoning.effort none."
      },
      "tagline": "Perplexity's own small model, without its web search",
      "description": "Sonar on Perplexity's Agent API: Perplexity's own model, with text and image input and function calling. Its web grounding comes from Perplexity's web_search tool, which Player One does not send, so here it answers from the model alone and can be wrong about recent facts. $0.25/$2.50 per 1M tokens, $0.0625 cache reads, and reasoning tokens bill as output.",
      "docs": "https://docs.perplexity.ai/docs/agent-api/models"
    }
  ],
  "superseded": {},
  "removed": [],
  "disabled": [],
  "embedding": {
    "models": [
      {
        "id": "pplx-embed-v1-4b",
        "name": "Perplexity Embed v1 4B",
        "defaultFor": [
          "embedding"
        ],
        "input": [
          "text"
        ],
        "dimensions": 2560,
        "maxInputTokens": 32000,
        "price": {
          "textInput": 0.03
        },
        "tagline": "Perplexity's retrieval embeddings; Perplexity keeps requests under its API terms",
        "docs": "https://docs.perplexity.ai/docs/embeddings/quickstart"
      },
      {
        "id": "pplx-embed-v1-0.6b",
        "name": "Perplexity Embed v1 0.6B",
        "input": [
          "text"
        ],
        "dimensions": 1024,
        "maxInputTokens": 32000,
        "price": {
          "textInput": 0.004
        },
        "tagline": "Perplexity's small, cheap retrieval embeddings",
        "docs": "https://docs.perplexity.ai/docs/embeddings/quickstart"
      }
    ],
    "superseded": {},
    "removed": [],
    "disabled": []
  },
  "search": {
    "models": [
      {
        "id": "search",
        "name": "Perplexity Search",
        "defaultFor": [
          "search"
        ],
        "price": {
          "perThousandRequests": 5
        },
        "tagline": "Ranked web results with page snippets, no model call",
        "docs": "https://docs.perplexity.ai/guides/search-guide"
      }
    ],
    "superseded": {},
    "removed": [],
    "disabled": []
  }
}
`,
  "player-one-provider": `{
  "provider": "player-one-provider",
  "account": {
    "billingNote": "Billed through Player One. Plans and usage windows apply per key through your Player One Provider client key (1p-platform billing follows).",
    "accountPlan": true
  },
  "billing": {
    "perToken": true,
    "plan": true
  },
  "speedSource": {
    "basis": "borrowed",
    "note": "routed through Player One Provider (providers.1p.dev); each row borrows its timing from its underlying maker row"
  },
  "models": [
    {
      "id": "claude-opus-5-5",
      "name": "Claude Opus 5.5",
      "recommended": true,
      "inheritsFrom": "anthropic/claude-opus-5-5",
      "minRuntimeVersion": "4.0.45",
      "tagline": "Claude Opus 5.5 through Player One Provider (Billed through Player One)",
      "description": "Claude Opus 5.5 routed through Player One Provider over native Anthropic Messages with 1h prompt caching and adaptive thinking. Billed through Player One."
    },
    {
      "id": "claude-sonnet-5-5",
      "name": "Claude Sonnet 5.5",
      "inheritsFrom": "anthropic/claude-sonnet-5-5",
      "minRuntimeVersion": "4.0.45",
      "tagline": "Claude Sonnet 5.5 through Player One Provider (Billed through Player One)",
      "description": "Claude Sonnet 5.5 routed through Player One Provider over native Anthropic Messages with 1h prompt caching and adaptive thinking. Billed through Player One."
    },
    {
      "id": "claude-haiku-5-5",
      "name": "Claude Haiku 5.5",
      "inheritsFrom": "anthropic/claude-haiku-5-5",
      "minRuntimeVersion": "4.0.45",
      "tagline": "Claude Haiku 5.5 through Player One Provider (Billed through Player One)",
      "description": "Claude Haiku 5.5 routed through Player One Provider over native Anthropic Messages. Billed through Player One."
    },
    {
      "id": "claude-fable-5-2",
      "name": "Claude Fable 5.2",
      "inheritsFrom": "anthropic/claude-fable-5-2",
      "minRuntimeVersion": "4.0.45",
      "tagline": "Claude Fable 5.2 through Player One Provider (Billed through Player One)",
      "description": "Claude Fable 5.2 routed through Player One Provider over native Anthropic Messages with 1h prompt caching and adaptive thinking. Billed through Player One."
    },
    {
      "id": "claude-fable-5-1",
      "name": "Claude Fable 5.1",
      "inheritsFrom": "anthropic/claude-fable-5-1",
      "minRuntimeVersion": "4.0.45",
      "tagline": "Claude Fable 5.1 through Player One Provider (Billed through Player One)",
      "description": "Claude Fable 5.1 routed through Player One Provider over native Anthropic Messages with 1h prompt caching and adaptive thinking. Billed through Player One."
    },
    {
      "id": "gpt-6.2-sol",
      "name": "GPT-6.2 Sol",
      "inheritsFrom": "openai/gpt-6.2-sol",
      "minRuntimeVersion": "4.0.45",
      "tagline": "GPT-6.2 Sol through Player One Provider (Billed through Player One)",
      "description": "GPT-6.2 Sol routed through Player One Provider over OpenAI Responses (SSE). Billed through Player One."
    },
    {
      "id": "gpt-6.2-astra",
      "name": "GPT-6.2 Astra",
      "inheritsFrom": "openai/gpt-6.2-astra",
      "minRuntimeVersion": "4.0.45",
      "tagline": "GPT-6.2 Astra through Player One Provider (Billed through Player One)",
      "description": "GPT-6.2 Astra routed through Player One Provider over OpenAI Responses (SSE). Billed through Player One."
    },
    {
      "id": "gpt-6-luna",
      "name": "GPT-6 Luna",
      "inheritsFrom": "openai/gpt-6-luna",
      "minRuntimeVersion": "4.0.45",
      "tagline": "GPT-6 Luna through Player One Provider (Billed through Player One)",
      "description": "GPT-6 Luna routed through Player One Provider over OpenAI Responses (SSE). Billed through Player One."
    },
    {
      "id": "gemini-4-neon",
      "name": "Gemini 4 Neon",
      "inheritsFrom": "google/gemini-4-neon",
      "minRuntimeVersion": "4.0.45",
      "tagline": "Gemini 4 Neon through Player One Provider (Billed through Player One)",
      "description": "Gemini 4 Neon routed through Player One Provider over native Gemini REST. Billed through Player One."
    },
    {
      "id": "gemini-4-hydrogen",
      "name": "Gemini 4 Hydrogen",
      "inheritsFrom": "google/gemini-4-hydrogen",
      "minRuntimeVersion": "4.0.45",
      "tagline": "Gemini 4 Hydrogen through Player One Provider (Billed through Player One)",
      "description": "Gemini 4 Hydrogen routed through Player One Provider over native Gemini REST. Billed through Player One."
    },
    {
      "id": "gemini-4-carbon",
      "name": "Gemini 4 Carbon",
      "inheritsFrom": "google/gemini-4-carbon",
      "minRuntimeVersion": "4.0.45",
      "tagline": "Gemini 4 Carbon through Player One Provider (Billed through Player One)",
      "description": "Gemini 4 Carbon routed through Player One Provider over native Gemini REST. Billed through Player One."
    },
    {
      "id": "gemini-3.8-flash",
      "name": "Gemini 3.8 Flash",
      "inheritsFrom": "google/gemini-3.8-flash",
      "minRuntimeVersion": "4.0.45",
      "tagline": "Gemini 3.8 Flash through Player One Provider (Billed through Player One)",
      "description": "Gemini 3.8 Flash routed through Player One Provider over native Gemini REST. Billed through Player One."
    },
    {
      "id": "grok-4.7",
      "name": "Grok 4.7",
      "inheritsFrom": "xai/grok-4.7",
      "minRuntimeVersion": "4.0.45",
      "tagline": "Grok 4.7 through Player One Provider (Billed through Player One)",
      "description": "Grok 4.7 routed through Player One Provider over OpenAI Responses (SSE). Billed through Player One."
    },
    {
      "id": "grok-4.20-0309-reasoning",
      "name": "Grok 4.20 Reasoning",
      "inheritsFrom": "xai/grok-4.20-0309-reasoning",
      "minRuntimeVersion": "4.0.45",
      "tagline": "Grok 4.20 Reasoning through Player One Provider (Billed through Player One)",
      "description": "Grok 4.20 Reasoning routed through Player One Provider over OpenAI Responses (SSE). Billed through Player One."
    }
  ],
  "superseded": {},
  "removed": [],
  "disabled": []
}
`,
  brave: `{
  "provider": "brave",
  "links": {
    "pricing": "https://brave.com/search/api/",
    "docs": "https://api-dashboard.search.brave.com/app/documentation",
    "keys": "https://api-dashboard.search.brave.com/app/keys",
    "terms": "https://api-dashboard.search.brave.com/terms-of-service",
    "dataUse": "https://api-dashboard.search.brave.com/privacy-policy"
  },
  "models": [],
  "superseded": {},
  "removed": [],
  "disabled": [],
  "search": {
    "models": [
      {
        "id": "web",
        "name": "Brave Web Search",
        "defaultFor": [
          "search"
        ],
        "price": {
          "perThousandRequests": 5
        },
        "tagline": "Ranked results from Brave's own web index"
      },
      {
        "id": "llm-context",
        "name": "Brave LLM Context",
        "price": {
          "perThousandRequests": 5
        },
        "tagline": "Pre-extracted page content ready for a model"
      }
    ],
    "superseded": {},
    "removed": [],
    "disabled": []
  }
}
`,
  exa: `{
  "provider": "exa",
  "links": {
    "pricing": "https://exa.ai/pricing",
    "docs": "https://docs.exa.ai/reference/search",
    "keys": "https://dashboard.exa.ai/api-keys",
    "terms": "https://exa.ai/terms",
    "dataUse": "https://exa.ai/privacy-policy"
  },
  "models": [],
  "superseded": {},
  "removed": [],
  "disabled": [],
  "search": {
    "models": [
      {
        "id": "search",
        "name": "Exa Search",
        "defaultFor": [
          "search"
        ],
        "price": {
          "perThousandRequests": 7
        },
        "tagline": "Neural search with page contents"
      }
    ],
    "superseded": {},
    "removed": [],
    "disabled": []
  }
}
`,
  tavily: `{
  "provider": "tavily",
  "links": {
    "pricing": "https://www.tavily.com/pricing",
    "docs": "https://docs.tavily.com/documentation/api-reference/endpoint/search",
    "keys": "https://app.tavily.com/home",
    "terms": "https://www.tavily.com/terms",
    "dataUse": "https://www.tavily.com/privacy"
  },
  "models": [],
  "superseded": {},
  "removed": [],
  "disabled": [],
  "search": {
    "models": [
      {
        "id": "search",
        "name": "Tavily Search",
        "defaultFor": [
          "search"
        ],
        "price": {
          "perThousandRequests": 8
        },
        "tagline": "Agent-ready results, basic depth"
      }
    ],
    "superseded": {},
    "removed": [],
    "disabled": []
  }
}
`,
  firecrawl: `{
  "provider": "firecrawl",
  "links": {
    "pricing": "https://www.firecrawl.dev/pricing",
    "docs": "https://docs.firecrawl.dev/features/search",
    "keys": "https://www.firecrawl.dev/app/api-keys",
    "terms": "https://www.firecrawl.dev/terms-of-service",
    "dataUse": "https://docs.firecrawl.dev/security"
  },
  "models": [],
  "superseded": {},
  "removed": [],
  "disabled": [],
  "search": {
    "models": [
      {
        "id": "search",
        "name": "Firecrawl Search",
        "defaultFor": [
          "search"
        ],
        "price": {
          "perThousandRequests": 7.6
        },
        "tagline": "Search results with scraped page content"
      }
    ],
    "superseded": {},
    "removed": [],
    "disabled": []
  }
}
`,
  "google-antigravity": `{
  "provider": "google-antigravity",
  "links": {
    "pricing": "https://antigravity.google/pricing",
    "changelog": "https://antigravity.google/changelog",
    "docs": "https://antigravity.google/docs",
    "status": "https://aistudio.google.com/status",
    "terms": "https://antigravity.google/terms"
  },
  "account": {
    "termsNote": "Google's Antigravity terms (updated 30 Nov 2026) allow running Antigravity's own agent unmodified, including from another agent over ACP or headless. They forbid using Antigravity's sign-in inside other software, using it as a plain model proxy, and sharing one plan between several people. Breaking them can cost this account its Antigravity access, not the Google account.",
    "billingNote": "Uses your Google plan's limits (or the free allowance), shared with Antigravity on your other devices.",
    "agentUseDefault": "off",
    "agentUseNote": "Your agents can hand Antigravity work: Arc runs Google's own unmodified Antigravity agent on your computer, which Google's terms (30 Nov 2026) allow. Keep it to your own plan and your own use: don't share one plan between several people.",
    "agentUseNoteLinks": {
      "label": "Google's answers",
      "urls": [
        "https://discuss.ai.google.dev/t/197826",
        "https://discuss.ai.google.dev/t/200697"
      ]
    },
    "arcUseDefault": "off",
    "arcUseWarning": "Google's terms forbid using Antigravity's sign-in inside third-party software outside Antigravity itself, and doing so may suspend Antigravity access on this account (not the whole Google account).",
    "arcUseWarningLinks": {
      "label": "Google's terms",
      "urls": [
        "https://antigravity.google/terms",
        "https://antigravity.google/docs/faq"
      ]
    },
    "noAccountRotation": true,
    "termsCheckedAt": "2026-12",
    "training": {
      "subscription": {
        "trains": "if_on",
        "setting": "Settings › Account › Enable Telemetry (CLI: /config › Enable Telemetry)",
        "steps": [
          "On first run of agy, untick the pre-ticked data-sharing checkbox on the Terms of Service & Data Use screen.",
          "In the Antigravity App: open Settings (left sidebar or Cmd+,), go to Account, and turn Enable Telemetry off.",
          "In the Antigravity CLI (agy): run /config (or /settings), select Enable Telemetry, and set it to off (saved on your Google account; always off for business accounts)."
        ],
        "link": "https://antigravity.google/docs/settings"
      }
    }
  },
  "models": [],
  "superseded": {},
  "removed": [],
  "disabled": []
}
`,
};

export const BUNDLED_CATALOGUE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAdCNGWWpffLVEOETtbzrzVNqEI4+LNCngZpjz6cXwUiQ=
-----END PUBLIC KEY-----
`;

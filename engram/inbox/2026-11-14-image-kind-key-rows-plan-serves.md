---
date: 2026-11-14
kind: problem
tags: [routing, kind-resolver, image-generation, image-description, routable-lists, api-key, dev-host]
topic: An API key's image row was Routable beside a sign-in that serves images (dev-host, roll 46)
---

# An API key's image row sat in Routable beside the ChatGPT sign-in

**Symptom (dev-host, b69adf7d0e):** Image Models, Generation showed `openrouter/google/gemini-3.1-flash-image` (an API-key row, "switched-off") in the Routable list, third after xAI and the ChatGPT sign-in's `gpt-image-2`. The Google key's own rows were correctly in Not routable.

**Cause:** image generation read the account place decided for chat, and only while a sign-in adapter could serve images. The OpenRouter key had no stored place: the roll 44 upgrade skips an operator-disabled key (`findKeysToPlace`), and the place is decided once. No place counts as routable, so the row was routable. A key whose provider serves no chat (fal) also has no chat place that could answer. The seed was not involved (the routing store held only `xai/grok-imagine-image-2.0`, the exact old pick). The resolver also kept an off row in Routable even when its account was kept out.

**Fix (4.0.29):** `canon/model-routability.ts` `keyKeptOutOfKind` is the one rule for a kind a plan account may serve: a row on an API key is not routable while another connected account serves the kind, unless the operator placed that exact row. Image generation: an adapter with auth `connection` runs on a key, and a callable sign-in adapter is the plan. Image description: key-only providers (`providerHoldsOnlyApiKeys`) against any connected provider with a plan account (`providerHasPlanAccount`), plus the chat place as before. `resolveKindOrder` puts an account-kept-out row in the lower list even when its provider is off (the drop still says off first).

**Not needed for:** decision models, web search, video description and transcription: no plan account serves them (a sign-in answers needs-api-key), so their keys stay routable and they pass no `accountReason`.

**Known edges:** a key the operator made routable for chat is kept out of these two kinds while a plan serves them, unless the row is placed. When the sign-in stops being callable (expired, switched off) the key rows become routable again by themselves. A key only in the environment or config is never "an account" for image description.

**Live check:** `models.purposes` on dev-host: Generation Routable is xAI (placed) then ChatGPT only; the Google, OpenAI, OpenRouter and fal image rows are in Not routable.

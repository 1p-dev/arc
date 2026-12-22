---
date: 2026-11-12
kind: event
tags: [models, catalogue, google, image-generation, nano-banana, debugging]
---

# Nano Banana 2.1 refused a prompt with IMAGE_RECITATION, and the image runtime now treats a refusal as one

## What happened

Revision 206 made `gemini-nano-banana-2.1` Google's first image row, so it became the image provider's default. On dev-host, deploy 27's pinned call failed with "Google image generation response missing image data". A control call on `gemini-3.1-flash-image` through the same path drew an image.

Revision 210 (`1945a0a1c9`) put Nano Banana 2 back in front while the cause was found. 2.1 stayed listed and pickable.

## How the cause was found

Google's image guide shows 2.1 only on the Interactions API (`POST /v1beta/interactions`, images in `steps`). It never shows generateContent for 2.1, and no page says what generateContent returns for it. That pointed at the endpoint, wrongly.

`runtime/scripts/probe-google-image.ts` (`00f27ae380`) sent four calls with a neutral bicycle prompt. ARC ran it on dev-host, and all four drew:
- generateContent, the provider's own body: the image came in `parts[1]`, after a text part. Both parts carried thought signatures, about 2.5 M characters in all.
- generateContent asking for IMAGE only.
- Interactions.
- Nano Banana 2.

So the endpoint, the parser and the reply size were all fine. A test now replays that 2.5 M-character reply through the provider (`53f14ff6dc`).

That commit also made the no-image error say what came back. It gives each candidate's finish reason, any prompt block, the part kinds, and the start of any text. It also gave the probe a mode E that runs the provider's own `generateImage` under a temporary HOME and PLAYER_ONE_STATE_DIR, so it touches no machine's auth store.

With roll 27's own prompt, "a small plain red circle on a white background", 2.1 answered 200 with `finishReason: IMAGE_RECITATION`, empty content and a `finishMessage`. It did so on all three paths. Google's recitation filter refused that simple shape. Nano Banana 2 drew it.

## The fix (`0275158c3a`)

- `extensions/google/image-generation-provider.ts` throws a refusal when Google declined the prompt. That is a `promptFeedback.blockReason`, or a candidate stopped with one of these finish reasons, all taken from the generateContent reference's FinishReason enum (read 2026-11-12): SAFETY, RECITATION, BLOCKLIST, PROHIBITED_CONTENT, SPII, IMAGE_SAFETY, IMAGE_PROHIBITED_CONTENT, IMAGE_RECITATION, IMAGE_OTHER or NO_IMAGE.
  - The message: "Google declined to draw this prompt with <model> (<reason>: <finishMessage>). Reword the prompt, or choose another image model."
  - MAX_TOKENS, OTHER and the tool-call reasons are not refusals.
- The refusal is marked by `code` (`src/image-generation/refusal.ts`), not by class, so a bundled plugin's own copy still counts. It is exported through `plugin-sdk/image-generation-core`, because `plugin-sdk/image-generation` is re-exported from the root, whose runtime surface a test pins.
- `src/image-generation/runtime.ts` already moved to the next candidate on any failure. But the runtime's own suggestions hold one model per provider, so a Google-only instance had no second model to try.
  - Now a refusal on one of those suggestions tries the provider's next catalogue image row first, once each and in catalogue order. Rows that can't serve the request are skipped.
  - A pinned model, or one the operator configured (`imageGenerationModel` and its fallbacks), is never swapped for another model of the same provider.

## What to remember

- A Google image model that returns 200 with no image may have refused the prompt. Read `finishReason` before suspecting the endpoint or the parser. The model's docs naming only the Interactions API did not mean generateContent was unsupported.
- A neutral prompt proves the pipe. The failing call's exact prompt proves the cause. Ask for both early.
- Still open: 2.1 leads again as revision 212, after the phase 4 web-search lane's 211, once deploy 29's probe shows three ordinary prompts drawing on 2.1 and the red circle coming back as the new refusal.

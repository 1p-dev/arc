---
created: 2026-03-17
updated: 2026-03-17
---

# ElevenLabs Shared Voices -- Only 24 Voices

## Status: Open

## Problem

After adding shared-voices support to `listProviderVoices` in `runtime/src/voice/credentials.ts`, only 24 voices appear in the per-agent voice picker. The `/v1/shared-voices?page_size=100` endpoint is fetched alongside `/v1/voices`, but the total is still low.

## Likely causes

1. **Response format mismatch** -- `/v1/shared-voices` may not use a `voices` key or voice objects may use different field names than `ElevenLabsVoiceEntry`
2. **Auth/query parameters** -- may need different headers or parameters
3. **Pagination** -- `page_size=100` may need multi-page fetching for the full library
4. **Silent failure** -- fetch may be failing silently (caught by `.catch(() => [])` fallback)

## Next steps

- Add logging to verify shared-voices fetch success and entry count
- Test `/v1/shared-voices` response format with curl
- Check whether the 24 voices are just the user's own library (meaning shared fetch returns nothing)
